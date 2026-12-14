"""Speech screening (ADR-0013 amendment). Audio here is synthetic (ffmpeg
tones and silence); transcripts are injected strings of made-up words. No
speech synthesis, no recordings, and never real harmful terms."""

from __future__ import annotations

import hashlib
import json
import os
import shutil
import subprocess
from pathlib import Path

import httpx
import numpy as np
import pytest

from classifier.audio import (
    SAMPLE_RATE,
    AudioError,
    AudioScreen,
    Lexicon,
    WhisperTranscriber,
    extract_audio,
)
from classifier.audio_assets import MODELS, Asset, AssetError, fetch
from classifier.config import ConfigError, load_config
from classifier.db import Post
from classifier.decide import Outcome, decide
from classifier.ozone import OzoneModerator

LEXICON = Lexicon(
    "test-lexicon",
    [("zorblax", None), ("Frob Nozzle", "spam"), ("quux", "nsfw"), ("", None)],
)


class Silent:
    name = "silent@1"

    def transcribe(self, audio: np.ndarray) -> str:
        return ""


def screen() -> AudioScreen:
    return AudioScreen(Silent(), LEXICON, max_seconds=60, timeout_s=10)


# --- lexicon -----------------------------------------------------------------


def test_matches_whole_words_and_phrases_case_insensitively() -> None:
    found, first = LEXICON.find("I said ZORBLAX, then frob   nozzle and zorblax again.")
    assert [m.term for m in found] == ["zorblax", "frob nozzle"]
    assert first == 7
    assert [m.label for m in found] == [None, "spam"]


def test_does_not_match_inside_other_words() -> None:
    # The Scunthorpe problem: substrings are not matches.
    assert LEXICON.find("zorblaxian quuxes frobnozzle frob") == ([], None)


def test_loads_terms_labels_and_comments(tmp_path: Path) -> None:
    path = tmp_path / "list.txt"
    path.write_text("# a comment\nzorblax\n\nfrob nozzle\tspam\n  \n")
    lexicon = Lexicon.load(path, "custom")
    assert len(lexicon) == 2
    assert lexicon.name == "custom"
    found, _ = lexicon.find("frob nozzle")
    assert found[0].label == "spam"


def test_a_flagged_transcript_carries_an_excerpt_and_candidate_label() -> None:
    padding = "lorem " * 100
    finding = screen().screen_transcript(f"{padding}a quux here {padding}", seconds=42)
    assert finding.flagged
    assert finding.candidate_label == "nsfw"
    assert "a quux here" in finding.excerpt
    assert len(finding.excerpt) <= 300
    assert "'quux'" in finding.summary()
    assert "42s" in finding.summary()

    clean = screen().screen_transcript("nothing to see", seconds=3)
    assert not clean.flagged
    assert clean.excerpt == ""
    assert clean.candidate_label is None


# --- decision ----------------------------------------------------------------


def test_audio_turns_safe_into_review_but_never_blocks_or_approves() -> None:
    flagged = screen().screen_transcript("zorblax", seconds=1)
    clean = screen().screen_transcript("hello", seconds=1)
    common = {"threshold": 0.5, "frames": 8, "model": "m@1"}

    review = decide(hash_match=None, nsfw_scores=[0.1], audio=flagged, **common)
    assert review.outcome is Outcome.REVIEW
    assert not review.frames_flagged
    assert review.candidate_label is None
    assert "audio:" in review.summary()

    assert decide(hash_match=None, nsfw_scores=[0.1], audio=clean, **common).outcome is Outcome.SAFE
    both = decide(hash_match=None, nsfw_scores=[0.9], audio=flagged, **common)
    assert both.outcome is Outcome.REVIEW
    assert both.frames_flagged
    assert both.candidate_label == "nsfw"
    with pytest.raises(ValueError, match="unseen"):
        decide(hash_match=None, nsfw_scores=[], audio=clean, **common)


