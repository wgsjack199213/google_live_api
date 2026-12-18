# Mac 本地 Gemini Live Duplex 对话

> 此文记录初版通话。有关画面保存、会话提示词、工具和视频发送方式的变更，以[视觉记忆设计](2026-12-18-duplex-visual-memory-design.md)为准。

## 使用流程

运行 `python app.py`，默认在 `127.0.0.1:8765` 提供中文网页并自动打开浏览器。使用 macOS 上的 Chrome 验收。一次只使用一个页面、一个视频源。`archive/` 中的旧脚本不参与运行。安装、配置和日志说明见 [README](../../../README.md)。

1. 选择 MacBook 内置摄像头或 `RTSP_URL` 指定的网络摄像头。预览不访问 Google、不采集声音，可停止或更换来源。只有收到画面且已配置 API Key 后才能发起通话。
2. 手动开始后才获取 Mac 麦克风，启用浏览器回声消除。Gemini 的语音通过本机音频输出播放。用户说话时不暂停播放，模型说话时不停止采集。通话中允许静音、恢复和挂断。换源前先挂断。
3. 用 `output.transcript.*` 的说话人和转写 ID 合并交叠发言，显示最近 5 轮「我 / Gemini」对话，一问一答算一轮，包含当前轮。长文本完整换行，字幕区高度固定，溢出时可滚动。默认跟随最新字幕，上翻查看历史时暂停跟随，回到底部后恢复。没有转写事件时不生成字幕。挂断或离开页面时停止所有采集、关闭连接、清空字幕。不录制，不保存帧或通话历史。

## 本地服务与预览

`app.py` 从环境或 `.env` 读取配置，同名环境变量优先。`GET /api/config` 只返回是否配置了 API Key、是否可以选择 RTSP，不验证 Google 权限或摄像头连通性。RTSP 地址无效或找不到 FFmpeg 时仍可使用内置摄像头。

- **内置摄像头**：浏览器取得权限后按设备标签识别内置摄像头。若无法识别，则提示用户检查设备，不把外接摄像头当作内置摄像头使用。
- **RTSP 摄像头**：`rtsp.py` 为 `video.py` 和 `check_rtsp.py` 共用地址校验和 FFmpeg 参数。FFmpeg 通过 TCP 拉流，只解码视频，输出目标为每秒 12 帧、宽度不超过 960 像素的 JPEG。检查脚本仅取一帧，连续预览则通过本机 WebSocket `/api/preview` 发送到浏览器。
- **画面中断**：首帧最多等待 10 秒，后续每帧最多等待 3 秒。断流时后端通知页面并按 1、2、4、8 秒退避重试，最长间隔 8 秒，收到新帧后重置。浏览器收到断流通知或画面超过 2 秒未更新时清除旧画面。本机 WebSocket 关闭后，若仍在预览，浏览器会在 2 秒后重连；停止预览会取消重试。画面中断不切换视频源，也不挂断语音。

## Google 通话与重连

`POST /api/session` 使用 `GOOGLE_API_KEY` 或备用的 `GEMINI_API_KEY`，通过 `v1beta` 创建 `gemini-live-duplex-1` 会话（`store=false`）。浏览器只取得会话 ID 和临时凭证，不接触长期密钥或 RTSP 地址。语言、声音和提示词保持默认。

1. **优先 WebRTC**：`web/live.mjs` 用音轨收发语音，用数据通道传输字幕事件和 JPEG。协商超时设为 10 秒。若协商返回 HTTP 401、403 或 429，直接提示错误，不切换传输方式。
2. **回退到 WSS**：其他协商失败或超时时，浏览器复用会话 ID 和临时凭证，通过加密 WebSocket 连接 Google。收到 `interaction.connected` 才进入通话。`web/pcm.mjs` 和 `web/media.mjs` 将 16 kHz 单声道 PCM16 按 50 毫秒分帧发送，按 24 kHz 播放回复；静音时继续发送无声数据。这条连接与 RTSP 本机预览相互独立。
3. **恢复原会话**：收到 `interaction.requires_reconnection` 时，浏览器通过 `POST /api/reconnect` 为当前会话申请新凭证。已回退到 WSS 的通话继续使用 WSS。恢复失败或其他意外断开时释放资源并提示用户，不自动创建新通话。

两种传输方式都只发送最新画面，每秒最多一张 JPEG。重复帧、超过 1.5 秒的旧帧以及上一次发送尚未完成时的帧都会跳过，不排队补发。WebRTC 数据通道未打开或仍有待发送数据时也会跳过。

## 验收

离线测试涵盖凭证边界、默认会话参数、WebRTC 协商与 WSS 回退、PCM 音频、画面限频与断流、交叠字幕、重连和挂断清理。使用合成视频验证本机预览。真实设备验收分别使用两种视频源，确认预览不上传、能询问当前画面、语音可交叠、静音有效、RTSP 断流语音不断、挂断后设备释放。真实通话涉及外发音视频和 API 用量，由用户在本机主动发起。

参考：[Live Interactions API](https://ai.google.dev/gemini-api/docs/live-api/live-interactions) · [Duplex 1 指南](https://aistudio.google.com/docs/live-api/duplex)
