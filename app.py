"""Local Gemini Live Duplex application. Run with `python app.py`."""

import argparse
import asyncio
import os
import re
import shutil
import webbrowser
from functools import partial
from pathlib import Path

from aiohttp import web
from dotenv import load_dotenv
from google import genai

from diagnostics import LOG, client_log, configure_logging
from memory import MAX_FRAMES, register_memory
from rtsp import rtsp_source
from video import preview


ROOT = Path(__file__).resolve().parent
WEB = ROOT / "web"
DEFAULT_WINDOW = {"before": 8, "after": 2}
FILES = {"index.html", "style.css", "main.mjs", "live.mjs", "media.mjs", "memory.mjs", "pcm.mjs", "genai.js"}
GOOGLE_ERRORS = {
    400: "请检查 API Key 和 Duplex 1 的可用性。",
    401: "Google API Key 无效，请修改配置并重启。",
    403: "当前项目无权访问 Duplex 1，请检查 API Key 和地区权限。",
    429: "Google 限流（HTTP 429）。请稍后重试，或检查 Duplex 的配额和并发限制。",
}
MEMORY_INSTRUCTION = (
    "仅在用户明确要求记住时调用 save_memory，普通陈述和展示不算请求。"
    "用简短的物品、场景和动作主题词，勿将答案写入关键词；保存结果返回前不要声称已保存。"
    "需要看过去的画面时调用 recall_memory，尽量复用常见主题词，仅精确匹配关键词，不按日期筛选。"
    "分屏左侧 LIVE 是现在，右侧 MEMORY 是按时间顺序回放的历史画面，勿混淆。"
    "等回放 completed 后再根据看到的画面回答。partial 表示保存不完整，"
    "未命中、中断、失败或看不清时如实说明，不要猜测。"
)
VOICES = {
    "Fola", "Daro", "Milo", "Hali",
    "Lora", "Cleo", "Finn", "Arlo",
    "Gero", "Tari", "Neno", "Olin",
}
MEMORY_TOOLS = [
    {
        "type": "function", "name": name, "description": description,
        "parameters": {
            "type": "object", "required": ["keywords"],
            "properties": {"keywords": {"type": "array", "items": {"type": "string"}}},
        },
    }
    for name, description in (
        ("save_memory", "按用户明确请求保存当前时间附近的实时画面，提供 1 到 12 个主题词。"),
        ("recall_memory", "用 1 到 12 个主题词检索并回放一段历史画面，完成后返回结果。"),
    )
]


def issue(api, interaction_id=None, voice="Fola"):
    if interaction_id is None:
        interaction_id = api.create(
            model="gemini-live-duplex-1", store=False, api_version="v1beta",
            tools=MEMORY_TOOLS, system_instruction=MEMORY_INSTRUCTION,
            generation_config={"speech_config": [{"voice": voice, "language": "en-US"}]},
        ).id
    token = api.auth_tokens.create(interaction_id, api_version="v1beta")
    return {"interactionId": interaction_id, "authToken": token.auth_token}


def google_session(key, interaction_id, voice="Fola"):
    # The SDK can otherwise sleep for the full Retry-After while the mic is open.
    options = {"api_version": "v1beta", "timeout": 15000, "retry_options": {"attempts": 1}}
    with genai.Client(api_key=key, http_options=options) as client:
        return issue(client.interactions, interaction_id, voice)


@web.middleware
async def local_only(request, handler):
    if not re.fullmatch(r"127\.0\.0\.1:\d+", request.host):
        raise web.HTTPForbidden()
    if request.path.startswith("/api/") and request.path != "/api/config":
        if request.headers.get("Origin") != f"http://{request.host}":
            raise web.HTTPForbidden()
    response = await handler(request)
    response.headers["Cache-Control"] = "no-store"
    response.headers["Content-Security-Policy"] = "frame-ancestors 'none'; object-src 'none'; base-uri 'none'"
    return response


