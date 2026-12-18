import json
import os
from types import SimpleNamespace
from unittest import TestCase
from unittest.mock import Mock, patch

import httpx2
from aiohttp.test_utils import AioHTTPTestCase

from app import FILES, create_app, google_session, issue, main


class PreviewConfig(TestCase):
    def test_preview_requires_a_valid_rtsp_url(self):
        with (
            patch("sys.argv", ["app.py", "--no-browser"]),
            patch("app.load_dotenv"),
            patch("app.shutil.which", return_value="/bin/ffmpeg"),
            patch("app.create_app") as create,
            patch("app.web.run_app"),
        ):
            for url, enabled in (
                ("rtsp://camera:554/live", True),
                ("rtsps://camera/live", True),
                ("rtsp://", False),
                ("rtsp://camera:0/live", False),
                ("rtsp://camera/live#fragment", False),
            ):
                with self.subTest(url=url), patch.dict(os.environ, RTSP_URL=url):
                    main()
                    self.assertEqual(bool(create.call_args.args[1]), enabled)


class Credentials(TestCase):
    def test_real_sdk_offline(self):
        requests = []

        def respond(client, request, **kwargs):
            requests.append(request)
            body = {"id": "test-live"} if len(requests) == 1 else {"auth_token": "auth_tokens/test"}
            return httpx2.Response(200, json=body, request=request)

        with patch.object(httpx2.Client, "send", respond):
            self.assertEqual(google_session("offline-only", None),
                             {"interactionId": "test-live", "authToken": "auth_tokens/test"})
        self.assertEqual(json.loads(requests[0].content), {"model": "gemini-live-duplex-1", "store": False})
        self.assertIn("/v1beta/interactions/test-live", requests[1].url.path)

    def test_defaults_and_refresh(self):
        api = Mock()
        api.create.return_value = SimpleNamespace(id="first")
        api.auth_tokens.create.return_value = SimpleNamespace(auth_token="short")
        self.assertEqual(issue(api), {"interactionId": "first", "authToken": "short"})
        issue(api, "first")
        api.create.assert_called_once_with(
            model="gemini-live-duplex-1", store=False, api_version="v1beta"
        )
        self.assertEqual(api.auth_tokens.create.call_count, 2)
        api.auth_tokens.create.assert_called_with("first", api_version="v1beta")


class LocalAPI(AioHTTPTestCase):
    async def get_application(self):
        self.provider = Mock(return_value={"interactionId": "one", "authToken": "short"})
        return create_app(self.provider, None)

    async def post(self, path, **body):
        origin = str(self.client.make_url("/")).rstrip("/")
        return await self.client.post("/api/" + path, json=body, headers={"Origin": origin})

    async def test_page_and_local_assets(self):
        for path in ["/", *("/" + name for name in FILES)]:
            response = await self.client.get(path)
            self.assertEqual(response.status, 200, path)
            if path.endswith((".mjs", ".js")):
                self.assertEqual(response.content_type, "text/javascript")
            self.assertTrue(await response.read())
        config = await (await self.client.get("/api/config")).json()
        self.assertEqual(config, {"rtsp": False, "configured": True})
        self.provider.assert_not_called()

    async def test_local_only(self):
        for path in ("/.env", "/archive/get_started_liveAPI.py", "/app.py"):
            self.assertEqual((await self.client.get(path)).status, 404)
        denied = await self.client.post("/api/session", headers={"Origin": "https://example.org"})
        self.assertEqual(denied.status, 403)
        self.provider.assert_not_called()

    async def test_reconnect_only_current(self):
        result = await self.post("session")
        self.assertEqual(set(await result.json()), {"interactionId", "authToken"})
        self.assertEqual(result.headers["Cache-Control"], "no-store")
        self.assertEqual((await self.post("reconnect", interactionId="alien")).status, 409)
        self.assertEqual((await self.post("reconnect", interactionId="one")).status, 200)
        self.provider.assert_called_with("one")

    async def test_no_secrets_in_errors(self):
        self.provider.side_effect = RuntimeError("sensitive")
        result = await self.post("session")
        self.assertEqual(result.status, 502)
        self.assertNotIn("sensitive", await result.text())

    async def test_quota_rejection_returns_immediately_without_sdk_retries(self):
        requests = []

        def limited(client, request, **kwargs):
            requests.append(request)
            return httpx2.Response(
                429, request=request, headers={"Retry-After": "120"},
                json={"error": {"code": 429, "status": "RESOURCE_EXHAUSTED",
                                "message": "sensitive"}},
            )

        self.provider.side_effect = lambda target: google_session("offline-only", target)
        with patch.object(httpx2.Client, "send", limited), patch("time.sleep") as sleep:
            response = await self.post("session")
        self.assertEqual(len(requests), 1)
        sleep.assert_not_called()
        self.assertEqual(response.status, 429)
        message = (await response.json())["error"]
        self.assertIn("429", message)
        self.assertNotIn("sensitive", message)
