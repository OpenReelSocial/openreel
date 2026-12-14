import json
import shutil
import subprocess
import tempfile
import threading
import urllib.request
from pathlib import Path

import numpy as np
import pytest
from helpers import noise_image
from PIL import Image

from classifier.app import create_server
from classifier.config import Config
from classifier.nsfw import OnnxNsfwScorer, preprocess, softmax, square_crops

DEFAULT_THRESHOLD = Config(database_url="", media_url="").nsfw_threshold


def test_square_crops_cover_a_vertical_frame() -> None:
    crops = square_crops(Image.new("RGB", (360, 640)))
    assert [c.size for c in crops] == [(360, 360), (360, 360)]
    assert square_crops(Image.new("RGB", (100, 100)))[0].size == (100, 100)
    assert len(square_crops(Image.new("RGB", (1000, 100)))) == 10


def test_preprocess_normalizes_to_minus_one_one() -> None:
    pixels = preprocess(Image.new("RGB", (50, 50), (255, 0, 128)), 384, [0.5] * 3, [0.5] * 3)
    assert pixels.shape == (3, 384, 384)
    assert np.allclose(pixels[0], 1.0)
    assert np.allclose(pixels[1], -1.0)


def test_softmax_rows_sum_to_one() -> None:
    probabilities = softmax(np.array([[2.0, 0.0], [-1.0, 3.0]]))
    assert np.allclose(probabilities.sum(axis=1), 1.0)


def test_real_model_scores_synthetic_frames(model_dir: Path) -> None:
    scorer = OnnxNsfwScorer(model_dir)
    scores = scorer.score([noise_image(1), noise_image(2, (640, 360))])
    assert len(scores) == 2
    assert all(0.0 <= s <= 1.0 for s in scores)


def benign_frames() -> dict[str, Image.Image]:
    """Plainly benign synthetic frames: flat colors (including skin-like
    tones), gradients, patterns, noise, and ffmpeg's test sources."""
    width, height = 360, 640
    colors = {
        "black": (0, 0, 0),
        "white": (255, 255, 255),
        "grey": (128, 128, 128),
        "red": (220, 30, 30),
        "blue": (20, 60, 200),
        "beige": (225, 190, 160),
        "brown": (140, 90, 60),
    }
    frames = {f"solid-{n}": Image.new("RGB", (width, height), c) for n, c in colors.items()}
    ramp = np.linspace(0, 255, width, dtype=np.uint8)
    frames["gradient-grey"] = Image.fromarray(np.stack([np.tile(ramp, (height, 1))] * 3, -1))
    warm = np.linspace(0, 255, height, dtype=np.uint8)[:, None].repeat(width, 1)
    frames["gradient-warm"] = Image.fromarray(
        np.stack([warm, warm // 3 * 2, warm // 2], -1).astype(np.uint8)
    )
    board = ((np.indices((height, width)) // 40).sum(0) % 2 * 255).astype(np.uint8)
    frames["checkerboard"] = Image.fromarray(np.stack([board] * 3, -1))
    for seed in range(3):
        frames[f"noise-{seed}"] = noise_image(seed)
    if shutil.which("ffmpeg") is not None:
        with tempfile.TemporaryDirectory() as work:
            for source in ("testsrc2", "smptebars", "mandelbrot", "rgbtestsrc"):
                out = Path(work) / f"{source}.png"
                subprocess.run(
                    [
                        "ffmpeg",
                        "-loglevel",
                        "error",
                        "-f",
                        "lavfi",
                        "-i",
                        f"{source}=size={width}x{height}:rate=1",
                        "-frames:v",
                        "1",
                        str(out),
                    ],
                    check=True,
                )
                with Image.open(out) as image:
                    frames[f"ffmpeg-{source}"] = image.convert("RGB")
    return frames


#: Benign frames the current model scores at or above the default threshold.
#: A flat skin-like color (no shapes at all) scores about 0.53 with
#: Marqo/nsfw-image-detection-384, so a video holding such a frame (a fade, a
#: plain wall) is sent to human review. That errs toward review, not toward
#: `safe`, but it is a false positive; see the strict xfail below.
KNOWN_FALSE_POSITIVES = {"solid-beige"}


def score_benign(model_dir: Path) -> dict[str, float]:
    frames = benign_frames()
    scores = OnnxNsfwScorer(model_dir).score(list(frames.values()))
    return dict(zip(frames, scores, strict=True))


def test_real_model_has_no_false_positives_on_benign_frames(model_dir: Path) -> None:
    # A benign-only false-positive check. It does not measure recall: that
    # needs a labeled harmful set, which only a moderation team may assemble
    # (docs/testing/). Nothing harmful is used or committed here.
    scores = score_benign(model_dir)
    for name, score in sorted(scores.items(), key=lambda item: -item[1]):
        print(f"benign {name:22s} {score:.4f}")
    flagged = {
        name: score
        for name, score in scores.items()
        if score >= DEFAULT_THRESHOLD and name not in KNOWN_FALSE_POSITIVES
    }
    assert flagged == {}, f"benign frames would go to review: {flagged}"


@pytest.mark.xfail(strict=True, reason="known false positive: flat skin-like frame scores ~0.53")
def test_flat_skin_tone_frame_is_not_flagged(model_dir: Path) -> None:
    scores = score_benign(model_dir)
    assert all(scores[name] < DEFAULT_THRESHOLD for name in KNOWN_FALSE_POSITIVES)


def test_health_matches_the_service_contract() -> None:
    server = create_server("127.0.0.1", 0, lambda: {"cursor": 7})
    threading.Thread(target=server.serve_forever, daemon=True).start()
    base = f"http://127.0.0.1:{server.server_address[1]}"
    try:
        with urllib.request.urlopen(f"{base}/health") as response:
            health = json.loads(response.read())
        with urllib.request.urlopen(f"{base}/status") as response:
            status = json.loads(response.read())
    finally:
        server.shutdown()
    assert health["status"] == "ok"
    assert health["service"] == "classifier"
    assert set(health) == {"status", "service", "version", "uptimeSeconds"}
    assert status == {"cursor": 7}
