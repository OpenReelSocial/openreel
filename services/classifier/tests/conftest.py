"""Shared fixtures. Every image and video here is synthetic (ffmpeg test
patterns, numpy noise); no real media, and never harmful media, is committed."""

from __future__ import annotations

import os
import shutil
import subprocess
import threading
from collections.abc import Iterator
from functools import partial
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

import pytest
from helpers import AUTHOR, VIDEO_CID


class _QuietHandler(SimpleHTTPRequestHandler):
    def log_message(self, format: str, *args: object) -> None:
        pass


@pytest.fixture(scope="session")
def media_server(tmp_path_factory: pytest.TempPathFactory) -> Iterator[str]:
    """A media CDN stand-in serving one synthetic video in the media layout."""
    if shutil.which("ffmpeg") is None:
        pytest.skip("needs ffmpeg")
    root = tmp_path_factory.mktemp("media")
    video = root / AUTHOR / VIDEO_CID
    for name, size in (("avc_360", "360x640"), ("avc_720", "720x1280")):
        (video / name).mkdir(parents=True)
        subprocess.run(
            [
                "ffmpeg",
                "-loglevel",
                "error",
                "-f",
                "lavfi",
                "-i",
                f"testsrc2=size={size}:rate=30:duration=4",
                "-c:v",
                "libx264",
                "-g",
                "30",
                "-f",
                "hls",
                "-hls_time",
                "2",
                "-hls_segment_type",
                "fmp4",
                "-hls_playlist_type",
                "vod",
                str(video / name / "index.m3u8"),
            ],
            check=True,
        )
    (video / "playlist.m3u8").write_text(
        "#EXTM3U\n"
        '#EXT-X-STREAM-INF:BANDWIDTH=3000000,RESOLUTION=720x1280,CODECS="avc1.64001f"\n'
        "avc_720/index.m3u8\n"
        '#EXT-X-STREAM-INF:BANDWIDTH=800000,RESOLUTION=360x640,CODECS="avc1.64001e"\n'
        "avc_360/index.m3u8\n"
    )
    server = ThreadingHTTPServer(("127.0.0.1", 0), partial(_QuietHandler, directory=str(root)))
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    yield f"http://127.0.0.1:{server.server_address[1]}"
    server.shutdown()


@pytest.fixture
def model_dir() -> Path:
    """The exported model: CLASSIFIER_MODEL_DIR, else .models (make classifier-model)."""
    default = Path(__file__).resolve().parent.parent / ".models"
    path = Path(os.environ.get("CLASSIFIER_MODEL_DIR", default))
    if not (path / "nsfw.onnx").exists():
        pytest.skip("no exported model; run 'make classifier-model'")
    return path
