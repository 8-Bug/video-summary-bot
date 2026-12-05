var globalConfig = {
  ai: {},
  feishu: {},
  bilibili: { upList: [] },
  youtube: { channels: [] }
};
// 只在首次进入时拉取配置，避免切换标签页把用户尚未保存的修改覆盖掉
var configLoadedOnce = false;

function switchTab(tab) {
  var views = { feed: 'view-feed', summarize: 'view-summarize', settings: 'view-settings', logs: 'view-logs' };
  Object.keys(views).forEach(function(key) {
    var view = document.getElementById(views[key]);
    if (!view) return;
    var active = tab === key;
    view.classList.toggle('active', active);
    view.style.display = active ? 'block' : 'none';
  });

  var navs = { feed: 'nav-feed', summarize: 'nav-summarize', settings: 'nav-settings', logs: 'nav-logs' };
  Object.keys(navs).forEach(function(key) {
    var nav = document.getElementById(navs[key]);
    if (nav) nav.classList.toggle('active', tab === key);
  });

  var kicker = document.getElementById('pageKicker');
  var pageTitle = document.getElementById('pageTitle');
  var pageDesc = document.getElementById('pageDesc');
  var saveBtn = document.getElementById('saveBtn');
  var runBtn = document.getElementById('runBtn');

  // 「立即检查更新」只在推送内容页出现，其它页签不占用顶部空间
  if (runBtn) runBtn.style.display = (tab === 'feed') ? 'inline-flex' : 'none';

  if (tab === 'feed') {
    if (kicker) kicker.innerText = 'Overview';
    if (pageTitle) pageTitle.innerText = '📢 推送内容';
    if (pageDesc) pageDesc.innerText = '查看最近巡检推送至飞书的视频与 AI 核心总结';
    if (saveBtn) saveBtn.style.display = 'none';
    loadHistoryList();
  } else if (tab === 'summarize') {
    if (kicker) kicker.innerText = 'Quick Summary';
    if (pageTitle) pageTitle.innerText = '⚡ 链接直接总结';
    if (pageDesc) pageDesc.innerText = '粘贴视频链接，立即生成 AI 总结（不依赖订阅列表）';
    if (saveBtn) saveBtn.style.display = 'none';
    var quickInput = document.getElementById('quickUrl');
    if (quickInput) quickInput.focus();
  } else if (tab === 'settings') {
    if (kicker) kicker.innerText = 'Configuration';
    if (pageTitle) pageTitle.innerText = '⚙️ 系统与订阅设置';
    if (pageDesc) pageDesc.innerText = '在此统一配置大模型、飞书通知及 B站 / YouTube 订阅清单';
    if (saveBtn) saveBtn.style.display = 'inline-flex';
    if (!configLoadedOnce) loadConfig();
  } else if (tab === 'logs') {
    if (kicker) kicker.innerText = 'Runtime';
    if (pageTitle) pageTitle.innerText = '📋 容器运行日志';
    if (pageDesc) pageDesc.innerText = '查看容器与后台巡检服务的实时运行输出 (stdout/stderr)';
    if (saveBtn) saveBtn.style.display = 'none';
    fetchHistoryLogs();
    if (document.getElementById('logAutoScroll') && document.getElementById('logAutoScroll').checked) {
      scrollLogsToBottom();
    }
  }

  // 切换后回到内容顶部，避免停留在上一页的滚动位置
  var mainEl = document.querySelector('main');
  if (mainEl && mainEl.scrollTo) mainEl.scrollTo({ top: 0, behavior: 'smooth' });
  window.scrollTo({ top: 0, behavior: 'smooth' });
}

async function loadHistoryList() {
  var container = document.getElementById('feedList');
  var countEl = document.getElementById('feedCount');
  if (!container) return;
  try {
    var res = await fetch('/api/history');
    var items = await res.json();
    if (countEl) countEl.innerText = (items && items.length) ? items.length + ' 条' : '';
    if (!items || items.length === 0) {
      container.innerHTML = '<div class="card px-6 py-14 text-center">' +
        '<div class="mx-auto grid h-16 w-16 place-items-center rounded-3xl bg-gradient-to-br from-indigo-50 to-violet-50 text-3xl">📭</div>' +
        '<p class="mt-4 text-sm font-semibold text-slate-700">还没有推送记录</p>' +
        '<p class="mt-1 text-xs text-slate-400">点击右上角「立即检查更新」，或等待定时巡检自动触发</p>' +
      '</div>';
      return;
    }
    container.innerHTML = items.map(function(item) {
      var isBili = item.platform === 'Bilibili';
      var summary = item.summary || '';
      return '<article class="feed-card card p-5 sm:p-6">' +
        '<div class="flex flex-wrap items-center justify-between gap-3">' +
          '<div class="flex min-w-0 items-center gap-2.5">' +
            '<span class="badge ' + (isBili ? 'badge-bili' : 'badge-yt') + '">' + escapeHtml(item.platform || '') + '</span>' +
            '<span class="truncate text-sm font-semibold text-slate-700">' + escapeHtml(item.author || '') + '</span>' +
          '</div>' +
          '<span class="text-[11px] font-medium tabular-nums text-slate-400">' + escapeHtml(item.time || '') + '</span>' +
        '</div>' +
        '<h4 class="mt-3 text-[15px] font-semibold leading-snug">' +
          '<a class="feed-title" href="' + escapeAttr(item.link || '#') + '" target="_blank" rel="noopener noreferrer">' +
            escapeHtml(item.title || '无标题') + ' <span class="arrow">↗</span>' +
          '</a>' +
        '</h4>' +
        '<div class="summary-box">' +
          '<div class="summary-wrap">' +
            '<div class="summary-text">' + escapeHtml(summary) + '</div>' +
          '</div>' +
          '<button type="button" class="expand-btn" onclick="toggleSummary(this)" hidden>展开全文 <span>⌄</span></button>' +
        '</div>' +
      '</article>';
    }).join('');

    // 仅当内容确实被裁切时才显示「展开全文」
    var wraps = container.querySelectorAll('.summary-wrap');
    for (var i = 0; i < wraps.length; i++) {
      var textEl = wraps[i].querySelector('.summary-text');
      var btn = wraps[i].parentElement.querySelector('.expand-btn');
      if (textEl && btn && textEl.scrollHeight > textEl.clientHeight + 2) {
        wraps[i].classList.add('clamped');
        btn.hidden = false;
      }
    }
  } catch (e) {
    if (countEl) countEl.innerText = '';
    container.innerHTML = '<div class="card p-6 text-sm font-medium text-rose-600">加载失败：' + escapeHtml(e.message) + '</div>';
  }
}

