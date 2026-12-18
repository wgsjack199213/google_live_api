import json
import os
from types import SimpleNamespace
from unittest import TestCase
from unittest.mock import Mock, patch

import httpx2
from aiohttp.test_utils import AioHTTPTestCase

from app import FILES, create_app, google_session, issue, main


class PreviewConfig(TestCase):
    def test_memory_window_at_startup(self):
        with (patch("sys.argv", ["app.py", "--no-browser"]), patch("app.load_dotenv"),
              patch("app.create_app") as create, patch("app.web.run_app"),
              patch.dict(os.environ, MEMORY_BEFORE_SECONDS="10", MEMORY_AFTER_SECONDS="0")):
            main()
            self.assertEqual(create.call_args.kwargs.get("window"), {"before": 10, "after": 0})
            for invalid in ("0", "-1", "13", "1.5"):
                with self.subTest(invalid=invalid), patch.dict(os.environ, MEMORY_BEFORE_SECONDS=invalid), \
                        patch("sys.stderr"), self.assertRaises(SystemExit):
                    main()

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
        body = json.loads(requests[0].content)
        self.assertEqual(body["model"], "gemini-live-duplex-1")
        self.assertEqual(body["generation_config"]["speech_config"],
                         [{"voice": "Fola", "language": "en-US"}])
        self.assertIs(body["store"], False)
        self.assertEqual([f["name"] for f in body.get("tools", [])], ["save_memory", "recall_memory"])
        for tool in body["tools"]:
            self.assertEqual(tool["type"], "function")
            self.assertEqual(tool["parameters"]["required"], ["keywords"])
            self.assertEqual(list(tool["parameters"]["properties"]), ["keywords"])
        for term in ("明确", "LIVE", "MEMORY", "回放"):
            self.assertIn(term, body["system_instruction"])
        self.assertIn("/v1beta/interactions/test-live", requests[1].url.path)

    def test_defaults_and_refresh(self):
        api = Mock()
        api.create.return_value = SimpleNamespace(id="first")
        api.auth_tokens.create.return_value = SimpleNamespace(auth_token="short")
        self.assertEqual(issue(api), {"interactionId": "first", "authToken": "short"})
        issue(api, "first")
        api.create.assert_called_once()
        self.assertEqual(api.create.call_args.kwargs["api_version"], "v1beta")
        self.assertEqual(api.create.call_args.kwargs["generation_config"],
                         {"speech_config": [{"voice": "Fola", "language": "en-US"}]})
        issue(api, voice="Lora")
        self.assertEqual(api.create.call_args.kwargs["generation_config"]["speech_config"],
                         [{"voice": "Lora", "language": "en-US"}])
        self.assertEqual(api.auth_tokens.create.call_count, 3)
        api.auth_tokens.create.assert_called_with("first", api_version="v1beta")


class LocalAPI(AioHTTPTestCase):
    async def get_application(self):
        self.provider = Mock(return_value={"interactionId": "one", "authToken": "short"})
        return create_app(self.provider, None)

    async def post(self, path, **body):
        origin = str(self.client.make_url("/")).rstrip("/")
        return await self.client.post("/api/" + path, json=body, headers={"Origin": origin})

    async def test_tool_logs_allow_only_diagnostic_fields(self):
        tool = {"name": "recall_memory", "call_id": "call_001"}
        with self.assertLogs("duplex", level="INFO") as logs:
            call = await self.post("log", event_type="function_call", **tool,
                                   arguments={"keywords": ["钥匙", "rtsp://hidden@host"], "token": "hidden"})
            self.assertEqual(call.status, 204)
            result = await self.post("log", event_type="function_result", **tool, delivery="sent",
                                     elapsed_ms=9800, is_error=False, authToken="hidden",
                                     result={"status": "completed", "frames_sent": 10, "total_frames": 10,
                                             "memory_id": "abc", "data": "hidden"})
            self.assertEqual(result.status, 204)
        text = "\n".join(logs.output)
        for field in ("function_call", "call_001", "recall_memory", "钥匙", "function_result",
                      "sent", "9800", "completed", "frames_sent", "abc"):
            self.assertIn(field, text)
        self.assertNotIn("hidden", text)
        self.assertEqual((await self.post("log", event_type="output.audio.append")).status, 400)
        self.assertEqual((await self.client.post("/api/log", json={})).status, 403)

    async def test_page_and_local_assets(self):
        for path in ["/", *("/" + name for name in FILES)]:
            response = await self.client.get(path)
            self.assertEqual(response.status, 200, path)
            if path.endswith((".mjs", ".js")):
                self.assertEqual(response.content_type, "text/javascript")
            self.assertTrue(await response.read())
        config = await (await self.client.get("/api/config")).json()
        self.assertEqual(config, {"rtsp": False, "configured": True, "memory": {"before": 8, "after": 2}})
        self.provider.assert_not_called()

    async def test_local_only(self):
        for path in ("/.env", "/archive/get_started_liveAPI.py", "/app.py"):
            self.assertEqual((await self.client.get(path)).status, 404)
        denied = await self.client.post("/api/session", headers={"Origin": "https://example.org"})
        self.assertEqual(denied.status, 403)
        self.provider.assert_not_called()

    async def test_connection_logs_exclude_credentials_and_exception_text(self):
        with self.assertLogs("duplex", level="INFO") as logs:
            await self.post("session")
            await self.post("reconnect", interactionId="one")
            self.provider.side_effect = RuntimeError("sensitive")
            await self.post("session")
            result = await self.post("log", event_type="connection", status="connected",
                                     transport="WebRTC", authToken="sensitive")
            self.assertEqual(result.status, 204)
        text = "\n".join(logs.output)
        for term in ("session.created", "session.refreshed", "session.failed", "connected", "WebRTC"):
            self.assertIn(term, text)
        self.assertNotIn("short", text)
        self.assertNotIn("sensitive", text)

    async def test_reconnect_only_current(self):
        result = await self.post("session")
        self.assertEqual(set(await result.json()), {"interactionId", "authToken"})
        self.assertEqual(result.headers["Cache-Control"], "no-store")
        self.assertEqual((await self.post("reconnect", interactionId="alien")).status, 409)
        self.assertEqual((await self.post("reconnect", interactionId="one")).status, 200)
        self.provider.assert_called_with("one")

    async def test_voice_is_chosen_only_for_a_new_call(self):
        rejected = await self.post("session", voice="Kore")
        self.assertEqual(rejected.status, 400)
        self.provider.assert_not_called()
        chosen = await self.post("session", voice="Lora")
        self.assertEqual(chosen.status, 200)
        self.provider.assert_called_with(None, "Lora")
        await self.post("reconnect", interactionId="one")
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

        self.provider.side_effect = lambda target, voice="Fola": google_session("offline-only", target, voice)
        with patch.object(httpx2.Client, "send", limited), patch("time.sleep") as sleep:
            response = await self.post("session")
        self.assertEqual(len(requests), 1)
        sleep.assert_not_called()
        self.assertEqual(response.status, 429)
        message = (await response.json())["error"]
        self.assertIn("429", message)
        self.assertNotIn("sensitive", message)
