const fs = require('fs');
const axios = require('axios');
const xml2js = require('xml2js');

// 全局巡检互斥锁状态
let isChecking = false;

function isInspectionRunning() {
  return isChecking;
}

// 统一封装带互斥保护的巡检入口
async function runAllChecks(triggerSource = '定时任务') {
  if (isChecking) {
    console.warn(`[互斥保护] 巡检任务正在执行中，已自动跳过本次触发 (来源: ${triggerSource})`);
    return { success: false, running: true, message: '巡检任务正在执行中，已自动跳过本次触发' };
  }

  isChecking = true;
  console.log(`[巡检启动] 开始执行全量巡检 (来源: ${triggerSource})...`);
  const startTime = Date.now();

  try {
    const runtimeConfig = loadConfig();
    const biliOn = runtimeConfig.bilibili?.enabled !== false;
    const ytOn = runtimeConfig.youtube?.enabled !== false;
    const feishuOn = runtimeConfig.feishu?.enabled !== false;
    console.log(`[巡检配置] B站抓取: ${biliOn ? '开启' : '关闭'} | YouTube抓取: ${ytOn ? '开启' : '关闭'} | 飞书推送: ${feishuOn ? '开启' : '关闭'}`);

    // 没有 AI Key 时直接跳过：否则会把每个视频都记成一次失败，白白消耗重试次数
    if (!runtimeConfig.ai?.apiKey) {
      console.error('[巡检跳过] 未配置 AI API Key，本轮不抓取视频，请先在设置页填写后再试。');
      return { success: false, running: false, message: '未配置 AI API Key' };
    }

    // 巡检阶段：首先尝试恢复重试上一轮遗留的飞书推送失败队列
    await retryFailedPushes();
    await checkBilibili();
    await checkYoutube();
    const duration = ((Date.now() - startTime) / 1000).toFixed(1);
    console.log(`[巡检完成] 全量巡检圆满完成，耗时 ${duration}s (来源: ${triggerSource})`);
    return { success: true, running: false, duration };
  } catch (err) {
    console.error(`[巡检异常] 巡检流程出现未捕获异常: ${err.message}`, err);
    return { success: false, running: false, error: err.message };
  } finally {
    isChecking = false;
  }
}

// 引入基础工具与安全并发方法
const {
  loadConfig,
  loadState,
  saveState,
  appendHistory,
  sendFeishuCard,
  transcribeAudioWithAI,
  transcribeYoutubeWithGeminiNative,
  summarizeWithAI,
  requestWithRetry,
  noteRequestFailure,
  takeRequestFailure,
  classifyPlatformFailure,
  isAttemptRecordStale,
  cleanCookieString,
  signWbiQuery,
  pickCandidates,
  parseVideoUrl,
  isSafeExternalUrl,
  isSafeExternalUrlDeep,
  mutateJsonAsync,
  STATE_FILE
} = require('./utils');

// 每个 UP 主/频道每轮最多处理条数：多出来的留到下一轮继续处理（不再被游标永久跳过）
const MAX_PER_SOURCE_PER_RUN = Math.max(1, Number(process.env.MAX_ITEMS_PER_SOURCE_PER_RUN) || 2);
// 同一视频在时间窗口内的失败上限：达到后标记放弃，避免每 30 分钟无限重试
const MAX_CONTENT_ATTEMPTS = Math.max(1, Number(process.env.MAX_CONTENT_ATTEMPTS) || 3);
// 失败计数的时间窗口：窗口外的旧失败清零重算，避免跨天的偶发失败叠加成永久放弃
const ATTEMPT_WINDOW_MS = Math.max(1, Number(process.env.ATTEMPT_WINDOW_HOURS) || 24) * 60 * 60 * 1000;

// ==================== 失败尝试计数（防止永久重试） ====================
function buildAttemptContext(state) {
  const attempts = (state && typeof state.attempts === 'object' && state.attempts) ? state.attempts : {};
  const skipped = new Set();
  const now = Date.now();
  for (const [id, rec] of Object.entries(attempts)) {
    if ((rec?.count || 0) < MAX_CONTENT_ATTEMPTS) continue;
    // 放弃记录同样会过期：超出窗口后自动恢复重试
    if (isAttemptRecordStale(rec, now, ATTEMPT_WINDOW_MS)) continue;
    skipped.add(id);
  }
  return {
    attempts,
    skipped,
    processed: new Set(state?.processedBvids || []),
    processedYoutube: new Set(state?.processedIds || [])
  };
}

async function recordFailure(id, title, reason, platform) {
  const updated = await mutateJsonAsync(STATE_FILE, (st) => {
    st.attempts = (st.attempts && typeof st.attempts === 'object') ? st.attempts : {};
    const now = Date.now();
    // 上一条失败已在窗口之外：丢弃旧计数，从 1 重新开始
    const rec = isAttemptRecordStale(st.attempts[id], now, ATTEMPT_WINDOW_MS)
      ? { count: 0, firstAt: now }
      : st.attempts[id];
    rec.count += 1;
    rec.reason = reason;
    rec.platform = platform;
    rec.title = title;
    rec.at = now;
    st.attempts[id] = rec;

    // 只保留最近 300 条失败记录，避免状态文件无界增长
    const keys = Object.keys(st.attempts);
    if (keys.length > 300) {
      keys.slice(0, keys.length - 300).forEach(k => delete st.attempts[k]);
    }
    return st;
  });
  return (updated?.attempts?.[id]?.count) || 1;
}

// 失败统一处理：平台级故障让位给下一轮，内容级故障才累计；未达上限留待下轮，达上限记入 skipped
async function handleContentFailure(id, title, reason, platform, ctx, platformFailure = null) {
  if (platformFailure) {
    console.warn(`[平台级故障] ${platform}《${title}》本轮未取得可用内容(${platformFailure.reason}: ${platformFailure.detail})，不计入放弃额度，下轮继续重试`);
    return;
  }
  const count = await recordFailure(id, title, reason, platform);
  if (count >= MAX_CONTENT_ATTEMPTS) {
    ctx.skipped.add(id);
    console.warn(`[已放弃] ${platform}《${title}》窗口内 ${count} 次无法取得可用内容(${reason})，后续不再重试`);
  } else {
    console.warn(`[跳过待重试] ${platform}《${title}》本轮未取得可用内容(${reason})，第 ${count}/${MAX_CONTENT_ATTEMPTS} 次，下轮继续`);
  }
}

// ==================== 平台级故障诊断 ====================
// 提取过程中各环节的失败信息，用来判定本轮失败是「平台整体不可用」还是「这一条视频没内容」
let extractionDiagnostics = [];

function startExtractionDiagnostics() {
  extractionDiagnostics = [];
  takeRequestFailure();
}

function noteExtractionFailure(stage, err) {
  if (!err) return;
  extractionDiagnostics.push({ stage, message: (err && err.message) || String(err) });
}