def test_audio_only_review_is_reported_as_rude_with_the_excerpt() -> None:
    seen: list[httpx.Request] = []

    def record(request: httpx.Request) -> httpx.Response:
        seen.append(request)
        return httpx.Response(200, json={"id": 1})

    mod = OzoneModerator(
        httpx.Client(transport=httpx.MockTransport(record)),
        ozone_url="http://ozone:3000",
        admin_password="pw",
        created_by="did:web:mod.example",
    )
    flagged = screen().screen_transcript("so frob nozzle it is", seconds=5)
    verdict = decide(hash_match=None, nsfw_scores=[0.1], threshold=0.5, frames=8, model="m@1",
                     audio=flagged)  # fmt: skip
    mod.flag_for_review(Post("at://did:plc:a/p/1", "bafyreip"), "bafkreiv", verdict)
    sent = json.loads(seen[0].content)
    event = sent["event"]
    assert event["reportType"] == "com.atproto.moderation.defs#reasonRude"
    assert "proposes label 'spam'" in event["comment"]
    assert 'excerpt: "so frob nozzle it is"' in event["comment"]
    assert sent["modTool"]["meta"]["audioMatches"] == 1
    assert sent["modTool"]["meta"]["audioModel"] == "silent@1"
    assert sent["externalId"] == "openreel-classifier:review:m@1:bafkreiv"


# --- decoding ----------------------------------------------------------------


def _hls(directory: Path, inputs: list[str], maps: list[str]) -> str:
    directory.mkdir(parents=True)
    subprocess.run(
        ["ffmpeg", "-loglevel", "error", *inputs, *maps, "-c:v", "libx264", "-c:a", "aac",
         "-shortest", "-f", "hls", "-hls_time", "2", "-hls_segment_type", "fmp4",
         "-hls_playlist_type", "vod", str(directory / "index.m3u8")],
        check=True,
    )  # fmt: skip
    return str(directory / "index.m3u8")


@pytest.fixture(scope="module")
def renditions(tmp_path_factory: pytest.TempPathFactory) -> dict[str, str]:
    """Two synthetic renditions: 2 s of tone then 2 s of silence, and one with no audio."""
    if shutil.which("ffmpeg") is None:
        pytest.skip("needs ffmpeg")
    root = tmp_path_factory.mktemp("audio")
    video = ["-f", "lavfi", "-i", "testsrc2=size=160x284:rate=15:duration=4"]
    tone = [
        "-f", "lavfi", "-i",
        "sine=frequency=440:duration=2,apad=whole_dur=4,aformat=channel_layouts=stereo",
    ]  # fmt: skip
    return {
        "tone": _hls(root / "tone", [*video, *tone], ["-map", "0:v", "-map", "1:a"]),
        "silent": _hls(root / "silent", video, ["-map", "0:v"]),
    }


@pytest.fixture(scope="module")
def http_root(renditions: dict[str, str]) -> str:
    """The renditions over HTTP: extract_audio only accepts network protocols."""
    import threading
    from functools import partial
    from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer

    class Quiet(SimpleHTTPRequestHandler):
        def log_message(self, format: str, *args: object) -> None:
            pass

    root = Path(renditions["tone"]).parent.parent
    server = ThreadingHTTPServer(("127.0.0.1", 0), partial(Quiet, directory=str(root)))
    threading.Thread(target=server.serve_forever, daemon=True).start()
    return f"http://127.0.0.1:{server.server_address[1]}"


