"""The polling loop: follow ready renditions, classify, act, advance.

Order and failure rules (ADR-0013):

- Videos are taken in `ready_at` order after the saved cursor. The cursor
  moves past a video only once every post using it has been acted on, so a
  crash or restart resumes where it left off, and a fresh cursor (none saved)
  backfills every ready video.
- Transient failures (the media CDN, Ozone, or the AppView unreachable or
  returning 5xx) stop the batch without consuming an attempt; the same video
  is retried after the poll interval, indefinitely. Nothing behind it is
  labelled meanwhile, so no post gets `safe` while the pipeline is broken.
- A video that fails for other reasons (ffmpeg, the model, a 4xx) is retried
  up to `max_attempts` times, then reported to Ozone as unclassifiable so a
  human looks at it, and passed. It never gets `safe`.
- In a dry run the cursor lives in memory only, so turning Ozone on later
  classifies everything for real.
- Once every post using a video has been acted on, the outcome is stored on
  the video (`video_media.screening`) for the AppView to show the author. A
  database error there stops the batch before the cursor moves, so the video
  is acted on again (Ozone refuses the repeats) and recorded next time. Dry
  runs record nothing.
- With audio screening on, speech is screened only when no hash matched, and
  a decoding or transcription failure is a failure like any other: retried,
  then reported, never `safe`.
"""

from __future__ import annotations

import logging
import threading
import time
from dataclasses import dataclass, field
from datetime import UTC, datetime
from typing import Any

import httpx

from .audio import AudioScreen
from .config import Config
from .db import Post, ReadyMedia, Store
from .decide import Outcome, Verdict, decide
from .frames import FrameError, RenditionGone, playlist_url, sample_frames, smallest_variant_url
from .hashing import HashList, HashMatch, hash_frame
from .nsfw import FrameScorer
from .ozone import Moderator, Rejected, Unavailable

log = logging.getLogger(__name__)


class RetryLater(Exception):
    """Stop the batch; the current video is retried on the next poll."""


@dataclass
class Stats:
    outcomes: dict[str, int] = field(
        default_factory=lambda: {"safe": 0, "review": 0, "block": 0, "unclassifiable": 0}
    )
    skipped: int = 0
    last_error: str | None = None
    last_error_at: str | None = None
    last_classified_at: str | None = None


