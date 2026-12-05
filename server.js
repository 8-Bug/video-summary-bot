// 全局未捕获异常与未处理 Promise 拒绝防护，保障服务常驻不崩溃
process.on('uncaughtException', (err) => {
  console.error('[CRITICAL 未捕获全局异常]', err && err.stack ? err.stack : err);
});

process.on('unhandledRejection', (reason, promise) => {
  console.error('[CRITICAL 未处理的Promise拒绝]', reason && reason.stack ? reason.stack : reason);
});

// 内存日志缓冲区与实时日志分发系统（用于前端侧边栏查看容器/服务日志）
const MAX_LOG_ENTRIES = 1000;
const logBuffer = [];
const logSseClients = new Set();

function formatLogMessage(args) {
  return args.map(arg => {
    if (arg === null) return 'null';
    if (arg === undefined) return 'undefined';
    if (typeof arg === 'object') {
      try {
        if (arg instanceof Error) return arg.stack || arg.message;
        return JSON.stringify(arg, null, 2);
      } catch (e) {
        return String(arg);
      }
    }
    return String(arg);
  }).join(' ');
}

function maskSensitiveText(str) {
  if (!str || typeof str !== 'string') return str;
  return str
    .replace(/(apiKey|api_key|key|token|password|SESSDATA|bili_jct)["']?\s*[:=]\s*["']?([a-zA-Z0-9_\-]{6,})["']?/gi, (m, k, val) => {
      const masked = val.length > 8 ? `${val.slice(0, 3)}***${val.slice(-3)}` : '***';
      return `${k}="${masked}"`;
    })
    .replace(/(https?:\/\/open\.feishu\.cn\/open-apis\/bot\/v2\/hook\/)([a-zA-Z0-9\-]+)/gi, '$1***masked***')
    .replace(/Bearer\s+([a-zA-Z0-9_\-\.]{8,})/gi, 'Bearer ***masked***');
}

function appendLog(level, args) {
  try {
    let message = formatLogMessage(args);
    message = maskSensitiveText(message);
    const now = new Date();
    const timeStr = now.toLocaleTimeString('zh-CN', { hour12: false }) + '.' + String(now.getMilliseconds()).padStart(3, '0');
    
    // 智能识别成功语义，赋予 success 级别标签
    let effectiveLevel = level;
    if (level === 'info' && (
      message.includes('成功') ||
      message.includes('圆满完成') ||
      message.includes('已推送') ||
      message.includes('已后台触发') ||
      message.includes('配置保存成功')
    )) {
      effectiveLevel = 'success';
    }

    const entry = {
      id: Date.now() + Math.random(),
      time: timeStr,
      timestamp: now.toISOString(),
      level: effectiveLevel, // 'info', 'success', 'warn', 'error'
      message
    };

    logBuffer.push(entry);
    if (logBuffer.length > MAX_LOG_ENTRIES) {
      logBuffer.shift();
    }

    // SSE 广播推送
    if (logSseClients.size > 0) {
      const sseData = `data: ${JSON.stringify(entry)}\n\n`;
      for (const client of logSseClients) {
        try {
          client.write(sseData);
        } catch (e) {
          logSseClients.delete(client);
        }
      }
    }
  } catch (err) {
    // 严防日志处理自身异常抛出，保障核心服务绝对稳定
  }
}

// 拦截原生 console 方法，捕获全部标准输出与错误输出
const originalLog = console.log;
const originalWarn = console.warn;
const originalError = console.error;

console.log = function(...args) {
  originalLog.apply(console, args);
  appendLog('info', args);
};

console.warn = function(...args) {
  originalWarn.apply(console, args);
  appendLog('warn', args);
};

console.error = function(...args) {
  originalError.apply(console, args);
  appendLog('error', args);
};

const express = require('express');
const path = require('path');
const cron = require('node-cron');
const {
  loadConfig,
  saveConfig,
  loadState,
  loadHistory,
  resolveBilibiliUp,
  resolveYoutubeChannel,
  validateCronExpression,
  mergeConfig,
  sendFeishuCard,
  mutateJsonAsync,
  STATE_FILE
} = require('./utils');
const { runAllChecks, isInspectionRunning, processOutboxQueue, summarizeVideoByUrl } = require('./tasks');

