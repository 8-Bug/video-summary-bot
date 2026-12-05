const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const axios = require('axios');
const xml2js = require('xml2js');
const cron = require('node-cron');

const DATA_DIR = path.join(__dirname, 'data');
const CONFIG_FILE = path.join(DATA_DIR, 'config.json');
const STATE_FILE = path.join(DATA_DIR, 'state.json');
const HISTORY_FILE = path.join(DATA_DIR, 'history.json');

// 睡眠函数
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

// 最近一次彻底失败的底层请求，供上层判断「这一条视频没内容」还是「平台整体不可用」
let lastRequestFailure = null;

function noteRequestFailure(label, err) {
  lastRequestFailure = {
    label: label || '网络请求',
    message: (err && err.message) || String(err || ''),
    at: Date.now()
  };
}

// 取走并清空，避免上一轮的失败被错算到下一个视频头上
function takeRequestFailure() {
  const failure = lastRequestFailure;
  lastRequestFailure = null;
  return failure;
}

// 平台级故障特征：整站封锁、风控、网络中断、AI 网关不可用。这类失败与单个视频无关
const PLATFORM_FAILURE_RULES = [
  { reason: 'bot-check', re: /not a bot|sign in to confirm|confirm your age|login required|账号验证|cookie.*(?:invalid|expired|失效)/i },
  { reason: 'forbidden', re: /\b403\b|forbidden/i },
  { reason: 'rate-limited', re: /\b429\b|too many requests|rate.?limit/i },
  { reason: 'risk-control', re: /\b412\b|-352|风控|captcha|验证码/i },
  { reason: 'network', re: /ECONNRESET|ECONNREFUSED|ECONNABORTED|ETIMEDOUT|EAI_AGAIN|ENOTFOUND|socket hang up|network error|timeout of \d+ms exceeded|timed? ?out/i },
  { reason: 'ai-gateway', re: /\b50[0-4]\b|service unavailable|bad gateway|gateway time-?out/i },
  { reason: 'auth', re: /\b401\b|unauthorized|invalid api key|密钥无效|未配置 AI API Key/i }
];

// 任意一条失败信息命中平台级特征即判定为平台故障；纯「视频没有字幕/内容」不会命中
function classifyPlatformFailure(messages) {
  const list = Array.isArray(messages) ? messages : [messages];
  for (const message of list) {
    if (!message) continue;
    const text = String(message);
    for (const rule of PLATFORM_FAILURE_RULES) {
      if (rule.re.test(text)) {
        return { reason: rule.reason, detail: text.slice(0, 200) };
      }
    }
  }
  return null;
}

// 失败计数只在时间窗口内有效：窗口外的旧记录视为过期，从 1 重新累计
function isAttemptRecordStale(record, now = Date.now(), windowMs = 0) {
  if (!record || typeof record !== 'object') return true;
  if (!windowMs) return false;
  const lastAt = Number(record.at) || Number(record.firstAt) || 0;
  if (!lastAt) return true;
  return now - lastAt > windowMs;
}

// 模仿 n8n 的 retryOnFail + waitBetweenTries + continueOnFail 冗余请求包装器
async function requestWithRetry(fn, options = {}) {
  const maxTries = options.maxTries || 3;
  const waitBetweenTries = options.waitBetweenTries || 2000;
  const continueOnFail = options.continueOnFail !== undefined ? options.continueOnFail : true;
  const label = options.label || '网络请求';

  for (let attempt = 1; attempt <= maxTries; attempt++) {
    try {
      return await fn();
    } catch (err) {
      console.warn(`[冗余重试] ${label} 第 ${attempt}/${maxTries} 次尝试失败: ${err.message}`);
      if (attempt < maxTries) {
        await sleep(waitBetweenTries);
      } else {
        noteRequestFailure(label, err);
        if (continueOnFail) {
          console.error(`[容错降级] ${label} 达到最大重试次数 (${maxTries})，自动容错跳过`);
          return null;
        } else {
          throw err;
        }
      }
    }
  }
  return null;
}

// ==================== Bilibili WBI 签名算法实现 ====================
const MIXIN_KEY_ENC_TAB = [
  46, 47, 18, 2, 53, 8, 23, 32, 15, 50, 10, 31, 58, 3, 45, 35, 27, 43, 5, 49,
  33, 9, 42, 19, 29, 28, 14, 39, 12, 38, 41, 13, 37, 48, 7, 16, 24, 55, 40,
  61, 26, 17, 0, 1, 60, 51, 30, 4, 22, 25, 54, 21, 56, 59, 6, 63, 57, 62, 11,
  36, 20, 34, 44, 52
];

// 敏感字段提交值解析：掩码原样回传表示"保持原值"，空字符串表示"显式清空"
function resolveSecretValue(submitted, current) {
  if (typeof submitted !== 'string') return current || '';
  if (submitted.includes('******')) return current || '';
  return submitted;
}

// 合并提交的配置：敏感字段掩码=保留原值、空串=显式清空；未知字段（如脱敏标记）一律丢弃
function mergeConfig(currentConfig, body) {
  const current = currentConfig || {};
  const incoming = body && typeof body === 'object' ? body : {};
  const ai = incoming.ai && typeof incoming.ai === 'object' ? incoming.ai : {};
  const feishu = incoming.feishu && typeof incoming.feishu === 'object' ? incoming.feishu : {};
  const bili = incoming.bilibili && typeof incoming.bilibili === 'object' ? incoming.bilibili : {};
  const yt = incoming.youtube && typeof incoming.youtube === 'object' ? incoming.youtube : {};

  return {
    ai: {
      baseUrl: ai.baseUrl || current.ai?.baseUrl || '',
      apiKey: resolveSecretValue(ai.apiKey, current.ai?.apiKey),
      model: ai.model || current.ai?.model || '',
      prompt: ai.prompt || current.ai?.prompt || ''
    },
    feishu: {
      enabled: typeof feishu.enabled === 'boolean' ? feishu.enabled : current.feishu?.enabled !== false,
      webhookUrl: resolveSecretValue(feishu.webhookUrl, current.feishu?.webhookUrl)
    },
    bilibili: {
      enabled: typeof bili.enabled === 'boolean' ? bili.enabled : current.bilibili?.enabled !== false,
      cookie: cleanCookieString(resolveSecretValue(bili.cookie, current.bilibili?.cookie)),
      upList: Array.isArray(bili.upList) ? bili.upList : (current.bilibili?.upList || [])
    },
    youtube: {
      enabled: typeof yt.enabled === 'boolean' ? yt.enabled : current.youtube?.enabled !== false,
      cookie: cleanCookieString(resolveSecretValue(yt.cookie, current.youtube?.cookie)),
      channels: Array.isArray(yt.channels) ? yt.channels : (current.youtube?.channels || [])
    },
    cron: (typeof incoming.cron === 'string' && incoming.cron.trim()) || current.cron || '*/15 * * * *'
  };
}

