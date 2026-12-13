import json
import threading
import urllib.request
from pathlib import Path

import numpy as np
from helpers import noise_image
from PIL import Image

from classifier.app import create_server
from classifier.nsfw import OnnxNsfwScorer, preprocess, softmax, square_crops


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
