"""Acting on verdicts: Ozone moderation events and AppView takedowns.

Every outcome is a `tools.ozone.moderation.emitEvent` on the baseline
labeler (ADR-0009), authenticated with Ozone's admin password:

- safe   → `modEventLabel` creating `safe`, which Ozone signs and publishes
           on `subscribeLabels` like any moderator label.
- review → `modEventReport`, which opens the subject in Ozone's review queue
           with the candidate label and score in the comment (`reasonSexual`),
           or, when only the speech screen flagged it, the matched terms and
           a transcript excerpt (`reasonRude`).
- block  → `modEventTakedown` with the video blob (Ozone also applies
           `!takedown` and pushes the blob takedown to the PDS), and, when
           configured, `com.atproto.admin.updateSubjectStatus` on the AppView
           so the post leaves feeds and its renditions are deleted at once.

Each event carries an `externalId` derived from the model and blob, so a
retried or replayed event is refused as `DuplicateExternalId` instead of
being recorded twice. That refusal counts as success.
"""

from __future__ import annotations

import base64
import logging
from typing import Any, Protocol

import httpx

from .db import Post
from .decide import Verdict

TOOL_NAME = "openreel-classifier"


class Unavailable(Exception):
    """Transient: network error or 5xx. Retried without consuming an attempt."""


class Rejected(Exception):
    """The service refused the request (4xx other than a duplicate)."""


class Moderator(Protocol):
    def label_safe(self, post: Post, video_cid: str, verdict: Verdict) -> None: ...
    def flag_for_review(self, post: Post, video_cid: str, verdict: Verdict) -> None: ...
    def block(self, post: Post, video_cid: str, verdict: Verdict) -> None: ...
    def report_unclassifiable(self, post: Post, video_cid: str, error: str) -> None: ...


def basic_auth(password: str) -> str:
    return "Basic " + base64.b64encode(f"admin:{password}".encode()).decode()


def _post(client: httpx.Client, url: str, auth: str, body: dict[str, Any]) -> None:
    try:
        response = client.post(url, json=body, headers={"authorization": auth})
    except httpx.HTTPError as error:
        raise Unavailable(f"{url}: {type(error).__name__}: {error}") from error
    if response.status_code >= 500:
        raise Unavailable(f"{url}: HTTP {response.status_code}")
    if response.status_code >= 400:
        try:
            payload = response.json()
        except ValueError:
            payload = {}
        if payload.get("error") == "DuplicateExternalId":
            return
        message = payload.get("message") or response.text[:300]
        raise Rejected(f"{url}: HTTP {response.status_code} {payload.get('error')}: {message}")