function detectPlatformFailure() {
  const messages = extractionDiagnostics.map(item => item.message);
  extractionDiagnostics = [];
  const requestFailure = takeRequestFailure();
  if (requestFailure && requestFailure.message) messages.push(requestFailure.message);
  return classifyPlatformFailure(messages);
}

// ==================== Transactional Outbox 调度与恢复引擎 ====================
// 状态机流转：PENDING -> SENDING -> SENT / RETRYING / DEAD_LETTER
async function processOutboxQueue() {
  const config = loadConfig();
  if (!config.feishu?.webhookUrl) return;
  // 飞书自动推送开关关闭时暂停出队，任务保留在队列中等待重新开启
  if (config.feishu?.enabled === false) return;

  await mutateJsonAsync(STATE_FILE, async (state) => {
    state.outbox = Array.isArray(state.outbox) ? state.outbox : [];
    
    // 兼容将遗留的老 failedPushes 迁移合并至 outbox
    if (Array.isArray(state.failedPushes) && state.failedPushes.length > 0) {
      for (const old of state.failedPushes) {
        if (!state.outbox.some(m => m.id === old.id)) {
          state.outbox.push({
            id: old.id,
            platform: old.platform,
            author: old.author,
            title: old.title,
            link: old.link,
            source: old.source,
            summary: old.summary,
            status: 'RETRYING',
            retryCount: old.retryCount || 1,
            nextRetryTime: Date.now(),
            lastError: old.lastError || '',
            createdAt: old.time || Date.now()
          });
        }
      }
      state.failedPushes = [];
    }

    const now = Date.now();
    // 选出处于 PENDING 或到达重试时间的 RETRYING 任务
    const candidateTasks = state.outbox.filter(item =>
      item.status === 'PENDING' ||
      (item.status === 'RETRYING' && (!item.nextRetryTime || now >= item.nextRetryTime))
    );

    if (candidateTasks.length === 0) {
      // 没有待发任务时也要裁剪队列：未配置 Webhook 期间任务只会堆积，不能无界增长
      if (state.outbox.length > 200) state.outbox = state.outbox.slice(-200);
      return state;
    }

    console.log(`[Outbox引擎] 发现 ${candidateTasks.length} 条待分发/重试的飞书推送任务，开始流转处理...`);

    for (const task of candidateTasks) {
      task.status = 'SENDING';
      task.lastAttemptTime = Date.now();

      try {
        await sendFeishuCard(config.feishu.webhookUrl, {
          platform: task.platform,
          title: task.retryCount > 0 ? `[补发] ${task.platform === 'YouTube' ? '▶️ YouTube' : '📺 B站'}: ${task.author}` : undefined,
          videoTitle: task.title,
          author: task.author,
          source: task.source,
          link: task.link,
          summary: task.summary
        });

        // 状态转为 SENT
        task.status = 'SENT';
        task.sentAt = Date.now();
        console.log(`[Outbox成功] 任务 [${task.id}]《${task.title}》飞书送达成功 (状态: SENT)`);
      } catch (err) {
        task.retryCount = (task.retryCount || 0) + 1;
        task.lastError = err.message;

        // 检查是否为 HTTP 429 速率限制（遵循 Retry-After）
        let backoffDelay = Math.min(300000, Math.pow(2, task.retryCount) * 5000); // 默认指数退避：10s, 20s, 40s, 80s... 最大 5 分钟
        if (err.response?.status === 429) {
          const retryAfterSec = parseInt(err.response?.headers?.['retry-after'], 10);
          if (!isNaN(retryAfterSec) && retryAfterSec > 0) {
            backoffDelay = retryAfterSec * 1000;
            console.warn(`[Outbox-429] 命中飞书限流，依照 Retry-After 顺延 ${retryAfterSec}s 重试`);
          }
        }

        // 识别不可恢复的永久错误（如 400 Bad Request、Webhook 密钥失效、URL 格式非法）
        const isPermanentError = err.response?.status === 400 || err.response?.status === 404;

        if (isPermanentError || task.retryCount >= 5) {
          task.status = 'DEAD_LETTER';
          console.error(`[Outbox死信] 任务 [${task.id}]《${task.title}》转入 DEAD_LETTER (原因: ${isPermanentError ? '永久错误' : '超最大重试次数'})`);
        } else {
          task.status = 'RETRYING';
          task.nextRetryTime = Date.now() + backoffDelay;
          console.warn(`[Outbox异常] 任务 [${task.id}] 推送失败: ${err.message}，已转为 RETRYING，将于 ${(backoffDelay/1000).toFixed(0)} 秒后退避重试 (第${task.retryCount}/5次)`);
        }
      }
    }

    // 清理策略：保留 SENT 与 DEAD_LETTER 记录最近 50 条供 WebUI 查看，避免无限制增长
    const activeTasks = state.outbox.filter(t => t.status === 'PENDING' || t.status === 'RETRYING');
    const closedTasks = state.outbox.filter(t => t.status === 'SENT' || t.status === 'DEAD_LETTER').slice(-50);
    state.outbox = [...activeTasks, ...closedTasks];

    // 未配置 Webhook 时任务只会在队列里堆积，这里同样执行一次裁剪，避免无界增长
    if (state.outbox.length > 200) {
      state.outbox = state.outbox.slice(-200);
    }

    return state;
  }, { outbox: [], processedBvids: [], processedIds: [] });
}

// 调度入口向后兼容
async function retryFailedPushes() {
  await processOutboxQueue();
}

// 内存流拉取视频原声切片（免落盘/自动垃圾回收/失败重试）
// ==================== YouTube 字幕与音频辅助函数 ====================
let YtdlClient = null;
try {
  const { Ytdl } = require('@distube/ytdl-core');
  YtdlClient = new Ytdl();
} catch (e) {
  // ytdl fallback
}
// 尝试从 B站获取官方 CC 字幕（中文优先，失败返回 null）
async function fetchBilibiliSubtitle(aid, cid, cookie = '') {
  try {
    const url = `https://api.bilibili.com/x/v2/dm/view?type=1&oid=${cid}&pid=${aid}`;
    const headers = {
      'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
      'Referer': 'https://www.bilibili.com'
    };
    if (cookie) headers['Cookie'] = cookie;

    const res = await axios.get(url, { headers, timeout: 8000 });
    const subtitles = res.data?.data?.subtitle?.subtitles;
    if (!Array.isArray(subtitles) || subtitles.length === 0) return null;

    // 优先选择中文（zh-CN, zh-Hans, zh-Hant, zh-HK），若无则取第一个
    const targetSub = subtitles.find(s => s.lan && s.lan.startsWith('zh')) || subtitles[0];
    let subUrl = targetSub?.subtitle_url;
    if (!subUrl) return null;
    if (subUrl.startsWith('//')) subUrl = 'https:' + subUrl;

    const subRes = await axios.get(subUrl, { timeout: 8000 });
    const body = subRes.data?.body;
    if (Array.isArray(body) && body.length > 0) {
      const fullText = body.map(item => item.content).filter(Boolean).join(' ').trim();
      if (fullText.length > 50) return fullText;
    }
  } catch (e) {
    noteExtractionFailure('B站字幕轨', e);
  }
  return null;
}


