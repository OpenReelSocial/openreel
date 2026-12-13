from __future__ import annotations

from collections.abc import Sequence
from dataclasses import replace
from pathlib import Path

import httpx
import pytest
from helpers import AUTHOR, VIDEO_CID
from PIL import Image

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
) -> Worker:
    return Worker(
        config=config,
        store=store,
        moderator=moderator,
        scorer=scorer or FakeScorer(),
        hashes=hashes or HashList.empty(),
        http=httpx.Client(),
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
