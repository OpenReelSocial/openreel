import io
from pathlib import Path

import pytest
from helpers import noise_image
from PIL import Image

from classifier.hashing import HashList, hash_frame


def test_hash_is_64_hex_digits_with_quality() -> None:
    frame_hash = hash_frame(noise_image(1))
    assert len(frame_hash.hex) == 64
    int(frame_hash.hex, 16)
    assert frame_hash.quality >= 50


def test_flat_frames_have_low_quality() -> None:
    assert hash_frame(Image.new("RGB", (360, 640), (0, 0, 0))).quality < 50


def test_matches_a_reencoded_resized_copy(tmp_path: Path) -> None:
    original = noise_image(2)
    listed = tmp_path / "hashes.txt"
    listed.write_text(f"# test list\n\n{hash_frame(original).hex} sample-2\n")
    hashes = HashList.load(listed)
    assert len(hashes) == 1

    buffer = io.BytesIO()
    original.resize((270, 480)).save(buffer, format="JPEG", quality=60)
    copy = Image.open(io.BytesIO(buffer.getvalue()))
    match = hashes.match(hash_frame(copy), max_distance=31)
    assert match is not None
    assert match.listed_id == "sample-2"
    assert match.distance <= 31


def test_unrelated_frames_do_not_match(tmp_path: Path) -> None:
    listed = tmp_path / "hashes.txt"
    listed.write_text(f"{hash_frame(noise_image(3)).hex}\n")
    assert HashList.load(listed).match(hash_frame(noise_image(4)), max_distance=31) is None


def test_empty_list_matches_nothing() -> None:
    hashes = HashList.load(None)
    assert len(hashes) == 0
    assert hashes.match(hash_frame(noise_image(5)), max_distance=256) is None


def test_rejects_malformed_lines(tmp_path: Path) -> None:
    listed = tmp_path / "hashes.txt"
    listed.write_text("not-a-hash\n")
    with pytest.raises(ValueError, match=r"hashes\.txt:1"):
        HashList.load(listed)
