import pytest

from classifier.decide import Outcome, decide
from classifier.hashing import HashMatch

MATCH = HashMatch("a" * 64, "b" * 64, "list-entry-1", 12)


def test_hash_match_blocks_regardless_of_score() -> None:
    verdict = decide(hash_match=MATCH, nsfw_scores=[], threshold=0.5, frames=8, model="m")
    assert verdict.outcome is Outcome.BLOCK
    assert "list-entry-1" in verdict.summary()


def test_score_at_threshold_goes_to_review() -> None:
    verdict = decide(hash_match=None, nsfw_scores=[0.1, 0.5], threshold=0.5, frames=2, model="m")
    assert verdict.outcome is Outcome.REVIEW
    assert verdict.candidate_label == "nsfw"
    assert verdict.nsfw_score == 0.5


def test_low_scores_are_safe() -> None:
    verdict = decide(hash_match=None, nsfw_scores=[0.1, 0.49], threshold=0.5, frames=2, model="m")
    assert verdict.outcome is Outcome.SAFE
    assert verdict.candidate_label is None


def test_never_safe_without_scores() -> None:
    with pytest.raises(ValueError):
        decide(hash_match=None, nsfw_scores=[], threshold=0.5, frames=0, model="m")