def test_extracts_16khz_mono_from_a_rendition(http_root: str) -> None:
    audio = extract_audio(f"{http_root}/tone/index.m3u8", 60, 30)
    assert audio.dtype == np.float32
    assert abs(audio.size / SAMPLE_RATE - 4) < 0.2
    rms = lambda part: float(np.sqrt(np.mean(np.square(part))))  # noqa: E731
    assert rms(audio[:SAMPLE_RATE]) > 0.03  # the tone (ffmpeg sine: amplitude 1/8)
    assert rms(audio[-SAMPLE_RATE // 2 :]) < 0.01  # the silence


def test_stops_at_the_configured_length(http_root: str) -> None:
    audio = extract_audio(f"{http_root}/tone/index.m3u8", 1.5, 30)
    assert abs(audio.size / SAMPLE_RATE - 1.5) < 0.1


def test_a_video_without_audio_is_empty_not_an_error(http_root: str) -> None:
    assert extract_audio(f"{http_root}/silent/index.m3u8", 60, 30).size == 0


def test_refuses_local_files(renditions: dict[str, str]) -> None:
    with pytest.raises(AudioError, match="ffmpeg"):
        extract_audio(renditions["tone"], 60, 30)


def test_empty_audio_is_never_transcribed(tmp_path: Path) -> None:
    # No model loaded (the directory is empty): an empty track short-circuits.
    assert WhisperTranscriber(tmp_path, "unused", "en").transcribe(np.zeros(0, np.float32)) == ""


# --- the real model, when downloaded ----------------------------------------


@pytest.fixture
def whisper_dir() -> Path:
    """CLASSIFIER_AUDIO_DIR with the tiny model (python -m classifier.audio_assets DIR)."""
    default = Path(__file__).resolve().parent.parent / ".models" / "audio"
    path = Path(os.environ.get("CLASSIFIER_AUDIO_DIR", default)) / "faster-whisper-tiny"
    if not (path / "model.bin").exists():
        pytest.skip("no speech model; run 'uv run python -m classifier.audio_assets .models/audio'")
    return path


def test_real_model_hears_no_words_in_tones_and_silence(http_root: str, whisper_dir: Path) -> None:
    transcriber = WhisperTranscriber(whisper_dir, MODELS["tiny"].name, "en")
    audio = extract_audio(f"{http_root}/tone/index.m3u8", 60, 30)
    finding = AudioScreen(transcriber, LEXICON, max_seconds=60, timeout_s=30).screen_transcript(
        transcriber.transcribe(audio), seconds=audio.size / SAMPLE_RATE
    )
    assert not finding.flagged
    assert finding.transcript_chars == 0


# --- assets --------------------------------------------------------------------


def test_fetch_verifies_the_digest(tmp_path: Path) -> None:
    content = b"synthetic model bytes"
    good = Asset("https://example.test/model.bin", hashlib.sha256(content).hexdigest())
    requests: list[str] = []

    def handler(request: httpx.Request) -> httpx.Response:
        requests.append(str(request.url))
        return httpx.Response(200, content=content)

    client = httpx.Client(transport=httpx.MockTransport(handler))
    target = tmp_path / "m" / "model.bin"
    assert fetch(client, good, target).read_bytes() == content
    # Already there and intact: no second download.
    fetch(client, good, target)
    assert len(requests) == 1

    bad = Asset("https://example.test/other.bin", "0" * 64)
    with pytest.raises(AssetError, match="SHA-256"):
        fetch(client, bad, tmp_path / "m" / "other.bin")
    assert sorted(p.name for p in (tmp_path / "m").iterdir()) == ["model.bin"]


def test_fetch_reports_http_errors(tmp_path: Path) -> None:
    client = httpx.Client(transport=httpx.MockTransport(lambda _r: httpx.Response(404)))
    with pytest.raises(AssetError, match="404"):
        fetch(client, Asset("https://example.test/x", "0" * 64), tmp_path / "x")
    assert list(tmp_path.iterdir()) == []


def test_every_model_file_is_pinned() -> None:
    for model in MODELS.values():
        assert set(model.files) == {"config.json", "model.bin", "tokenizer.json", "vocabulary.txt"}
        for asset in model.files.values():
            assert "/resolve/" in asset.url
            assert len(asset.sha256) == 64


# --- configuration ----------------------------------------------------------


BASE = {"DATABASE_URL": "postgres://x/y", "CLASSIFIER_MEDIA_URL": "http://media-cdn:8080"}


def test_audio_is_off_by_default() -> None:
    config = load_config(BASE)
    assert not config.audio
    assert config.audio_model == "tiny"
    assert config.audio_lexicon is None


def test_audio_settings() -> None:
    config = load_config(
        {
            **BASE,
            "CLASSIFIER_AUDIO": "on",
            "CLASSIFIER_AUDIO_MODEL": "base",
            "CLASSIFIER_AUDIO_DIR": "/data/audio",
            "CLASSIFIER_AUDIO_LEXICON": "/data/list.txt",
            "CLASSIFIER_AUDIO_MAX_S": "60",
        }
    )
    assert config.audio
    assert config.audio_model == "base"
    assert config.audio_dir == Path("/data/audio")
    assert config.audio_lexicon == Path("/data/list.txt")
    assert config.audio_max_s == 60


@pytest.mark.parametrize(
    ("name", "value"),
    [
        ("CLASSIFIER_AUDIO", "yes"),
        ("CLASSIFIER_AUDIO_MODEL", "large-v3"),
        ("CLASSIFIER_AUDIO_MAX_S", "0"),
    ],
)
def test_rejects_bad_audio_settings(name: str, value: str) -> None:
    with pytest.raises(ConfigError, match=name):
        load_config({**BASE, name: value})
