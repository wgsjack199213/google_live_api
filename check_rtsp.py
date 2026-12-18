"""单次验证本地 RTSP 预览，不启动网页、不保存画面。"""

import os
import subprocess
from pathlib import Path
from time import monotonic

from dotenv import dotenv_values

from rtsp import FIRST_FRAME_TIMEOUT, jpeg_command, rtsp_source


def diagnose(stderr):
    # FFmpeg 的错误行可能含完整凭据，只输出预定义的诊断。
    for marker, hint in (
        ("401 Unauthorized", "认证失败，请核对摄像头本地账号和设备密码。"),
        ("403 Forbidden", "设备拒绝访问，请检查账号的取流权限。"),
        ("404 Not Found", "请检查码流路径和摄像头通道。"),
        ("Connection refused", "连接被拒绝，请检查 RTSP 服务和端口。"),
        ("No route to host", "设备不可达，请检查 IP、局域网和本地网络权限。"),
        ("Failed to resolve hostname", "无法解析摄像头主机名。"),
        ("Connection timed out", "连接超时，请检查摄像头网络。"),
    ):
        if marker.encode() in stderr:
            return f"{marker}：{hint}"
    return "未解出完整 JPEG，请检查码流、视频编码和 FFmpeg 支持。"


def main():
    if "RTSP_URL" in os.environ:
        print("使用终端环境变量 RTSP_URL，优先于 .env。")
        url = os.environ["RTSP_URL"]
    else:
        config = dotenv_values(Path(__file__).with_name(".env"), interpolate=False)
        url = config.get("RTSP_URL") or ""
    source = rtsp_source(url)
    if not source:
        print("请检查 RTSP_URL 的协议、主机、端口和账号密码中的特殊字符编码。")
        return 2

    command = jpeg_command(source, single_frame=True)
    start = monotonic()
    try:
        result = subprocess.run(command, capture_output=True, timeout=FIRST_FRAME_TIMEOUT)
    except subprocess.TimeoutExpired:
        print(f"超时：{FIRST_FRAME_TIMEOUT} 秒内没有完成首帧解码，请检查网络和码流。")
        return 1
    except OSError:
        print("无法启动 FFmpeg，请检查安装、PATH 和执行权限。")
        return 2

    frame = result.stdout
    if result.returncode or not frame.startswith(b"\xff\xd8") or not frame.endswith(b"\xff\xd9"):
        print(diagnose(result.stderr))
        return 1
    print(f"RTSP 预览成功：解出一帧 JPEG（{len(frame)} 字节，耗时 {monotonic() - start:.2f} 秒）。")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
