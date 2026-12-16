"""Download the pinned NSFW image model and export it to ONNX (ADR-0013).

Run at image build time so the runtime image needs only onnxruntime:

    uv run --group export python scripts/export_model.py /models
"""

from __future__ import annotations

import hashlib
import json
import sys
import tempfile
from pathlib import Path

import httpx
import numpy as np
import onnxruntime as ort
import timm
import torch
from safetensors.torch import load_file

REPO = "Marqo/nsfw-image-detection-384"
REVISION = "0c26ec22111b83f106d72a55f611ec35962bcb65"
WEIGHTS_SHA256 = "6bf2e0f64a1d20169736c2836e3a787b12379fdc08ba87f7d94a7a3d58eeefce"
ARCHITECTURE = "vit_tiny_patch16_384"
# Tags every verdict and Ozone externalId, so change it with the revision.
MODEL_NAME = "marqo-nsfw-384@0c26ec2"


def fetch(path: str) -> bytes:
    url = f"https://huggingface.co/{REPO}/resolve/{REVISION}/{path}"
    response = httpx.get(url, follow_redirects=True, timeout=120)
    response.raise_for_status()
    return response.content


def main(out_dir: Path) -> None:
    out_dir.mkdir(parents=True, exist_ok=True)

    config = json.loads(fetch("config.json"))
    labels: list[str] = config["label_names"]
    weights = fetch("model.safetensors")
    digest = hashlib.sha256(weights).hexdigest()
    if digest != WEIGHTS_SHA256:
        sys.exit(f"model.safetensors has SHA-256 {digest}, expected {WEIGHTS_SHA256}")

    model = timm.create_model(ARCHITECTURE, pretrained=False, num_classes=len(labels))
    with tempfile.NamedTemporaryFile(suffix=".safetensors") as file:
        file.write(weights)
        file.flush()
        model.load_state_dict(load_file(file.name))
    model.eval()

    onnx_path = out_dir / "nsfw.onnx"
    example = torch.rand(1, 3, 384, 384)
    torch.onnx.export(
        model,
        (example,),
        str(onnx_path),
        input_names=["pixels"],
        output_names=["logits"],
        dynamic_axes={"pixels": {0: "batch"}, "logits": {0: "batch"}},
        opset_version=17,
        dynamo=False,
    )

    probe = torch.rand(3, 3, 384, 384) * 2 - 1
    with torch.no_grad():
        expected = model(probe).numpy()
    session = ort.InferenceSession(str(onnx_path), providers=["CPUExecutionProvider"])
    (actual,) = session.run(None, {"pixels": probe.numpy()})
    if not np.allclose(expected, actual, atol=1e-3):
        sys.exit(f"ONNX output differs from PyTorch by {np.abs(expected - actual).max()}")

    meta = {
        "name": MODEL_NAME,
        "repo": REPO,
        "revision": REVISION,
        "weightsSha256": WEIGHTS_SHA256,
        "labels": labels,
        "inputSize": 384,
        "mean": config["pretrained_cfg"]["mean"],
        "std": config["pretrained_cfg"]["std"],
    }
    (out_dir / "nsfw.json").write_text(json.dumps(meta, indent=2) + "\n")
    size_mb = onnx_path.stat().st_size / 1e6
    print(f"wrote {onnx_path} ({size_mb:.1f} MB) and nsfw.json")


if __name__ == "__main__":
    if len(sys.argv) != 2:
        sys.exit("usage: export_model.py <output directory>")
    main(Path(sys.argv[1]))