async def static(request):
    filename = request.match_info.get("file", "index.html")
    if filename not in FILES:
        raise web.HTTPNotFound()
    headers = {"Content-Type": "text/javascript"} if filename.endswith((".js", ".mjs")) else {}
    return web.FileResponse(WEB / filename, headers=headers)


def create_app(provider, source, *, window=None, memory_root=ROOT / "memories"):
    window = window or DEFAULT_WINDOW
    app = web.Application(middlewares=[local_only], client_max_size=4096)
    current_id = None
    busy = asyncio.Lock()

    async def config(_):
        return web.json_response({"rtsp": bool(source), "configured": bool(provider), "memory": window})

    async def session(request):
        nonlocal current_id
        if not provider:
            return web.json_response({"error": "请在 .env 中配置 Google API Key 并重启。"}, status=503)
        if busy.locked():
            return web.json_response({"error": "正在建立连接，请稍后重试。"}, status=409)
        async with busy:
            body = await request.json() if request.body_exists else {}
            if not isinstance(body, dict):
                return web.json_response({"error": "请求无效。"}, status=400)
            target = None
            voice = None
            if request.path == "/api/reconnect":
                if not current_id or body.get("interactionId") != current_id:
                    return web.json_response({"error": "原通话已不可用，请重新开始。"}, status=409)
                target = current_id
            else:
                voice = body.get("voice", "Fola")
                if voice not in VOICES:
                    return web.json_response({"error": "不支持的声音。"}, status=400)
            try:
                result = await asyncio.to_thread(provider, target) if target else \
                    await asyncio.to_thread(provider, None, voice)
            except Exception as exc:
                status = getattr(exc, "status_code", None)
                LOG.info("session.failed refresh=%s status=%s", bool(target), status if isinstance(status, int) else "unknown")
                message = GOOGLE_ERRORS.get(status, "无法连接 Gemini，请检查网络、API Key 和模型权限。")
                return web.json_response({"error": message}, status=429 if status == 429 else 502)
            current_id = result["interactionId"]
            if target:
                LOG.info("session.refreshed")
            else:
                LOG.info("session.created voice=%s", voice)
            return web.json_response(result)

    register_memory(app, memory_root, window)
    app.router.add_post("/api/log", client_log)
    app.router.add_get("/api/config", config)
    app.router.add_post("/api/session", session)
    app.router.add_post("/api/reconnect", session)
    app.router.add_get("/api/preview", partial(preview, source=source))
    app.router.add_get("/", static)
    app.router.add_get("/{file}", static)
    return app


def main():
    parser = argparse.ArgumentParser(description="Gemini Live Duplex 本地通话")
    parser.add_argument("--port", type=int, default=8765)
    parser.add_argument("--no-browser", action="store_true")
    args = parser.parse_args()
    if not (WEB / "genai.js").exists():
        parser.error("请先运行 npm ci 和 npm run build。")
    load_dotenv(ROOT / ".env", interpolate=False)
    key = os.getenv("GOOGLE_API_KEY") or os.getenv("GEMINI_API_KEY")
    source = rtsp_source(os.getenv("RTSP_URL", "")) if shutil.which("ffmpeg") else None
    try:
        window = {k: int(os.getenv(f"MEMORY_{k.upper()}_SECONDS", v)) for k, v in DEFAULT_WINDOW.items()}
        if min(window.values()) < 0 or not 1 <= sum(window.values()) <= MAX_FRAMES:
            raise ValueError
    except ValueError:
        parser.error(f"MEMORY_BEFORE_SECONDS 和 MEMORY_AFTER_SECONDS 必须为非负整数，合计 1～{MAX_FRAMES} 秒")
    app = create_app(partial(google_session, key) if key else None, source, window=window)

    def ready(message):
        print(message, flush=True)
        configure_logging()
        LOG.info("memory.ready before=%ss after=%ss tools=save_memory,recall_memory",
                 window["before"], window["after"])
        if not args.no_browser:
            webbrowser.open(f"http://127.0.0.1:{args.port}/")

    web.run_app(app, host="127.0.0.1", port=args.port, print=ready, access_log=None)


if __name__ == "__main__":
    main()