// 清洗 WebVTT 字幕文本为纯文本逐字稿
function cleanVttTranscript(vttText) {
  if (!vttText || typeof vttText !== 'string') return '';
  return vttText
    .replace(/^WEBVTT[^\n]*/i, '')
    .replace(/Kind:[^\n]*/gi, '')
    .replace(/Language:[^\n]*/gi, '')
    .replace(/\d{2}:\d{2}:\d{2}\.\d{3}\s*-->\s*\d{2}:\d{2}:\d{2}\.\d{3}[^\n]*/g, '')
    .replace(/\d{2}:\d{2}\.\d{3}\s*-->\s*\d{2}:\d{2}\.\d{3}[^\n]*/g, '')
    .replace(/<[^>]+>/g, '')
    .split('\n')
    .map(line => line.trim())
    .filter(line => line && !line.match(/^[0-9]+$/))
    .join(' ')
    .trim();
}

// 尝试从 YouTube 提取原生或自动生成字幕轨（双引擎：优先 youtube-transcript，回退 ytdl-core Captions）
async function fetchYoutubeTranscript(videoId) {
  // 引擎 1：通过 youtube-transcript 获取原生或自动字幕
  try {
    const { YoutubeTranscript } = require('youtube-transcript');
    const items = await YoutubeTranscript.fetchTranscript(videoId);
    if (Array.isArray(items) && items.length > 0) {
      const fullText = items.map(i => i.text).join(' ').trim();
      if (fullText.length > 50) return fullText;
    }
  } catch (err) {
    noteExtractionFailure('YouTube字幕(transcript引擎)', err);
    // 降级到引擎 2
  }

  // 引擎 2：通过 ytdl-core getCaptions 抓取字幕轨（支持中文、英文及自动生成轨道）
  try {
    if (YtdlClient && typeof YtdlClient.getCaptions === 'function') {
      let vtt = null;
      try {
        vtt = await YtdlClient.getCaptions(videoId, { lang: 'zh' });
      } catch (zhErr) {
        try {
          vtt = await YtdlClient.getCaptions(videoId, { lang: 'zh-Hans' });
        } catch (hansErr) {
          try {
            vtt = await YtdlClient.getCaptions(videoId, { lang: 'en' });
          } catch (enErr) {
            vtt = await YtdlClient.getCaptions(videoId);
          }
        }
      }

      if (vtt && typeof vtt === 'string') {
        const cleaned = cleanVttTranscript(vtt);
        if (cleaned.length > 50) return cleaned;
      }
    }
  } catch (ytdlErr) {
    noteExtractionFailure('YouTube字幕(ytdl引擎)', ytdlErr);
    // 降级到引擎 3
  }

  // 引擎 3：通过 ytdl-core getInfo 深入解析 player_response 中的 captionTracks
  try {
    if (YtdlClient && typeof YtdlClient.getInfo === 'function') {
      const info = await YtdlClient.getInfo(videoId);
      const tracks = info?.player_response?.captions?.playerCaptionsTracklistRenderer?.captionTracks;
      if (Array.isArray(tracks) && tracks.length > 0) {
        // 优先匹配中文字幕，其次英文，再次第一个
        const selectedTrack = tracks.find(t => t.languageCode?.startsWith('zh'))
          || tracks.find(t => t.languageCode?.startsWith('en'))
          || tracks[0];

        if (selectedTrack && selectedTrack.baseUrl) {
          const capRes = await axios.get(selectedTrack.baseUrl, { timeout: 10000 });
          if (capRes.data && typeof capRes.data === 'string') {
            // 解析 XML 字幕中的 <text> 标签
            const textMatches = capRes.data.match(/<text[^>]*>([\s\S]*?)<\/text>/gi);
            if (textMatches && textMatches.length > 0) {
              const fullXmlText = textMatches
                .map(m => m.replace(/<[^>]+>/g, '')
                  .replace(/&lt;/g, '<')
                  .replace(/&gt;/g, '>')
                  .replace(/&quot;/g, '"')
                  .replace(/&#39;/g, "'")
                  .replace(/&apos;/g, "'")
                  .replace(/&amp;/g, '&')
                  .trim())
                .filter(Boolean)
                .join(' ');
              if (fullXmlText.length > 50) {
                return fullXmlText;
              }
            }
          }
        }
      }
    }
  } catch (trackErr) {
    noteExtractionFailure('YouTube字幕(captionTracks引擎)', trackErr);
    // 忽略错误，返回 null
  }

  return null;
}

const { spawn } = require('child_process');

// 流式/缓冲区音频压缩为极低码率（单声道 16kHz / 24kbps Opus或AAC），严格上限 20MB，支持 Stream 边下边压
async function compressAudioStreamOrBuffer(inputSource) {
  if (!inputSource) {
    return { data: '', truncated: false };
  }

  return new Promise((resolve) => {
    let resolved = false;
    let fallbackChunks = [];
    let fallbackLen = 0;
    const MAX_UNCOMPRESSED_SAFE_LEN = 10 * 1024 * 1024; // 10MB
    const MAX_COMPRESSED_SAFE_LEN = 20 * 1024 * 1024;   // 压缩输出硬顶 20MB

    const isBuffer = Buffer.isBuffer(inputSource);
    let isTruncated = isBuffer ? inputSource.length > MAX_UNCOMPRESSED_SAFE_LEN : false;
    let fallbackBuffer = isBuffer
      ? (isTruncated ? inputSource.subarray(0, MAX_UNCOMPRESSED_SAFE_LEN) : inputSource)
      : null;

    const safeResolve = (val) => {
      if (!resolved) {
        resolved = true;
        resolve(val);
      }
    };

    try {
      const ffmpeg = spawn('ffmpeg', [
        '-i', 'pipe:0',
        '-ac', '1',               // 单声道（语音识别足矣）
        '-ar', '16000',           // 16kHz 采样率（人声黄金频率）
        '-b:a', '24k',            // 24kbps 极致压缩码率
        '-f', 'mp4',
        '-movflags', 'frag_keyframe+empty_moov+default_base_moof',
        'pipe:1'
      ]);

      const timeoutTimer = setTimeout(() => {
        try {
          console.warn('[FFmpeg音频压缩] 压缩执行超时(60s)，终止子进程');
          ffmpeg.kill('SIGKILL');
        } catch (killErr) {
          // ignore
        }
        const finalFallback = fallbackBuffer || Buffer.concat(fallbackChunks);
        safeResolve({ data: finalFallback.toString('base64'), truncated: isTruncated });
      }, 60000);

      const outChunks = [];
      let totalOutBytes = 0;

      ffmpeg.stdout.on('data', chunk => {
        if (totalOutBytes < MAX_COMPRESSED_SAFE_LEN) {
          outChunks.push(chunk);
          totalOutBytes += chunk.length;
        } else {
          // 超过上限主动断流防护
          try {
            ffmpeg.kill('SIGKILL');
          } catch (e) {}
        }
      });

      ffmpeg.on('close', code => {
        clearTimeout(timeoutTimer);
        if (code === 0 && outChunks.length > 0) {
          const compressed = Buffer.concat(outChunks);
          console.log(`[FFmpeg音频压缩] 成功压缩并输出: ${(compressed.length/1024/1024).toFixed(2)}MB`);
          safeResolve({ data: compressed.toString('base64'), truncated: false });
        } else {
          console.warn('[FFmpeg音频压缩] 退出码异常或无输出，自动降级为原始音频切片');
          const finalFallback = fallbackBuffer || Buffer.concat(fallbackChunks);
          safeResolve({ data: finalFallback.toString('base64'), truncated: isTruncated });
        }
      });

      ffmpeg.on('error', () => {
        clearTimeout(timeoutTimer);
        const finalFallback = fallbackBuffer || Buffer.concat(fallbackChunks);
        safeResolve({ data: finalFallback.toString('base64'), truncated: isTruncated });
      });

      ffmpeg.stdin.on('error', () => {
        // 忽略 stdin 写入管道破裂
      });

      if (isBuffer) {
        ffmpeg.stdin.write(inputSource);
        ffmpeg.stdin.end();
      } else if (typeof inputSource.pipe === 'function') {
        // Stream 管道直连 ffmpeg.stdin，避免内存重复开辟大数组
        let totalInBytes = 0;
        const MAX_TOTAL_INPUT = 25 * 1024 * 1024; // 输入上限 25MB

        inputSource.on('data', chunk => {
          totalInBytes += chunk.length;
          if (fallbackLen < MAX_UNCOMPRESSED_SAFE_LEN) {
            fallbackChunks.push(chunk);
            fallbackLen += chunk.length;
          } else {
            isTruncated = true;
          }

          if (totalInBytes >= MAX_TOTAL_INPUT) {
            try {
              inputSource.destroy();
            } catch (e) {}
          }
        });

        inputSource.on('error', (err) => {
          try {
            ffmpeg.stdin.end();
          } catch (e) {}
        });

        inputSource.pipe(ffmpeg.stdin);
      } else {
        safeResolve({ data: '', truncated: false });
      }
    } catch (e) {
      const finalFallback = fallbackBuffer || Buffer.concat(fallbackChunks);
      safeResolve({ data: finalFallback.toString('base64'), truncated: isTruncated });
    }
  });
}

// 保持向下兼容的别名，内部调用优化后的流式压缩器
async function compressAudioBuffer(inputBuffer) {
  return compressAudioStreamOrBuffer(inputBuffer);
}

// 在内存中以 Stream 直连方式下载 YouTube 全量最低音质音频并进行低能耗压缩
async function fetchYoutubeAudioStreamBase64(videoId, cookie = '') {
  return await requestWithRetry(async () => {
    let client = YtdlClient;
    if (cookie && cookie.trim()) {
      const { Ytdl } = require('@distube/ytdl-core');
      client = new Ytdl();
      try {
        client.setCookie(cookie.trim());
      } catch (cookieErr) {
        console.warn(`[YouTube] 设置 YouTube Cookie 异常: ${cookieErr.message}`);
      }
    }
    if (!client) return null;

    const stream = client.download(videoId, { quality: 'lowestaudio' });
    return await compressAudioStreamOrBuffer(stream);
  }, {
    maxTries: 2,
    waitBetweenTries: 2000,
    continueOnFail: true,
    label: `YouTube全量低码率音频拉取[${videoId}]`
  });
}

// 兼容解析 YouTube Channel（支持 UC 频道ID、@handle 句柄别名、或频道首页直抓）
async function fetchYoutubeVideos(channelInput) {
  const input = channelInput.trim();
  const videos = [];

  // 情况 1：如果直接填的是 UC 开头的标准 channelId
  if (/^UC[a-zA-Z0-9_-]{20,}$/.test(input)) {
    try {
      const rssUrl = `https://www.youtube.com/feeds/videos.xml?channel_id=${input}`;
      const res = await axios.get(rssUrl, { timeout: 15000 });
      const parser = new xml2js.Parser();
      const result = await parser.parseStringPromise(res.data);
      const items = result?.feed?.entry || [];
      for (const item of items) {
        const videoId = item['yt:videoId']?.[0];
        if (!videoId) continue;
        const publishedStr = item.published?.[0];
        const pubTime = publishedStr ? new Date(publishedStr).getTime() : Date.now();
        const mediaGroup = item['media:group']?.[0];
        const description = mediaGroup?.['media:description']?.[0] || '';
        videos.push({
          videoId,
          title: item.title?.[0] || '',
          link: `https://www.youtube.com/watch?v=${videoId}`,
          pubTime,
          description
        });
      }
      if (videos.length > 0) return videos;
    } catch (e) {
      // 降级到页面抓取
    }
  }

  // 情况 2：用户填了 @handle（如 @geekerwan1024）或普通频道名，或者 RSS 404
  try {
    const handleUrl = input.startsWith('http') ? input : (input.startsWith('@') ? `https://www.youtube.com/${input}/videos` : `https://www.youtube.com/@${input}/videos`);
    const pageRes = await axios.get(handleUrl, {
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
        'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8'
      },
      timeout: 15000
    });
    const html = pageRes.data;

    // 优先尝试从网页中解析出频道的真实 UC channelId 并利用原生 RSS 解析
    const ucMatch = html.match(/"channelId":"(UC[a-zA-Z0-9_-]{20,})"/);
    if (ucMatch && ucMatch[1]) {
      try {
        const rssUrl = `https://www.youtube.com/feeds/videos.xml?channel_id=${ucMatch[1]}`;
        const rssRes = await axios.get(rssUrl, { timeout: 15000 });
        const parser = new xml2js.Parser();
        const result = await parser.parseStringPromise(rssRes.data);
        const items = result?.feed?.entry || [];
        for (const item of items) {
          const videoId = item['yt:videoId']?.[0];
          if (!videoId) continue;
          const publishedStr = item.published?.[0];
          const pubTime = publishedStr ? new Date(publishedStr).getTime() : Date.now();
          const mediaGroup = item['media:group']?.[0];
          const description = mediaGroup?.['media:description']?.[0] || '';
          videos.push({
            videoId,
            title: item.title?.[0] || '',
            link: `https://www.youtube.com/watch?v=${videoId}`,
            pubTime,
            description
          });
        }
        if (videos.length > 0) return videos;
      } catch (rssErr) {
        // 继续回退到 ytInitialData 解析
      }
    }

    const match = html.match(/ytInitialData\s*=\s*({.+?});<\/script>/);
    if (match) {
      const data = JSON.parse(match[1]);
      const tabs = data?.contents?.twoColumnBrowseResultsRenderer?.tabs || [];
      const videosTab = tabs.find(t => t.tabRenderer?.title === '视频' || t.tabRenderer?.title === 'Videos') || tabs[1];
      const contents = videosTab?.tabRenderer?.content?.richGridRenderer?.contents || [];
      for (const item of contents) {
        const lockup = item.richItemRenderer?.content?.lockupViewModel;
        const videoRend = item.richItemRenderer?.content?.richVideoRenderer || item.richItemRenderer?.content?.videoRenderer;
        
        let videoId = null;
        let title = '';

        if (lockup && lockup.contentId) {
          videoId = lockup.contentId;
          title = lockup.metadata?.lockupMetadataViewModel?.title?.content || '';
        } else if (videoRend && videoRend.videoId) {
          videoId = videoRend.videoId;
          title = videoRend.title?.runs?.[0]?.text || '';
        }

        if (videoId && !videos.some(v => v.videoId === videoId)) {
          videos.push({
            videoId,
            title,
            link: `https://www.youtube.com/watch?v=${videoId}`,
            pubTime: Date.now(), // 默认当期
            description: ''
          });
        }
      }
    }
  } catch (err) {
    console.warn(`[YouTube] 频道网页端获取失败(${err.message})`);
  }

  return videos;
}

