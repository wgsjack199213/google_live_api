"""FFmpeg input and JPEG settings shared by preview and the RTSP check."""

from urllib.parse import urlsplit


FIRST_FRAME_TIMEOUT = 10


def rtsp_source(url):
    try:
        parsed = urlsplit(url)
        if (
            parsed.scheme not in ("rtsp", "rtsps")
            or not parsed.hostname
            or parsed.port == 0
            or url.count("@") > 1
            or parsed.fragment
        ):
            return None
    except ValueError:
        return None
    return ["-rtsp_transport", "tcp", "-i", url]


def jpeg_command(source, *, single_frame=False):
    limit = ["-frames:v", "1"] if single_frame else []
    return [
        "ffmpeg", "-nostdin", "-loglevel", "error", *source,
        "-an", "-sn", "-dn", "-vf", "fps=12,scale='min(960,iw)':-2",
        "-c:v", "mjpeg", "-q:v", "5", *limit, "-f", "image2pipe", "pipe:1",
    ]