class OzoneModerator:
    def __init__(
        self,
        client: httpx.Client,
        *,
        ozone_url: str,
        admin_password: str,
        created_by: str,
        appview_url: str | None = None,
        appview_admin_password: str | None = None,
        takedown_blobs: bool = True,
    ) -> None:
        self._client = client
        self._emit_url = f"{ozone_url}/xrpc/tools.ozone.moderation.emitEvent"
        self._auth = basic_auth(admin_password)
        self._created_by = created_by
        self._appview_url = appview_url
        self._takedown_blobs = takedown_blobs
        self._appview_auth = basic_auth(appview_admin_password) if appview_admin_password else None

    def _emit(
        self,
        post: Post,
        video_cid: str,
        event: dict[str, Any],
        external_id: str,
        meta: dict[str, Any],
        with_blob: bool = False,
    ) -> None:
        body: dict[str, Any] = {
            "event": event,
            "subject": {"$type": "com.atproto.repo.strongRef", "uri": post.uri, "cid": post.cid},
            "createdBy": self._created_by,
            "modTool": {"name": TOOL_NAME, "meta": meta},
            "externalId": external_id,
        }
        if with_blob:
            body["subjectBlobCids"] = [video_cid]
        _post(self._client, self._emit_url, self._auth, body)

    @staticmethod
    def _meta(verdict: Verdict) -> dict[str, Any]:
        meta: dict[str, Any] = {"model": verdict.model, "frames": verdict.frames}
        if verdict.nsfw_score is not None:
            # The AT Protocol data model has no floats: a string keeps the precision.
            meta["nsfwScore"] = f"{verdict.nsfw_score:.4f}"
        return meta

    def label_safe(self, post: Post, video_cid: str, verdict: Verdict) -> None:
        self._emit(
            post,
            video_cid,
            {
                "$type": "tools.ozone.moderation.defs#modEventLabel",
                "createLabelVals": ["safe"],
                "negateLabelVals": [],
                "comment": f"Automated scan: {verdict.summary()}",
            },
            f"{TOOL_NAME}:safe:{verdict.model}:{video_cid}",
            self._meta(verdict),
        )

    def flag_for_review(self, post: Post, video_cid: str, verdict: Verdict) -> None:
        audio = verdict.audio
        if audio is not None and audio.flagged and not verdict.frames_flagged:
            proposal = (
                f"proposes label '{verdict.candidate_label}'"
                if verdict.candidate_label
                else "proposes no label"
            )
            comment = (
                f"Automated speech screen {proposal}: {audio.summary()}. Transcripts and "
                "word lists are error-prone; listen before acting. Apply a label, or clear "
                f"it with the 'safe' label. Frames: {verdict.frames_summary()}."
            )
            if audio.excerpt:
                comment += f' Transcript excerpt: "{audio.excerpt}"'
            report_type = "com.atproto.moderation.defs#reasonRude"
        else:
            comment = (
                f"Automated scan proposes label '{verdict.candidate_label}': "
                f"{verdict.summary()}. Confirm by applying the label, or clear "
                "it with the 'safe' label."
            )
            report_type = "com.atproto.moderation.defs#reasonSexual"
        meta = {**self._meta(verdict), "candidateLabel": verdict.candidate_label}
        if audio is not None:
            meta["audioModel"] = audio.model
            meta["audioMatches"] = len(audio.matches)
        self._emit(
            post,
            video_cid,
            {
                "$type": "tools.ozone.moderation.defs#modEventReport",
                "reportType": report_type,
                "comment": comment,
            },
            f"{TOOL_NAME}:review:{verdict.model}:{video_cid}",
            meta,
            with_blob=True,
        )

    def block(self, post: Post, video_cid: str, verdict: Verdict) -> None:
        match = verdict.hash_match
        self._emit(
            post,
            video_cid,
            {
                "$type": "tools.ozone.moderation.defs#modEventTakedown",
                "comment": f"Automated block: {verdict.summary()}",
                "policies": ["known-bad-hash"],
            },
            f"{TOOL_NAME}:block:{video_cid}",
            {
                "frames": verdict.frames,
                "listedHash": match.listed_hash if match else None,
                "distance": match.distance if match else None,
            },
            with_blob=self._takedown_blobs,
        )
        if self._appview_url is not None and self._appview_auth is not None:
            _post(
                self._client,
                f"{self._appview_url}/xrpc/com.atproto.admin.updateSubjectStatus",
                self._appview_auth,
                {
                    "subject": {
                        "$type": "com.atproto.repo.strongRef",
                        "uri": post.uri,
                        "cid": post.cid,
                    },
                    "takedown": {"applied": True, "ref": f"{TOOL_NAME}:block:{video_cid}"},
                },
            )

    def report_unclassifiable(self, post: Post, video_cid: str, error: str) -> None:
        self._emit(
            post,
            video_cid,
            {
                "$type": "tools.ozone.moderation.defs#modEventReport",
                "reportType": "com.atproto.moderation.defs#reasonOther",
                "comment": (
                    "Automated scan could not process this video, so it has no "
                    f"'safe' label and stays out of discovery feeds. Last error: {error[:500]}"
                ),
            },
            f"{TOOL_NAME}:unclassifiable:{video_cid}",
            {"error": error[:500]},
            with_blob=True,
        )


class LoggingModerator:
    """Dry run, when no Ozone is configured (local Compose): log, act on nothing."""

    def __init__(self, logger: logging.Logger) -> None:
        self._log = logger

    def _note(self, action: str, post: Post, video_cid: str, detail: str) -> None:
        self._log.info(
            "dry run: would %s",
            action,
            extra={"uri": post.uri, "videoCid": video_cid, "detail": detail},
        )

    def label_safe(self, post: Post, video_cid: str, verdict: Verdict) -> None:
        self._note("label safe", post, video_cid, verdict.summary())

    def flag_for_review(self, post: Post, video_cid: str, verdict: Verdict) -> None:
        self._note("flag for review", post, video_cid, verdict.summary())

    def block(self, post: Post, video_cid: str, verdict: Verdict) -> None:
        self._note("block", post, video_cid, verdict.summary())

    def report_unclassifiable(self, post: Post, video_cid: str, error: str) -> None:
        self._note("report as unclassifiable", post, video_cid, error)
