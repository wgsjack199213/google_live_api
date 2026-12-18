# Duplex · Mac 实时视听对话

在本机网页选择 MacBook 内置摄像头或 RTSP 摄像头，用 Mac 的音频输入与 Gemini Live Duplex 1 双工交谈。Gemini 返回声音和转写，不生成视频。应用在本机运行，模型推理需要联网。

## 启动

首次运行请先完成[安装和配置](#首次安装或迁移)。已安装依赖并打包的项目，在根目录运行：

```sh
source .venv/bin/activate
python app.py
```

默认打开 [http://127.0.0.1:8765/](http://127.0.0.1:8765/)，推荐用最新版 Chrome，保持通话页在前台。只开一个标签页。`python app.py --no-browser` 不自动打开网页，`--port 8766` 可换端口。先挂断，再在启动终端按 Ctrl+C 停止服务。

### 查看运行日志

默认输出到运行 `python app.py` 的终端，不自动写文件。带时间戳的 `duplex` 日志包括启动时的记忆窗口、会话创建及刷新、WebRTC / WSS 连接与重连，以及工具调用和结果。按 `call_id` 可以关联两条记录：

- `function_call`：工具名和模型传入的关键词。
- `function_result`：执行状态、片段 ID、帧数、耗时 `elapsed_ms`、`is_error` 和回传状态 `delivery`。`sent` 表示 SDK 发送成功，不表示模型已理解画面；`skipped` 表示连接已切换或挂断；`send_failed` 表示回传失败。

浏览器异步上报，日志失败不影响通话，强制关闭页面时可能缺少记录。不逐帧记录，不输出音视频、字幕或原始 SDK 消息。HTTP 访问日志已关闭，预览丢弃 FFmpeg 原始错误输出；摄像头排错可运行 `python check_rtsp.py` 查看脱敏提示。

需要留存终端输出时，下次启动改用：

```sh
python -u app.py 2>&1 | tee -a app.log
```

这会在当前目录追加写入 `app.log`。**关键词可能包含个人信息**，分享前请检查并移除敏感内容。

### 首次安装或迁移

使用 Python 3.12、Node.js 22 或更高版本及 npm。RTSP 需要系统中有 `ffmpeg`（可用 `brew install ffmpeg`）。Node.js 只用于构建和测试，运行时不需要 npm 服务。

```sh
python -m venv .venv
source .venv/bin/activate
python -m pip install --only-binary=:all: -r requirements.txt
npm ci
npm run build
```

在项目根目录的 `.env` 补充所需配置，见 [.env.example](.env.example)。同名环境变量优先于 `.env`。修改配置后重启 Python 服务并刷新页面。

- `GOOGLE_API_KEY` 或 `GEMINI_API_KEY`：通话时需要，只有本地预览时可不填。使用 [Google AI Studio](https://aistudio.google.com/apikey) 中可访问该模型的 API Key。两项都有值时优先前者。页面的「已配置」仅表示读到值，不代表已验证权限或额度。
- `RTSP_URL`：仅使用网络摄像头时需要，支持 `rtsp://` 和 `rtsps://`。例如 `RTSP_URL="rtsp://user:password@camera.local:554/stream1"`。请替换为实际设备地址、端口和路径，并对用户名和密码中的特殊字符做 URL 编码。建议使用只读账号。地址会作为本机 FFmpeg 的启动参数，勿在不可信的共享机器上使用。

如果网页显示「检查 RTSP_URL 和 FFmpeg」，请检查地址格式，并在启动服务的终端运行 `ffmpeg -version` 确认命令可用。RTSP 不可用时仍可使用内置摄像头。RTSP 按钮可选不代表已经连通摄像头。

### TP-LINK 摄像头接入与单独测试

先在手机 App 的设备信息里核对当前 IP，再按型号确认本地账号和取流路径：

- [TP-LINK 官方：通过 RTSP 拉取摄像机监控画面](https://security.tp-link.com.cn/service/detail_article_4432.html)。常见单目机型使用 `554` 端口，主码流 `/stream1`，子码流 `/stream2`。双目机型请看[分通道取流说明](https://security.tp-link.com.cn/service/detail_article_4729.html)。
- TP-LINK 物联/安防使用摄像机的**设备密码**，不是 TP-LINK ID 的登录密码。忘记时请参考[官方设备密码重置说明](https://security.tp-link.com.cn/service/detail_article_2966.html)。
- [Tapo 官方接入说明](https://www.tp-link.com/zh-cn/support/faq/2680/)：在摄像头「设置 → 高级设置 → 摄像头账户」中创建独立的本地用户名和密码。

在网页点「停止预览」，避免并发连接和自动重试。在项目根目录运行：

```sh
source .venv/bin/activate
python check_rtsp.py
```

脚本使用与应用相同的 `RTSP_URL`（终端已导出的变量优先于 `.env`），经 TCP 拉流一次，最多等待 10 秒。成功解出一张完整 JPEG 返回退出码 `0`，失败返回非零。无需启动网页或配置 Google API Key，不保存画面，不打印原始 FFmpeg 日志。

- `401` / `403`：设备拒绝认证或访问。先确认 IP 对应这台摄像机，再核对本地账号和取流权限；不要反复重试。
- `404`：按型号检查码流路径和通道。连接被拒绝、不可达或超时则检查设备是否在线、RTSP 服务和局域网访问权限。
- 脚本成功但网页仍提示重连：在启动应用的同一终端确认没有旧的 `RTSP_URL` 覆盖 `.env`，重启 `python app.py`，刷新网页再选择 RTSP。

只测试脚本逻辑、不连接摄像头：`python -m unittest discover -s tests -p 'test_check_rtsp.py' -v`。

## 使用与验收

1. 选择视频源。只有使用 MacBook 内置摄像头时才需要浏览器摄像头权限；若浏览器默认选中外接设备，初次授权时可能短暂开启它以识别内置摄像头。RTSP 由本机 FFmpeg 拉流。预览不访问 Google，也不开启麦克风。收到画面且已配置 API Key 后才能开始通话。
2. 确认现场人员同意后点「开始通话」，授权麦克风。两种模式都使用浏览器在 Mac 上的默认音频输入和输出，RTSP 不取声音。可在 Chrome 网站设置中指定内置麦克风；有回声时用耳机。
3. 请 Gemini 描述当前画面，在它说话时插话纠正，确认能同时收听和发言。实时字幕保留最近 5 轮对话（含当前轮），一问一答算一轮。长文本自动换行，可向上滚动回看，回到底部后继续跟随最新字幕。语言和声音遵循模型默认行为，Google 说明该模型针对英语优化。
4. 测试静音和恢复。静音只关闭麦克风声音，仍会上传画面，通话可能继续计费。RTSP 中断时旧画面会消失，语音继续；恢复同一摄像头后应看到新画面。更换视频源须先挂断。
5. 挂断或关闭页面，确认本机采集和 RTSP 拉流停止、字幕清空。停止拉流不会关闭网络摄像头本身。不要用于无人值守的持续监控。

### 跨通话视觉记忆

1. 通话中把钥匙放入两个相似抽屉之一，说「请记住我放钥匙的过程」。观察页面的保存结果，不要只听模型口头确认。模型可能漏调工具或提前回答。
2. 保存后挂断，换一个实时场景，重新开始通话。问「请回看钥匙的记忆，当时放在左边还是右边？」左侧 `LIVE` 是现在，右侧 `MEMORY` 是历史画面、日期和进度。核对 `metadata.json` 的关键词未泄露答案，再判断模型是否看懂了动作。
3. 普通插话不会中断回放。新的召回找到可播放片段时替换旧片段，没找到则继续原回放。实时断流时左侧标示 `NO SIGNAL`。回放超时（15 秒）或失败不挂断语音。

`save_memory` 以浏览器收到调用的时间为准，默认前 8 秒、后 2 秒，每秒一张实时原图，不保存分屏。可在 `.env` 设置 `MEMORY_BEFORE_SECONDS` 和 `MEMORY_AFTER_SECONDS`，均为非负整数，合计 1～12 秒；重启服务并刷新页面生效。通话刚开始、断流或提前挂断时，有画面就保存为不完整片段，零帧失败。挂断立即停止采集；若仍在保存，请等页面确认后再关页。

`recall_memory` 只按关键词精确匹配（忽略首尾空白和英文大小写、去重），优先选命中数最多的片段，同分取最近的一段。无日期过滤、语义检索或自动翻页，相同关键词可能反复召回同一段。每次只回放一段，最后一帧提交后再向模型返回结果；这不保证模型已看清或等到最后才回答。

## 通话连接与排错

浏览器优先通过 WebRTC 连接 Google。协商超时（10 秒）或遇到其他可回退的连接错误时，会用同一会话和临时凭证改用加密 WebSocket（WSS）。两种方式每秒最多发送一张 JPEG，平时取最新画面，回放时发送左右合成图。

- **Google 返回 HTTP 401、403 或 429**：WebRTC 协商遇到这些状态码时不会切换到 WSS。401、403 请检查 API Key、模型和地区权限；429 表示限流，请稍后再试或检查配额与并发限制。
- **WebSocket 连接失败**：请确认浏览器的网络或代理允许连接 `wss://generativelanguage.googleapis.com`。这条连接用于通话，与本机的 RTSP 预览连接不同。
- **恢复通话中**：收到 Google 的重连通知后，应用只尝试恢复原会话。恢复失败或通话中断后，请按网页提示重新选择视频源并手动开始通话。

## 项目结构

- `app.py`：本机 HTTP 服务、页面资源、配置状态、Google 会话和临时凭证。
- `diagnostics.py`：筛选浏览器上报的连接和工具事件，脱敏后输出到终端。
- `memory.py`：本机文件存取和关键词匹配。`web/memory.mjs`：实时快照、记忆工具和回放调度。详见[视觉记忆设计](docs/superpowers/specs/2026-12-18-duplex-visual-memory-design.md)。
- `rtsp.py`：预览与单帧检查共用的地址校验、FFmpeg 参数和首帧超时。`video.py` 管理连续预览和断流重试，`check_rtsp.py` 是独立检查入口。
- `web/index.html`、`web/style.css`、`web/main.mjs`：通话页面、操作状态和滚动字幕。
- `web/live.mjs`：WebRTC 与 WSS 连接、会话恢复、画面限频和字幕分轮。`web/media.mjs` 处理设备采集、预览和 WSS 音频，`web/pcm.mjs` 负责麦克风音频分帧。
- `sdk.mjs`：浏览器 SDK 打包入口。修改入口或更新 SDK 后运行 `npm run build` 生成 `web/genai.js`，不要直接编辑生成文件。
- `tests/`：离线测试。`archive/`：旧示例，不参与运行。

更多细节见[项目术语](CONTEXT.md)和[通话设计](docs/superpowers/specs/2026-12-17-live-duplex-design.md)。更新应用代码后重启 `python app.py` 并刷新页面。

## 隐私与数据

服务仅监听 `127.0.0.1`。Python 后端通过 Google GenAI SDK 的 `v1beta` 接口创建 `gemini-live-duplex-1` 会话（`store=false`），向浏览器返回会话 ID 和临时凭证，不返回长期密钥或 RTSP 地址。`store=false` 不代表本地推理，通话音视频及回放画面仍会发送给 Google，适用所用 API 的服务条款、数据政策和配额。

预览不进入记忆。通话期间浏览器短暂缓存实时 JPEG；模型调用保存工具时，本机把该时段的 JPEG、时间和关键词写入 `memories/<片段 ID>/`，不保存音频、字幕或文字摘要。系统提示要求用户明确提出保存请求，但无法彻底排除模型误调；使用前请取得现场人员同意。该目录未加密、已被 Git 忽略，所有本机通话共用，无自动过期。需要清理时请在挂断后删除相应片段目录。

## 离线检查

```sh
source .venv/bin/activate
python -m unittest discover -s tests -v
npm test
```

先完成构建并安装 FFmpeg。测试用合成视频、模拟设备和模拟网络响应，覆盖网页操作、SDK 请求、WebRTC 协商与 WSS 回退、PCM 音频、画面限频、RTSP 断流重试、字幕和资源释放。不检验真实 API 权限、网络、回声或摄像头兼容性。SDK 的实验性接口提示属于预期行为。

参考：[Live Interactions API](https://ai.google.dev/gemini-api/docs/live-api/live-interactions) · [Duplex 1](https://aistudio.google.com/docs/live-api/duplex)
