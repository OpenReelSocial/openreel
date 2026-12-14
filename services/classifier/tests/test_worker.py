from __future__ import annotations

from collections.abc import Sequence
from dataclasses import replace
from pathlib import Path

import httpx
import pytest
from helpers import AUTHOR, VIDEO_CID
from PIL import Image

from classifier.audio import AudioError, AudioScreen, Lexicon
from classifier.config import Config
from classifier.db import Post, ReadyMedia
from classifier.decide import Outcome, Verdict
from classifier.frames import FrameError, RenditionGone
from classifier.hashing import HashList, hash_frame
from classifier.ozone import Rejected, Unavailable
from classifier.worker import RetryLater, Worker

CONFIG = Config(
    database_url="postgres://unused",
    media_url="http://unused",
    ozone_url="http://ozone:3000",
    ozone_admin_password="pw",
    ozone_created_by="did:web:mod.example",
    max_attempts=3,
)


def media(n: int, ready_us: int | None = None) -> ReadyMedia:
    return ReadyMedia(f"did:plc:{n}", f"bafkrei{n}", ready_us or n * 1000, 4000)


class FakeStore:
    def __init__(self, rows: list[ReadyMedia], cursor: int = 0) -> None:
        self.rows = rows
        self.saved = cursor
        self.save_calls: list[int] = []
        self.screened: dict[str, str] = {}
        self.posts: dict[str, list[Post]] = {
            row.video_cid: [Post(f"at://{row.author_did}/p/{row.video_cid}", "bafyreip")]
            for row in rows
        }

    def load_cursor(self) -> int:
        return self.saved

    def save_cursor(self, ready_us: int) -> None:
        self.saved = ready_us
        self.save_calls.append(ready_us)

    def ready_after(self, ready_us: int, limit: int) -> list[ReadyMedia]:
        return [r for r in self.rows if r.ready_us > ready_us][:limit]

    def posts_for(self, media: ReadyMedia) -> list[Post]:
        return self.posts.get(media.video_cid, [])

    def counts(self, ready_us: int) -> dict[str, int]:
        return {"backlog": len(self.ready_after(ready_us, 10**6)), "ready": len(self.rows)}

    def record_screening(self, media: ReadyMedia, outcome: str) -> None:
        self.screened[media.video_cid] = outcome


class FakeModerator:
    def __init__(self) -> None:
        self.calls: list[tuple[str, str]] = []
        self.fail_with: Exception | None = None

    def _call(self, action: str, post: Post) -> None:
        if self.fail_with is not None:
            raise self.fail_with
        self.calls.append((action, post.uri))

    def label_safe(self, post: Post, video_cid: str, verdict: Verdict) -> None:
        self._call("safe", post)

    def flag_for_review(self, post: Post, video_cid: str, verdict: Verdict) -> None:
        self._call("review", post)

    def block(self, post: Post, video_cid: str, verdict: Verdict) -> None:
        self._call("block", post)

    def report_unclassifiable(self, post: Post, video_cid: str, error: str) -> None:
        self.calls.append(("unclassifiable", post.uri))


class FakeScorer:
    name = "fake@1"

    def __init__(self, score: float = 0.1) -> None:
        self.value = score

    def score(self, frames: Sequence[Image.Image]) -> list[float]:
        return [self.value for _ in frames]


def make_worker(
    store: FakeStore,
    moderator: FakeModerator,
    *,
    config: Config = CONFIG,
    scorer: FakeScorer | None = None,
    hashes: HashList | None = None,
    http: httpx.Client | None = None,
    audio: AudioScreen | None = None,
) -> Worker:
    return Worker(
        config=config,
        store=store,
        moderator=moderator,
        scorer=scorer or FakeScorer(),
        hashes=hashes or HashList.empty(),
        http=http or httpx.Client(),
        audio=audio,
    )


def verdict(outcome: Outcome) -> Verdict:
    return Verdict(outcome, 0.1, 8, "fake@1")


def test_labels_each_post_and_advances(monkeypatch: pytest.MonkeyPatch) -> None:
    store = FakeStore([media(1), media(2)])
    store.posts["bafkrei2"].append(Post("at://did:plc:2/p/second", "bafyreiq"))
    moderator = FakeModerator()
    worker = make_worker(store, moderator)
    monkeypatch.setattr(worker, "classify", lambda _m: verdict(Outcome.SAFE))

    assert worker.run_once()
    assert [action for action, _ in moderator.calls] == ["safe", "safe", "safe"]
    assert store.saved == 2000
    assert not worker.run_once()
    assert worker.status()["outcomes"]["safe"] == 2
    assert worker.status()["backlog"] == 0