const app = express();
const PORT = process.env.PORT || 3000;

app.use(express.json());
// 不启用 urlencoded：前端只发 JSON，同时避免跨站表单直接改写配置（CSRF 面）
app.use(express.static(path.join(__dirname, 'public')));

// API: 服务健康与状态探针
app.get('/health', (req, res) => {
  const memoryUsage = process.memoryUsage();
  res.json({
    status: 'ok',
    uptime: Math.floor(process.uptime()),
    isChecking: isInspectionRunning(),
    memory: {
      rss: `${(memoryUsage.rss / 1024 / 1024).toFixed(2)} MB`,
      heapTotal: `${(memoryUsage.heapTotal / 1024 / 1024).toFixed(2)} MB`,
      heapUsed: `${(memoryUsage.heapUsed / 1024 / 1024).toFixed(2)} MB`
    },
    timestamp: new Date().toISOString()
  });
});

// API: 获取容器历史日志 (全量/按行数过滤)
app.get('/api/logs', (req, res) => {
  const limit = parseInt(req.query.limit, 10) || 500;
  const logs = logBuffer.slice(-limit);
  res.json({
    total: logBuffer.length,
    logs
  });
});

// API: 清空日志缓冲区
app.delete('/api/logs', (req, res) => {
  logBuffer.length = 0;
  res.json({ success: true, message: '日志已清空' });
});

// API: SSE 实时日志流通道 (Server-Sent Events)
app.get('/api/logs/stream', (req, res) => {
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache, no-transform');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no'); // 针对 Nginx 等反代禁用缓冲
  res.flushHeaders?.();

  // 建立连接时先推送最近 100 条日志
  const recentLogs = logBuffer.slice(-100);
  res.write(`data: ${JSON.stringify({ type: 'init', logs: recentLogs })}\n\n`);

  // 限制最大客户端连接数（上限20），防止恶意堆积消耗 socket 资源
  if (logSseClients.size >= 20) {
    const oldestClient = logSseClients.values().next().value;
    if (oldestClient) {
      try { oldestClient.end(); } catch (e) {}
      logSseClients.delete(oldestClient);
    }
  }

  logSseClients.add(res);

  let cleaned = false;
  const cleanup = () => {
    if (cleaned) return;
    cleaned = true;
    clearInterval(heartbeatTimer);
    logSseClients.delete(res);
    try {
      res.end();
    } catch (e) {}
  };

  // 定时心跳保活包 (每 25 秒发送注释包)，防止反代网关或中间网络空闲超时切断
  const heartbeatTimer = setInterval(() => {
    try {
      res.write(': keepalive\n\n');
    } catch (e) {
      cleanup();
    }
  }, 25000);

  req.on('close', cleanup);
  req.on('end', cleanup);
  res.on('finish', cleanup);
  res.on('error', cleanup);
});

// API: 获取历史推送记录
app.get('/api/history', (req, res) => {
  try {
    res.json(loadHistory ? loadHistory() : []);
  } catch (err) {
    console.error('获取历史推送失败:', err.message);
    res.json([]);
  }
});

// API: 自动识别 Bilibili UP主
app.get('/api/resolve/bilibili', async (req, res) => {
  try {
    const input = req.query.input;
    const config = loadConfig();
    const result = await resolveBilibiliUp(input, config.bilibili?.cookie);
    res.json(result);
  } catch (err) {
    res.status(400).json({ success: false, message: err.message });
  }
});

// API: 自动识别 YouTube 频道
app.get('/api/resolve/youtube', async (req, res) => {
  try {
    const input = req.query.input;
    const result = await resolveYoutubeChannel(input);
    res.json(result);
  } catch (err) {
    res.status(400).json({ success: false, message: err.message });
  }
});

// 辅助函数：敏感字段脱敏输出（防止明文密钥泄露给客户端）
function maskSecret(val) {
  if (!val || typeof val !== 'string') return '';
  if (val.length <= 6) return '******';
  return val.slice(0, 3) + '******' + val.slice(-3);
}

