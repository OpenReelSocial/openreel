# Testing

How OpenReel is tested beyond the unit and integration tests that live beside
the code (`make check`, `make classifier-check`; see `AGENTS.md` §
Verification).

## Automated system checks

These run against a running stack (`make up` locally, or a deployed host with
`PUBLIC_URL`); each script's header comment documents its variables.

| Command                   | What it checks                                                                                                                                                                                                                                |
| ------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `make smoke`              | Service health, the deployed commit, a non-empty feed, and that its first post plays (`scripts/smoke.mjs`)                                                                                                                                    |
| `make e2e-upload`         | Posts one clip and times it through indexing, transcoding, and playback (`scripts/e2e-upload.mjs`)                                                                                                                                            |
| `make e2e-upload-stalled` | Local only: with the media worker stopped, a new post must not become playable before the timeout (row 0's negative case)                                                                                                                     |
| `make perf-upload`        | Upload-to-playback timing for short and long clips, with and without a queue, failures reported separately (`scripts/perf-upload.mjs`)                                                                                                        |
| `make interop`            | Records written by a plain XRPC client index and play; a record without a video is skipped; with `PDS2_URL`, an account on a second PDS resolves to that server (`scripts/interop.mjs`; `make pds2-up`/`pds2-down` run a throwaway local one) |
| `make classifier-check`   | Lint and tests for the Python classifier (`services/classifier`)                                                                                                                                                                              |

`make perf-upload` writes its table to `PERF_OUT` (default: a temporary
file it prints). Timings depend on the machine, so record the host with
the numbers rather than treating any one run as a target.

## Manual tests

[manual-ios.md](manual-ios.md) is the runbook for the iOS rows that need a
device, the Simulator, or a human observer: sign-in and account creation,
account switching, recording, posting and its failures, feed loading and
switching, playback controls, likes, watch events, device compatibility,
usability observation, and accessibility.

## Classifier accuracy (manual)

`make classifier-check` covers how the classifier handles results and
failures: verdicts become Ozone events, scores at and around
`CLASSIFIER_NSFW_THRESHOLD`, failed analysis never yields `safe`, and outages
are retried without advancing the cursor. With the exported model
(`make classifier-model`) it also scores synthetic benign frames as a
false-positive check. That check has one known false positive: a flat
skin-tone frame scores just above the default threshold, so such a video
goes to review (a strict xfail in `tests/test_nsfw_and_app.py`).

Accuracy against a labeled set of harmful media is not automated, and that
media must never be committed, downloaded by CI, or handled by developers.
Measuring false positives and negatives against the quality targets is a
moderation-team task:

1. The moderation lead owns the evaluation set and where it is kept: access
   controlled storage outside this repository, with only the people reviewing
   moderation able to read it. Known child-safety material is never part of
   it; hash matching for that uses vendor lists (`docs/architecture/classifier.md`
   § Supplying a known-bad hash list).
2. Build the set from licensed adult-content evaluation datasets or material
   already reported on the platform and confirmed by moderators, plus a
   larger benign set that looks like real uploads (people, skin, beaches,
   fitness, dim scenes, fades). Record for each item the label two moderators
   agreed on, and keep the borderline items a reviewer was unsure of.
3. Run the classifier over the set in a dry run (`CLASSIFIER_OZONE_URL`
   unset) on an isolated host, keeping only the per-video score and verdict,
   never frames.
4. Report false positives and negatives per category at the configured
   threshold and a few nearby ones, compare with the quality targets, and
   record the threshold chosen and why in `docs/architecture/classifier.md`.