async function fetchAudioStreamBase64(bvid, cid, cookie = '') {
  const result = await requestWithRetry(async () => {
    // playurl 使用 WBI 签名请求
    const wbiQuery = await signWbiQuery({ bvid, cid, fnval: 16 }, cookie);
    const playUrlRes = await axios.get(`https://api.bilibili.com/x/player/wbi/playurl?${wbiQuery}`, {
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
        'Referer': `https://www.bilibili.com/video/${bvid}`,
        'Cookie': cookie || ''
      },
      timeout: 10000
    });

    const audios = playUrlRes.data?.data?.dash?.audio;
    if (!audios || audios.length === 0) throw new Error('未找到有效音频流');

    // 智能选取最低码率音轨 (通常为 64Kbps 带宽 ID: 30216)，实现低带宽消耗与全片完整性
    const lowestAudio = audios.sort((a, b) => (a.bandwidth || 0) - (b.bandwidth || 0))[0];
    const streamUrl = lowestAudio.backupUrl?.[0] || lowestAudio.baseUrl || lowestAudio.base_url;
    if (!streamUrl) throw new Error('未找到可用低码率音频地址');

    console.log(`[Bilibili] 匹配到全量低码率音轨(ID:${lowestAudio.id}, 码率:${Math.round((lowestAudio.bandwidth||0)/1000)}kbps)`);

    // 拉取全量低码率音频（以 stream 流式拉取直通 ffmpeg，杜绝 20MB+ 数组堆内存开辟）
    const audioRes = await axios.get(streamUrl, {
      responseType: 'stream',
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
        'Referer': `https://www.bilibili.com/video/${bvid}`
      },
      timeout: 30000
    });

    // 将拉取到的全量流直连 ffmpeg 管道
    return await compressAudioStreamOrBuffer(audioRes.data);
  }, {
    maxTries: 2,
    waitBetweenTries: 2000,
    continueOnFail: true,
    label: `B站全量低码率音频拉取[${bvid}]`
  });

  return result;
}

