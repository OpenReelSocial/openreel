import subprocess

import httpx
import pytest
from helpers import AUTHOR, VIDEO_CID

from classifier.frames import (
    FrameError,
    RenditionGone,
    parse_variants,
    playlist_url,
    sample_frames,
    smallest_variant_url,
)


def test_playlist_url_encodes_the_did_like_the_appview() -> None:
    assert (
        playlist_url("https://media.example", "did:plc:abc", "bafy")
        == "https://media.example/did%3Aplc%3Aabc/bafy/playlist.m3u8"
    )


def test_parse_variants_handles_quoted_commas() -> None:
    playlist = (
        "#EXTM3U\n"
        '#EXT-X-STREAM-INF:CODECS="avc1.64001f,mp4a.40.2",BANDWIDTH=3000000\n'
        "avc_720/index.m3u8\n"
        "#EXT-X-STREAM-INF:BANDWIDTH=800000\n"
        "avc_360/index.m3u8\n"
    )
    variants = parse_variants(playlist)
    assert [(v.bandwidth, v.uri) for v in variants] == [
        (3000000, "avc_720/index.m3u8"),
        (800000, "avc_360/index.m3u8"),
    ]


def test_picks_the_smallest_variant(media_server: str) -> None:
    with httpx.Client() as client:
        url = smallest_variant_url(client, playlist_url(media_server, AUTHOR, VIDEO_CID))
    assert url.endswith("/avc_360/index.m3u8")


def test_missing_renditions_are_gone(media_server: str) -> None:
    with httpx.Client() as client, pytest.raises(RenditionGone):
        smallest_variant_url(client, playlist_url(media_server, AUTHOR, "bafkreimissing"))


def test_samples_evenly_spaced_frames(media_server: str) -> None:
    with httpx.Client() as client:
        url = smallest_variant_url(client, playlist_url(media_server, AUTHOR, VIDEO_CID))
    frames = sample_frames(url, count=4, duration_ms=4000, timeout_s=60)
    assert len(frames) == 4
    assert all(frame.size == (360, 640) and frame.mode == "RGB" for frame in frames)


def test_unreadable_input_is_a_frame_error(media_server: str) -> None:
    with pytest.raises(FrameError):
        sample_frames(f"{media_server}/nothing.m3u8", count=2, duration_ms=None, timeout_s=30)


def test_refuses_local_files(media_server: str, tmp_path) -> None:
    # The protocol whitelist keeps a playlist from reading the host's files:
    # even a perfectly good local video is refused.
    local = tmp_path / "x.mp4"
    subprocess.run(
        ["ffmpeg", "-loglevel", "error", "-f", "lavfi", "-i", "testsrc2=duration=1", str(local)],
        check=True,
    )
    with pytest.raises(FrameError, match=r"whitelist|not allowed|Protocol"):
        sample_frames(str(local), count=1, duration_ms=None, timeout_s=30)


def test_slow_ffmpeg_is_a_frame_error(monkeypatch: pytest.MonkeyPatch) -> None:
    # A stalled download or decode is bounded, then retried like any failure.
    def stall(command: list[str], **kwargs: object) -> None:
        raise subprocess.TimeoutExpired(command, kwargs["timeout"])

    monkeypatch.setattr(subprocess, "run", stall)
    with pytest.raises(FrameError, match="timed out after 5s"):
        sample_frames("http://cdn/v.m3u8", count=2, duration_ms=4000, timeout_s=5)


def test_variantless_playlist_is_a_frame_error() -> None:
    client = httpx.Client(
        transport=httpx.MockTransport(lambda _r: httpx.Response(200, text="#EXTM3U\n"))
    )
    with pytest.raises(FrameError, match="no variants"):
        smallest_variant_url(client, "http://cdn/a/b/playlist.m3u8")
