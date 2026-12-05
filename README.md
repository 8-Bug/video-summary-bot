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