// 从 B站获取 UP 主最新视频（WBI 动态防风控直连）
async function fetchBilibiliVideos(up, config) {
  const videos = [];
  const rawCookie = config.bilibili?.cookie || '';
  const cookie = cleanCookieString(rawCookie) || 'buvid3=auto; b_nut=1700000000;';
  
  try {
    const wbiQuery = await signWbiQuery({
      mid: up.uid,
      ps: 10,
      pn: 1,
      order: 'pubdate'
    }, cookie);

    const url = `https://api.bilibili.com/x/space/wbi/arc/search?${wbiQuery}`;
    const headers = {
      'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36',
      'Referer': `https://space.bilibili.com/${up.uid}`
    };
    if (cookie) {
      headers['Cookie'] = cookie;
    }

    const res = await axios.get(url, {
      headers,
      timeout: 10000
    });
    const vlist = res.data?.data?.list?.vlist || [];
    for (const v of vlist) {
      videos.push({
        bvid: v.bvid,
        title: v.title,
        link: `https://www.bilibili.com/video/${v.bvid}`,
        pubTime: v.created ? v.created * 1000 : Date.now(),
        desc: v.description || ''
      });
    }
  } catch (e) {
    console.error(`[Bilibili] UP主 ${up.name} 获取视频失败:`, e.message);
  }

  return videos;
}

