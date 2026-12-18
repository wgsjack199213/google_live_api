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

from rtsp import rtsp_source
from video import preview


ROOT = Path(__file__).resolve().parent
WEB = ROOT / "web"
FILES = {"index.html", "style.css", "main.mjs", "live.mjs", "media.mjs", "pcm.mjs", "genai.js"}
GOOGLE_ERRORS = {
    400: "请检查 API Key 和 Duplex 1 的可用性。",
    401: "Google API Key 无效，请修改配置并重启。",
    403: "当前项目无权访问 Duplex 1，请检查 API Key 和地区权限。",
    429: "Google 限流（HTTP 429）。请稍后重试，或检查 Duplex 的配额和并发限制。",
}


def issue(api, interaction_id=None):
    if interaction_id is None:
        interaction_id = api.create(
            model="gemini-live-duplex-1", store=False, api_version="v1beta"
        ).id
    token = api.auth_tokens.create(interaction_id, api_version="v1beta")
    return {"interactionId": interaction_id, "authToken": token.auth_token}


def google_session(key, interaction_id):
    # The SDK can otherwise sleep for the full Retry-After while the mic is open.
    options = {"api_version": "v1beta", "timeout": 15000, "retry_options": {"attempts": 1}}
    with genai.Client(api_key=key, http_options=options) as client:
        return issue(client.interactions, interaction_id)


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


def create_app(provider, source):
    app = web.Application(middlewares=[local_only], client_max_size=4096)
    current_id = None
    busy = asyncio.Lock()

    async def config(_):
        return web.json_response({"rtsp": bool(source), "configured": bool(provider)})

    async def session(request):
        nonlocal current_id
        if not provider:
            return web.json_response({"error": "请在 .env 中配置 Google API Key 并重启。"}, status=503)
        if busy.locked():
            return web.json_response({"error": "正在建立连接，请稍后重试。"}, status=409)
        async with busy:
            target = None
            if request.path == "/api/reconnect":
                body = await request.json()
                if not current_id or not isinstance(body, dict) or body.get("interactionId") != current_id:
                    return web.json_response({"error": "原通话已不可用，请重新开始。"}, status=409)
                target = current_id
            try:
                result = await asyncio.to_thread(provider, target)
            except Exception as exc:
                status = getattr(exc, "status_code", None)
                message = GOOGLE_ERRORS.get(status, "无法连接 Gemini，请检查网络、API Key 和模型权限。")
                return web.json_response({"error": message}, status=429 if status == 429 else 502)
            current_id = result["interactionId"]
            return web.json_response(result)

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
    app = create_app(partial(google_session, key) if key else None, source)

    def ready(message):
        print(message, flush=True)
        if not args.no_browser:
            webbrowser.open(f"http://127.0.0.1:{args.port}/")

    web.run_app(app, host="127.0.0.1", port=args.port, print=ready, access_log=None)


if __name__ == "__main__":
    main()