function toggleSummary(btn) {
  var card = btn.closest('article');
  var wrap = card ? card.querySelector('.summary-wrap') : null;
  if (!wrap) return;
  var expanded = wrap.classList.toggle('expanded');
  btn.innerHTML = expanded ? '收起 <span>⌃</span>' : '展开全文 <span>⌄</span>';
}

// ==================== 巡检时间/频率交互逻辑 ====================
function parseCronToSchedule(cron) {
  var expr = (cron || '').trim();
  var select = document.getElementById('scheduleType');
  var dailyInput = document.getElementById('dailyTimeInput');
  var minInput = document.getElementById('customMinutesInput');
  var rawCronInput = document.getElementById('cronExpr');

  if (rawCronInput) rawCronInput.value = expr;

  if (expr === '*/15 * * * *') {
    if (select) select.value = '15m';
  } else if (expr === '*/30 * * * *') {
    if (select) select.value = '30m';
  } else if (expr === '0 * * * *') {
    if (select) select.value = '1h';
  } else if (expr === '0 */2 * * *') {
    if (select) select.value = '2h';
  } else if (expr === '0 */6 * * *') {
    if (select) select.value = '6h';
  } else {
    var dailyMatch = expr.match(/^(\d{1,2})\s+(\d{1,2})\s+\*\s+\*\s+\*$/);
    var minMatch = expr.match(/^\*\/(\d+)\s+\*\s+\*\s+\*\s+\*$/);

    if (dailyMatch) {
      if (select) select.value = 'daily';
      var mm = String(dailyMatch[1]).padStart(2, '0');
      var hh = String(dailyMatch[2]).padStart(2, '0');
      if (dailyInput) dailyInput.value = hh + ':' + mm;
    } else if (minMatch) {
      if (select) select.value = 'custom_minutes';
      if (minInput) minInput.value = minMatch[1];
    } else {
      if (select) select.value = 'custom_cron';
    }
  }

  onScheduleTypeChange(false);
}

function onScheduleTypeChange(syncCron) {
  if (syncCron === undefined) syncCron = true;
  var select = document.getElementById('scheduleType');
  if (!select) return;
  var type = select.value;

  var dailyBox = document.getElementById('dailyTimeBox');
  var minBox = document.getElementById('customMinutesBox');
  var customCronBox = document.getElementById('customCronBox');

  if (dailyBox) dailyBox.classList.toggle('hidden', type !== 'daily');
  if (minBox) minBox.classList.toggle('hidden', type !== 'custom_minutes');
  if (customCronBox) customCronBox.classList.toggle('hidden', type !== 'custom_cron');

  if (syncCron) {
    updateScheduleCron();
  } else {
    updatePreviewLabel();
  }
}

function updateScheduleCron() {
  var select = document.getElementById('scheduleType');
  var rawCronInput = document.getElementById('cronExpr');
  if (!select || !rawCronInput) return;

  var type = select.value;
  var targetCron = '*/15 * * * *';

  if (type === '15m') targetCron = '*/15 * * * *';
  else if (type === '30m') targetCron = '*/30 * * * *';
  else if (type === '1h') targetCron = '0 * * * *';
  else if (type === '2h') targetCron = '0 */2 * * *';
  else if (type === '6h') targetCron = '0 */6 * * *';
  else if (type === 'daily') {
    var timeVal = (document.getElementById('dailyTimeInput') && document.getElementById('dailyTimeInput').value) || '09:00';
    var parts = timeVal.split(':');
    var h = parseInt(parts[0], 10) || 0;
    var m = parseInt(parts[1], 10) || 0;
    targetCron = m + ' ' + h + ' * * *';
  } else if (type === 'custom_minutes') {
    var minInput = document.getElementById('customMinutesInput');
    var minVal = parseInt(minInput && minInput.value, 10) || 15;
    if (minVal < 1) minVal = 1;
    // cron 的 "*/N" 只能表达 0-59 的分钟步长，超过 59 会被 node-cron 静默改写成每小时一次
    if (minVal > 59) {
      minVal = 59;
      if (minInput) minInput.value = '59';
      showAlert('最小巡检间隔最多 59 分钟；更长的周期请选择「每 2 小时 / 每 6 小时」，或直接填写 cron 表达式', false);
    }
    targetCron = '*/' + minVal + ' * * * *';
  } else if (type === 'custom_cron') {
    targetCron = rawCronInput.value.trim() || '*/15 * * * *';
  }

  rawCronInput.value = targetCron;
  updatePreviewLabel();
}