// Cron 表达式校验：除语法外，额外拦下 node-cron 会静默改写的 "*/N"（N>59）
function validateCronExpression(expr) {
  const value = (expr || '').trim();
  if (!value) return 'Cron 表达式不能为空';
  if (!cron.validate(value)) return `Cron 表达式 "${value}" 格式无效`;
  const minuteField = value.split(/\s+/)[0];
  const stepMatch = minuteField.match(/^\*\/(\d+)$/);
  if (stepMatch && Number(stepMatch[1]) > 59) {
    return `分钟步长 ${stepMatch[1]} 超出 0-59（node-cron 会把它解释成每小时一次），请改用 1-59 分钟或小时级表达式`;
  }
  return null;
}

// 从最新列表中挑出本轮要处理的目标：跳过已处理/已放弃/超时间窗的，按发布时间倒序截断
// 关键点：被截断的目标不会被记入已处理，下一轮会继续处理，不会静默丢失
function pickCandidates(items, options = {}) {
  const { getId, processed = new Set(), skipped = new Set(), now = Date.now(), maxAgeMs = 0, limit = 1, pubTimeOf = (v) => v.pubTime } = options;
  const picked = [];
  for (const item of items || []) {
    const id = getId(item);
    if (!id || processed.has(id) || skipped.has(id)) continue;
    const pubTime = pubTimeOf(item);
    if (maxAgeMs && pubTime && now - pubTime > maxAgeMs) continue;
    picked.push(item);
  }
  picked.sort((a, b) => (pubTimeOf(b) || 0) - (pubTimeOf(a) || 0));
  return picked.slice(0, limit);
}

// ==================== 视频链接解析（「快速总结」入口，同时承担 SSRF 白名单校验） ====================
const YOUTUBE_HOSTS = ['youtube.com', 'youtu.be', 'youtube-nocookie.com'];
const BILIBILI_HOSTS = ['bilibili.com', 'b23.tv'];

function extractBvid(text) {
  const m = (text || '').match(/(BV[0-9A-Za-z]{10})/);
  return m ? m[1] : '';
}

function extractAid(text) {
  const queryMatch = (text || '').match(/[?&]aid=(\d{1,15})/i);
  if (queryMatch) return queryMatch[1];
  const bareMatch = (text || '').match(/(?:^|[^0-9A-Za-z])(?:av|AV)(\d{1,15})(?:$|[^0-9A-Za-z])/);
  return bareMatch ? bareMatch[1] : '';
}

