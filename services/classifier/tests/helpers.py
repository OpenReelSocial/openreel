"""Test helpers. All media is synthetic; see conftest.py."""

from __future__ import annotations

import numpy as np
from PIL import Image

AUTHOR = "did:plc:testauthor"
VIDEO_CID = "bafkreitestvideo"


def noise_image(seed: int, size: tuple[int, int] = (360, 640)) -> Image.Image:
    """Smooth random blobs: textured enough for a high PDQ quality."""
    rng = np.random.default_rng(seed)
    small = rng.integers(0, 256, size=(size[1] // 40, size[0] // 40, 3), dtype=np.uint8)
    return Image.fromarray(small).resize(size, Image.Resampling.BICUBIC)