function onRawCronChange() {
  updatePreviewLabel();
}

function updatePreviewLabel() {
  var preview = document.getElementById('cronHumanPreview');
  var select = document.getElementById('scheduleType');
  if (!preview || !select) return;

  var type = select.value;
  if (type === '15m') preview.innerText = '每 15 分钟巡检一次';
  else if (type === '30m') preview.innerText = '每 30 分钟巡检一次';
  else if (type === '1h') preview.innerText = '每 1 小时整点巡检一次';
  else if (type === '2h') preview.innerText = '每 2 小时巡检一次';
  else if (type === '6h') preview.innerText = '每 6 小时巡检一次';
  else if (type === 'daily') {
    var timeVal = (document.getElementById('dailyTimeInput') && document.getElementById('dailyTimeInput').value) || '09:00';
    preview.innerText = '每天 ' + timeVal + ' 准时巡检';
  } else if (type === 'custom_minutes') {
    var minVal = (document.getElementById('customMinutesInput') && document.getElementById('customMinutesInput').value) || '15';
    preview.innerText = '每 ' + minVal + ' 分钟巡检一次';
  } else {
    var raw = (document.getElementById('cronExpr') && document.getElementById('cronExpr').value) || '*/15 * * * *';
    preview.innerText = '高级表达式: ' + raw;
  }
}

async function loadConfig() {
  try {
    var res = await fetch('/api/config');
    globalConfig = await res.json();

    if (!globalConfig.bilibili) globalConfig.bilibili = { upList: [] };
    if (!globalConfig.bilibili.upList) globalConfig.bilibili.upList = [];
    if (!globalConfig.youtube) globalConfig.youtube = { channels: [] };
    if (!globalConfig.youtube.channels) globalConfig.youtube.channels = [];
    if (!globalConfig.ai) globalConfig.ai = {};
    if (!globalConfig.feishu) globalConfig.feishu = {};
    
    var setVal = function(id, val) {
      var el = document.getElementById(id);
      if (el) el.value = val || '';
    };

    setVal('aiBaseUrl', globalConfig.ai.baseUrl);
    setVal('aiApiKey', globalConfig.ai.apiKey);
    setVal('aiModel', globalConfig.ai.model);
    setVal('aiPrompt', globalConfig.ai.prompt || '你是一个专业的视频内容总结助手。请用清晰的中文结构化总结以下内容，包括：核心要点、主要内容概述、适合人群。');

    setVal('feishuWebhook', globalConfig.feishu.webhookUrl);
    parseCronToSchedule(globalConfig.cron || '*/15 * * * *');

    var feishuCheck = document.getElementById('feishuEnabled');
    if (feishuCheck) feishuCheck.checked = globalConfig.feishu.enabled !== false;

    var biliCheck = document.getElementById('bilibiliEnabled');
    if (biliCheck) biliCheck.checked = globalConfig.bilibili.enabled !== false;
    setVal('bilibiliCookie', globalConfig.bilibili.cookie);
    renderBilibiliList();

    var ytCheck = document.getElementById('youtubeEnabled');
    if (ytCheck) ytCheck.checked = globalConfig.youtube.enabled !== false;
    setVal('youtubeCookie', globalConfig.youtube.cookie);
    renderYoutubeList();
    configLoadedOnce = true;
  } catch (e) {
    showAlert('加载配置失败: ' + e.message, false);
  }
}

function renderBilibiliList() {
  var container = document.getElementById('bilibiliList');
  if (!container) return;
  var list = globalConfig.bilibili.upList || [];
  if (list.length === 0) {
    container.innerHTML = '<div class="rounded-xl border border-dashed border-slate-200 px-3 py-6 text-center text-xs text-slate-400">暂未添加 B站 UP主</div>';
    return;
  }
  container.innerHTML = list.map(function(up, idx) {
    return '<div class="list-row">' +
      '<input type="text" value="' + escapeAttr(up.name || '') + '" onchange="updateBilibili(' + idx + ', \'name\', this.value)" class="list-input list-input-name" placeholder="UP主昵称">' +
      '<input type="text" value="' + escapeAttr(up.uid || '') + '" onchange="updateBilibili(' + idx + ', \'uid\', this.value)" class="list-input" placeholder="UID 或 空间链接">' +
      '<button type="button" title="根据UID/链接重新识别昵称" onclick="resolveSingleBilibili(' + idx + ')" class="icon-btn resolve">🔍</button>' +
      '<button type="button" title="删除" onclick="removeBilibili(' + idx + ')" class="icon-btn remove">✕</button>' +
    '</div>';
  }).join('');
}