// API: 获取配置（对 apiKey, webhookUrl, cookie 等进行安全脱敏）
app.get('/api/config', (req, res) => {
  try {
    const config = loadConfig();
    // 浅拷贝避免污染内存中的原始配置
    const safeConfig = JSON.parse(JSON.stringify(config));
    
    // 标记敏感凭证是否存在，并返回脱敏形式
    if (safeConfig.ai?.apiKey) {
      safeConfig.ai.hasApiKey = true;
      safeConfig.ai.apiKey = maskSecret(safeConfig.ai.apiKey);
    }
    if (safeConfig.feishu?.webhookUrl) {
      safeConfig.feishu.hasWebhook = true;
      safeConfig.feishu.webhookUrl = maskSecret(safeConfig.feishu.webhookUrl);
    }
    if (safeConfig.bilibili?.cookie) {
      safeConfig.bilibili.hasCookie = true;
      safeConfig.bilibili.cookie = maskSecret(safeConfig.bilibili.cookie);
    }
    if (safeConfig.youtube?.cookie) {
      safeConfig.youtube.hasCookie = true;
      safeConfig.youtube.cookie = maskSecret(safeConfig.youtube.cookie);
    }

    res.json(safeConfig);
  } catch (err) {
    console.error('获取配置失败:', err.message);
    res.status(500).json({ error: '获取配置失败' });
  }
});

// API: 保存配置
app.post('/api/config', (req, res) => {
  try {
    const currentConfig = loadConfig();
    const newConfig = mergeConfig(currentConfig, req.body);

    // 预校验 Cron 表达式合法性（含 node-cron 会静默改写的 */N 越界场景）
    const cronError = validateCronExpression(newConfig.cron);
    if (cronError) {
      return res.status(400).json({ success: false, message: `${cronError}，保存已取消！` });
    }

    saveConfig(newConfig);
    // 重启定时任务
    setupCron();
    res.json({ success: true, message: '配置保存成功并已重置定时任务！' });
  } catch (e) {
    console.error('保存配置异常:', e.message);
    res.status(500).json({ success: false, message: e.message });
  }
});

// API: 手动触发检查
app.post('/api/run-now', async (req, res) => {
  try {
    if (isInspectionRunning()) {
      return res.status(409).json({
        success: false,
        message: '上一轮巡检仍在执行中，请勿重复频繁触发！'
      });
    }

    console.log('手动触发全量检查...');
    // 异步启动受互斥保护的巡检任务
    runAllChecks('WebUI手动触发').catch(err => {
      console.error('[手动触发异常]', err.message);
    });
    res.json({ success: true, message: '已后台触发检查任务，请稍后查看日志和飞书通知。' });
  } catch (e) {
    res.status(500).json({ success: false, message: e.message });
  }
});

// API: 快速总结（粘贴链接立即总结，不依赖订阅列表）
app.post('/api/summarize', async (req, res) => {
  const url = (req.body && typeof req.body.url === 'string') ? req.body.url.trim() : '';
  if (!url) return res.status(400).json({ success: false, message: '请输入视频链接或 BV 号' });

  try {
    console.log(`[快速总结] 收到链接: ${url}`);
    const result = await summarizeVideoByUrl(url);
    console.log(`[快速总结] 完成《${result.title}》(${result.platform})，来源 ${result.source}，用时 ${(result.elapsedMs / 1000).toFixed(1)}s`);
    res.json({ success: true, ...result });
  } catch (e) {
    console.error(`[快速总结] 失败: ${e.message}`);
    res.status(400).json({ success: false, message: e.message });
  }
});

// API: 把快速总结的结果推送到飞书（按需触发，避免每次手动总结都打扰群）
app.post('/api/summarize/push', async (req, res) => {
  const body = req.body || {};
  if (!body.summary || !body.title) {
    return res.status(400).json({ success: false, message: '缺少需要推送的总结内容' });
  }
  const config = loadConfig();
  if (!config.feishu?.webhookUrl) {
    return res.status(400).json({ success: false, message: '尚未配置飞书 Webhook' });
  }
  if (config.feishu?.enabled === false) {
    return res.status(400).json({ success: false, message: '飞书自动推送已在设置中关闭' });
  }
  try {
    await sendFeishuCard(config.feishu.webhookUrl, {
      platform: body.platform || 'Bilibili',
      videoTitle: body.title,
      author: body.author || '',
      source: body.source || '🖐️ 手动总结',
      link: body.link || '',
      summary: body.summary
    });
    res.json({ success: true, message: '已推送到飞书' });
  } catch (e) {
    console.error('[快速总结推送] 失败:', e.message);
    res.status(502).json({ success: false, message: `推送失败：${e.message}` });
  }
});

