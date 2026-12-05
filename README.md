# 🎥 Video Summary Bot (独立容器化视频总结与推送助手)

独立于 n8n 的轻量级视频订阅巡检与 AI 总结推送服务，提供直观的 **WebUI** 界面，支持随时增删改 Bilibili UP 主和 YouTube 频道，并即时推送到飞书。

---

## 🌟 功能特性

- **现代响应式 WebUI**：随时在网页上修改 B站 UP 主 UID、YouTube 频道 ID、AI API Key 及飞书 Webhook，无需编写代码。
- **自动增量去重**：状态持久化到 `./data/state.json`，确保视频不会重复总结推送。
- **智能定时巡检**：内置 Cron 定时器（默认每 15 分钟），支持界面自定义频率，也可随时点击「立即运行一次」。
- **结构化 AI 总结**：提取视频介绍或字幕文本，调用大语言模型生成清晰的要点概括。
- **飞书富文本互动卡片**：直接推送美观的 Markdown 卡片到飞书群机器人。
- **链接直接总结**：在 WebUI 粘贴任意 B 站 / YouTube 视频链接，立即抓字幕、转写并生成 AI 总结，可一键推送到飞书。
- **一键 Docker 化部署**：开箱即用，无外部复杂依赖。

---

## 🚀 快速启动

### 方式 1：使用 Docker Compose（推荐）

```bash
docker compose up -d --build
```

容器启动后，在浏览器访问：
👉 **http://localhost:3001**（compose 把容器内 3000 映射到宿主机 3001）

---

### 方式 2：本地直接运行 (Node.js 22+)

```bash
# 1. 安装依赖
npm install

# 2. 启动服务
npm start
```

访问：`http://localhost:3000`（本地直接运行时的默认端口）

---

## ⚙️ 界面配置说明

- **AI 设置**：
  - `AI API Base URL`：兼容 OpenAI 接口标准的地址（如 `https://api.openai.com/v1` 或各类中转/第三方服务）。
  - `AI API Key`：您的 API 密钥。
  - `AI 模型名称`：如 `gpt-4o-mini`、`deepseek-chat`、`claude-3-5-sonnet` 等。
- **飞书 Webhook**：飞书自定义机器人的 Webhook 地址。
- **Bilibili / YouTube 订阅**：
  - 可点击「+ 添加UP主 / 添加频道」动态增减关注名单。
  - 支持开关对应平台。

配置文件本身在 `data/config.json`，格式参考根目录的 [`config.example.json`](config.example.json)；也可以直接复制它起步：

```bash
mkdir -p data && cp config.example.json data/config.json
```

---

## 🔐 密钥与仓库安全

**所有敏感信息只写入 `data/config.json`**（AI API Key、飞书 Webhook、B站/YouTube Cookie），该目录已被 `.gitignore` 和 `.dockerignore` 双重排除：

- 不会进入 Git 仓库，也不会被打进 Docker 镜像；
- WebUI 读取配置时只返回掩码（如 `ah-******d7e`），页面回填掩码保存时表示「保持原值」；
- 首次运行若没有 `data/config.json`，服务会用空配置启动，按界面提示填写即可。

> ⚠️ 上传到 GitHub 请用 `git` 提交，不要用网页拖拽或打包 zip 直传——那两种方式会绕过 `.gitignore`，把 `data/` 里的密钥一起传上去。

---

## 🧪 自测

纯逻辑回归测试（不联网、不写业务数据），用于验证 cron 校验、密钥掩码/清空语义、候选视频筛选与 SSRF 白名单：

```bash
docker exec video-summary-bot node /app/tests/selftest.js
```

失败会以非 0 退出码结束。巡检节奏参数可通过环境变量调整：

| 环境变量 | 默认值 | 含义 |
|---|---|---|
| `MAX_ITEMS_PER_SOURCE_PER_RUN` | 2 | 每个 UP/频道每轮最多处理条数 |
| `MAX_CONTENT_ATTEMPTS` | 3 | 同一视频在窗口内的失败上限，达到后放弃 |
| `ATTEMPT_WINDOW_HOURS` | 24 | 失败计数与放弃记录的有效窗口，超窗自动恢复重试 |

「放弃」只针对视频个体问题（真没字幕、没简介、内容无法处理）。整站封锁、风控、网络中断、AI 网关不可用这类**平台级故障**由 `utils.classifyPlatformFailure` 识别，不计入放弃额度，本轮让位、下轮继续重试——所以 YouTube 被要求登录验证、B站返回 412 时，视频不会被永久丢弃。

定时巡检**不再用「仅图文简介」兜底出报告**：字幕和音频都没拿到时记为一次 `description-only` 失败（日志里能看到），下一轮重新抓取，等字幕真正可用后再生成完整总结。手动「快速总结」仍保留简介兜底，因为那是你当场要的一次性结果。

---

## ⚡ 链接直接总结

侧边栏「快速总结」页签里粘贴链接点「开始总结」即可，也支持直接输入 BV 号：

- **B 站**：`BV1xxxxxxxxx`、`av12345`、`bilibili.com/video/...`、`b23.tv` 短链
- **YouTube**：`watch?v=`、`youtu.be/`、`shorts/`、裸视频 ID

总结结果会写入「推送内容」历史，并登记到去重池（定时巡检不会重复推送）。需要发群时点结果下方的「推送到飞书」，手动总结默认不自动推送。

也可以直接调接口：

```bash
curl -X POST http://localhost:3001/api/summarize \
  -H 'Content-Type: application/json' \
  -d '{"url":"BV1GJ411x7h7"}'
```