async function autoAddBilibili() {
  var inputEl = document.getElementById('bilibiliAutoInput');
  var btn = document.getElementById('bilibiliAutoBtn');
  var val = inputEl ? inputEl.value.trim() : '';
  if (!val) {
    showAlert('请先粘贴 B站 UP 主主页链接、视频链接或 UID！', false);
    return;
  }

  var origBtnText = btn ? btn.innerHTML : '';
  if (btn) {
    btn.disabled = true;
    btn.innerHTML = '<span>⏳</span> 识别中...';
  }

  try {
    var res = await fetch('/api/resolve/bilibili?input=' + encodeURIComponent(val));
    var data = await res.json();
    if (!data.success) throw new Error(data.message || '识别失败');

    if (!globalConfig.bilibili) globalConfig.bilibili = {};
    if (!globalConfig.bilibili.upList) globalConfig.bilibili.upList = [];

    var exists = globalConfig.bilibili.upList.some(function(item) {
      return String(item.uid) === String(data.uid);
    });
    if (exists) {
      showAlert('UP 主「' + data.name + '」(UID: ' + data.uid + ') 已在清单中，请勿重复添加！', false);
      return;
    }

    globalConfig.bilibili.upList.push({ name: data.name, uid: data.uid });
    renderBilibiliList();
    if (inputEl) inputEl.value = '';
    showAlert('成功识别并添加 UP 主：' + data.name + ' (UID: ' + data.uid + ')，请点击右上角「保存配置」', true);
  } catch (err) {
    showAlert('识别失败: ' + err.message, false);
  } finally {
    if (btn) {
      btn.disabled = false;
      btn.innerHTML = origBtnText;
    }
  }
}

async function resolveSingleBilibili(idx) {
  var item = globalConfig.bilibili && globalConfig.bilibili.upList && globalConfig.bilibili.upList[idx];
  if (!item || !item.uid) {
    showAlert('请先填入 UID 或空间主页链接', false);
    return;
  }
  try {
    var res = await fetch('/api/resolve/bilibili?input=' + encodeURIComponent(item.uid));
    var data = await res.json();
    if (!data.success) throw new Error(data.message || '识别失败');
    item.name = data.name;
    item.uid = data.uid;
    renderBilibiliList();
    showAlert('识别成功，已更新昵称：' + data.name, true);
  } catch (err) {
    showAlert('识别失败: ' + err.message, false);
  }
}

function updateBilibili(idx, field, val) {
  if (globalConfig.bilibili && globalConfig.bilibili.upList && globalConfig.bilibili.upList[idx]) {
    globalConfig.bilibili.upList[idx][field] = val;
  }
}

function addBilibili() {
  if (!globalConfig.bilibili) globalConfig.bilibili = {};
  if (!globalConfig.bilibili.upList) globalConfig.bilibili.upList = [];
  globalConfig.bilibili.upList.push({ name: '', uid: '' });
  renderBilibiliList();
}

function removeBilibili(idx) {
  if (globalConfig.bilibili && globalConfig.bilibili.upList) {
    globalConfig.bilibili.upList.splice(idx, 1);
    renderBilibiliList();
  }
}

function renderYoutubeList() {
  var container = document.getElementById('youtubeList');
  if (!container) return;
  var list = globalConfig.youtube.channels || [];
  if (list.length === 0) {
    container.innerHTML = '<div class="rounded-xl border border-dashed border-slate-200 px-3 py-6 text-center text-xs text-slate-400">暂未添加 YouTube 频道</div>';
    return;
  }
  container.innerHTML = list.map(function(ch, idx) {
    return '<div class="list-row">' +
      '<input type="text" value="' + escapeAttr(ch.name || '') + '" onchange="updateYoutube(' + idx + ', \'name\', this.value)" class="list-input list-input-name" placeholder="频道名称">' +
      '<input type="text" value="' + escapeAttr(ch.channelId || '') + '" onchange="updateYoutube(' + idx + ', \'channelId\', this.value)" class="list-input" placeholder="Channel ID / @句柄 / 链接">' +
      '<button type="button" title="根据链接/@句柄重新识别名称" onclick="resolveSingleYoutube(' + idx + ')" class="icon-btn resolve">🔍</button>' +
      '<button type="button" title="删除" onclick="removeYoutube(' + idx + ')" class="icon-btn remove">✕</button>' +
    '</div>';
  }).join('');
}

async function autoAddYoutube() {
  var inputEl = document.getElementById('youtubeAutoInput');
  var btn = document.getElementById('youtubeAutoBtn');
  var val = inputEl ? inputEl.value.trim() : '';
  if (!val) {
    showAlert('请先粘贴 YouTube 频道主页链接、视频链接或 @句柄！', false);
    return;
  }

  var origBtnText = btn ? btn.innerHTML : '';
  if (btn) {
    btn.disabled = true;
    btn.innerHTML = '<span>⏳</span> 识别中...';
  }

  try {
    var res = await fetch('/api/resolve/youtube?input=' + encodeURIComponent(val));
    var data = await res.json();
    if (!data.success) throw new Error(data.message || '识别失败');

    if (!globalConfig.youtube) globalConfig.youtube = {};
    if (!globalConfig.youtube.channels) globalConfig.youtube.channels = [];

    var exists = globalConfig.youtube.channels.some(function(item) {
      return item.channelId === data.channelId;
    });
    if (exists) {
      showAlert('频道「' + data.name + '」已在清单中，请勿重复添加！', false);
      return;
    }

    globalConfig.youtube.channels.push({ name: data.name, channelId: data.channelId });
    renderYoutubeList();
    if (inputEl) inputEl.value = '';
    showAlert('成功识别并添加 YouTube 频道：' + data.name + ' (' + data.channelId + ')，请点击右上角「保存配置」', true);
  } catch (err) {
    showAlert('识别失败: ' + err.message, false);
  } finally {
    if (btn) {
      btn.disabled = false;
      btn.innerHTML = origBtnText;
    }
  }
}

