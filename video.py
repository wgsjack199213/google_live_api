"""Video-only local preview. Each websocket owns its decoder."""

import asyncio
from contextlib import suppress

from aiohttp import web

from rtsp import FIRST_FRAME_TIMEOUT, jpeg_command


async def frames(reader):
    while True:
        try:
            jpeg = await reader.readuntil(b"\xff\xd9")
        except asyncio.IncompleteReadError:
            return
        if jpeg.startswith(b"\xff\xd8"):
            yield jpeg


async def decode(source):
    process = await asyncio.create_subprocess_exec(
        *jpeg_command(source),
        stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.DEVNULL,
        limit=2**21,
    )
    try:
        async for frame in frames(process.stdout):
            yield frame
    finally:
        if process.returncode is None:
            with suppress(ProcessLookupError):
                process.kill()
        await process.communicate()


async def stream_preview(ws, source):
    delay = 1
    while not ws.closed:
        stream = decode(source)
        try:
            timeout = FIRST_FRAME_TIMEOUT
            while True:
                frame = await asyncio.wait_for(anext(stream), timeout)
                timeout = 3
                delay = 1
                await asyncio.wait_for(ws.send_bytes(frame), 1)
        except (StopAsyncIteration, TimeoutError, asyncio.LimitOverrunError, OSError):
            if ws.closed:
                return
        finally:
            await stream.aclose()
        await ws.send_str("offline")
        await asyncio.sleep(delay)
        delay = min(delay * 2, 8)


async def preview(request, source):
    if not source:
        raise web.HTTPServiceUnavailable()
    ws = web.WebSocketResponse(heartbeat=15)
    await ws.prepare(request)
    worker = asyncio.create_task(stream_preview(ws, source))
    try:
        await ws.receive()  # Preview is server-to-client only.
    finally:
        worker.cancel()
        with suppress(asyncio.CancelledError, ConnectionError):
            await worker
        await ws.close()
    return ws
