// 纯逻辑自测：不联网、不写业务数据，用于回归本轮修复的关键行为
// 运行：docker exec video-summary-bot node /app/tests/selftest.js
const assert = require('assert');
const utils = require('../utils.js');

let passed = 0;
const failures = [];

async function check(name, fn) {
  try {
    await fn();
    passed += 1;
    console.log(`  ok  ${name}`);
  } catch (e) {
    failures.push(`${name}: ${e.message}`);
    console.log(`FAIL  ${name}\n      ${e.message}`);
  }
}

async function main() {
  console.log('\n[1] Cron 校验');
  await check('常规表达式通过', () => {
    assert.strictEqual(utils.validateCronExpression('*/15 * * * *'), null);
    assert.strictEqual(utils.validateCronExpression('0 */2 * * *'), null);
    assert.strictEqual(utils.validateCronExpression('30 9 * * 1-5'), null);
  });
  await check('语法错误被拦下', () => {
    assert.ok(utils.validateCronExpression('not a cron'));
    assert.ok(utils.validateCronExpression(''));
  });
  await check('*/N 超过 59 分钟被拦下（node-cron 会静默改成每小时）', () => {
    assert.ok(utils.validateCronExpression('*/90 * * * *'));
    assert.ok(utils.validateCronExpression('*/1440 * * * *'));
  });

  console.log('\n[2] 敏感字段与配置合并');
  await check('掩码表示保持原值', () => {
    assert.strictEqual(utils.resolveSecretValue('ab******yz', 'real-key'), 'real-key');
  });
  await check('空串表示显式清空', () => {
    assert.strictEqual(utils.resolveSecretValue('', 'real-key'), '');
  });
  await check('新值直接生效', () => {
    assert.strictEqual(utils.resolveSecretValue('new-key', 'real-key'), 'new-key');
  });
  await check('未提交字段保持原值', () => {
    assert.strictEqual(utils.resolveSecretValue(undefined, 'real-key'), 'real-key');
  });

  const currentCfg = {
    ai: { baseUrl: 'http://ai.local/v1', apiKey: 'sk-real', model: 'summer', prompt: 'p' },
    feishu: { enabled: true, webhookUrl: 'https://open.feishu.cn/open-apis/bot/v2/hook/real' },
    bilibili: { enabled: true, cookie: 'SESSDATA=real', upList: [{ name: 'A', uid: '1' }] },
    youtube: { enabled: true, cookie: '', channels: [{ name: 'Y', channelId: 'UC1' }] },
    cron: '*/30 * * * *'
  };

  await check('合并：掩码保留、脱敏标记不落盘', () => {
    const merged = utils.mergeConfig(currentCfg, {
      ai: { apiKey: 'sk-******real', hasApiKey: true },
      feishu: { webhookUrl: 'https://open.feishu.cn/open-apis/bot/v2/hook/real' },
      bilibili: { cookie: 'SESSDATA=******data', hasCookie: true },
      youtube: { hasCookie: false }
    });
    assert.strictEqual(merged.ai.apiKey, 'sk-real');
    assert.strictEqual(merged.feishu.webhookUrl, currentCfg.feishu.webhookUrl);
    assert.strictEqual(merged.bilibili.cookie, 'SESSDATA=real');
    assert.ok(!('hasApiKey' in merged.ai));
    assert.ok(!('hasCookie' in merged.bilibili));
    assert.deepStrictEqual(merged.bilibili.upList, currentCfg.bilibili.upList);
    assert.deepStrictEqual(merged.youtube.channels, currentCfg.youtube.channels);
  });
  await check('合并：空串清空密钥', () => {
    const merged = utils.mergeConfig(currentCfg, { ai: { apiKey: '' }, bilibili: { cookie: '' } });
    assert.strictEqual(merged.ai.apiKey, '');
    assert.strictEqual(merged.bilibili.cookie, '');
  });
  await check('合并：提交新列表可覆盖，未提交则保留', () => {
    assert.deepStrictEqual(utils.mergeConfig(currentCfg, { youtube: { channels: [] } }).youtube.channels, []);
    assert.deepStrictEqual(utils.mergeConfig(currentCfg, {}).bilibili.upList, currentCfg.bilibili.upList);
  });
  await check('合并：cron 未提交时保留原值', () => {
    assert.strictEqual(utils.mergeConfig(currentCfg, {}).cron, '*/30 * * * *');
  });

  console.log('\n[3] 候选视频筛选（不再丢视频）');
  const now = Date.now();
  const makeItems = (n, baseTs) => {
    const out = [];
    for (let i = 1; i <= n; i += 1) out.push({ id: `v${i}`, pubTime: baseTs - (n - i) * 60000, title: `video-${i}` });
    return out;
  };
  const items = makeItems(5, now);

  await check('按发布时间倒序、跳过已处理/已放弃', () => {
    const picked = utils.pickCandidates(items, {
      getId: (v) => v.id,
      processed: new Set(['v5']),
      skipped: new Set(['v4']),
      now,
      maxAgeMs: 30 * 24 * 3600 * 1000,
      limit: 2
    });
    assert.deepStrictEqual(picked.map((v) => v.id), ['v3', 'v2']);
  });
  await check('超出时间窗的旧视频被过滤', () => {
    const old = makeItems(3, now - 40 * 24 * 3600 * 1000);
    const picked = utils.pickCandidates(old, { getId: (v) => v.id, now, maxAgeMs: 30 * 24 * 3600 * 1000, limit: 10 });
    assert.deepStrictEqual(picked, []);
  });
  await check('每轮限流但连续多轮可全部消化', () => {
    const processed = new Set();
    const rounds = [];
    for (let round = 0; round < 3; round += 1) {
      const picked = utils.pickCandidates(items, { getId: (v) => v.id, processed, now, limit: 2 });
      rounds.push(picked.map((v) => v.id));
      picked.forEach((v) => processed.add(v.id));
    }
    assert.deepStrictEqual(rounds, [['v5', 'v4'], ['v3', 'v2'], ['v1']]);
    assert.deepStrictEqual([...processed].sort(), ['v1', 'v2', 'v3', 'v4', 'v5']);
  });

  console.log('\n[4] 外链与 SSRF 校验');
  await check('YouTube 域名通过', () => {
    assert.ok(utils.isSafeExternalUrl('https://www.youtube.com/watch?v=abc', utils.YOUTUBE_DOMAINS));
    assert.ok(utils.isSafeExternalUrl('https://youtu.be/abc', utils.YOUTUBE_DOMAINS));
  });
  await check('内网/非法地址被拒', () => {
    const bads = ['http://127.0.0.1:5987/', 'http://localhost/', 'http://[::1]/', 'http://169.254.169.254/latest/meta-data', 'file:///etc/passwd', 'http://evil.com/', 'https://127.0.0.1.nip.io/'];
    for (const bad of bads) assert.strictEqual(utils.isSafeExternalUrl(bad, utils.YOUTUBE_DOMAINS), false, bad);
  });
  await check('非 YouTube 域名不会被解析接口请求', async () => {
    await assert.rejects(() => utils.resolveYoutubeChannel('http://127.0.0.1:5987/'), /仅支持 YouTube 链接/);
  });

  console.log('\n[5] Cookie 清洗与飞书 Markdown');
  await check('JSON 包装的 cookie 能被拆出来', () => {
    assert.strictEqual(utils.cleanCookieString('{"cookie":"SESSDATA=abc; buvid3=def"}'), 'SESSDATA=abc; buvid3=def');
  });
  await check('换行被压平成单行', () => {
    assert.strictEqual(utils.cleanCookieString('SESSDATA=abc\nbuvid3=def'), 'SESSDATA=abc buvid3=def');
  });
  await check('标题转加粗，正文里的 ## 不会被误删', () => {
    const out = utils.formatMarkdownForFeishu('## 核心要点\nC## 是一种语言');
    assert.ok(out.includes('**核心要点**'), out);
    assert.ok(out.includes('C## 是一种语言'), out);
  });

  console.log('\n[6] AI 缺 Key 时返回失败标记');
  await check('summarizeWithAI 无 key 返回失败文案', async () => {
    const text = await utils.summarizeWithAI({ apiKey: '' }, 'meta', '这是一段足够长的材料内容用于占位测试。'.repeat(2));
    assert.ok(text.includes('AI 总结生成失败'), text);
  });


  console.log('\n[7] 视频链接解析（快速总结入口）');
  await check('B站 BV 号与链接', () => {
    assert.deepStrictEqual(utils.parseVideoUrl('BV1GJ411x7h7').bvid, 'BV1GJ411x7h7');
    assert.deepStrictEqual(utils.parseVideoUrl('https://www.bilibili.com/video/BV1GJ411x7h7/?p=1').bvid, 'BV1GJ411x7h7');
    assert.strictEqual(utils.parseVideoUrl('https://space.bilibili.com/123').ok, true);
  });
  await check('B站 av 号', () => {
    assert.strictEqual(utils.parseVideoUrl('av12345').aid, '12345');
    assert.strictEqual(utils.parseVideoUrl('https://www.bilibili.com/video/av12345').aid, '12345');
  });
  await check('b23 短链标记为待展开', () => {
    const r = utils.parseVideoUrl('https://b23.tv/abcd123');
    assert.strictEqual(r.ok, true);
    assert.ok(r.shortUrl);
  });
  await check('YouTube 各类链接', () => {
    for (const u of [
      'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
      'https://youtu.be/dQw4w9WgXcQ',
      'https://www.youtube.com/shorts/dQw4w9WgXcQ',
      'https://m.youtube.com/watch?v=dQw4w9WgXcQ&t=10s'
    ]) {
      assert.strictEqual(utils.parseVideoUrl(u).videoId, 'dQw4w9WgXcQ', u);
    }
    assert.strictEqual(utils.parseVideoUrl('dQw4w9WgXcQ').videoId, 'dQw4w9WgXcQ');
  });
  await check('非白名单域名/内网地址被拒', () => {
    for (const bad of ['http://127.0.0.1:3000/health', 'http://169.254.169.254/latest/meta-data', 'https://evil.com/watch?v=dQw4w9WgXcQ', 'https://vimeo.com/12345', '']) {
      assert.strictEqual(utils.parseVideoUrl(bad).ok, false, bad);
    }
  });
  await check('无法识别的输入给出提示', () => {
    const r = utils.parseVideoUrl('随便一段文字');
    assert.strictEqual(r.ok, false);
    assert.ok(r.message);
  });

  console.log('\n[8] 平台级故障识别与失败计数窗口');
  await check('YouTube 反爬提示判定为平台级', () => {
    assert.strictEqual(utils.classifyPlatformFailure(["Could not play dQw4w9WgXcQ: Sign in to confirm you're not a bot"]).reason, 'bot-check');
    assert.strictEqual(utils.classifyPlatformFailure(['Login required to view this video']).reason, 'bot-check');
  });
  await check('B站风控 / 限流 / 网络 / 网关故障判定为平台级', () => {
    assert.strictEqual(utils.classifyPlatformFailure(['Request failed with status code 412']).reason, 'risk-control');
    assert.strictEqual(utils.classifyPlatformFailure(['api 返回 -352 风控校验失败']).reason, 'risk-control');
    assert.strictEqual(utils.classifyPlatformFailure(['Request failed with status code 429']).reason, 'rate-limited');
    assert.strictEqual(utils.classifyPlatformFailure(['read ECONNRESET']).reason, 'network');
    assert.strictEqual(utils.classifyPlatformFailure(['timeout of 60000ms exceeded']).reason, 'network');
    assert.strictEqual(utils.classifyPlatformFailure(['Request failed with status code 502']).reason, 'ai-gateway');
  });
  await check('视频个体缺内容不算平台级故障', () => {
    assert.strictEqual(utils.classifyPlatformFailure(['No transcripts are available for this video']), null);
    assert.strictEqual(utils.classifyPlatformFailure(['未找到有效音频流', '未找到可用低码率音频地址']), null);
    assert.strictEqual(utils.classifyPlatformFailure([]), null);
    assert.strictEqual(utils.classifyPlatformFailure(undefined), null);
  });
  await check('底层失败只被消费一次，不会串到下一条视频', () => {
    utils.noteRequestFailure('YouTube全量低码率音频拉取', new Error('socket hang up'));
    assert.strictEqual(utils.takeRequestFailure().message, 'socket hang up');
    assert.strictEqual(utils.takeRequestFailure(), null);
  });
  await check('失败计数只在窗口内有效', () => {
    const now = Date.now();
    const DAY = 24 * 3600 * 1000;
    assert.strictEqual(utils.isAttemptRecordStale({ count: 3, at: now - 60 * 1000 }, now, DAY), false);
    assert.strictEqual(utils.isAttemptRecordStale({ count: 3, at: now - 25 * 3600 * 1000 }, now, DAY), true);
    assert.strictEqual(utils.isAttemptRecordStale(undefined, now, DAY), true);
    assert.strictEqual(utils.isAttemptRecordStale({ count: 1, at: now - 90 * DAY }, now, 0), false);
  });

  console.log(`\n结果：${passed} 通过，${failures.length} 失败`);
  if (failures.length) {
    console.error(failures.join('\n'));
    process.exit(1);
  }
  process.exit(0);
}

main().catch((e) => {
  console.error('自测脚本异常:', e);
  process.exit(1);
});