// API: 获取 Outbox 队列列表（供前端展示 PENDING / RETRYING / DEAD_LETTER / SENT）
app.get('/api/outbox', (req, res) => {
  try {
    const state = loadState();
    res.json({
      success: true,
      outbox: state.outbox || []
    });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

// API: 人工触发重试 Outbox 中的某条死信/失败任务
app.post('/api/outbox/retry', async (req, res) => {
  try {
    const { id } = req.body;
    if (!id) return res.status(400).json({ success: false, message: '缺少任务 ID' });

    const config = loadConfig();
    if (config.feishu?.enabled === false) {
      return res.status(400).json({ success: false, message: '飞书自动推送已关闭，请先在顶部开启「飞书推送」后再重试' });
    }

    let found = false;
    let alreadySent = false;
    await mutateJsonAsync(STATE_FILE, async (state) => {
      state.outbox = Array.isArray(state.outbox) ? state.outbox : [];
      const task = state.outbox.find(t => t.id === id);
      if (task) {
        if (task.status === 'SENT') {
          alreadySent = true;
          return state;
        }
        task.status = 'PENDING';
        task.nextRetryTime = Date.now();
        task.retryCount = 0;
        found = true;
      }
      return state;
    });

    if (alreadySent) {
      return res.status(409).json({ success: false, message: '该任务已成功推送过，无需重试（避免重复推送）' });
    }

    if (!found) {
      return res.status(404).json({ success: false, message: '未找到指定任务' });
    }

    processOutboxQueue().catch(e => console.warn('[人工重试Outbox异常]', e.message));

    res.json({ success: true, message: `任务 [${id}] 已重置为 PENDING 并触发重新投递` });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

let currentCronTask = null;

function setupCron() {
  try {
    const config = loadConfig();
    let cronExpr = (config.cron || '').trim() || '*/15 * * * *';

    // 校验 cron 语法合法性
    const cronError = validateCronExpression(cronExpr);
    if (cronError) {
      console.warn(`[Cron警告] ${cronError}，自动降级为默认 "*/15 * * * *"`);
      cronExpr = '*/15 * * * *';
    }

    if (currentCronTask) {
      currentCronTask.stop();
      currentCronTask = null;
    }

    console.log(`[定时器重置] 设置定时任务执行频率: ${cronExpr}`);

    currentCronTask = cron.schedule(cronExpr, async () => {
      try {
        await runAllChecks('Cron定时器');
      } catch (err) {
        console.error('[Cron定时器执行异常]', err.message);
      }
    });
  } catch (err) {
    console.error('[Cron启动异常]', err.message);
  }
}

const serverInstance = app.listen(PORT, () => {
  console.log(`Video Summary Bot WebUI 正在运行于端口 ${PORT}`);
  setupCron();
});

// 优雅停机信号捕获处理（SIGTERM / SIGINT）
let isShuttingDown = false;
function gracefulShutdown(signal) {
  if (isShuttingDown) return;
  isShuttingDown = true;
  console.log(`[进程生命周期] 接收到 ${signal} 停机信号，开始优雅终止服务...`);

  // 1. 停止定时调度任务
  if (currentCronTask) {
    try {
      currentCronTask.stop();
      console.log('[进程生命周期] Cron 定时调度已注销');
    } catch (e) {}
  }

  // 2. 关闭所有活跃 SSE 长连接
  for (const client of logSseClients) {
    try {
      client.write('event: shutdown\ndata: Server is shutting down\n\n');
      client.end();
    } catch (e) {}
  }
  logSseClients.clear();

  // 3. 关闭 HTTP 服务监听
  serverInstance.close(() => {
    console.log('[进程生命周期] HTTP 服务端口已释放，安全退出');
    process.exit(0);
  });

  // 超时兜底强制退出（5秒）
  setTimeout(() => {
    console.warn('[进程生命周期] 优雅停机超时(5s)，强制退出');
    process.exit(1);
  }, 5000).unref();
}

process.on('SIGTERM', () => gracefulShutdown('SIGTERM'));
process.on('SIGINT', () => gracefulShutdown('SIGINT'));

