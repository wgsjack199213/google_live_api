# 最近 5 轮字幕 Implementation Plan

> **已完成的字幕改造计划（2026-12-18）**。下文记录改造前后的行为和当时的测试结果。当前字幕规则见[项目术语](../../../CONTEXT.md)，完整测试命令见 [README](../../../README.md)。

**Goal:** 保留最近 5 轮对话，长文本能回看，挂断清空。

**Architecture:** `Captions.update(event)` 按转写 ID 合并增量，按问答分轮；`onCaption(rows)` 仍接收按发言顺序排列的字幕。页面负责换行、滚动及跟随。

**Tech Stack:** ES 模块、CSS、Node 内置测试、linkedom。

## Global Constraints

只改本地字幕显示，不持久化，不改变模型上下文。离线测试不打开摄像头、麦克风或真实会话。当前目录不是 Git 仓库。

### 1. 问答分轮

- [x] `tests/live.test.mjs`：构造 5 轮问答和第 6 个问题，断言只移除第一轮，覆盖长文本、换行、分段及交叠发言。运行 `node --test tests/live.test.mjs` 确认旧的三行限制导致失败。
- [x] `web/live.mjs`：按转写 ID 追加 `row.text += text`，用户在回复后再次发言时新建轮次，超出 5 轮时整轮移除。重跑同一命令，全部通过。

### 2. 字幕区

- [x] `tests/page.test.mjs`：模拟 `scrollHeight`、`clientHeight`、`scrollTop`，验证跟随、上翻、回到底部和挂断。运行 `node --test tests/page.test.mjs` 确认旧页面未跟随。
- [x] `web/index.html`、`web/style.css`、`web/main.mjs`：更新轮数，固定字幕区高度，设置 `overflow-y: auto`、`white-space: pre-wrap`，仅在更新前位于底部时跟随。同步 `README.md`。
- [x] 字幕改造完成时执行 `npm test`，当时的 17 项测试全部通过，编辑器未报告错误。
