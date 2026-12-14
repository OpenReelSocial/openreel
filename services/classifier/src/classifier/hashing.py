"""Layer 1: perceptual hash matching against a known-bad list (plan §5.8.1).

Frames are hashed with PDQ, Meta's open perceptual hash and the format
industry hash-sharing programs (ThreatExchange, the Tech Coalition) exchange.
Hashes are 256 bits, written as 64 hex digits in the same encoding as
python-threatexchange, so lists from those sources load unchanged.

The list is a text file named by CLASSIFIER_HASH_LIST: one hash per line,
optionally followed by whitespace and an identifier echoed in the takedown
comment. Blank lines and lines starting with `#` are ignored. With no file,
nothing matches. OpenReel ships no list; see docs/architecture/moderation.md.
"""

from __future__ import annotations

import logging
import re
from dataclasses import dataclass
from pathlib import Path

import numpy as np
import pdqhash
from PIL import Image

log = logging.getLogger(__name__)

_HEX = re.compile(r"^[0-9a-fA-F]{64}$")


@dataclass(frozen=True)
class FrameHash:
    hex: str
    quality: int


@dataclass(frozen=True)
class HashMatch:
    frame_hash: str
    listed_hash: str
    listed_id: str
    distance: int


def hash_frame(image: Image.Image) -> FrameHash:
    vector, quality = pdqhash.compute(np.asarray(image.convert("RGB")))
    bits = "".join(str(int(bit)) for bit in vector)
    return FrameHash(f"{int(bits, 2):064x}", int(quality))


def _to_bytes(hexes: list[str]) -> np.ndarray:
    if not hexes:
        return np.zeros((0, 32), dtype=np.uint8)
    return np.frombuffer(bytes.fromhex("".join(hexes)), dtype=np.uint8).reshape(-1, 32)


class HashList:
    def __init__(self, entries: list[tuple[str, str]]) -> None:
        self._hashes = [hex_.lower() for hex_, _ in entries]
        self._ids = [id_ for _, id_ in entries]
        self._bytes = _to_bytes(self._hashes)

    def __len__(self) -> int:
        return len(self._hashes)

    @classmethod
    def empty(cls) -> HashList:
        return cls([])

    @classmethod
    def load(cls, path: Path | None) -> HashList:
        if path is None:
            return cls.empty()
        entries: list[tuple[str, str]] = []
        for number, raw in enumerate(path.read_text().splitlines(), start=1):
            line = raw.strip()
            if not line or line.startswith("#"):
                continue
            hex_, _, rest = line.partition(" ")
            hex_ = hex_.split("\t", 1)[0]
            if not _HEX.match(hex_):
                raise ValueError(f"{path}:{number}: not a 64-digit hex PDQ hash")
            entries.append((hex_, rest.strip() or f"line {number}"))
        log.info("loaded hash list", extra={"hashes": len(entries)})
        return cls(entries)

    def match(self, frame: FrameHash, max_distance: int) -> HashMatch | None:
        """The closest listed hash within `max_distance` bits, if any."""
        if not self._hashes:
            return None
        probe = _to_bytes([frame.hex])
        distances = np.unpackbits(np.bitwise_xor(self._bytes, probe), axis=1).sum(axis=1)
        best = int(np.argmin(distances))
        distance = int(distances[best])
        if distance > max_distance:
            return None
        return HashMatch(frame.hex, self._hashes[best], self._ids[best], distance)