def test_resumes_from_the_saved_cursor(monkeypatch: pytest.MonkeyPatch) -> None:
    store = FakeStore([media(1), media(2)], cursor=1000)
    moderator = FakeModerator()
    worker = make_worker(store, moderator)
    monkeypatch.setattr(worker, "classify", lambda _m: verdict(Outcome.SAFE))
    worker.run_once()
    assert moderator.calls == [("safe", "at://did:plc:2/p/bafkrei2")]


def test_outage_holds_the_cursor_without_spending_attempts(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    store = FakeStore([media(1), media(2)])
    moderator = FakeModerator()
    moderator.fail_with = Unavailable("ozone down")
    worker = make_worker(store, moderator)
    monkeypatch.setattr(worker, "classify", lambda _m: verdict(Outcome.SAFE))

    for _ in range(5):
        with pytest.raises(RetryLater):
            worker.run_once()
    assert store.save_calls == []
    assert worker.status()["lastError"] == "ozone down"

    moderator.fail_with = None
    worker.run_once()
    assert store.saved == 2000


def test_persistent_failure_is_reported_then_passed(monkeypatch: pytest.MonkeyPatch) -> None:
    store = FakeStore([media(1), media(2)])
    moderator = FakeModerator()
    worker = make_worker(store, moderator)

    def classify(m: ReadyMedia) -> Verdict:
        if m.video_cid == "bafkrei1":
            raise FrameError("corrupt")
        return verdict(Outcome.SAFE)

    monkeypatch.setattr(worker, "classify", classify)
    for _ in range(2):
        with pytest.raises(RetryLater):
            worker.run_once()
    assert store.save_calls == []

    worker.run_once()
    assert moderator.calls == [
        ("unclassifiable", "at://did:plc:1/p/bafkrei1"),
        ("safe", "at://did:plc:2/p/bafkrei2"),
    ]
    assert store.saved == 2000
    assert worker.status()["outcomes"]["unclassifiable"] == 1


def test_rejections_count_as_attempts(monkeypatch: pytest.MonkeyPatch) -> None:
    store = FakeStore([media(1)])
    moderator = FakeModerator()
    moderator.fail_with = Rejected("400 InvalidRequest")
    worker = make_worker(store, moderator)
    monkeypatch.setattr(worker, "classify", lambda _m: verdict(Outcome.REVIEW))
    for _ in range(2):
        with pytest.raises(RetryLater):
            worker.run_once()
    worker.run_once()
    assert moderator.calls == [("unclassifiable", "at://did:plc:1/p/bafkrei1")]


def test_skips_videos_without_posts_or_renditions(monkeypatch: pytest.MonkeyPatch) -> None:
    store = FakeStore([media(1), media(2)])
    store.posts.pop("bafkrei1")
    moderator = FakeModerator()
    worker = make_worker(store, moderator)

    def gone(_m: ReadyMedia) -> Verdict:
        raise RenditionGone("404")

    monkeypatch.setattr(worker, "classify", gone)
    worker.run_once()
    assert moderator.calls == []
    assert store.saved == 2000
    assert worker.status()["skipped"] == 2


def test_ties_advance_together(monkeypatch: pytest.MonkeyPatch) -> None:
    store = FakeStore([media(1, 5000), media(2, 5000), media(3, 6000)])
    worker = make_worker(store, FakeModerator())
    monkeypatch.setattr(worker, "classify", lambda _m: verdict(Outcome.SAFE))
    worker.run_once()
    assert store.save_calls == [5000, 6000]


def test_dry_run_never_saves_the_cursor(monkeypatch: pytest.MonkeyPatch) -> None:
    store = FakeStore([media(1)], cursor=999_999)
    worker = make_worker(store, FakeModerator(), config=replace(CONFIG, ozone_url=None))
    monkeypatch.setattr(worker, "classify", lambda _m: verdict(Outcome.SAFE))
    worker.run_once()
    # Starts from zero, not the saved cursor, and leaves it alone.
    assert store.save_calls == []
    assert worker.status()["cursor"] == 1000


def test_classifies_a_real_rendition(media_server: str) -> None:
    config = replace(CONFIG, media_url=media_server, frames=4)
    row = ReadyMedia(AUTHOR, VIDEO_CID, 1, 4000)
    safe = make_worker(FakeStore([row]), FakeModerator(), config=config).classify(row)
    assert safe.outcome is Outcome.SAFE
    assert safe.frames == 4

    risky = make_worker(
        FakeStore([row]), FakeModerator(), config=config, scorer=FakeScorer(0.97)
    ).classify(row)
    assert risky.outcome is Outcome.REVIEW
    assert risky.nsfw_score == pytest.approx(0.97)


def test_hash_match_blocks_a_real_rendition(media_server: str, tmp_path: Path) -> None:
    from classifier.frames import playlist_url, sample_frames, smallest_variant_url

    config = replace(CONFIG, media_url=media_server, frames=4)
    with httpx.Client() as client:
        url = smallest_variant_url(client, playlist_url(media_server, AUTHOR, VIDEO_CID))
    frame = sample_frames(url, 4, 4000, 60)[2]
    listed = tmp_path / "hashes.txt"
    listed.write_text(f"{hash_frame(frame).hex} synthetic-test-pattern\n")

    row = ReadyMedia(AUTHOR, VIDEO_CID, 1, 4000)
    moderator = FakeModerator()
    store = FakeStore([row])
    worker = make_worker(store, moderator, config=config, hashes=HashList.load(listed))
    result = worker.classify(row)
    assert result.outcome is Outcome.BLOCK
    assert result.hash_match is not None
    assert result.hash_match.listed_id == "synthetic-test-pattern"


# --- results, failures, and retries (testing plan row 36) -------------------


def stub_rendition(monkeypatch: pytest.MonkeyPatch, frames: int = 4) -> None:
    """Skips the CDN and ffmpeg: classify() gets `frames` blank frames."""
    monkeypatch.setattr("classifier.worker.smallest_variant_url", lambda _c, _u: "http://cdn/v")
    monkeypatch.setattr(
        "classifier.worker.sample_frames",
        lambda *_a: [Image.new("RGB", (360, 640)) for _ in range(frames)],
    )


def test_each_outcome_becomes_its_moderation_action(monkeypatch: pytest.MonkeyPatch) -> None:
    store = FakeStore([media(1), media(2), media(3)])
    moderator = FakeModerator()
    worker = make_worker(store, moderator)
    outcomes = {"bafkrei1": Outcome.BLOCK, "bafkrei2": Outcome.REVIEW, "bafkrei3": Outcome.SAFE}
    monkeypatch.setattr(worker, "classify", lambda m: verdict(outcomes[m.video_cid]))

    worker.run_once()
    assert moderator.calls == [
        ("block", "at://did:plc:1/p/bafkrei1"),
        ("review", "at://did:plc:2/p/bafkrei2"),
        ("safe", "at://did:plc:3/p/bafkrei3"),
    ]
    assert worker.status()["outcomes"] == {
        "safe": 1,
        "review": 1,
        "block": 1,
        "unclassifiable": 0,
    }


@pytest.mark.parametrize(
    ("threshold", "score", "action"),
    [(0.5, 0.4999, "safe"), (0.5, 0.5, "review"), (0.8, 0.79, "safe"), (0.8, 0.81, "review")],
)
def test_configured_threshold_decides_borderline_scores(
    monkeypatch: pytest.MonkeyPatch, threshold: float, score: float, action: str
) -> None:
    stub_rendition(monkeypatch)
    store = FakeStore([media(1)])
    moderator = FakeModerator()
    config = replace(CONFIG, nsfw_threshold=threshold)
    worker = make_worker(store, moderator, config=config, scorer=FakeScorer(score))
    worker.run_once()
    assert moderator.calls == [(action, "at://did:plc:1/p/bafkrei1")]


class BrokenScorer(FakeScorer):
    def __init__(self, scores: list[float] | None = None) -> None:
        super().__init__()
        self.scores = scores

    def score(self, frames: Sequence[Image.Image]) -> list[float]:
        if self.scores is None:
            raise RuntimeError("onnxruntime: bad input")
        return self.scores


@pytest.mark.parametrize("scorer", [BrokenScorer(), BrokenScorer([])], ids=["raises", "no-scores"])
def test_failed_analysis_fails_closed(monkeypatch: pytest.MonkeyPatch, scorer: FakeScorer) -> None:
    # A model error, or a model that returns nothing, is never read as safe:
    # it is retried, then reported for a human, and the post gets no label.
    stub_rendition(monkeypatch)
    store = FakeStore([media(1)])
    moderator = FakeModerator()
    worker = make_worker(store, moderator, scorer=scorer)
    for _ in range(CONFIG.max_attempts - 1):
        with pytest.raises(RetryLater):
            worker.run_once()
        assert store.save_calls == []
    worker.run_once()
    assert moderator.calls == [("unclassifiable", "at://did:plc:1/p/bafkrei1")]
    assert worker.status()["outcomes"]["safe"] == 0
    assert worker.status()["lastError"].startswith(("RuntimeError", "ValueError"))


def test_ffmpeg_failure_never_labels_safe(monkeypatch: pytest.MonkeyPatch) -> None:
    def broken(*_a: object) -> list[Image.Image]:
        raise FrameError("ffmpeg timed out after 120s")

    monkeypatch.setattr("classifier.worker.smallest_variant_url", lambda _c, _u: "http://cdn/v")
    monkeypatch.setattr("classifier.worker.sample_frames", broken)
    moderator = FakeModerator()
    worker = make_worker(FakeStore([media(1)]), moderator)
    for _ in range(CONFIG.max_attempts - 1):
        with pytest.raises(RetryLater):
            worker.run_once()
    worker.run_once()
    assert [action for action, _ in moderator.calls] == ["unclassifiable"]


def cdn(status: int | None) -> httpx.Client:
    """A media CDN answering every request with `status`, or refusing connections."""

    def handler(request: httpx.Request) -> httpx.Response:
        if status is None:
            raise httpx.ConnectError("refused", request=request)
        return httpx.Response(status)

    return httpx.Client(transport=httpx.MockTransport(handler))


@pytest.mark.parametrize("status", [None, 500, 503])
def test_cdn_outage_is_retried_without_spending_attempts(status: int | None) -> None:
    store = FakeStore([media(1)])
    moderator = FakeModerator()
    worker = make_worker(store, moderator, http=cdn(status))
    for _ in range(CONFIG.max_attempts + 2):
        with pytest.raises(RetryLater):
            worker.run_once()
    assert moderator.calls == []
    assert store.save_calls == []
    assert worker.status()["lastError"].startswith("media CDN")


def test_cdn_client_error_spends_attempts_then_reports() -> None:
    store = FakeStore([media(1)])
    moderator = FakeModerator()
    worker = make_worker(store, moderator, http=cdn(410))
    for _ in range(CONFIG.max_attempts - 1):
        with pytest.raises(RetryLater):
            worker.run_once()
    worker.run_once()
    assert moderator.calls == [("unclassifiable", "at://did:plc:1/p/bafkrei1")]
    assert store.saved == 1000


def test_cdn_not_found_skips_without_a_label() -> None:
    # Renditions removed (post deleted or taken down) between ready and scan.
    store = FakeStore([media(1)])
    moderator = FakeModerator()
    worker = make_worker(store, moderator, http=cdn(404))
    worker.run_once()
    assert moderator.calls == []
    assert worker.status()["skipped"] == 1
    assert store.saved == 1000


def test_a_failure_does_not_count_against_a_later_success(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    store = FakeStore([media(1)])
    moderator = FakeModerator()
    worker = make_worker(store, moderator)
    results: list[Exception | Verdict] = [FrameError("flaky"), verdict(Outcome.SAFE)]

    def classify(_m: ReadyMedia) -> Verdict:
        result = results.pop(0)
        if isinstance(result, Exception):
            raise result
        return result

    monkeypatch.setattr(worker, "classify", classify)
    with pytest.raises(RetryLater):
        worker.run_once()
    worker.run_once()
    assert moderator.calls == [("safe", "at://did:plc:1/p/bafkrei1")]
    assert worker._attempts == {}


class UnreachableReports(FakeModerator):
    def __init__(self) -> None:
        super().__init__()
        self.down = True

    def report_unclassifiable(self, post: Post, video_cid: str, error: str) -> None:
        if self.down:
            raise Unavailable("ozone down")
        super().report_unclassifiable(post, video_cid, error)


def test_unreachable_ozone_while_reporting_holds_the_cursor(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    store = FakeStore([media(1), media(2)])
    moderator = UnreachableReports()
    worker = make_worker(store, moderator, config=replace(CONFIG, max_attempts=1))
    monkeypatch.setattr(worker, "classify", lambda _m: (_ for _ in ()).throw(FrameError("bad")))
    for _ in range(3):
        with pytest.raises(RetryLater):
            worker.run_once()
    assert store.save_calls == []
    assert moderator.calls == []

    moderator.down = False
    worker.run_once()
    assert moderator.calls == [
        ("unclassifiable", "at://did:plc:1/p/bafkrei1"),
        ("unclassifiable", "at://did:plc:2/p/bafkrei2"),
    ]
    assert store.saved == 2000


def test_every_post_sharing_a_video_gets_the_verdict(monkeypatch: pytest.MonkeyPatch) -> None:
    store = FakeStore([media(1)])
    store.posts["bafkrei1"].append(Post("at://did:plc:1/p/repost", "bafyreiq"))
    moderator = FakeModerator()
    worker = make_worker(store, moderator)
    monkeypatch.setattr(worker, "classify", lambda _m: verdict(Outcome.REVIEW))
    worker.run_once()
    assert moderator.calls == [
        ("review", "at://did:plc:1/p/bafkrei1"),
        ("review", "at://did:plc:1/p/repost"),
    ]


def test_loop_survives_a_database_error_and_waits(monkeypatch: pytest.MonkeyPatch) -> None:
    class FlakyStore(FakeStore):
        calls = 0

        def ready_after(self, ready_us: int, limit: int) -> list[ReadyMedia]:
            self.calls += 1
            if self.calls == 1:
                raise RuntimeError("database unreachable")
            return super().ready_after(ready_us, limit)

    store = FlakyStore([media(1)])
    moderator = FakeModerator()
    worker = make_worker(store, moderator, config=replace(CONFIG, poll_interval_s=7))
    monkeypatch.setattr(worker, "classify", lambda _m: verdict(Outcome.SAFE))
    waits: list[float] = []

    def wait(seconds: float) -> bool:
        waits.append(seconds)
        if len(waits) == 2:
            worker.stop()
        return False

    monkeypatch.setattr(worker._stop, "wait", wait)
    worker.run_forever()
    # Error → wait; work → no wait; idle → wait, then stopped.
    assert waits == [7, 7]
    assert moderator.calls == [("safe", "at://did:plc:1/p/bafkrei1")]
    assert "database unreachable" in worker.status()["lastError"]


# --- outcomes recorded for the AppView (moderation states) ------------------


def test_records_each_outcome_on_the_video(monkeypatch: pytest.MonkeyPatch) -> None:
    store = FakeStore([media(1), media(2), media(3), media(4)])
    worker = make_worker(store, FakeModerator(), config=replace(CONFIG, max_attempts=1))
    outcomes = {"bafkrei1": Outcome.BLOCK, "bafkrei2": Outcome.REVIEW, "bafkrei3": Outcome.SAFE}

    def classify(m: ReadyMedia) -> Verdict:
        if m.video_cid == "bafkrei4":
            raise FrameError("corrupt")
        return verdict(outcomes[m.video_cid])

    monkeypatch.setattr(worker, "classify", classify)
    worker.run_once()
    assert store.screened == {
        "bafkrei1": "block",
        "bafkrei2": "review",
        "bafkrei3": "safe",
        "bafkrei4": "failed",
    }


def test_dry_run_records_no_outcome(monkeypatch: pytest.MonkeyPatch) -> None:
    store = FakeStore([media(1)])
    worker = make_worker(store, FakeModerator(), config=replace(CONFIG, ozone_url=None))
    monkeypatch.setattr(worker, "classify", lambda _m: verdict(Outcome.REVIEW))
    worker.run_once()
    assert store.screened == {}


def test_a_failed_record_holds_the_cursor(monkeypatch: pytest.MonkeyPatch) -> None:
    class BrokenStore(FakeStore):
        def record_screening(self, media: ReadyMedia, outcome: str) -> None:
            raise RuntimeError("database unreachable")

    store = BrokenStore([media(1)])
    moderator = FakeModerator()
    worker = make_worker(store, moderator)
    monkeypatch.setattr(worker, "classify", lambda _m: verdict(Outcome.SAFE))
    with pytest.raises(RuntimeError):
        worker.run_once()
    # Acted on, but not passed: the next poll acts again (Ozone refuses the
    # repeat as a duplicate) and records it.
    assert moderator.calls == [("safe", "at://did:plc:1/p/bafkrei1")]
    assert store.save_calls == []


# --- audio screening (ADR-0013 amendment) -----------------------------------


class FakeTranscriber:
    name = "fake-whisper@1"

    def __init__(self, transcript: str = "", error: Exception | None = None) -> None:
        self.transcript = transcript
        self.error = error
        self.calls = 0

    def transcribe(self, audio: object) -> str:
        self.calls += 1
        if self.error is not None:
            raise self.error
        return self.transcript


def audio_screen(monkeypatch: pytest.MonkeyPatch, transcriber: FakeTranscriber) -> AudioScreen:
    """An audio screen whose decoding is stubbed: the transcript is injected."""
    import numpy as np

    monkeypatch.setattr(
        "classifier.audio.extract_audio", lambda *_a: np.zeros(16_000 * 3, dtype=np.float32)
    )
    # Made-up words: no real harmful terms appear in tests.
    lexicon = Lexicon("test-lexicon", [("zorblax", None), ("frob nozzle", "spam")])
    return AudioScreen(transcriber, lexicon, max_seconds=180, timeout_s=10)


def test_audio_off_leaves_behaviour_unchanged(monkeypatch: pytest.MonkeyPatch) -> None:
    stub_rendition(monkeypatch)
    worker = make_worker(FakeStore([media(1)]), FakeModerator())
    result = worker.classify(media(1))
    assert result.outcome is Outcome.SAFE
    assert result.audio is None
    assert worker.status()["audio"] is None


def test_flagged_speech_sends_a_safe_video_to_review(monkeypatch: pytest.MonkeyPatch) -> None:
    stub_rendition(monkeypatch)
    transcriber = FakeTranscriber("well the frob nozzle is broken")
    store = FakeStore([media(1)])
    moderator = FakeModerator()
    worker = make_worker(store, moderator, audio=audio_screen(monkeypatch, transcriber))
    worker.run_once()
    assert moderator.calls == [("review", "at://did:plc:1/p/bafkrei1")]
    assert store.screened == {"bafkrei1": "review"}
    assert worker.status()["audio"] == "fake-whisper@1"


def test_clean_speech_leaves_the_frames_verdict(monkeypatch: pytest.MonkeyPatch) -> None:
    stub_rendition(monkeypatch)
    screen = audio_screen(monkeypatch, FakeTranscriber("a perfectly ordinary sentence"))
    safe = make_worker(FakeStore([media(1)]), FakeModerator(), audio=screen).classify(media(1))
    assert safe.outcome is Outcome.SAFE
    assert safe.audio is not None and not safe.audio.flagged

    risky = make_worker(
        FakeStore([media(1)]), FakeModerator(), scorer=FakeScorer(0.9), audio=screen
    ).classify(media(1))
    assert risky.outcome is Outcome.REVIEW
    assert risky.frames_flagged


def test_speech_is_not_screened_after_a_hash_match(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    stub_rendition(monkeypatch)
    blank = hash_frame(Image.new("RGB", (360, 640)))
    listed = tmp_path / "hashes.txt"
    listed.write_text(f"{blank.hex} blank\n")
    transcriber = FakeTranscriber("zorblax")
    worker = make_worker(
        FakeStore([media(1)]),
        FakeModerator(),
        config=replace(CONFIG, hash_min_quality=0),
        hashes=HashList.load(listed),
        audio=audio_screen(monkeypatch, transcriber),
    )
    assert worker.classify(media(1)).outcome is Outcome.BLOCK
    assert transcriber.calls == 0


def test_transcription_failure_fails_closed(monkeypatch: pytest.MonkeyPatch) -> None:
    stub_rendition(monkeypatch)
    transcriber = FakeTranscriber(error=AudioError("transcription failed: boom"))
    store = FakeStore([media(1)])
    moderator = FakeModerator()
    worker = make_worker(store, moderator, audio=audio_screen(monkeypatch, transcriber))
    for _ in range(CONFIG.max_attempts - 1):
        with pytest.raises(RetryLater):
            worker.run_once()
    worker.run_once()
    assert moderator.calls == [("unclassifiable", "at://did:plc:1/p/bafkrei1")]
    assert store.screened == {"bafkrei1": "failed"}
    assert worker.status()["outcomes"]["safe"] == 0