async function checkBilibili() {
  const config = loadConfig();
  if (config.bilibili?.enabled === false) {
    console.log('[Bilibili] 自动抓取已关闭，跳过本次巡检。');
    return;
  }
  if (!config.bilibili?.upList || config.bilibili.upList.length === 0) return;

  // 飞书推送开关关闭（或未配置 Webhook）时，仅本地记录历史，不再创建推送任务
  const pushEnabled = config.feishu?.enabled !== false && !!config.feishu?.webhookUrl;

  const state = loadState();
  const ctx = buildAttemptContext(state);
  const ONE_MONTH_MS = 30 * 24 * 60 * 60 * 1000;
  const now = Date.now();

  for (const up of config.bilibili.upList) {
    if (!up.uid) continue;
    try {
      const allVideos = await fetchBilibiliVideos(up, config);
      // 取回列表里所有未处理的新视频，按上限处理；超出上限的留到下一轮，不再被游标永久跳过
      const selected = pickCandidates(allVideos, {
        getId: (v) => v.bvid,
        processed: ctx.processed,
        skipped: ctx.skipped,
        now,
        maxAgeMs: ONE_MONTH_MS,
        limit: MAX_PER_SOURCE_PER_RUN
      });
      if (selected.length === 0) continue;

      for (const video of selected) {
        console.log(`[Bilibili] 发现新视频: ${video.title} (${video.bvid})`);
        startExtractionDiagnostics();
        
        let aid = null;
        let cid = null;
        let details = `标题: ${video.title}\n简介: ${video.desc}`;
        try {
          const viewRes = await axios.get(`https://api.bilibili.com/x/web-interface/view?bvid=${video.bvid}`, {
            headers: { 'User-Agent': 'Mozilla/5.0' },
            timeout: 10000
          });
          const d = viewRes.data?.data;
          if (d) {
            aid = d.aid;
            cid = d.cid;
            if (d.desc) details = `标题: ${video.title}\n简介: ${d.desc}`;
          }
        } catch (e) {
          noteExtractionFailure('B站视频详情', e);
        }

        // 步骤 1：优先尝试获取 B站官方 CC 字幕轨
        let transcriptText = null;
        let sourceTag = "📝 原生CC字幕";
        let extractionStatus = "SUBTITLE_SUCCESS";

        if (aid && cid) {
          transcriptText = await fetchBilibiliSubtitle(aid, cid, config.bilibili.cookie);
        }

        if (transcriptText) {
          console.log(`[Bilibili] 成功获取原生CC字幕轨(${transcriptText.length}字符)`);
        } else {
          // 步骤 2：若无 CC 字幕，降级尝试内存拉取原声音频，并通过 AI 独立转写为文字字幕
          console.log(`[Bilibili] 未能提取到CC字幕轨，尝试拉取原声音频流并由 AI 独立转文字...`);
          let audioBase64 = null;
          let isAudioTruncated = false;
          if (cid) {
            const audioObj = await fetchAudioStreamBase64(video.bvid, cid, config.bilibili.cookie);
            if (audioObj) {
              audioBase64 = typeof audioObj === 'string' ? audioObj : audioObj.data;
              isAudioTruncated = Boolean(audioObj.truncated);
            }
          }

          if (audioBase64) {
            console.log(`[Bilibili] 成功拉取内存音频流，正在调用 AI 语音转文字...`);
            transcriptText = await transcribeAudioWithAI(config.ai, audioBase64);
            if (transcriptText && transcriptText.length > 20) {
              sourceTag = isAudioTruncated ? "🎙️ AI 语音转写字幕(前段切片)" : "🎙️ AI 语音识别转写字幕";
              extractionStatus = "AUDIO_TRANSCRIPTION_SUCCESS";
              console.log(`[Bilibili] AI 独立语音转写字幕成功(${transcriptText.length}字符)${isAudioTruncated ? ' [注意：前段切片转写]' : ''}`);
            } else {
              console.warn(`[Bilibili] AI 语音转写未获得有效文字。`);
            }
          }
        }

        // 步骤 3：字幕与音频都没拿到就记一次失败，留待下轮重新获取（不再用简介兜底出报告）
        if (!transcriptText || transcriptText.trim().length < 20) {
          const platformFailure = detectPlatformFailure();
          const reason = platformFailure
            ? `platform-${platformFailure.reason}`
            : (video.desc && video.desc.trim().length >= 10 ? 'description-only' : 'no-transcript');
          await handleContentFailure(video.bvid, video.title, reason, 'B站', ctx, platformFailure);
          continue;
        }

        // 步骤 3：独立调用 AI 总结（确保基于提取到的字幕进行总结）
        startExtractionDiagnostics();
        console.log(`[Bilibili] 正在基于视频字幕独立调用 AI 生成深度总结...`);
        const summary = await summarizeWithAI(config.ai, details, transcriptText);
        
        // 如果AI总结因偶发故障返回失败文案，同样不标记已处理，留待下次重试
        if (!summary || summary.includes("AI 总结生成失败")) {
          const platformFailure = detectPlatformFailure();
          const reason = platformFailure ? `platform-${platformFailure.reason}` : 'ai-summary';
          await handleContentFailure(video.bvid, video.title, reason, 'B站', ctx, platformFailure);
          continue;
        }

        await appendHistory({
          platform: 'Bilibili',
          author: up.name,
          title: video.title,
          link: video.link,
          source: sourceTag,
          summary
        });

        // 【Transactional Outbox 核心机制】：先将 AI 总结落地并创建 PENDING 任务，保障崩溃安全
        await mutateJsonAsync(STATE_FILE, async (st) => {
          st.processedBvids = Array.isArray(st.processedBvids) ? st.processedBvids : [];
          st.outbox = Array.isArray(st.outbox) ? st.outbox : [];

          // 更新去重池；成功后清掉该视频的失败计数
          if (!st.processedBvids.includes(video.bvid)) {
            st.processedBvids.push(video.bvid);
          }
          if (st.attempts && typeof st.attempts === 'object') delete st.attempts[video.bvid];
          if (st.processedBvids.length > 5000) {
            st.processedBvids = st.processedBvids.slice(-3000);
          }

          // 创建并落地 Outbox 待推送记录（飞书推送开关关闭时不入队）
          if (pushEnabled && !st.outbox.some(t => t.id === video.bvid && (t.status === 'PENDING' || t.status === 'SENT'))) {
            st.outbox.push({
              id: video.bvid,
              platform: 'Bilibili',
              author: up.name,
              title: video.title,
              link: video.link,
              source: sourceTag,
              summary: summary,
              status: 'PENDING',
              retryCount: 0,
              nextRetryTime: Date.now(),
              lastError: '',
              createdAt: Date.now()
            });
          }
          return st;
        });
        ctx.processed.add(video.bvid);

        if (pushEnabled) {
          // 立即触发 Outbox 队列流转
          await processOutboxQueue();
        } else {
          console.log(`[飞书] 自动推送已关闭，已仅记录历史《${video.title}》`);
        }

      }
    } catch (e) {
      console.error(`[Bilibili] 巡检 UP主 ${up.name} 异常:`, e.message);
    }
  }
}


