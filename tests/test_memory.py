import json
from pathlib import Path
from tempfile import TemporaryDirectory

from aiohttp import FormData
from aiohttp.test_utils import AioHTTPTestCase

from app import create_app


JPEG = b"\xff\xd8\xff" + bytes(6000) + b"\xff\xd9"


class MemoryAPI(AioHTTPTestCase):
    async def get_application(self):
        tmp = TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        return create_app(None, None, memory_root=self.root)

    async def post(self, action, **kwargs):
        origin = str(self.client.make_url("/")).rstrip("/")
        return await self.client.post("/api/memory/" + action, headers={"Origin": origin}, **kwargs)

    async def save(self, keywords, at=1700000000000, frames=(JPEG,)):
        form = FormData()
        form.add_field("metadata", json.dumps({
            "keywords": keywords, "recorded_at": at,
            "offsets": [-8000 + i * 1000 for i in range(len(frames))],
        }), content_type="application/json")
        for frame in frames:
            form.add_field("frame", frame, filename="frame.jpg", content_type="image/jpeg")
        return await self.post("save", data=form)

    async def test_round_trip(self):
        saved = await self.save(["钥匙", " WORK ", "work"])
        self.assertEqual(saved.status, 200)
        clip = await saved.json()
        self.assertEqual(clip["status"], "partial")
        self.assertEqual(clip["keywords"], ["钥匙", "work"])
        folder = self.root / clip["id"]
        self.assertEqual(json.loads((folder / "metadata.json").read_text()), clip)
        self.assertEqual(clip["offsets"], [-8000])
        self.assertEqual(clip["target"], 10)
        match = await self.post("recall", json={"keywords": ["Work"]})
        self.assertEqual(await match.json(), clip)
        image = await self.post("frame", json={"id": clip["id"], "index": 0})
        self.assertEqual(image.content_type, "image/jpeg")
        self.assertEqual(await image.read(), JPEG)
        self.assertEqual(image.headers["Cache-Control"], "no-store")

    async def test_exact_overlap_then_recency_and_skip_broken_clips(self):
        older = await (await self.save(["key", "桌子"], at=1000, frames=[JPEG] * 10)).json()
        newer = await (await self.save(["key"], at=2000)).json()
        self.assertEqual(older["status"], "saved")

        async def find(*terms):
            result = await self.post("recall", json={"keywords": terms})
            self.assertEqual(result.status, 200)
            return await result.json()

        self.assertEqual(await find("KEY", "key", "桌子"), older)
        self.assertEqual(await find("key"), newer)
        self.assertEqual(await find("桌"), {"status": "not_found"})
        (self.root / newer["id"] / "00.jpg").unlink()
        self.assertEqual(await find("key"), older)
        (self.root / older["id"] / "metadata.json").write_text("{")
        self.assertEqual(await find("key"), {"status": "not_found"})

    async def test_reject_invalid_uploads_without_publishing(self):
        for frames, expected in [
            ([JPEG] * 11, 400), ([b"not jpeg"], 400), ([JPEG + bytes(262144)], 413), ([], 400),
        ]:
            with self.subTest(count=len(frames)):
                self.assertEqual((await self.save(["key"], frames=frames)).status, expected)
        self.assertEqual((await self.save([" "])).status, 400)
        self.assertEqual((await self.post("save", json={})).status, 400)
        self.assertEqual((await self.post("frame", json={"id": "../", "index": 0})).status, 400)
        self.assertEqual((await self.client.post("/api/memory/recall", json={})).status, 403)
        self.assertEqual(list(self.root.iterdir()), [])