function extractYoutubeId(text) {
  const patterns = [
    /[?&]v=([A-Za-z0-9_-]{11})(?:[&#]|$)/,
    /youtu\.be\/([A-Za-z0-9_-]{11})/,
    /(?:shorts|embed|live|v)\/([A-Za-z0-9_-]{11})(?:[/?#]|$)/,
    /^([A-Za-z0-9_-]{11})$/
  ];
  for (const re of patterns) {
    const m = (text || '').match(re);
    if (m) return m[1];
  }
  return '';
}

function hostMatches(host, domains) {
  return domains.some(d => host === d || host.endsWith('.' + d));
}

// 把用户输入归类为 bilibili / youtube 目标；无法识别或非白名单域名时返回 { ok:false }
function parseVideoUrl(rawInput) {
  const input = (rawInput || '').replace(/[\r\n\t]/g, ' ').trim();
  if (!input) return { ok: false, message: '请输入视频链接、BV 号或 YouTube 视频 ID' };

  if (/^https?:\/\//i.test(input)) {
    let parsed;
    try {
      parsed = new URL(input);
    } catch (e) {
      return { ok: false, message: '链接格式不正确' };
    }
    const host = parsed.hostname.toLowerCase();

    if (hostMatches(host, YOUTUBE_HOSTS)) {
      const videoId = extractYoutubeId(input);
      if (!videoId) return { ok: false, message: '未能从该 YouTube 链接中解析出视频 ID' };
      return { ok: true, platform: 'youtube', videoId, link: `https://www.youtube.com/watch?v=${videoId}` };
    }

    if (hostMatches(host, BILIBILI_HOSTS)) {
      const bvid = extractBvid(input);
      if (bvid) return { ok: true, platform: 'bilibili', bvid, link: `https://www.bilibili.com/video/${bvid}` };
      const aid = extractAid(input);
      if (aid) return { ok: true, platform: 'bilibili', aid, link: `https://www.bilibili.com/video/av${aid}` };
      // 短链需要用请求展开后再解析
      return { ok: true, platform: 'bilibili', shortUrl: input, link: input };
    }

    return { ok: false, message: '仅支持 B 站与 YouTube 视频链接' };
  }

  const bvid = extractBvid(input);
  if (bvid) return { ok: true, platform: 'bilibili', bvid, link: `https://www.bilibili.com/video/${bvid}` };
  const aid = extractAid(input);
  if (aid) return { ok: true, platform: 'bilibili', aid, link: `https://www.bilibili.com/video/av${aid}` };
  const videoId = extractYoutubeId(input);
  if (videoId) return { ok: true, platform: 'youtube', videoId, link: `https://www.youtube.com/watch?v=${videoId}` };

  return { ok: false, message: '无法识别，请粘贴完整的视频链接或 B 站 BV 号' };
}

function cleanCookieString(rawCookie) {
  if (!rawCookie || typeof rawCookie !== 'string') return '';
  let str = rawCookie.replace(/[\r\n]/g, ' ').trim();
  // 兼容用户误粘贴完整 JSON 如 { "cookie": "..." }
  if (str.startsWith('{') && str.endsWith('}')) {
    try {
      const parsed = JSON.parse(str);
      if (parsed.cookie) return String(parsed.cookie).replace(/[\r\n]/g, ' ').trim();
      if (parsed.SESSDATA) {
        return Object.entries(parsed).map(([k, v]) => `${k}=${v}`).join('; ');
      }
    } catch (e) {
      // 尝试正则提取
      const match = str.match(/"cookie"\s*:\s*"([^"]+)"/);
      if (match) return match[1].replace(/[\r\n]/g, ' ').trim();
    }
  }
  return str;
}

let cachedWbiKeys = null;
let cachedWbiTime = 0;
let cachedBuvidCookie = '';
let cachedBuvidTime = 0;

async function getBuvidCookie() {
  const now = Date.now();
  if (cachedBuvidCookie && (now - cachedBuvidTime < 6 * 60 * 60 * 1000)) {
    return cachedBuvidCookie;
  }
  try {
    const res = await axios.get('https://www.bilibili.com', {
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36'
      },
      timeout: 8000
    });
    const setCookie = res.headers['set-cookie'] || [];
    const buvidPart = setCookie.map(c => c.split(';')[0]).join('; ');
    if (buvidPart.includes('buvid3')) {
      cachedBuvidCookie = buvidPart;
      cachedBuvidTime = now;
      return cachedBuvidCookie;
    }
  } catch (e) {
    // fallback
  }
  return cachedBuvidCookie || 'buvid3=auto; b_nut=1700000000;';
}

function getMixinKey(origKey) {
  let s = '';
  for (let i = 0; i < 32; i++) {
    s += origKey[MIXIN_KEY_ENC_TAB[i]];
  }
  return s;
}

async function getWbiKeys(cookie = '') {
  const now = Date.now();
  // 缓存 12 小时更新一次
  if (cachedWbiKeys && (now - cachedWbiTime < 12 * 60 * 60 * 1000)) {
    return cachedWbiKeys;
  }

  const effectiveCookie = cookie || await getBuvidCookie();

  try {
    const res = await axios.get('https://api.bilibili.com/x/web-interface/nav', {
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36',
        'Referer': 'https://www.bilibili.com/',
        'Cookie': effectiveCookie
      },
      timeout: 8000
    });

    const wbiImg = res.data?.data?.wbi_img;
    if (wbiImg && wbiImg.img_url && wbiImg.sub_url) {
      const imgKey = wbiImg.img_url.slice(wbiImg.img_url.lastIndexOf('/') + 1, wbiImg.img_url.lastIndexOf('.'));
      const subKey = wbiImg.sub_url.slice(wbiImg.sub_url.lastIndexOf('/') + 1, wbiImg.sub_url.lastIndexOf('.'));
      cachedWbiKeys = { imgKey, subKey };
      cachedWbiTime = now;
      return cachedWbiKeys;
    }
  } catch (err) {
    console.warn(`[WBI] 获取 WBI Keys 失败(${err.message})，使用静态后备`);
  }

  // 默认 fallback
  return {
    imgKey: '7cd084481368485c8e628dec040e0153',
    subKey: '4932c493102449f881139b1a104e866f'
  };
}

async function signWbiQuery(params, cookie = '') {
  const { imgKey, subKey } = await getWbiKeys(cookie);
  const mixinKey = getMixinKey(imgKey + subKey);

  const currParams = {
    ...params,
    wts: Math.floor(Date.now() / 1000)
  };

  // 按照 key 的 ASCII 码升序排序
  const keys = Object.keys(currParams).sort();
  let queryParts = [];
  for (const k of keys) {
    let val = currParams[k];
    if (val !== undefined && val !== null) {
      // 过滤特殊字符
      const valStr = String(val).replace(/[!'()*]/g, '');
      queryParts.push(`${encodeURIComponent(k)}=${encodeURIComponent(valStr)}`);
    }
  }

  const queryString = queryParts.join('&');
  const wbiSign = crypto.createHash('md5').update(queryString + mixinKey).digest('hex');
  return `${queryString}&w_rid=${wbiSign}`;
}

// 确保数据目录存在
if (!fs.existsSync(DATA_DIR)) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
}

// 默认配置
const defaultConfig = {
  ai: {
    baseUrl: 'https://api.openai.com/v1',
    apiKey: '',
    model: 'gpt-4o-mini',
    prompt: '你是一个专业的视频内容总结助手。请用清晰的中文结构化总结以下内容，包括：核心要点、主要内容概述、适合人群。'
  },
  feishu: {
    webhookUrl: ''
  },
  bilibili: {
    enabled: true,
    cookie: '',     // 可选：填入 SESSDATA 或完整 Cookie 规避风控
    upList: [
      { name: "示例UP主", uid: "12345678" }
    ]
  },
  youtube: {
    enabled: true,
    channels: [
      { name: "示例频道", channelId: "@examplehandle" }
    ]
  },
  cron: '*/15 * * * *' // 每15分钟
};

// 安全读取并解析 JSON，若原文件损坏则自动尝试从 .bak 备份恢复
function readJsonWithBackup(filePath, defaultFallback) {
  const backupPath = `${filePath}.bak`;
  if (fs.existsSync(filePath)) {
    try {
      const data = fs.readFileSync(filePath, 'utf8');
      return JSON.parse(data);
    } catch (err) {
      console.warn(`[readJsonWithBackup] 主文件解析失败 (${filePath}): ${err.message}，尝试从备份恢复...`);
      if (fs.existsSync(backupPath)) {
        try {
          const bakData = fs.readFileSync(backupPath, 'utf8');
          const parsedBak = JSON.parse(bakData);
          // 成功从备份恢复，写回主文件
          safeWriteJsonSync(filePath, parsedBak);
          console.log(`[readJsonWithBackup] 成功从备份文件恢复 (${backupPath})`);
          return parsedBak;
        } catch (bakErr) {
          console.error(`[readJsonWithBackup] 备份文件恢复亦失败 (${backupPath}): ${bakErr.message}`);
        }
      }
    }
  } else if (fs.existsSync(backupPath)) {
    try {
      const bakData = fs.readFileSync(backupPath, 'utf8');
      const parsedBak = JSON.parse(bakData);
      safeWriteJsonSync(filePath, parsedBak);
      console.log(`[readJsonWithBackup] 主文件缺失，从备份文件成功恢复 (${backupPath})`);
      return parsedBak;
    } catch (bakErr) {
      console.error(`[readJsonWithBackup] 备份文件读取失败: ${bakErr.message}`);
    }
  }
  return defaultFallback;
}

function loadConfig() {
  try {
    const rawParsed = readJsonWithBackup(CONFIG_FILE, null);
    if (rawParsed && typeof rawParsed === 'object') {
      return { ...defaultConfig, ...rawParsed };
    }
  } catch (e) {
    console.error('加载配置文件失败:', e);
  }
  saveConfig(defaultConfig);
  return defaultConfig;
}

// 安全原子写文件与自动备份机制，避免进程中断或并发写导致文件截断损坏
function safeWriteJsonSync(filePath, data) {
  const tempPath = `${filePath}.tmp.${Date.now()}.${Math.random().toString(36).slice(2, 8)}`;
  const backupPath = `${filePath}.bak`;
  const content = typeof data === 'string' ? data : JSON.stringify(data, null, 2);
  
  // 若目标主文件存在且有效，先更新或创建备份文件
  if (fs.existsSync(filePath)) {
    try {
      fs.copyFileSync(filePath, backupPath);
    } catch (e) {
      // 备份非致命，不中断主写入流程
    }
  }

  fs.writeFileSync(tempPath, content, 'utf8');
  fs.renameSync(tempPath, filePath);
}

// 基于内存队列的按文件路径串行化并发原子更新器，杜绝 Read-Modify-Write 并发写覆盖丢失
const fileLockQueues = new Map();

async function mutateJsonAsync(filePath, mutatorFn, defaultInitial = {}) {
  let queuePromise = fileLockQueues.get(filePath) || Promise.resolve();

  const nextPromise = (async () => {
    try {
      await queuePromise;
    } catch (e) {
      // 保证前序失败不阻塞后续操作
    }

    let currentData = readJsonWithBackup(filePath, defaultInitial);
    if (!currentData || typeof currentData !== 'object') {
      currentData = defaultInitial;
    }

    const modifiedData = await mutatorFn(currentData);
    if (modifiedData !== undefined) {
      safeWriteJsonSync(filePath, modifiedData);
      return modifiedData;
    }
    return currentData;
  })();

  fileLockQueues.set(filePath, nextPromise);
  return nextPromise;
}

function saveConfig(config) {
  try {
    safeWriteJsonSync(CONFIG_FILE, config);
  } catch (e) {
    console.error('保存配置文件失败:', e);
  }
}

function loadState() {
  try {
    const parsed = readJsonWithBackup(STATE_FILE, null);
    if (parsed && typeof parsed === 'object') {
      parsed.processedBvids = Array.isArray(parsed.processedBvids) ? parsed.processedBvids : [];
      parsed.processedIds = Array.isArray(parsed.processedIds) ? parsed.processedIds : [];
      parsed.failedPushes = Array.isArray(parsed.failedPushes) ? parsed.failedPushes : [];
      parsed.outbox = Array.isArray(parsed.outbox) ? parsed.outbox : [];
      parsed.bilibiliCursors = (parsed.bilibiliCursors && typeof parsed.bilibiliCursors === 'object') ? parsed.bilibiliCursors : {};
      parsed.youtubeCursors = (parsed.youtubeCursors && typeof parsed.youtubeCursors === 'object') ? parsed.youtubeCursors : {};
      return parsed;
    }
  } catch (e) {
    console.error('加载状态文件失败，执行容错恢复:', e.message);
  }
  return {
    processedBvids: [],
    processedIds: [],
    failedPushes: [],
    outbox: [],
    bilibiliCursors: {},
    youtubeCursors: {}
  };
}

function saveState(state) {
  try {
    safeWriteJsonSync(STATE_FILE, state);
  } catch (e) {
    console.error('保存状态文件失败:', e);
  }
}
function loadHistory() {
  try {
    const list = readJsonWithBackup(HISTORY_FILE, []);
    return Array.isArray(list) ? list : [];
  } catch (e) {
    console.error('加载历史推送失败:', e);
  }
  return [];
}

async function appendHistory(item) {
  try {
    const entry = { ...item, time: new Date().toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai' }) };
    // 走串行化的原子更新队列，避免与其它写入交错导致历史条目丢失
    await mutateJsonAsync(HISTORY_FILE, (list) => {
      const arr = Array.isArray(list) ? list : [];
      arr.unshift(entry);
      if (arr.length > 100) arr.length = 100;
      return arr;
    }, []);
  } catch (e) {
    console.error('保存历史推送失败:', e);
  }
}


// 清理与格式化文本中的 Markdown 标题标记（如 ###, ####），转换为飞书兼容的加粗样式或去除井号
function formatMarkdownForFeishu(text) {
  if (!text || typeof text !== 'string') return '';
  return text
    // 将开头的 1~6 个 # 后跟内容替换为加粗形式
    .replace(/(^|\n)#{1,6}\s*(.+)/g, (match, prefix, content) => {
      const trimmed = content.trim();
      if (trimmed.startsWith('**') && trimmed.endsWith('**')) {
        return `${prefix}${trimmed}`;
      }
      return `${prefix}**${trimmed}**`;
    })
    // 规整过多的连续换行
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

// 发送高级美观的飞书交互卡片（带分栏、分割线、精美排版与原生跳转按钮）
async function sendFeishuCard(webhookUrl, options) {
  if (!webhookUrl) return;

  // 兼容老调用：sendFeishuCard(webhookUrl, title, markdownContent)
  let title = '';
  let markdownContent = '';
  let meta = {};

  if (typeof options === 'string') {
    title = options;
    markdownContent = arguments[2] || '';
  } else if (options && typeof options === 'object') {
    title = options.title || '视频更新提醒';
    markdownContent = options.summary || '';
    meta = options;
  }

  const formattedContent = formatMarkdownForFeishu(markdownContent);
  const platform = meta.platform || (title.includes('YouTube') ? 'YouTube' : 'Bilibili');
  const headerColor = platform === 'YouTube' ? 'red' : 'wathet';
  const authorName = meta.author || '';
  const sourceTag = meta.source || '📝 视频字幕';
  const videoLink = meta.link || '';
  const videoTitle = meta.videoTitle || title;

  // 飞书消息卡片大小硬上限保护（避免超长文本触发 400 失败）
  const MAX_FEISHU_MD_LEN = 16000;
  let safeFormattedContent = formattedContent;
  if (safeFormattedContent.length > MAX_FEISHU_MD_LEN) {
    safeFormattedContent = safeFormattedContent.slice(0, MAX_FEISHU_MD_LEN) + '\n\n*(注：内容过长，飞书卡片已智能截断，建议点击下方按钮查阅原片)*';
  }

  // 构造元素列表
  const elements = [
    // 1. 元信息区域：作者与来源标签
    {
      tag: "markdown",
      content: `👤 **发布作者**：${authorName || '未知'}\n🏷️ **解析内容源**：${sourceTag}`
    },
    // 2. 视觉分割线
    {
      tag: "hr"
    },
    // 3. AI 核心总结主体
    {
      tag: "markdown",
      content: `📋 **AI 智能深度总结**\n\n${safeFormattedContent}`
    }
  ];

  // 4. 底部行动按钮（原生按钮样式，更高级直观）
  if (videoLink) {
    elements.push(
      {
        tag: "hr"
      },
      {
        tag: "action",
        actions: [
          {
            tag: "button",
            text: {
              tag: "plain_text",
              content: platform === 'YouTube' ? "▶️ 打开 YouTube 观看原视频" : "📺 打开 Bilibili 观看原视频"
            },
            type: "primary",
            url: videoLink
          }
        ]
      }
    );
  }

  // 5. 底部浅灰色提示备注
  elements.push({
    tag: "note",
    elements: [
      {
        tag: "plain_text",
        content: `🤖 由 AI 视频智能巡检助手自动生成 · ${new Date().toLocaleTimeString('zh-CN', { hour12: false })}`
      }
    ]
  });

  const cardPayload = {
    msg_type: "interactive",
    card: {
      config: {
        wide_screen_mode: true
      },
      header: {
        title: {
          tag: "plain_text",
          content: `${platform === 'YouTube' ? '▶️ YouTube 更新' : '📺 Bilibili 更新'}：${videoTitle}`
        },
        template: headerColor
      },
      elements: elements
    }
  };

  const sendRes = await requestWithRetry(async () => {
    return await axios.post(webhookUrl, cardPayload, {
      timeout: 10000,
      headers: {
        'Content-Type': 'application/json'
      }
    });
  }, {
    maxTries: 3,
    waitBetweenTries: 2500,
    continueOnFail: false, // 失败时向外抛出错误，以便调用方精准决策 Outbox 状态
    label: `飞书精美卡片推送[${videoTitle}]`
  });
  return sendRes;
}


// Google Gemini 原生多模态解析支持（直接以 fileUri 形式将 YouTube 链接送入 Gemini 理解）
async function transcribeYoutubeWithGeminiNative(aiConfig, youtubeVideoUrl) {
  if (!aiConfig.apiKey) return null;
  const isGemini = (aiConfig.baseUrl && aiConfig.baseUrl.includes('googleapis.com')) ||
                   (aiConfig.model && aiConfig.model.toLowerCase().includes('gemini'));
  if (!isGemini) return null;

  const promptText = "你是一位专业的高精度音视频速记与字幕转写专家。请完整倾听并观看该视频，将其中的原声语音逐句如实转写为逐字稿或带有精确时间戳的标准字幕格式，只输出转写文本，不添加任何多余分析。";

  try {
    // 构造 Google Gemini 原生 generateContent 请求
    const geminiUrl = `${aiConfig.baseUrl.replace(/\/+$/, '')}/models/${aiConfig.model}:generateContent?key=${aiConfig.apiKey}`;
    const payload = {
      contents: [{
        parts: [
          {
            fileData: {
              mimeType: "video/mp4",
              fileUri: youtubeVideoUrl
            }
          },
          {
            text: promptText
          }
        ]
      }]
    };

    const res = await requestWithRetry(async () => {
      return await axios.post(geminiUrl, payload, {
        headers: { 'Content-Type': 'application/json' },
        timeout: 120000
      });
    }, {
      maxTries: 2,
      waitBetweenTries: 3000,
      continueOnFail: true,
      label: `Gemini原生YouTube多模态转写[${aiConfig.model}]`
    });

    const candidate = res?.data?.candidates?.[0]?.content?.parts?.[0]?.text;
    if (candidate && candidate.trim().length > 20) {
      return candidate.trim();
    }
  } catch (err) {
    console.warn(`[Gemini原生多模态] 转写未命中或失败(${err.message})，继续平滑降级至本地流式提取`);
  }
  return null;
}

// AI 语音转文字（独立运行，专注于将音频逐字转写为字幕文本）
async function transcribeAudioWithAI(aiConfig, audioBase64) {
  if (!aiConfig.apiKey) throw new Error("未配置 AI API Key，无法进行语音转文字。");
  if (!audioBase64) return null;

  const asrPrompt = "你是一个高精度的语音识别与转写专家。请仔细倾听这段音频，将其中的中文/英文原声语音全部如实转写为清晰、连贯的纯文本逐字稿。严格要求：只输出转写的文字内容，不要添加任何开场白、总结、评论或解释。";

  // 兼容标准 OpenAI input_audio 格式与多模态 image_url 混合格式，提升私有与公有大模型兼容性
  let userContent;
  if (aiConfig.model && (aiConfig.model.includes('audio') || aiConfig.model.includes('omni') || aiConfig.model.includes('gpt-4o'))) {
    userContent = [
      { type: "text", text: asrPrompt },
      {
        type: "input_audio",
        input_audio: {
          data: audioBase64,
          format: "mp4"
        }
      }
    ];
  } else {
    // 兼容通过通用多模态 data-url 传递音频的大模型服务
    userContent = [
      { type: "text", text: asrPrompt },
      {
        type: "image_url",
        image_url: {
          url: `data:audio/mp4;base64,${audioBase64}`
        }
      }
    ];
  }

  return await requestWithRetry(async () => {
    const res = await axios.post(`${aiConfig.baseUrl}/chat/completions`, {
      model: aiConfig.model,
      messages: [
        { role: "user", content: userContent }
      ],
      temperature: 0.1
    }, {
      headers: {
        'Authorization': `Bearer ${aiConfig.apiKey}`,
        'Content-Type': 'application/json'
      },
      timeout: 120000
    });
    const text = res.data?.choices?.[0]?.message?.content;
    if (!text || text.trim().length === 0) {
      throw new Error("语音识别转写返回内容为空");
    }
    return text.trim();
  }, {
    maxTries: 3,
    waitBetweenTries: 3000,
    continueOnFail: true,
    label: `AI音频转文字[${aiConfig.model}]`
  });
}

// AI 视频总结（基于提取到的字幕/转写/简介文本，融合领域自适应研判与双轨制深度提炼）
async function summarizeWithAI(aiConfig, metadataText, transcriptText) {
  // 返回固定的失败标记，让调用方按"失败"处理（不落库、不推送、计入重试次数）
  if (!aiConfig.apiKey) return "AI 总结生成失败（未配置 AI API Key）。";
  if (!transcriptText || transcriptText.trim().length < 20) {
    throw new Error("无有效视频材料，拒绝空想总结。");
  }

  // 超长文本智能分段与分层总结（分段 Map-Reduce 提炼，杜绝简单折叠丢弃核心论据）
  let safeContent = transcriptText;
  if (transcriptText.length > 30000) {
    console.log(`[AI总结] 文本长度达到 ${transcriptText.length} 字符，启用分段分层提炼 (Map-Reduce)...`);
    try {
      const CHUNK_SIZE = 12000;
      const OVERLAP = 1000;
      const chunks = [];
      for (let i = 0; i < transcriptText.length; i += (CHUNK_SIZE - OVERLAP)) {
        chunks.push(transcriptText.slice(i, i + CHUNK_SIZE));
        if (i + CHUNK_SIZE >= transcriptText.length) break;
      }

      console.log(`[AI总结] 拆分为 ${chunks.length} 个分段进行要点提取...`);
      const chunkSummaries = [];
      for (let idx = 0; idx < chunks.length; idx++) {
        const cText = chunks[idx];
        const partRes = await requestWithRetry(async () => {
          const res = await axios.post(`${aiConfig.baseUrl}/chat/completions`, {
            model: aiConfig.model,
            messages: [
              { role: "system", content: "你是一位严谨的内容速记与论据提炼专家。请提炼输入文本的核心论点、关键数据、重要案例及时间线，剔除口癖冗余，保持100%客观真实，不得臆造事实。" },
              { role: "user", content: `【第 ${idx + 1}/${chunks.length} 分段文本内容】:\n${cText}\n\n请直接输出提炼要点：` }
            ],
            temperature: 0.2
          }, {
            headers: {
              'Authorization': `Bearer ${aiConfig.apiKey}`,
              'Content-Type': 'application/json'
            },
            timeout: 60000
          });
          return res.data?.choices?.[0]?.message?.content || '';
        }, {
          maxTries: 2,
          waitBetweenTries: 2000,
          continueOnFail: true,
          label: `长文本分段提炼[${idx + 1}/${chunks.length}]`
        });
        if (partRes) {
          chunkSummaries.push(`--- 第 ${idx + 1} 部分要点 ---\n${partRes}`);
        }
      }

      if (chunkSummaries.length > 0) {
        safeContent = `【全文各分段深度要点提炼集合】:\n` + chunkSummaries.join('\n\n') + `\n\n【全文首尾采样校验】:\n开头:\n${transcriptText.slice(0, 3000)}\n\n结尾:\n${transcriptText.slice(-3000)}`;
      } else {
        // 降级使用首尾采样
        safeContent = transcriptText.slice(0, 20000) + "\n\n...[由于分段提炼失败，启用安全降级首尾折叠]...\n\n" + transcriptText.slice(-10000);
      }
    } catch (chunkErr) {
      console.warn(`[AI总结] 分段提炼异常，降级为首尾保留: ${chunkErr.message}`);
      safeContent = transcriptText.slice(0, 20000) + "\n\n...[降级首尾折叠]...\n\n" + transcriptText.slice(-10000);
    }
  }

  const defaultPrompt = `你是一位顶级内容分析与战略研判专家。请根据提供的视频标题、博主/频道、链接及原片内容，生成一份高信息密度、逻辑严密、细节详尽的中文深度研判报告。

【核心规范】：
1. 忠于原文：覆盖核心论点、具体数据、参数与案例，严禁空泛套话。专有名词及数据保持原文精度。
2. 双轨制输出：
   - 第一部分【🎬 核心要旨与深度事实拆解】：严格100%基于原片材料，事实论点与数据严格一致。
   - 第二部分【🧠 💡 AI 独立分析】：以独立研究员身份进行逻辑推导、盲区挖掘与反事实审查。
3. 动态适应：
   - 若内容偏数码硬件/科技，突出实测参数、能耗比及架构细节；
   - 若偏财经/商业，突出行情指标、买卖逻辑与风险预警；
   - 若偏时事资讯，突出时间线、核心当事方与求证状态。
4. 若输入材料带有“【提示：本片未获取到原声或字幕】”，请务必在研判报告头部明确标注：本次总结基于官方简介降级生成，信息完整度受限。`;

  const systemPrompt = (aiConfig.prompt && aiConfig.prompt.trim()) ? aiConfig.prompt.trim() : defaultPrompt;

  const userContent = `${metadataText}\n\n【视频逐字材料/转写内容】:\n${safeContent}\n\n请严格基于上述真实视频材料，按要求给出客观、详尽、准确的结构化深度总结：`;

  const result = await requestWithRetry(async () => {
    const res = await axios.post(`${aiConfig.baseUrl}/chat/completions`, {
      model: aiConfig.model,
      messages: [
        { role: "system", content: systemPrompt },
        { role: "user", content: userContent }
      ],
      temperature: 0.3
    }, {
      headers: {
        'Authorization': `Bearer ${aiConfig.apiKey}`,
        'Content-Type': 'application/json'
      },
      timeout: 60000
    });
    return res.data?.choices?.[0]?.message?.content;
  }, {
    maxTries: 3,
    waitBetweenTries: 3000,
    continueOnFail: true,
    label: `AI视频总结[${aiConfig.model}]`
  });

  return result || "AI 总结生成失败（已重试3次）。";
}


const dns = require('dns').promises;

// 判断 IP 字符串是否属于回环、私有网段或非法内网地址
function isPrivateOrLoopbackIp(ip) {
  if (!ip || typeof ip !== 'string') return true;
  const trimmed = ip.trim().toLowerCase();

  // IPv6 回环或未指定地址
  if (trimmed === '::1' || trimmed === '::' || trimmed.startsWith('fe80:') || trimmed.startsWith('fc00:') || trimmed.startsWith('fd00:')) {
    return true;
  }

  // IPv4 映射的 IPv6 (::ffff:127.0.0.1)
  const ipv4Match = trimmed.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
  const v4 = ipv4Match ? ipv4Match[1] : trimmed;

  // 127.0.0.0/8 (Loopback)
  if (v4.startsWith('127.')) return true;
  // 0.0.0.0/8
  if (v4.startsWith('0.')) return true;
  // 10.0.0.0/8 (Private)
  if (v4.startsWith('10.')) return true;
  // 172.16.0.0/12 (Private)
  if (/^172\.(1[6-9]|2[0-9]|3[01])\./.test(v4)) return true;
  // 192.168.0.0/16 (Private)
  if (v4.startsWith('192.168.')) return true;
  // 169.254.0.0/16 (Link-local)
  if (v4.startsWith('169.254.')) return true;
  // 100.64.0.0/10 (Carrier-grade NAT)
  if (/^100\.(6[4-9]|[7-9][0-9]|1[01][0-9]|12[0-7])\./.test(v4)) return true;

  return false;
}

// 同步快速语法与域名白名单校验
const SAFE_DOMAINS = ['bilibili.com', 'b23.tv', 'hdslb.com'];
const YOUTUBE_DOMAINS = ['youtube.com', 'youtu.be', 'youtube-nocookie.com'];

function isSafeExternalUrl(urlStr, allowedDomains = SAFE_DOMAINS) {
  try {
    const parsed = new URL(urlStr);
    if (!['http:', 'https:'].includes(parsed.protocol)) return false;
    const hostname = parsed.hostname.toLowerCase();
    if (['localhost', '127.0.0.1', '0.0.0.0', '::1', '[::1]'].includes(hostname)) return false;
    if (isPrivateOrLoopbackIp(hostname)) return false;

    return allowedDomains.some(d => hostname === d || hostname.endsWith('.' + d));
  } catch (e) {
    return false;
  }
}

// 深度异步 SSRF 校验：包含真实 DNS 解析，防御 DNS Rebinding / 内网域名绑定
async function isSafeExternalUrlDeep(urlStr, allowedDomains = SAFE_DOMAINS) {
  if (!isSafeExternalUrl(urlStr, allowedDomains)) return false;
  try {
    const parsed = new URL(urlStr);
    const hostname = parsed.hostname.toLowerCase();
    
    // 如果直接是合法的公共 IP，无需再次 DNS 解析
    if (/^\d+\.\d+\.\d+\.\d+$/.test(hostname)) {
      return !isPrivateOrLoopbackIp(hostname);
    }

    // 执行真实 DNS 解析，获取所有绑定的 A 和 AAAA 记录
    const addresses = await dns.lookup(hostname, { all: true });
    if (!addresses || addresses.length === 0) return false;

    for (const record of addresses) {
      if (isPrivateOrLoopbackIp(record.address)) {
        console.warn(`[SSRF防御] 域名 ${hostname} 解析至私网/回环 IP ${record.address}，拦截访问`);
        return false;
      }
    }
    return true;
  } catch (err) {
    console.warn(`[SSRF防御] DNS解析失败 (${err.message})`);
    return false;
  }
}

// 自动识别解析 B站 UP 主信息（支持：纯UID、空间链接、视频链接/BV号、短链）
async function resolveBilibiliUp(rawInput, cookie = '') {
  const input = (rawInput || '').trim();
  if (!input) throw new Error('输入内容不能为空');

  let uid = null;
  let bvid = null;
  let shortLinkError = '';

  if (/^\d{3,15}$/.test(input)) {
    uid = input;
  } else if (/space\.bilibili\.com\/(\d+)/.test(input)) {
    uid = input.match(/space\.bilibili\.com\/(\d+)/)[1];
  } else if (/(BV[a-zA-Z0-9]{10})/i.test(input)) {
    bvid = input.match(/(BV[a-zA-Z0-9]{10})/i)[1];
  } else if (/b23\.tv\/[a-zA-Z0-9]+/.test(input)) {
    try {
      const shortUrl = input.startsWith('http') ? input : `https://${input}`;
      const isInitialSafe = await isSafeExternalUrlDeep(shortUrl);
      if (!isInitialSafe) {
        throw new Error('检测到不安全的目标地址或内网解析，已拒绝请求');
      }

      // 防御 SSRF 重定向攻击：限制最大重定向 3 次，限制包体上限 1MB，禁用非标准适配器与代理
      const resp = await axios.get(shortUrl, {
        maxRedirects: 3,
        timeout: 8000,
        maxContentLength: 1024 * 1024,
        maxBodyLength: 1024 * 1024,
        proxy: false, // 禁用环境变量外部代理污染
        beforeRedirect: (options, responseDetails) => {
          const nextUrl = responseDetails.headers?.location || '';
          if (nextUrl) {
            const absoluteNext = nextUrl.startsWith('http') ? nextUrl : new URL(nextUrl, shortUrl).href;
            if (!isSafeExternalUrl(absoluteNext)) {
              throw new Error(`检测到非法重定向目标 [${nextUrl}]，SSRF 静态防御拦截`);
            }
          }
        }
      });
      const finalUrl = resp.request?.res?.responseUrl || '';
      const isFinalSafe = await isSafeExternalUrlDeep(finalUrl || shortUrl);
      if (!isFinalSafe) {
        throw new Error('最终重定向地址解析为非安全目标，已拒绝解析');
      }
      const spaceMatch = finalUrl.match(/space\.bilibili\.com\/(\d+)/);
      const bvMatch = finalUrl.match(/(BV[a-zA-Z0-9]{10})/i);
      if (spaceMatch) uid = spaceMatch[1];
      else if (bvMatch) bvid = bvMatch[1];
    } catch (e) {
      // 记录原因，供最终错误提示使用，避免失败信息被完全吞掉
      shortLinkError = e.message;
    }
  }

  if (bvid) {
    const viewRes = await axios.get(`https://api.bilibili.com/x/web-interface/view?bvid=${bvid}`, {
      headers: { 'User-Agent': 'Mozilla/5.0' },
      timeout: 8000
    });
    const owner = viewRes.data?.data?.owner;
    if (owner && owner.mid) {
      return {
        success: true,
        uid: String(owner.mid),
        name: owner.name,
        avatar: owner.face || ''
      };
    }
  }

  if (uid) {
    const cardRes = await axios.get(`https://api.bilibili.com/x/web-interface/card?mid=${uid}`, {
      headers: {
        'User-Agent': 'Mozilla/5.0',
        'Cookie': cookie || ''
      },
      timeout: 8000
    });
    const card = cardRes.data?.data?.card;
    if (card && card.name) {
      return {
        success: true,
        uid: String(uid),
        name: card.name,
        avatar: card.face || ''
      };
    }
  }

  throw new Error(shortLinkError
    ? `未能识别出有效的 B站 UP 主（短链解析失败：${shortLinkError}），请检查链接或 UID`
    : '未能识别出有效的 B站 UP 主，请检查链接或 UID');
}

// 自动识别解析 YouTube 频道信息（支持：@句柄、频道链接、UC频道ID、视频链接）
async function resolveYoutubeChannel(rawInput) {
  const input = (rawInput || '').trim();
  if (!input) throw new Error('输入内容不能为空');

  // 以 http(s) 开头的输入必须指向 YouTube 官方域名，否则该接口会沦为任意地址的 SSRF 跳板
  if (/^https?:\/\//i.test(input)) {
    const safe = isSafeExternalUrl(input, YOUTUBE_DOMAINS) && await isSafeExternalUrlDeep(input, YOUTUBE_DOMAINS);
    if (!safe) throw new Error('仅支持 YouTube 链接（youtube.com / youtu.be / youtu.be 短链），已拒绝该地址');
  }

  if (input.includes('watch?v=') || input.includes('youtu.be/')) {
    try {
      const fullUrl = input.startsWith('http') ? input : `https://${input}`;
      const oembedRes = await axios.get(`https://www.youtube.com/oembed?url=${encodeURIComponent(fullUrl)}&format=json`, {
        timeout: 8000
      });
      const authorName = oembedRes.data?.author_name;
      const authorUrl = oembedRes.data?.author_url || '';
      if (authorName) {
        let channelId = '';
        const handleMatch = authorUrl.match(/youtube\.com\/(@[^\/]+)/);
        const ucMatch = authorUrl.match(/youtube\.com\/channel\/(UC[a-zA-Z0-9_-]{20,})/);
        if (handleMatch) channelId = handleMatch[1];
        else if (ucMatch) channelId = ucMatch[1];
        else channelId = authorUrl;

        return {
          success: true,
          name: authorName,
          channelId: channelId || authorName
        };
      }
    } catch (e) {
      // fallback
    }
  }

  let channelUrl = input;
  if (/^UC[a-zA-Z0-9_-]{20,}$/.test(input)) {
    channelUrl = `https://www.youtube.com/channel/${input}`;
  } else if (input.startsWith('@')) {
    channelUrl = `https://www.youtube.com/${input}`;
  } else if (!input.startsWith('http')) {
    channelUrl = `https://www.youtube.com/@${input}`;
  }

  try {
    const pageRes = await axios.get(channelUrl, {
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36',
        'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8'
      },
      timeout: 10000
    });
    const html = pageRes.data;

    const titleMatch = html.match(/<meta property="og:title" content="([^"]+)">/);
    const ucMatch = html.match(/"externalId":"(UC[a-zA-Z0-9_-]{20,})"/);
    const handleMatch = html.match(/"canonicalBaseUrl":"\/(@[^\"]+)"/);

    const name = titleMatch ? titleMatch[1] : '';
    let channelId = '';
    if (handleMatch) channelId = handleMatch[1];
    else if (ucMatch) channelId = ucMatch[1];
    else if (input.startsWith('@')) channelId = input;
    else if (/^UC[a-zA-Z0-9_-]{20,}$/.test(input)) channelId = input;

    if (name || channelId) {
      return {
        success: true,
        name: name || channelId,
        channelId: channelId || input
      };
    }
  } catch (err) {
    if (input.startsWith('@') || /^UC[a-zA-Z0-9_-]{20,}$/.test(input)) {
      return {
        success: true,
        name: input,
        channelId: input
      };
    }
    throw new Error(`识别 YouTube 频道失败: ${err.message}`);
  }

  throw new Error('未能识别出有效的 YouTube 频道，请检查链接或 @句柄');
}

module.exports = {
  loadConfig,
  saveConfig,
  loadState,
  saveState,
  loadHistory,
  appendHistory,
  sendFeishuCard,
  formatMarkdownForFeishu,
  transcribeAudioWithAI,
  transcribeYoutubeWithGeminiNative,
  summarizeWithAI,
  requestWithRetry,
  noteRequestFailure,
  takeRequestFailure,
  classifyPlatformFailure,
  isAttemptRecordStale,
  cleanCookieString,
  resolveSecretValue,
  mergeConfig,
  validateCronExpression,
  parseVideoUrl,
  pickCandidates,
  getMixinKey,
  signWbiQuery,
  getBuvidCookie,
  resolveBilibiliUp,
  resolveYoutubeChannel,
  isSafeExternalUrl,
  isSafeExternalUrlDeep,
  isPrivateOrLoopbackIp,
  SAFE_DOMAINS,
  YOUTUBE_DOMAINS,
  mutateJsonAsync,
  STATE_FILE,
  CONFIG_FILE,
  HISTORY_FILE
};