async function checkYoutube() {
  const config = loadConfig();
  if (config.youtube?.enabled === false) {
    console.log('[YouTube] 自动抓取已关闭，跳过本次巡检。');
    return;
  }
  if (!config.youtube?.channels || config.youtube.channels.length === 0) return;

  // 飞书推送开关关闭（或未配置 Webhook）时，仅本地记录历史，不再创建推送任务
  const pushEnabled = config.feishu?.enabled !== false && !!config.feishu?.webhookUrl;

  const state = loadState();
  const ctx = buildAttemptContext(state);
  const ONE_WEEK_MS = 7 * 24 * 60 * 60 * 1000;
  const now = Date.now();

  for (const ch of config.youtube.channels) {
    if (!ch.channelId) continue;
    try {
      // 同时兼容 UC频道ID 与 @handle 句柄输入
      const items = await fetchYoutubeVideos(ch.channelId);

      // 取回列表里所有未处理的新视频，按上限处理；超出上限的留到下一轮，不再被游标永久跳过
      const selected = pickCandidates(items, {
        getId: (v) => v.videoId,
        processed: ctx.processedYoutube,
        skipped: ctx.skipped,
        now,
        maxAgeMs: ONE_WEEK_MS,
        limit: MAX_PER_SOURCE_PER_RUN
      });
      if (selected.length === 0) continue;

      for (const video of selected) {
        console.log(`[YouTube] 发现新视频: ${video.title} (${video.videoId})`);
        startExtractionDiagnostics();

        // 步骤 1：优先尝试获取 YouTube 原生字幕轨（零开销、高精准）
        let transcriptText = await fetchYoutubeTranscript(video.videoId);
        let sourceTag = "📝 原生字幕轨";
        let extractionStatus = "SUBTITLE_SUCCESS";

        if (transcriptText) {
          console.log(`[YouTube] 成功获取原生字幕轨(${transcriptText.length}字符)`);
        } else {
          // 步骤 2.1：优先尝试 Google Gemini 原生多模态直传 YouTube 视频链接解析
          console.log(`[YouTube] 未能提取到原生字幕轨，尝试检测并启用 Gemini 原生多模态解析...`);
          transcriptText = await transcribeYoutubeWithGeminiNative(config.ai, video.link);
          if (transcriptText && transcriptText.length > 20) {
            sourceTag = "✨ Gemini 原生视频多模态直析";
            extractionStatus = "GEMINI_NATIVE_SUCCESS";
            console.log(`[YouTube] Gemini 原生多模态协议识别成功(${transcriptText.length}字符)`);
          } else {
            // 步骤 2.2：降级拉取 YouTube 音频流切片，并由 AI 语音识别模型转写
            console.log(`[YouTube] 降级拉取音频切片并由通用 AI 独立转写文字...`);
            let audioBase64 = null;
            let isYtTruncated = false;
            const audioObj = await fetchYoutubeAudioStreamBase64(video.videoId, config.youtube?.cookie);
            if (audioObj) {
              audioBase64 = typeof audioObj === 'string' ? audioObj : audioObj.data;
              isYtTruncated = Boolean(audioObj.truncated);
            }
            if (audioBase64) {
              console.log(`[YouTube] 成功获取内存音频流切片，正在调用 AI 语音转文字...`);
              transcriptText = await transcribeAudioWithAI(config.ai, audioBase64);
              if (transcriptText && transcriptText.length > 20) {
                sourceTag = isYtTruncated ? "🎙️ AI 语音转写字幕(前段切片)" : "🎙️ AI 语音识别转写字幕";
                extractionStatus = "AUDIO_TRANSCRIPTION_SUCCESS";
                console.log(`[YouTube] AI 独立语音转写字幕成功(${transcriptText.length}字符)${isYtTruncated ? ' [注意：前段切片转写]' : ''}`);
              } else {
                console.warn(`[YouTube] AI 语音转写未获得有效文字。`);
              }
            }
          }
        }

        // 步骤 3：字幕与音频都没拿到就记一次失败，留待下轮重新获取（不再用官方简介兜底出报告）
        if (!transcriptText || transcriptText.trim().length < 20) {
          const platformFailure = detectPlatformFailure();
          const reason = platformFailure
            ? `platform-${platformFailure.reason}`
            : (video.description && video.description.trim().length >= 10 ? 'description-only' : 'no-transcript');
          await handleContentFailure(video.videoId, video.title, reason, 'YouTube', ctx, platformFailure);
          continue;
        }

        // 构建丰富上下文元数据（包含直链、标题和官方摘要）
        let details = `【YouTube 视频信息】\n` +
          `- 频道/作者: ${ch.name}\n` +
          `- 视频标题: ${video.title}\n` +
          `- 视频链接: ${video.link}\n` +
          (video.description ? `- 视频官方简介/摘要:\n${video.description.slice(0, 1500)}\n\n` : '\n');

        // 步骤 3：独立调用 AI 总结（确保基于提取到的字幕进行总结）
        startExtractionDiagnostics();
        console.log(`[YouTube] 正在基于视频字幕独立调用 AI 生成深度总结...`);
        const summary = await summarizeWithAI(config.ai, details, transcriptText);
        if (!summary || summary.includes("AI 总结生成失败")) {
          const platformFailure = detectPlatformFailure();
          const reason = platformFailure ? `platform-${platformFailure.reason}` : 'ai-summary';
          await handleContentFailure(video.videoId, video.title, reason, 'YouTube', ctx, platformFailure);
          continue;
        }

        await appendHistory({
          platform: 'YouTube',
          author: ch.name,
          title: video.title,
          link: video.link,
          source: sourceTag,
          summary
        });

        // 【Transactional Outbox 核心机制】：先落地 AI 总结与 PENDING 任务
        await mutateJsonAsync(STATE_FILE, async (st) => {
          st.processedIds = Array.isArray(st.processedIds) ? st.processedIds : [];
          st.outbox = Array.isArray(st.outbox) ? st.outbox : [];

          // 更新去重池；成功后清掉该视频的失败计数
          if (!st.processedIds.includes(video.videoId)) {
            st.processedIds.push(video.videoId);
          }
          if (st.attempts && typeof st.attempts === 'object') delete st.attempts[video.videoId];
          if (st.processedIds.length > 5000) {
            st.processedIds = st.processedIds.slice(-3000);
          }

          // 创建并落地 Outbox 待推送记录（飞书推送开关关闭时不入队）
          if (pushEnabled && !st.outbox.some(t => t.id === video.videoId && (t.status === 'PENDING' || t.status === 'SENT'))) {
            st.outbox.push({
              id: video.videoId,
              platform: 'YouTube',
              author: ch.name,
              title: video.title,
              link: video.link,
              source: sourceTag,
              summary: summary,
              status: 'PENDING',
              retryCount: 0,
              nextRetryTime: Date.now(),
              lastError: '',
              createdAt: Date.now()
            });
          }
          return st;
        });
        ctx.processedYoutube.add(video.videoId);

        if (pushEnabled) {
          // 立即触发 Outbox 队列流转
          await processOutboxQueue();
        } else {
          console.log(`[飞书] 自动推送已关闭，已仅记录历史《${video.title}》`);
        }
      }
    } catch (e) {
      console.error(`[YouTube] 巡检频道 ${ch.name} 异常:`, e.message);
    }
  }
}

// ==================== 快速总结：粘贴链接立即总结（不依赖订阅列表） ====================
async function expandBilibiliShortLink(shortUrl) {
  const deepSafe = await isSafeExternalUrlDeep(shortUrl);
  if (!deepSafe) throw new Error('短链校验未通过（可能指向非 B 站或内网地址）');
  const resp = await axios.get(shortUrl, {
    maxRedirects: 3,
    timeout: 15000,
    maxContentLength: 1024 * 1024,
    maxBodyLength: 1024 * 1024,
    proxy: false,
    beforeRedirect: (options, responseDetails) => {
      const nextUrl = responseDetails.headers?.location || '';
      if (nextUrl) {
        const absoluteNext = nextUrl.startsWith('http') ? nextUrl : new URL(nextUrl, shortUrl).href;
        if (!isSafeExternalUrl(absoluteNext)) throw new Error(`短链跳转目标不安全 [${nextUrl}]，已拦截`);
      }
    }
  });
  return resp.request?.res?.responseUrl || shortUrl;
}

