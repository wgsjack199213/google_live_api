"""Local, single-user visual clips. Only published directories are searchable."""

import asyncio
import json
import re
import shutil
from uuid import uuid4

from aiohttp import BodyPartReader, web

MAX_FRAMES = 12
FRAME_BYTES = 256 * 1024
CLIP_ID = re.compile("[0-9a-f]{32}")


def frame_name(index):
    return f"{index:02}.jpg"


def keywords(data):
    words = data.get("keywords") if isinstance(data, dict) else None
    if not isinstance(words, list) or not 1 <= len(words) <= 12:
        raise ValueError("Invalid keyword count")
    if not all(isinstance(w, str) and 0 < len(w.strip()) <= 64 for w in words):
        raise ValueError("Invalid keyword")
    return list(dict.fromkeys(w.strip().casefold() for w in words))


def publish(root, clip, frames):
    temp = root / ("." + clip["id"])
    temp.mkdir(mode=0o700, parents=True)
    try:
        for name, data in zip(clip["files"], frames, strict=True):
            (temp / name).write_bytes(data)
        (temp / "metadata.json").write_text(json.dumps(clip, ensure_ascii=False), encoding="utf-8")
        temp.rename(root / clip["id"])
    finally:
        shutil.rmtree(temp, ignore_errors=True)


def lookup(root, terms):
    best, rank = {"status": "not_found"}, (0, 0)
    for folder in root.glob("*"):
        if not CLIP_ID.fullmatch(folder.name) or folder.is_symlink():
            continue
        try:
            clip = json.loads((folder / "metadata.json").read_text(encoding="utf-8"))
            score = len(terms.intersection(keywords(clip)))
            stamp = clip["recorded_at"]
            if not score or type(stamp) is not int or (score, stamp) <= rank:
                continue
            count = len(clip["offsets"])
            if clip["id"] != folder.name or not 1 <= count <= MAX_FRAMES:
                continue
            if not all((folder / frame_name(i)).is_file() for i in range(count)):
                continue
        except (OSError, ValueError, TypeError, KeyError):
            continue
        best, rank = clip, (score, stamp)
    return best


def clip_metadata(meta, window):
    words = keywords(meta)
    offsets = meta.get("offsets")
    target = sum(window.values())
    start, end = -1000 * window["before"], 1000 * window["after"]
    if type(meta.get("recorded_at")) is not int or not isinstance(offsets, list):
        raise web.HTTPBadRequest()
    if not 1 <= len(offsets) <= target or not all(type(t) is int and start <= t < end for t in offsets):
        raise web.HTTPBadRequest()
    if offsets != sorted(set(offsets)):
        raise web.HTTPBadRequest()
    return {
        "id": uuid4().hex, "keywords": words, "recorded_at": meta["recorded_at"],
        "offsets": offsets, "target": target,
        "files": [frame_name(i) for i in range(len(offsets))],
        "status": "saved" if len(offsets) == target else "partial",
    }


async def upload(request, window):
    if request.content_type != "multipart/form-data":
        raise web.HTTPBadRequest()
    limit = sum(window.values()) * FRAME_BYTES + 16384
    if request.content_length is None:
        raise web.HTTPLengthRequired()
    if request.content_length > limit:
        raise web.HTTPRequestEntityTooLarge(max_size=limit, actual_size=request.content_length)
    reader = await request.clone(client_max_size=limit).multipart()
    first = await reader.next()
    if not isinstance(first, BodyPartReader) or first.name != "metadata":
        raise web.HTTPBadRequest()
    clip = clip_metadata(json.loads(await first.read()), window)
    count = len(clip["files"])
    frames = []
    async for part in reader:
        if not isinstance(part, BodyPartReader) or part.name != "frame" or len(frames) >= count:
            raise web.HTTPBadRequest()
        data = await part.read()
        if len(data) > FRAME_BYTES:
            raise web.HTTPRequestEntityTooLarge(max_size=FRAME_BYTES, actual_size=len(data))
        if not data.startswith(b"\xff\xd8\xff") or not data.endswith(b"\xff\xd9"):
            raise web.HTTPBadRequest()
        frames.append(data)
    if len(frames) != count:
        raise web.HTTPBadRequest()
    return clip, frames


def register_memory(app, root, window):
    async def save(request):
        try:
            clip, frames = await upload(request, window)
        except (ValueError, AssertionError):
            raise web.HTTPBadRequest() from None
        await asyncio.to_thread(publish, root, clip, frames)
        return web.json_response(clip)

    async def recall(request):
        try:
            terms = set(keywords(await request.json()))
        except ValueError:
            raise web.HTTPBadRequest() from None
        return web.json_response(await asyncio.to_thread(lookup, root, terms))

    async def frame(request):
        data = await request.json()
        if not isinstance(data, dict):
            raise web.HTTPBadRequest()
        key, index = data.get("id"), data.get("index")
        if not isinstance(key, str) or not CLIP_ID.fullmatch(key):
            raise web.HTTPBadRequest()
        if type(index) is not int or not 0 <= index < MAX_FRAMES:
            raise web.HTTPBadRequest()
        path = root / key / frame_name(index)
        if path.parent.is_symlink() or path.is_symlink():
            raise web.HTTPNotFound()
        return web.FileResponse(path, headers={"Content-Type": "image/jpeg"})

    app.router.add_post("/api/memory/save", save)
    app.router.add_post("/api/memory/recall", recall)
    app.router.add_post("/api/memory/frame", frame)
