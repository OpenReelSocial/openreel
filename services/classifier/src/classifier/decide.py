"""The automated-scan policy of plan §5.8.2, as a pure function."""

from __future__ import annotations

from collections.abc import Sequence
from dataclasses import dataclass
from enum import StrEnum

from .audio import AudioFinding
from .hashing import HashMatch


class Outcome(StrEnum):
    BLOCK = "block"
    REVIEW = "review"
    SAFE = "safe"


@dataclass(frozen=True)
class Verdict:
    outcome: Outcome
    #: Highest per-frame P(NSFW); None when a hash match short-circuited scoring.
    nsfw_score: float | None
    frames: int
    model: str
    hash_match: HashMatch | None = None
    #: The label a moderator is asked to confirm, for REVIEW.
    candidate_label: str | None = None
    audio: AudioFinding | None = None
    #: For REVIEW: the frames scored over the threshold (else only the audio flagged it).
    frames_flagged: bool = False

    def summary(self) -> str:
        frames = self.frames_summary()
        return frames if self.audio is None else f"{frames}; audio: {self.audio.summary()}"

    def frames_summary(self) -> str:
        if self.hash_match is not None:
            m = self.hash_match
            return (
                f"PDQ match against known-bad hash {m.listed_id} "
                f"(distance {m.distance}) on one of {self.frames} sampled frames"
            )
        score = f"{self.nsfw_score:.3f}" if self.nsfw_score is not None else "n/a"
        return f"max NSFW score {score} over {self.frames} frames ({self.model})"


def decide(
    *,
    hash_match: HashMatch | None,
    nsfw_scores: Sequence[float],
    threshold: float,
    frames: int,
    model: str,
    audio: AudioFinding | None = None,
) -> Verdict:
    if hash_match is not None:
        return Verdict(Outcome.BLOCK, None, frames, model, hash_match=hash_match)
    if not nsfw_scores:
        raise ValueError("no frame scores: refusing to call a video safe unseen")
    top = max(nsfw_scores)
    if top >= threshold:
        return Verdict(
            Outcome.REVIEW,
            top,
            frames,
            model,
            candidate_label="nsfw",
            audio=audio,
            frames_flagged=True,
        )
    if audio is not None and audio.flagged:
        return Verdict(
            Outcome.REVIEW, top, frames, model, candidate_label=audio.candidate_label, audio=audio
        )
    return Verdict(Outcome.SAFE, top, frames, model, audio=audio)
