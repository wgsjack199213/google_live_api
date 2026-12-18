import io
import os
import subprocess
import sys
from contextlib import redirect_stdout
from pathlib import Path
from unittest import TestCase
from unittest.mock import patch


SCRIPT = Path(__file__).resolve().parents[1] / "check_rtsp.py"
URL = "rtsp://viewer:private-value@camera.invalid:554/stream1"


class CameraCheck(TestCase):
    def test_rejects_invalid_config_without_connecting(self):
        result = subprocess.run(
            [sys.executable, str(SCRIPT)], env={**os.environ, "RTSP_URL": "bad-url"},
            capture_output=True, text=True,
        )
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("RTSP_URL", result.stdout)
        self.assertNotIn("bad-url", result.stdout + result.stderr)

    def check(self, result):
        from check_rtsp import main

        output = io.StringIO()
        with patch.dict(os.environ, RTSP_URL=URL), patch("subprocess.run") as run:
            if isinstance(result, Exception):
                run.side_effect = result
            else:
                run.return_value = result
            with redirect_stdout(output):
                code = main()
        run.assert_called_once()
        command = run.call_args.args[0]
        self.assertEqual(command[command.index("-i") + 1], URL)
        self.assertEqual(command[command.index("-rtsp_transport") + 1], "tcp")
        self.assertEqual(command[command.index("-frames:v") + 1], "1")
        self.assertEqual(run.call_args.kwargs["timeout"], 10)
        self.assertNotIn("private-value", output.getvalue())
        return code, output.getvalue()

    def test_requires_complete_jpeg(self):
        for data, success in [(b"", False), (b"\xff\xd8partial", False),
                              (b"\xff\xd8frame\xff\xd9", True)]:
            with self.subTest(data=data):
                code, _ = self.check(subprocess.CompletedProcess([], 0, data, b""))
                self.assertEqual(code == 0, success)

    def test_reports_camera_errors_without_raw_logs(self):
        for status in ("401 Unauthorized", "403 Forbidden", "404 Not Found",
                       "Connection refused", "No route to host"):
            with self.subTest(status=status):
                error = f"method DESCRIBE failed: {status}\nError opening {URL}"
                code, message = self.check(subprocess.CompletedProcess([], 8, b"", error.encode()))
                self.assertNotEqual(code, 0)
                self.assertIn(status.split()[0], message)

    def test_timeout_or_missing_ffmpeg(self):
        for error, text in [(subprocess.TimeoutExpired([URL], 10), "超时"),
                            (FileNotFoundError(URL), "FFmpeg")]:
            with self.subTest(text=text):
                code, message = self.check(error)
                self.assertNotEqual(code, 0)
                self.assertIn(text, message)