async function fetchBilibiliVideoMeta(target, cookie) {
  const query = target.bvid ? `bvid=${encodeURIComponent(target.bvid)}` : `aid=${encodeURIComponent(target.aid)}`;
  const res = await axios.get(`https://api.bilibili.com/x/web-interface/view?${query}`, {
    headers: { 'User-Agent': 'Mozilla/5.0', Cookie: cookie || '' },
    timeout: 12000
  });
  const d = res.data?.data;
  if (!d || !d.bvid) {
    throw new Error(`获取 B 站视频信息失败：${res.data?.message || '接口未返回有效数据'}`);
  }
  return {
    bvid: d.bvid,
    aid: d.aid,
    cid: d.cid,
    title: d.title || '',
    author: d.owner?.name || '',
    description: d.desc || '',
    link: `https://www.bilibili.com/video/${d.bvid}`
  };
}

async function fetchYoutubeVideoMeta(videoId) {
  const link = `https://www.youtube.com/watch?v=${videoId}`;
  try {
    const res = await axios.get(`https://www.youtube.com/oembed?url=${encodeURIComponent(link)}&format=json`, { timeout: 10000 });
    return { videoId, title: res.data?.title || '', author: res.data?.author_name || '', link };
  } catch (e) {
    return { videoId, title: '', author: '', link };
  }
}

async function summarizeBilibiliTarget(target, config) {
  const meta = await fetchBilibiliVideoMeta(target, config.bilibili?.cookie);
  let transcriptText = await fetchBilibiliSubtitle(meta.aid, meta.cid, config.bilibili?.cookie);
  let sourceTag = '📝 原生CC字幕';

  if (!transcriptText) {
    const audioObj = await fetchAudioStreamBase64(meta.bvid, meta.cid, config.bilibili?.cookie);
    const audioBase64 = audioObj ? (typeof audioObj === 'string' ? audioObj : audioObj.data) : null;
    if (audioBase64) transcriptText = await transcribeAudioWithAI(config.ai, audioBase64);
    if (transcriptText && transcriptText.length > 20) sourceTag = '🎙️ AI 语音识别转写字幕';
  }

  if (!transcriptText || transcriptText.trim().length < 20) {
    if (meta.description && meta.description.trim().length >= 10) {
      sourceTag = '⚠️ 仅图文简介（未获取到字幕/音频）';
      transcriptText = `【提示：本片未获取到原声或字幕，以下为作者填写的简介材料】\n${meta.description.trim()}`;
    } else {
      throw new Error('该视频没有可用的字幕、音频或简介，无法生成总结');
    }
  }

  const details = `标题: ${meta.title}\nUP主: ${meta.author}\n链接: ${meta.link}\n简介: ${meta.description.slice(0, 800)}`;
  const summary = await summarizeWithAI(config.ai, details, transcriptText);
  if (!summary || summary.includes('AI 总结生成失败')) throw new Error(summary || 'AI 总结生成失败');

  return { platform: 'Bilibili', id: meta.bvid, title: meta.title, author: meta.author, link: meta.link, source: sourceTag, summary };
}

async function summarizeYoutubeTarget(target, config) {
  const meta = await fetchYoutubeVideoMeta(target.videoId);
  let transcriptText = await fetchYoutubeTranscript(target.videoId);
  let sourceTag = '📝 原生字幕轨';

  if (!transcriptText) {
    transcriptText = await transcribeYoutubeWithGeminiNative(config.ai, meta.link);
    if (transcriptText && transcriptText.length > 20) sourceTag = '✨ Gemini 原生视频多模态直析';
  }
  if (!transcriptText) {
    const audioObj = await fetchYoutubeAudioStreamBase64(target.videoId, config.youtube?.cookie);
    const audioBase64 = audioObj ? (typeof audioObj === 'string' ? audioObj : audioObj.data) : null;
    if (audioBase64) transcriptText = await transcribeAudioWithAI(config.ai, audioBase64);
    if (transcriptText && transcriptText.length > 20) sourceTag = '🎙️ AI 语音识别转写字幕';
  }
  if (!transcriptText || transcriptText.trim().length < 20) {
    throw new Error('未能获取该视频的字幕或音频；YouTube 无字幕视频需要先在设置页配置登录 Cookie');
  }

  const details = `频道: ${meta.author}\n标题: ${meta.title}\n链接: ${meta.link}`;
  const summary = await summarizeWithAI(config.ai, details, transcriptText);
  if (!summary || summary.includes('AI 总结生成失败')) throw new Error(summary || 'AI 总结生成失败');

  return { platform: 'YouTube', id: target.videoId, title: meta.title || target.videoId, author: meta.author, link: meta.link, source: sourceTag, summary };
}

// 入口：解析链接 → 抓取内容 → AI 总结 → 写入历史与去重池
async function summarizeVideoByUrl(rawInput) {
  const config = loadConfig();
  if (!config.ai?.apiKey) throw new Error('尚未配置 AI API Key，请先在设置页填写后再试');

  const parsed = parseVideoUrl(rawInput);
  if (!parsed.ok) throw new Error(parsed.message);

  let target = parsed;
  if (target.shortUrl) {
    const finalUrl = await expandBilibiliShortLink(target.shortUrl);
    const reparsed = parseVideoUrl(finalUrl);
    if (!reparsed.ok || reparsed.platform !== 'bilibili' || !(reparsed.bvid || reparsed.aid)) {
      throw new Error('短链展开后没有定位到具体视频，请直接粘贴 BV 号');
    }
    target = reparsed;
  }

  const stateBefore = loadState();
  const alreadyProcessed = target.platform === 'bilibili'
    ? (stateBefore.processedBvids || []).includes(target.bvid)
    : (stateBefore.processedIds || []).includes(target.videoId);

  const startedAt = Date.now();
  const result = target.platform === 'bilibili'
    ? await summarizeBilibiliTarget(target, config)
    : await summarizeYoutubeTarget(target, config);

  await appendHistory({
    platform: result.platform,
    author: result.author,
    title: result.title,
    link: result.link,
    source: `🖐️ 手动总结 · ${result.source}`,
    summary: result.summary
  });

  // 手动总结过的视频计入去重池，避免定时巡检再推一遍
  await mutateJsonAsync(STATE_FILE, (st) => {
    if (result.platform === 'Bilibili') {
      st.processedBvids = Array.isArray(st.processedBvids) ? st.processedBvids : [];
      if (result.id && !st.processedBvids.includes(result.id)) st.processedBvids.push(result.id);
    } else {
      st.processedIds = Array.isArray(st.processedIds) ? st.processedIds : [];
      if (result.id && !st.processedIds.includes(result.id)) st.processedIds.push(result.id);
    }
    if (st.attempts && result.id) delete st.attempts[result.id];
    return st;
  });

  return { ...result, alreadyProcessed, elapsedMs: Date.now() - startedAt };
}

module.exports = {
  checkBilibili,
  checkYoutube,
  runAllChecks,
  processOutboxQueue,
  retryFailedPushes,
  isInspectionRunning,
  summarizeVideoByUrl,
  compressAudioBuffer,
  compressAudioStreamOrBuffer,
  fetchYoutubeTranscript,
  cleanVttTranscript
};
