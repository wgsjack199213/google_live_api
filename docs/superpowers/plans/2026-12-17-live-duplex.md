# Gemini Live Duplex Implementation Plan

> **已完成的初版计划（2026-12-17）**。下文记录当时的实现范围。当前版本还支持 WebSocket 回退，并将 RTSP 共用逻辑提取到 `rtsp.py`。现行行为见[通话设计](../specs/2026-12-17-live-duplex-design.md)，启动与测试步骤见 [README](../../../README.md)。

**Goal:** 在 Mac 上预览选定摄像头，手动开始带滚动字幕的双工语音通话。

**Architecture:** Python 只提供本机网页、会话凭证和 RTSP 预览。网页负责交互、设备生命周期和直接到 Google 的 WebRTC 连接。

**Tech Stack:** Python 3.12、aiohttp、Google GenAI、FFmpeg、原生浏览器模块、Node 测试。

## Global Constraints

仅监听回环地址。`archive/` 和 `.env` 保持原样。`gemini-live-duplex-1`、`store=false`，不覆盖默认语言、声音或指令。验收不调用真实云端、不打开真实设备。目录不是 Git 仓库，不创建提交。

### 1. 会话与本地服务

- [x] `tests/test_app.py` 用假凭证提供器测试 `POST /api/session` 和 `POST /api/reconnect`，验证返回字段、拒绝外部来源、预览不创建会话。
- [x] `app.py` 的 `create_app`、静态文件白名单和凭证签发。用真实 SDK 配合模拟 HTTP 响应验证模型与 `store=false`；重连只用原 ID 签发新凭证。

### 2. 视频源与浏览器通话

- [x] `tests/test_video.py` 用 FFmpeg `testsrc2` 生成 JPEG，验证 `video.py` 本机 WebSocket 预览、EOF 通知与重连。
- [x] `tests/live.test.mjs` 和 `tests/sdk.test.mjs` 覆盖 `web/live.mjs` 和 `web/media.mjs` 的握手、画面限频、过期丢弃、字幕交叠、重连和挂断。

### 3. 页面、启动与验收

- [x] `web/index.html`、`web/style.css`、`web/main.mjs` 提供中文视频源选择、预览、开始、静音、挂断及故障恢复。`tests/page.test.mjs` 使用模拟设备和会话测试状态转换。
- [x] `README.md`、`.env.example` 说明安装、启动、隐私与真机步骤。离线检查命令为 `python -m unittest discover -s tests`、`npm test`。真实通话留给用户主动发起。
