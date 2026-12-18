import asyncio
from unittest import IsolatedAsyncioTestCase

from aiohttp.test_utils import AioHTTPTestCase

from app import create_app
from video import frames


class FrameReader(IsolatedAsyncioTestCase):
    async def test_two_images_and_eof(self):
        reader = asyncio.StreamReader()
        reader.feed_data(b"\xff\xd8first\xff\xd9\xff\xd8next\xff\xd9partial")
        reader.feed_eof()
        self.assertEqual([x async for x in frames(reader)],
                         [b"\xff\xd8first\xff\xd9", b"\xff\xd8next\xff\xd9"])


class Preview(AioHTTPTestCase):
    async def get_application(self):
        return create_app(None, ["-f", "lavfi", "-i", "testsrc2=size=640x360:rate=10",
                                 "-frames:v", "2"])

    async def test_local_preview_restarts_after_eof(self):
        origin = str(self.client.make_url("/")).rstrip("/")
        async with self.client.ws_connect("/api/preview", origin=origin) as ws:
            async with asyncio.timeout(12):
                for _ in range(2):
                    frame = await ws.receive_bytes()
                    self.assertTrue(frame.startswith(b"\xff\xd8"))
                    self.assertTrue(frame.endswith(b"\xff\xd9"))
                self.assertEqual(await ws.receive_str(), "offline")
                self.assertTrue((await ws.receive_bytes()).startswith(b"\xff\xd8"))
