"""Layer 3 frame classifier: NSFW probability per frame, CPU-only ONNX.

The model is Marqo/nsfw-image-detection-384 (Apache-2.0), a ViT-Tiny
fine-tuned for NSFW vs SFW. scripts/export_model.py converts it to ONNX at
image build time and writes `nsfw.onnx` and `nsfw.json` to the model
directory; nothing here downloads anything.
"""

from __future__ import annotations

import json
import math
from collections.abc import Sequence
from pathlib import Path
from typing import Protocol

import numpy as np
from PIL import Image


class FrameScorer(Protocol):
    name: str

    def score(self, frames: Sequence[Image.Image]) -> list[float]:
        """P(NSFW) for each frame."""
        ...


def square_crops(image: Image.Image) -> list[Image.Image]:
    """Square crops that together cover the whole frame.

    The model was evaluated on a center square crop (timm, crop_pct 1). A
    vertical 9:16 frame's center square misses almost half the picture, so
    score enough evenly spaced squares to cover it: two for 9:16, one for a
    square frame.
    """
    width, height = image.size
    side = min(width, height)
    count = math.ceil(max(width, height) / side)
    if count <= 1:
        return [image]
    span = max(width, height) - side
    crops = []
    for i in range(count):
        offset = round(span * i / (count - 1))
        box = (
            (offset, 0, offset + side, side) if width > height else (0, offset, side, offset + side)
        )
        crops.append(image.crop(box))
    return crops


def preprocess(
    image: Image.Image, size: int, mean: Sequence[float], std: Sequence[float]
) -> np.ndarray:
    """A square crop resized to size x size (bicubic) and normalized, as timm does."""
    resized = image.convert("RGB").resize((size, size), Image.Resampling.BICUBIC)
    pixels = np.asarray(resized, dtype=np.float32) / 255.0
    pixels = (pixels - np.asarray(mean, dtype=np.float32)) / np.asarray(std, dtype=np.float32)
    return pixels.transpose(2, 0, 1)


def softmax(logits: np.ndarray) -> np.ndarray:
    shifted = logits - logits.max(axis=-1, keepdims=True)
    exp = np.exp(shifted)
    return exp / exp.sum(axis=-1, keepdims=True)


class OnnxNsfwScorer:
    def __init__(self, model_dir: Path) -> None:
        import onnxruntime as ort

        meta = json.loads((model_dir / "nsfw.json").read_text())
        self.name: str = meta["name"]
        self._size: int = meta["inputSize"]
        self._mean: list[float] = meta["mean"]
        self._std: list[float] = meta["std"]
        self._nsfw_index: int = meta["labels"].index("NSFW")

        options = ort.SessionOptions()
        # Small, bounded footprint on a shared 2-vCPU host.
        options.intra_op_num_threads = 1
        options.inter_op_num_threads = 1
        options.enable_cpu_mem_arena = False
        self._session = ort.InferenceSession(
            str(model_dir / "nsfw.onnx"), options, providers=["CPUExecutionProvider"]
        )

    def score(self, frames: Sequence[Image.Image]) -> list[float]:
        """Per frame, the highest P(NSFW) over its square crops."""
        scores = []
        for frame in frames:
            crops = square_crops(frame)
            batch = np.stack([preprocess(c, self._size, self._mean, self._std) for c in crops])
            (logits,) = self._session.run(None, {"pixels": batch})
            scores.append(float(softmax(logits)[:, self._nsfw_index].max()))
        return scores
