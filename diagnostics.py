"""Bounded diagnostics for the browser's direct Duplex connection."""

import json
import logging
import re

from aiohttp import web


LOG = logging.getLogger("duplex")
SENSITIVE = re.compile(r"://|auth_tokens/|AIza|bearer\s|api[_-]?key", re.I)
CALL_ID = re.compile(r"[\w.:+/=-]{1,256}", re.ASCII)
COUNTERS = ("recorded_at", "frame_count", "target", "frames_sent", "total_frames")


def configure_logging():
    if not LOG.handlers:
        handler = logging.StreamHandler()
        handler.setFormatter(logging.Formatter("%(asctime)s %(levelname)s duplex %(message)s"))
        LOG.addHandler(handler)
    LOG.setLevel(logging.INFO)
    LOG.propagate = False


def _keyword(word):
    if not isinstance(word, str) or SENSITIVE.search(word):
        return "[redacted]"
    return "".join(c for c in word[:64] if c.isprintable())


def _tool_details(body):
    if body["event_type"] == "function_call":
        args = body.get("arguments")
        words = args.get("keywords") if isinstance(args, dict) else None
        return {"keywords": [_keyword(w) for w in words[:12]]} if isinstance(words, list) else {}

    result = body.get("result")
    if not isinstance(result, dict):
        raise web.HTTPBadRequest()
    details = {k: result[k] for k in COUNTERS if type(result.get(k)) is int}
    for key in ("status", "memory_id"):
        value = result.get(key)
        if isinstance(value, str) and re.fullmatch("[a-z0-9_]{1,64}", value):
            details[key] = value
    if body.get("delivery") in ("sent", "skipped", "send_failed"):
        details["delivery"] = body["delivery"]
    if type(body.get("elapsed_ms")) is int:
        details["elapsed_ms"] = body["elapsed_ms"]
    details["is_error"] = body.get("is_error") is True
    return details


async def client_log(request):
    """Never log a raw SDK event, exception or arbitrary browser message."""
    try:
        body = await request.json()
    except ValueError:
        raise web.HTTPBadRequest() from None
    event = body.get("event_type") if isinstance(body, dict) else None
    if event == "connection":
        status, transport = body.get("status"), body.get("transport")
        if status not in ("connected", "reconnecting", "closed", "failed"):
            raise web.HTTPBadRequest()
        if transport not in ("WebRTC", "WSS", "unknown"):
            raise web.HTTPBadRequest()
        LOG.info("connection.%s transport=%s", status, transport)
    elif event in ("function_call", "function_result"):
        name = body.get("name")
        if name not in ("save_memory", "recall_memory"):
            name = "unknown"
        call_id = body.get("call_id")
        if not isinstance(call_id, str) or SENSITIVE.search(call_id) or not CALL_ID.fullmatch(call_id):
            call_id = "unknown"
        details = _tool_details(body)
        failed = details.get("is_error") or details.get("delivery") == "send_failed"
        log = LOG.warning if failed else LOG.info
        log("%s %s call_id=%s %s", event, name, call_id, json.dumps(details, ensure_ascii=False))
    else:
        raise web.HTTPBadRequest()
    return web.Response(status=204)