async function resolveSingleYoutube(idx) {
  var item = globalConfig.youtube && globalConfig.youtube.channels && globalConfig.youtube.channels[idx];
  if (!item || !item.channelId) {
    showAlert('请先填入 Channel ID、@句柄 或频道主页链接', false);
    return;
  }
  try {
    var res = await fetch('/api/resolve/youtube?input=' + encodeURIComponent(item.channelId));
    var data = await res.json();
    if (!data.success) throw new Error(data.message || '识别失败');
    item.name = data.name;
    item.channelId = data.channelId;
    renderYoutubeList();
    showAlert('识别成功，已更新频道：' + data.name, true);
  } catch (err) {
    showAlert('识别失败: ' + err.message, false);
  }
}

function updateYoutube(idx, field, val) {
  if (globalConfig.youtube && globalConfig.youtube.channels && globalConfig.youtube.channels[idx]) {
    globalConfig.youtube.channels[idx][field] = val;
  }
}

function addYoutube() {
  if (!globalConfig.youtube) globalConfig.youtube = {};
  if (!globalConfig.youtube.channels) globalConfig.youtube.channels = [];
  globalConfig.youtube.channels.push({ name: '', channelId: '' });
  renderYoutubeList();
}

function removeYoutube(idx) {
  if (globalConfig.youtube && globalConfig.youtube.channels) {
    globalConfig.youtube.channels.splice(idx, 1);
    renderYoutubeList();
  }
}

async function saveConfig() {
  updateScheduleCron();
  var getVal = function(id) {
    var el = document.getElementById(id);
    return el ? el.value.trim() : '';
  };
  // 敏感字段：原样提交掩码表示"保持不变"，提交空串表示"明确清空"（后端按此语义处理）
  var readSecret = function(id, fallback) {
    var el = document.getElementById(id);
    return el ? el.value.trim() : (fallback || '');
  };

  globalConfig.ai.apiKey = readSecret('aiApiKey', globalConfig.ai.apiKey);
  var baseUrlVal = getVal('aiBaseUrl');
  if (baseUrlVal) {
    globalConfig.ai.baseUrl = baseUrlVal;
  }
  var modelVal = getVal('aiModel');
  if (modelVal) {
    globalConfig.ai.model = modelVal;
  }
  globalConfig.feishu.webhookUrl = readSecret('feishuWebhook', globalConfig.feishu.webhookUrl);
  globalConfig.feishu.enabled = document.getElementById('feishuEnabled')
    ? document.getElementById('feishuEnabled').checked
    : globalConfig.feishu.enabled !== false;
  var promptVal = getVal('aiPrompt');
  if (promptVal) {
    globalConfig.ai.prompt = promptVal;
  }

  var cronVal = getVal('cronExpr');
  if (cronVal) {
    globalConfig.cron = cronVal;
  }

  var biliCheck = document.getElementById('bilibiliEnabled');
  globalConfig.bilibili.enabled = biliCheck ? biliCheck.checked : globalConfig.bilibili.enabled !== false;
  globalConfig.bilibili.cookie = readSecret('bilibiliCookie', globalConfig.bilibili.cookie);

  var ytCheck = document.getElementById('youtubeEnabled');
  globalConfig.youtube.enabled = ytCheck ? ytCheck.checked : globalConfig.youtube.enabled !== false;
  globalConfig.youtube.cookie = readSecret('youtubeCookie', globalConfig.youtube.cookie);

  try {
    var res = await fetch('/api/config', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(globalConfig)
    });
    var data = await res.json();
    showAlert(data.message, data.success);
    if (data.success) {
      // 重新拉取一次，让输入框回到脱敏状态，避免把掩码当成真实值继续编辑
      await loadConfig();
    }
  } catch (e) {
    showAlert('保存失败: ' + e.message, false);
  }
}

async function runNow() {
  try {
    var res = await fetch('/api/run-now', { method: 'POST' });
    var data = await res.json();
    showAlert(data.message, data.success);
    setTimeout(loadHistoryList, 3000);
  } catch (e) {
    showAlert('请求失败: ' + e.message, false);
  }
}

function showAlert(msg, success) {
  var box = document.getElementById('alertBox');
  if (!box) return;
  box.className = 'alert ' + (success ? 'alert-ok' : 'alert-err');
  box.innerText = msg;
  box.classList.remove('hidden');
  clearTimeout(showAlert._timer);
  showAlert._timer = setTimeout(function() { box.classList.add('hidden'); }, 4000);
}

// ----------------- 容器日志功能管理 -----------------
var logsCache = [];
var logEventSource = null;

function initLogStream() {
  if (window.EventSource) {
    try {
      if (logEventSource) {
        logEventSource.close();
      }
      logEventSource = new EventSource('/api/logs/stream');
      
      logEventSource.onopen = function() {
        updateLogConnectionBadge(true);
      };

      logEventSource.onmessage = function(event) {
        try {
          var payload = JSON.parse(event.data);
          if (payload.type === 'init' && Array.isArray(payload.logs)) {
            logsCache = payload.logs;
            renderLogs();
          } else if (payload.message !== undefined) {
            logsCache.push(payload);
            if (logsCache.length > 1000) logsCache.shift();
            appendSingleLogToTerminal(payload);
          }
        } catch (err) {
          console.error('解析实时日志流失败', err);
        }
      };

      logEventSource.onerror = function() {
        updateLogConnectionBadge(false);
      };
    } catch (e) {
      console.error('初始化 SSE 失败', e);
      updateLogConnectionBadge(false);
    }
  } else {
    setInterval(fetchHistoryLogs, 5000);
  }
}

