"""Pinned fused-repository rendering only; narration and timed subtitles come from the host."""
import contextlib
import json
import socket
import sys
from pathlib import Path


def main():
    request = json.loads(sys.stdin.readline(100000))
    # Keep the class contract: ssl imports SSLSocket(socket.socket).
    class OfflineSocket(socket.socket):
        def __init__(self, *args, **kwargs):
            raise OSError("video_worker_direct_network_denied")
    socket.socket = OfflineSocket
    # The fused renderer has no Pillow dependency; validate image inputs by
    # extension. Encoding surfaces content problems via ffmpeg failure.
    allowed = {".jpg", ".jpeg", ".png", ".webp"}
    for name in request["image_paths"]:
        if Path(name).suffix.lower() not in allowed:
            raise ValueError("invalid_video_source_image")
    # Upstream prints progress; keep stdout as a single bounded result frame.
    with contextlib.redirect_stdout(sys.stderr):
        from creater.toutiao import make_toutiao_video
        result = make_toutiao_video(**request)
    if Path(result["filename"]).name != result["filename"]:
        raise ValueError("invalid_video_output")
    print(json.dumps(result, ensure_ascii=False), flush=True)


if __name__ == "__main__":
    main()
