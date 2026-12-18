# Duplex 视觉记忆 Implementation Plan

> **For agentic workers:** Use superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 通过新通话中的关键词召回，验证 Gemini 能否从历史画面推断动作结果。

**Architecture:** 本机 Python 负责会话、文件和检索。浏览器处理异步工具与采样，回放由唯一的视频发送者驱动。

**Tech Stack:** aiohttp、Google GenAI、Canvas、unittest、node:test，无新增服务。

## Global Constraints

按[已批准的设计](../specs/2026-12-18-duplex-visual-memory-design.md)执行。仅在功能分支工作，不提交本地记忆或密钥。每个行为按失败测试、最小实现、回归的顺序推进；Python 命令先 `source .venv/bin/activate`。不自动打开设备或创建付费会话。

### 1. 本机契约

- [x] `tests/test_app.py` 用真实 SDK 离线请求断言 `tools` 只有 `save_memory`、`recall_memory`，检查提示词和 `store=false`。在 `app.py` 的 `issue()` 声明并复测。
- [x] `tests/test_app.py` 检查 `/api/config` 的 `memory: {before: 8, after: 2}` 和非法范围；在 `app.py` 启动时读取。运行 `python -m unittest discover -s tests -p test_app.py`。
- [x] `tests/test_memory.py` 通过 `/api/memory/save` 上传 `metadata` 和 `frame` 表单、用 `/api/memory/recall` 发送 `keywords`、用 `/api/memory/frame` 按 `id` 与 `index` 读取。先看到 404，再在 `memory.py` 注册接口，验证原子写入、排序和坏数据。运行 `python -m unittest discover -s tests -p test_memory.py`。

### 2. 浏览器工具与媒体

- [x] `tests/memory.test.mjs` 从已知时刻的帧验证 `[t−8s,t+2s)`、挂断和断流。在 `web/memory.mjs` 实现按通话隔离的缓冲与保存。执行 `node --test tests/memory.test.mjs`。
- [x] 验证异步回放、切换、无命中和超时。回放只在 `VideoSender.tick` 成功发送之后前进。`web/media.mjs` 合成带标注的 960×270 JPEG，检查大小与原始快照隔离。
- [x] `tests/live.test.mjs` 验证 `runCall` 处理工具不阻塞音频，按连接隔离结果、按通话去重。`web/live.mjs` 复用单条视频通路。运行 `node --test tests/live.test.mjs tests/sdk.test.mjs`。

### 3. 页面与验收

- [x] `tests/page.test.mjs` 验证告知、回放与恢复。更新 `web/main.mjs`、`web/index.html` 和 `app.py` 资源白名单，执行 `npm test`。
- [x] 更新 `.gitignore`、`.env.example`、`README.md` 和设计状态。执行 `npm run build`、`npm test`、`python -m unittest discover -s tests`、`git diff --check`，核对改动与人工双会话验收步骤。