function updateLogConnectionBadge(connected) {
  var badge = document.getElementById('logConnectionStatus');
  var dot = document.getElementById('logLiveDot');
  if (badge) {
    if (connected) {
      badge.innerHTML = '<span class="w-2 h-2 rounded-full bg-emerald-400 animate-ping"></span>实时流连接正常';
      badge.className = 'flex items-center gap-1.5 text-emerald-400';
    } else {
      badge.innerHTML = '<span class="w-2 h-2 rounded-full bg-amber-400"></span>重新连接中...';
      badge.className = 'flex items-center gap-1.5 text-amber-400';
    }
  }
  if (dot) {
    dot.className = connected ? 'w-2 h-2 rounded-full bg-emerald-400 animate-pulse' : 'w-2 h-2 rounded-full bg-amber-400';
  }
}

async function fetchHistoryLogs() {
  try {
    var res = await fetch('/api/logs?limit=500');
    var data = await res.json();
    if (data && Array.isArray(data.logs)) {
      // 与服务端快照合并，而不是直接覆盖：否则刚通过 SSE 追加的实时日志会被冲掉
      var seen = {};
      var merged = data.logs.concat(logsCache).filter(function (item) {
        if (!item || seen[item.id]) return false;
        seen[item.id] = true;
        return true;
      });
      merged.sort(function (a, b) { return (a.timestamp || '') < (b.timestamp || '') ? -1 : 1; });
      logsCache = merged.slice(-1000);
      renderLogs();
    }
  } catch (err) {
    console.error('获取容器历史日志失败:', err);
  }
}

async function clearLogs() {
  if (!confirm('确定清空当前容器日志缓冲区吗？')) return;
  try {
    var res = await fetch('/api/logs', { method: 'DELETE' });
    var data = await res.json();
    logsCache = [];
    renderLogs();
    showAlert(data.message || '日志已清空', true);
  } catch (err) {
    showAlert('清空日志失败: ' + err.message, false);
  }
}

function setLogQuickFilter(keyword) {
  var input = document.getElementById('logFilterInput');
  if (input) {
    input.value = keyword;
    renderLogs();
  }
}

function resetLogFilters() {
  var input = document.getElementById('logFilterInput');
  var levelSelect = document.getElementById('logLevelFilter');
  if (input) input.value = '';
  if (levelSelect) levelSelect.value = 'all';
  renderLogs();
}

function copyCurrentLogs() {
  var filtered = getFilteredLogs();
  if (filtered.length === 0) {
    showAlert('当前没有可复制的日志', false);
    return;
  }
  var text = filtered.map(function(e) {
    return '[' + (e.time || '') + '] [' + (e.level || 'INFO').toUpperCase() + '] ' + (e.message || '');
  }).join('\n');

  if (navigator.clipboard && navigator.clipboard.writeText) {
    navigator.clipboard.writeText(text).then(function() {
      showAlert('已成功复制 ' + filtered.length + ' 条日志到剪贴板！', true);
    }).catch(function() {
      fallbackCopyText(text, filtered.length);
    });
  } else {
    fallbackCopyText(text, filtered.length);
  }
}

function fallbackCopyText(text, count) {
  var textarea = document.createElement('textarea');
  textarea.value = text;
  textarea.style.position = 'fixed';
  textarea.style.opacity = '0';
  document.body.appendChild(textarea);
  textarea.select();
  try {
    document.execCommand('copy');
    showAlert('已成功复制 ' + count + ' 条日志到剪贴板！', true);
  } catch (err) {
    showAlert('复制失败，请手动在控制台中选中复制', false);
  }
  document.body.removeChild(textarea);
}

function getFilteredLogs() {
  var keyword = (document.getElementById('logFilterInput') && document.getElementById('logFilterInput').value || '').trim().toLowerCase();
  var level = (document.getElementById('logLevelFilter') && document.getElementById('logLevelFilter').value) || 'all';

  return logsCache.filter(function(entry) {
    if (level !== 'all' && entry.level !== level) return false;
    if (keyword) {
      var fullText = ((entry.time || '') + ' ' + (entry.message || '')).toLowerCase();
      if (fullText.indexOf(keyword) === -1) return false;
    }
    return true;
  });
}

function escapeHtml(str) {
  if (!str) return '';
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#039;');
}