class Worker:
    def __init__(
        self,
        *,
        config: Config,
        store: Store,
        moderator: Moderator,
        scorer: FrameScorer,
        hashes: HashList,
        http: httpx.Client,
        audio: AudioScreen | None = None,
    ) -> None:
        self._config = config
        self._store = store
        self._moderator = moderator
        self._scorer = scorer
        self._hashes = hashes
        self._http = http
        self._audio = audio
        self._persist = not config.dry_run
        self._cursor: int | None = None
        self._attempts: dict[tuple[str, str], int] = {}
        self._stop = threading.Event()
        self.stats = Stats()

    # --- loop -------------------------------------------------------------

    def run_forever(self) -> None:
        while not self._stop.is_set():
            worked = False
            try:
                worked = self.run_once()
            except RetryLater:
                pass
            except Exception as error:
                self._record_error(f"poll failed: {error}")
                log.exception("poll failed")
            if not worked:
                self._stop.wait(self._config.poll_interval_s)

    def stop(self) -> None:
        self._stop.set()

    def cursor(self) -> int:
        if self._cursor is None:
            self._cursor = self._store.load_cursor() if self._persist else 0
        return self._cursor

    def run_once(self) -> bool:
        """Processes one batch. False when there was nothing to do."""
        batch = self._store.ready_after(self.cursor(), self._config.batch_size)
        for index, media in enumerate(batch):
            self._handle(media)
            # Rows sharing a ready_at are passed together, so a restart in the
            # middle of a tie cannot skip the rest of it.
            following = batch[index + 1] if index + 1 < len(batch) else None
            if following is None or following.ready_us != media.ready_us:
                self._advance(media.ready_us)
        return bool(batch)

    def _advance(self, ready_us: int) -> None:
        if self._persist:
            self._store.save_cursor(ready_us)
        self._cursor = ready_us

    def _record_error(self, message: str) -> None:
        self.stats.last_error = message
        self.stats.last_error_at = datetime.now(UTC).isoformat()

    # --- one video --------------------------------------------------------

    def _handle(self, media: ReadyMedia) -> None:
        key = (media.author_did, media.video_cid)
        context = {"did": media.author_did, "videoCid": media.video_cid}
        posts = self._store.posts_for(media)
        if not posts:
            # Deleted or taken down since it was transcoded.
            self.stats.skipped += 1
            log.info("no posts use this video; skipping", extra=context)
            return

        started = time.monotonic()
        try:
            verdict = self.classify(media)
            for post in posts:
                self._act(post, media.video_cid, verdict)
        except RenditionGone:
            self.stats.skipped += 1
            log.info("renditions gone; skipping", extra=context)
            return
        except Unavailable as error:
            self._record_error(str(error))
            log.warning(
                "dependency unavailable; will retry", extra={**context, "error": str(error)}
            )
            raise RetryLater from error
        except Exception as error:  # FrameError, AudioError, Rejected, model or decoding errors
            attempts = self._attempts.get(key, 0) + 1
            self._attempts[key] = attempts
            message = f"{type(error).__name__}: {error}"
            self._record_error(message)
            if attempts < self._config.max_attempts:
                log.warning(
                    "classification failed; will retry",
                    extra={**context, "attempt": attempts, "error": message},
                )
                raise RetryLater from error
            log.error(
                "classification failed for good; reporting for review",
                extra={**context, "attempt": attempts, "error": message},
            )
            self._give_up(posts, media, message)
            return

        self._attempts.pop(key, None)
        self._record(media, verdict.outcome.value)
        self.stats.outcomes[verdict.outcome.value] += 1
        self.stats.last_classified_at = datetime.now(UTC).isoformat()
        log.info(
            "classified",
            extra={
                **context,
                "outcome": verdict.outcome.value,
                "nsfwScore": verdict.nsfw_score,
                "frames": verdict.frames,
                "posts": len(posts),
                **(
                    {}
                    if verdict.audio is None
                    else {
                        "audioMatches": len(verdict.audio.matches),
                        "audioS": verdict.audio.seconds,
                    }
                ),
                "ms": round((time.monotonic() - started) * 1000),
            },
        )

    def _give_up(self, posts: list[Post], media: ReadyMedia, message: str) -> None:
        self._attempts.pop((media.author_did, media.video_cid), None)
        self.stats.outcomes["unclassifiable"] += 1
        for post in posts:
            try:
                self._moderator.report_unclassifiable(post, media.video_cid, message)
            except Rejected as error:
                # Still no `safe` label, so the post stays out of discovery.
                log.error("could not report unclassifiable video", extra={"error": str(error)})
            except Unavailable as error:
                self._record_error(str(error))
                raise RetryLater from error
        self._record(media, "failed")

    def _record(self, media: ReadyMedia, outcome: str) -> None:
        """Stores the outcome for the AppView; not in a dry run, where nothing was sent."""
        if self._persist:
            self._store.record_screening(media, outcome)

    def _act(self, post: Post, video_cid: str, verdict: Verdict) -> None:
        if verdict.outcome is Outcome.BLOCK:
            self._moderator.block(post, video_cid, verdict)
        elif verdict.outcome is Outcome.REVIEW:
            self._moderator.flag_for_review(post, video_cid, verdict)
        else:
            self._moderator.label_safe(post, video_cid, verdict)

    def classify(self, media: ReadyMedia) -> Verdict:
        master = playlist_url(self._config.media_url, media.author_did, media.video_cid)
        try:
            variant = smallest_variant_url(self._http, master)
        except httpx.HTTPStatusError as error:
            if error.response.status_code >= 500:
                raise Unavailable(f"media CDN: HTTP {error.response.status_code}") from error
            raise FrameError(f"media CDN: HTTP {error.response.status_code}") from error
        except httpx.HTTPError as error:
            raise Unavailable(f"media CDN: {type(error).__name__}: {error}") from error

        frames = sample_frames(
            variant, self._config.frames, media.duration_ms, self._config.ffmpeg_timeout_s
        )
        match = self._hash_match(frames)
        scores = [] if match is not None else self._scorer.score(frames)
        # Speech is screened only when it can still matter: a match is blocked anyway.
        audio = self._audio.screen(variant) if self._audio is not None and match is None else None
        return decide(
            hash_match=match,
            nsfw_scores=scores,
            threshold=self._config.nsfw_threshold,
            frames=len(frames),
            model=self._scorer.name,
            audio=audio,
        )

    def _hash_match(self, frames: list) -> HashMatch | None:
        if len(self._hashes) == 0:
            return None
        for frame in frames:
            frame_hash = hash_frame(frame)
            if frame_hash.quality < self._config.hash_min_quality:
                continue
            match = self._hashes.match(frame_hash, self._config.hash_max_distance)
            if match is not None:
                return match
        return None

    # --- reporting --------------------------------------------------------

    def status(self) -> dict[str, Any]:
        report: dict[str, Any] = {
            "dryRun": self._config.dry_run,
            "model": self._scorer.name,
            "nsfwThreshold": self._config.nsfw_threshold,
            "hashListSize": len(self._hashes),
            "audio": None if self._audio is None else self._audio.name,
            "cursor": self._cursor,
            "outcomes": dict(self.stats.outcomes),
            "skipped": self.stats.skipped,
            "lastClassifiedAt": self.stats.last_classified_at,
            "lastError": self.stats.last_error,
            "lastErrorAt": self.stats.last_error_at,
        }
        try:
            report.update(self._store.counts(self.cursor()))
        except Exception as error:
            report["backlogError"] = str(error)
        return report
