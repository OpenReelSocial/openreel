"""Frame sampling from a published HLS rendition with ffmpeg.

The classifier reads what viewers would watch, over HTTP from the media CDN,
so it works the same against local nginx and CloudFront and never touches the
media store. It picks the lowest-bandwidth variant (the 360p H.264 rendition
when the source was that large) to keep download and decode cheap.
"""

from __future__ import annotations

import subprocess
import tempfile
from dataclasses import dataclass
from pathlib import Path
from urllib.parse import quote, urljoin

import httpx
from PIL import Image


class RenditionGone(Exception):
    """The renditions are no longer published (deleted or taken down)."""


class FrameError(Exception):
    """The video could not be sampled. Retried, then reported for review."""


@dataclass(frozen=True)
class Variant:
    bandwidth: int
    uri: str


def playlist_url(media_url: str, author_did: str, video_cid: str) -> str:
    # Same layout and DID encoding as the AppView's hydrated playlist URLs.
    return f"{media_url}/{quote(author_did, safe='')}/{video_cid}/playlist.m3u8"


def parse_variants(playlist: str) -> list[Variant]:
    """Variants of a multivariant playlist, in file order."""
    variants: list[Variant] = []
    pending: int | None = None
    for raw in playlist.splitlines():
        line = raw.strip()
        if line.startswith("#EXT-X-STREAM-INF:"):
            pending = 0
            for attribute in _attributes(line.split(":", 1)[1]):
                key, _, value = attribute.partition("=")
                if key == "BANDWIDTH" and value.isdigit():
                    pending = int(value)
        elif line and not line.startswith("#") and pending is not None:
            variants.append(Variant(pending, line))
            pending = None
    return variants


def _attributes(text: str) -> list[str]:
    """Splits an HLS attribute list on commas outside quoted strings."""
    parts, current, quoted = [], [], False
    for char in text:
        if char == '"':
            quoted = not quoted
        if char == "," and not quoted:
            parts.append("".join(current))
            current = []
        else:
            current.append(char)
    parts.append("".join(current))
    return parts


def smallest_variant_url(client: httpx.Client, master_url: str) -> str:
    response = client.get(master_url)
    if response.status_code in (403, 404):
        raise RenditionGone(master_url)
    response.raise_for_status()
    variants = parse_variants(response.text)
    if not variants:
        raise FrameError(f"no variants in {master_url}")
    smallest = min(variants, key=lambda variant: variant.bandwidth)
    return urljoin(master_url, smallest.uri)


def sample_frames(
    source: str,
    count: int,
    duration_ms: int | None,
    timeout_s: float,
) -> list[Image.Image]:
    """Decodes `count` frames spread evenly over the video, as RGB images.

    One single-threaded ffmpeg pass: the shared host's CPUs also transcode.
    """
    duration_s = (duration_ms or 0) / 1000
    rate = count / duration_s if duration_s > 0 else 1.0
    with tempfile.TemporaryDirectory(prefix="classifier-") as work:
        command = [
            "ffmpeg",
            "-hide_banner",
            "-loglevel",
            "error",
            "-nostdin",
            # Only network inputs: a playlist cannot pull in local files.
            "-protocol_whitelist",
            "http,https,tcp,tls,crypto",
            "-threads",
            "1",
            "-i",
            source,
            "-map",
            "0:v:0",
            "-vf",
            f"fps={rate:.6f},scale='min(iw,640)':-2",
            "-frames:v",
            str(count),
            str(Path(work) / "frame_%03d.png"),
        ]
        try:
            result = subprocess.run(command, capture_output=True, timeout=timeout_s, check=False)
        except subprocess.TimeoutExpired as error:
            raise FrameError(f"ffmpeg timed out after {timeout_s:.0f}s") from error
        if result.returncode != 0:
            stderr = result.stderr.decode(errors="replace").strip()[-500:]
            raise FrameError(f"ffmpeg exited {result.returncode}: {stderr}")
        frames = []
        for path in sorted(Path(work).glob("frame_*.png")):
            with Image.open(path) as image:
                frames.append(image.convert("RGB"))
    if not frames:
        raise FrameError("ffmpeg produced no frames")
    return frames