// 用于 HTML 属性值（在 escapeHtml 基础上转义反引号）
function escapeAttr(str) {
  return escapeHtml(str).replace(/`/g, '&#096;');
}

function formatLogEntryHtml(entry) {
  var levelClass = 'text-slate-300';
  var badgeClass = 'bg-slate-800/80 text-slate-300 border-slate-700/80';
  var accent = 'border-slate-800';
  var levelUpper = (entry.level || 'INFO').toUpperCase();

  if (entry.level === 'success') {
    levelClass = 'text-emerald-300';
    badgeClass = 'bg-emerald-950/70 text-emerald-300 border-emerald-800/80';
    accent = 'border-emerald-500/60';
  } else if (entry.level === 'warn') {
    levelClass = 'text-amber-300';
    badgeClass = 'bg-amber-950/60 text-amber-300 border-amber-800/60';
    accent = 'border-amber-500/60';
  } else if (entry.level === 'error') {
    levelClass = 'text-rose-400 font-semibold';
    badgeClass = 'bg-rose-950/60 text-rose-300 border-rose-800';
    accent = 'border-rose-500/70';
  } else {
    accent = 'border-sky-500/30';
  }

  var msgHtml = escapeHtml(entry.message || '');
  msgHtml = msgHtml.replace(/(\[[^\]]+\])/g, '<span class="text-sky-300 font-medium">$1</span>');

  return '<div class="log-row flex items-start gap-2.5 py-1 pl-2.5 pr-2 hover:bg-white/[0.04] ' + accent + '">' +
    '<span class="text-slate-500 text-[11px] select-none flex-shrink-0 tabular-nums">' + escapeHtml(entry.time || '') + '</span>' +
    '<span class="text-[9.5px] px-1.5 py-0.5 rounded border uppercase font-bold tracking-wider flex-shrink-0 ' + badgeClass + '">' + escapeHtml(levelUpper) + '</span>' +
    '<span class="flex-1 break-words whitespace-pre-wrap font-mono leading-relaxed ' + levelClass + '">' + msgHtml + '</span>' +
  '</div>';
}

// 快捷筛选标签的激活态
function updateChipStates() {
  var input = document.getElementById('logFilterInput');
  var keyword = input ? input.value.trim() : '';
  var chips = document.querySelectorAll('#view-logs [data-keyword]');
  for (var i = 0; i < chips.length; i++) {
    chips[i].classList.toggle('active', chips[i].getAttribute('data-keyword') === keyword);
  }
}

// 智能滚屏状态追踪
var isUserScrolledUp = false;

function handleLogTerminalScroll() {
  var terminal = document.getElementById('logTerminal');
  var promptBtn = document.getElementById('newLogsPromptBtn');
  if (!terminal) return;

  var distanceFromBottom = terminal.scrollHeight - terminal.scrollTop - terminal.clientHeight;
  isUserScrolledUp = distanceFromBottom > 40;

  if (!isUserScrolledUp && promptBtn) {
    promptBtn.classList.add('hidden');
  }
}

function onAutoScrollToggle() {
  var autoScroll = document.getElementById('logAutoScroll');
  if (autoScroll && autoScroll.checked) {
    isUserScrolledUp = false;
    scrollLogsToBottom(true);
  }
}

function scrollLogsToBottom(force) {
  var terminal = document.getElementById('logTerminal');
  var promptBtn = document.getElementById('newLogsPromptBtn');
  if (terminal) {
    terminal.scrollTop = terminal.scrollHeight;
  }
  if (force) {
    isUserScrolledUp = false;
    if (promptBtn) promptBtn.classList.add('hidden');
  }
}

function renderLogs() {
  var terminal = document.getElementById('logTerminal');
  var counter = document.getElementById('logCounter');
  if (!terminal) return;

  updateChipStates();

  var filtered = getFilteredLogs();
  if (counter) {
    counter.innerText = '显示 ' + filtered.length + ' / ' + logsCache.length + ' 条';
  }

  if (filtered.length === 0) {
    terminal.innerHTML = '<div class="log-empty p-6 text-center italic text-slate-500">暂无符合条件的日志记录</div>';
    return;
  }

  terminal.innerHTML = filtered.map(formatLogEntryHtml).join('');

  var autoScroll = document.getElementById('logAutoScroll');
  if (autoScroll && autoScroll.checked && !isUserScrolledUp) {
    scrollLogsToBottom(false);
  }
}

function appendSingleLogToTerminal(entry) {
  var terminal = document.getElementById('logTerminal');
  var counter = document.getElementById('logCounter');
  var promptBtn = document.getElementById('newLogsPromptBtn');
  if (!terminal) return;

  var keyword = (document.getElementById('logFilterInput') && document.getElementById('logFilterInput').value || '').trim().toLowerCase();
  var level = (document.getElementById('logLevelFilter') && document.getElementById('logLevelFilter').value) || 'all';

  if (level !== 'all' && entry.level !== level) return;
  if (keyword) {
    var fullText = ((entry.time || '') + ' ' + (entry.message || '')).toLowerCase();
    if (fullText.indexOf(keyword) === -1) return;
  }

  if (terminal.querySelector('.log-empty')) {
    terminal.innerHTML = '';
  }

  var div = document.createElement('div');
  div.innerHTML = formatLogEntryHtml(entry);
  var logItem = div.firstElementChild;
  if (logItem) {
    terminal.appendChild(logItem);
  }
  // 只保留最近 1000 行，避免长时间挂机后 DOM 无限膨胀
  while (terminal.children.length > 1000) {
    terminal.removeChild(terminal.firstElementChild);
  }

  if (counter) {
    var filtered = getFilteredLogs();
    counter.innerText = '显示 ' + filtered.length + ' / ' + logsCache.length + ' 条';
  }

  var autoScroll = document.getElementById('logAutoScroll');
  if (autoScroll && autoScroll.checked) {
    if (!isUserScrolledUp) {
      scrollLogsToBottom(false);
    } else if (promptBtn) {
      promptBtn.classList.remove('hidden');
    }
  }
}

// ==================== 快速总结（粘贴链接立即总结） ====================
var lastQuickResult = null;
var quickStatusTimer = null;

function setQuickStatus(text, tone) {
  var el = document.getElementById('quickStatus');
  if (!el) return;
  if (!text) { el.classList.add('hidden'); return; }
  el.classList.remove('hidden');
  el.className = 'mt-3 text-xs font-medium ' + (tone === 'error' ? 'text-rose-600' : tone === 'success' ? 'text-emerald-600' : 'text-slate-500');
  el.innerText = text;
}

function renderQuickResult(data) {
  var container = document.getElementById('quickResult');
  if (!container) return;
  var isBili = data.platform === 'Bilibili';
  var seconds = ((data.elapsedMs || 0) / 1000).toFixed(1);
  container.innerHTML =
    '<article class="feed-card card p-5 sm:p-6">' +
      '<div class="flex flex-wrap items-center justify-between gap-3">' +
        '<div class="flex min-w-0 items-center gap-2.5">' +
          '<span class="badge ' + (isBili ? 'badge-bili' : 'badge-yt') + '">' + escapeHtml(data.platform || '') + '</span>' +
          '<span class="truncate text-sm font-semibold text-slate-700">' + escapeHtml(data.author || '未知作者') + '</span>' +
        '</div>' +
        '<span class="text-[11px] font-medium tabular-nums text-slate-400">' + escapeHtml(seconds) + 's · ' + escapeHtml(data.source || '') + '</span>' +
      '</div>' +
      '<h4 class="mt-3 text-[15px] font-semibold leading-snug">' +
        '<a class="feed-title" href="' + escapeAttr(data.link || '#') + '" target="_blank" rel="noopener noreferrer">' +
          escapeHtml(data.title || '无标题') + ' <span class="arrow">↗</span>' +
        '</a>' +
      '</h4>' +
      '<div class="summary-box">' +
        '<div class="summary-wrap">' +
          '<div class="summary-text">' + escapeHtml(data.summary || '') + '</div>' +
        '</div>' +
        '<button type="button" class="expand-btn" onclick="toggleSummary(this)" hidden>展开全文 <span>⌄</span></button>' +
      '</div>' +
      '<div class="mt-4 flex flex-wrap items-center gap-2">' +
        '<button type="button" id="quickPushBtn" class="btn btn-ghost btn-sm" onclick="pushQuickResult()">📨 推送到飞书</button>' +
        '<span id="quickPushStatus" class="text-[11px] text-slate-400"></span>' +
      '</div>' +
      (data.alreadyProcessed ? '<p class="mt-2 text-[11px] text-slate-400">该视频此前已总结过，本次仍按你的要求重新生成。</p>' : '') +
    '</article>';

  var textEl = container.querySelector('.summary-text');
  var wrap = container.querySelector('.summary-wrap');
  var expandBtn = container.querySelector('.expand-btn');
  if (textEl && wrap && expandBtn && textEl.scrollHeight > textEl.clientHeight + 2) {
    wrap.classList.add('clamped');
    expandBtn.hidden = false;
  }
}

async function runQuickSummary() {
  var input = document.getElementById('quickUrl');
  var btn = document.getElementById('quickBtn');
  var resultBox = document.getElementById('quickResult');
  var url = input ? input.value.trim() : '';
  if (!url) { setQuickStatus('请先粘贴视频链接或 BV 号', 'error'); return; }

  lastQuickResult = null;
  if (resultBox) resultBox.innerHTML = '';
  if (btn) { btn.disabled = true; btn.innerHTML = '<span>⏳</span> 总结中…'; }

  var startedAt = Date.now();
  setQuickStatus('正在处理：抓取字幕 / 转写音频 / 调用 AI，通常 10 秒到 3 分钟…');
  quickStatusTimer = setInterval(function () {
    setQuickStatus('正在处理… 已用时 ' + Math.round((Date.now() - startedAt) / 1000) + ' 秒');
  }, 1000);

  try {
    var res = await fetch('/api/summarize', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url: url })
    });
    var data = await res.json();
    if (!data.success) throw new Error(data.message || '总结失败');
    lastQuickResult = data;
    renderQuickResult(data);
    setQuickStatus('完成《' + (data.title || '') + '》，用时 ' + ((data.elapsedMs || 0) / 1000).toFixed(1) + ' 秒', 'success');
    loadHistoryList();
  } catch (e) {
    setQuickStatus('失败：' + e.message, 'error');
  } finally {
    if (quickStatusTimer) { clearInterval(quickStatusTimer); quickStatusTimer = null; }
    if (btn) { btn.disabled = false; btn.innerHTML = '<span>✨</span> 开始总结'; }
  }
}

async function pushQuickResult() {
  if (!lastQuickResult) return;
  var btn = document.getElementById('quickPushBtn');
  var status = document.getElementById('quickPushStatus');
  if (btn) btn.disabled = true;
  if (status) status.innerText = '推送中…';
  try {
    var res = await fetch('/api/summarize/push', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        platform: lastQuickResult.platform,
        title: lastQuickResult.title,
        author: lastQuickResult.author,
        link: lastQuickResult.link,
        source: lastQuickResult.source,
        summary: lastQuickResult.summary
      })
    });
    var data = await res.json();
    if (!data.success) throw new Error(data.message || '推送失败');
    if (status) status.innerText = '已推送到飞书';
  } catch (e) {
    if (status) status.innerText = '推送失败：' + e.message;
  } finally {
    if (btn) btn.disabled = false;
  }
}

document.addEventListener('DOMContentLoaded', function() {
  loadConfig();
  loadHistoryList();
  initLogStream();
  var quickInput = document.getElementById('quickUrl');
  if (quickInput) {
    quickInput.addEventListener('keydown', function (e) {
      if (e.key === 'Enter') { e.preventDefault(); runQuickSummary(); }
    });
  }
});

