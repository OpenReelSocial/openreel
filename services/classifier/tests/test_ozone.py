import base64
import json
from collections.abc import Callable

import httpx
import pytest

from classifier.db import Post
from classifier.decide import Outcome, Verdict
from classifier.hashing import HashMatch
from classifier.ozone import OzoneModerator, Rejected, Unavailable

POST = Post("at://did:plc:a/social.openreel.video.post/1", "bafyreipost")
VIDEO = "bafkreivideo"
SAFE = Verdict(Outcome.SAFE, 0.02, 8, "model@1")
REVIEW = Verdict(Outcome.REVIEW, 0.91, 8, "model@1", candidate_label="nsfw")
BLOCK = Verdict(
    Outcome.BLOCK, None, 8, "model@1", hash_match=HashMatch("a" * 64, "b" * 64, "e1", 3)
)


def moderator(
    handler: Callable[[httpx.Request], httpx.Response], appview: bool = False
) -> tuple[OzoneModerator, list[httpx.Request]]:
    seen: list[httpx.Request] = []

    def record(request: httpx.Request) -> httpx.Response:
        seen.append(request)
        return handler(request)

    client = httpx.Client(transport=httpx.MockTransport(record))
    return (
        OzoneModerator(
            client,
            ozone_url="http://ozone:3000",
            admin_password="ozone-pw",
            created_by="did:web:mod.example",
            appview_url="http://appview:3001" if appview else None,
            appview_admin_password="appview-pw" if appview else None,
        ),
        seen,
    )


def ok(_request: httpx.Request) -> httpx.Response:
    return httpx.Response(200, json={"id": 1})


def body(request: httpx.Request) -> dict:
    return json.loads(request.content)


def test_safe_emits_a_safe_label_as_admin() -> None:
    mod, seen = moderator(ok)
    mod.label_safe(POST, VIDEO, SAFE)
    (request,) = seen
    assert request.url == "http://ozone:3000/xrpc/tools.ozone.moderation.emitEvent"
    expected = "Basic " + base64.b64encode(b"admin:ozone-pw").decode()
    assert request.headers["authorization"] == expected
    sent = body(request)
    assert sent["event"]["$type"] == "tools.ozone.moderation.defs#modEventLabel"
    assert sent["event"]["createLabelVals"] == ["safe"]
    assert sent["subject"] == {
        "$type": "com.atproto.repo.strongRef",
        "uri": POST.uri,
        "cid": POST.cid,
    }
    assert sent["createdBy"] == "did:web:mod.example"
    assert sent["externalId"] == f"openreel-classifier:safe:model@1:{VIDEO}"


def test_review_files_a_report_with_the_candidate_label() -> None:
    mod, seen = moderator(ok)
    mod.flag_for_review(POST, VIDEO, REVIEW)
    sent = body(seen[0])
    assert sent["event"]["$type"] == "tools.ozone.moderation.defs#modEventReport"
    assert sent["event"]["reportType"] == "com.atproto.moderation.defs#reasonSexual"
    assert "'nsfw'" in sent["event"]["comment"]
    assert "0.910" in sent["event"]["comment"]
    assert sent["subjectBlobCids"] == [VIDEO]
    assert sent["modTool"]["meta"]["candidateLabel"] == "nsfw"


def test_block_takes_down_in_ozone_and_the_appview() -> None:
    mod, seen = moderator(ok, appview=True)
    mod.block(POST, VIDEO, BLOCK)
    ozone, appview = seen
    assert body(ozone)["event"]["$type"] == "tools.ozone.moderation.defs#modEventTakedown"
    assert appview.url == "http://appview:3001/xrpc/com.atproto.admin.updateSubjectStatus"
    assert body(appview)["takedown"]["applied"] is True
    assert body(appview)["subject"]["uri"] == POST.uri
    expected = "Basic " + base64.b64encode(b"admin:appview-pw").decode()
    assert appview.headers["authorization"] == expected


def test_block_without_appview_only_tells_ozone() -> None:
    mod, seen = moderator(ok)
    mod.block(POST, VIDEO, BLOCK)
    assert len(seen) == 1
    assert body(seen[0])["subjectBlobCids"] == [VIDEO]


def test_blob_takedown_can_be_turned_off() -> None:
    client = httpx.Client(transport=httpx.MockTransport(ok))
    seen: list[httpx.Request] = []
    client.event_hooks["request"] = [seen.append]
    mod = OzoneModerator(
        client,
        ozone_url="http://ozone:3000",
        admin_password="pw",
        created_by="did:web:mod.example",
        takedown_blobs=False,
    )
    mod.block(POST, VIDEO, BLOCK)
    assert "subjectBlobCids" not in body(seen[0])


def test_duplicate_external_id_is_success() -> None:
    mod, _ = moderator(
        lambda _r: httpx.Response(400, json={"error": "DuplicateExternalId", "message": "dup"})
    )
    mod.label_safe(POST, VIDEO, SAFE)


def test_server_errors_are_transient() -> None:
    mod, _ = moderator(lambda _r: httpx.Response(502))
    with pytest.raises(Unavailable):
        mod.label_safe(POST, VIDEO, SAFE)


def test_network_errors_are_transient() -> None:
    def refuse(request: httpx.Request) -> httpx.Response:
        raise httpx.ConnectError("refused", request=request)

    mod, _ = moderator(refuse)
    with pytest.raises(Unavailable):
        mod.label_safe(POST, VIDEO, SAFE)


def test_client_errors_are_rejections_without_the_password() -> None:
    mod, _ = moderator(
        lambda _r: httpx.Response(401, json={"error": "AuthRequired", "message": "bad"})
    )
    with pytest.raises(Rejected) as raised:
        mod.label_safe(POST, VIDEO, SAFE)
    assert "ozone-pw" not in str(raised.value)


def _floats(value: object) -> list[float]:
    if isinstance(value, float):
        return [value]
    if isinstance(value, dict):
        return [f for v in value.values() for f in _floats(v)]
    if isinstance(value, list):
        return [f for v in value for f in _floats(v)]
    return []


def test_bodies_hold_no_floats() -> None:
    # The AT Protocol data model has no floats, and Ozone rejects them (found
    # by running against a real Ozone 0.1.111).
    mod, seen = moderator(ok, appview=True)
    mod.label_safe(POST, VIDEO, SAFE)
    mod.flag_for_review(POST, VIDEO, REVIEW)
    mod.block(POST, VIDEO, BLOCK)
    mod.report_unclassifiable(POST, VIDEO, "boom")
    assert all(_floats(body(request)) == [] for request in seen)
    assert body(seen[1])["modTool"]["meta"]["nsfwScore"] == "0.9100"
