"""The store's SQL against a real Postgres, when TEST_DATABASE_URL is set.

Like packages/db's integration test, it is skipped otherwise. It builds the
columns the classifier reads in a throwaway schema rather than running the
TypeScript migrations, so it checks the queries, not the migration history.
"""

from __future__ import annotations

import os
import uuid
from collections.abc import Iterator
from urllib.parse import quote

import psycopg
import pytest

from classifier.db import PostgresStore

URL = os.environ.get("TEST_DATABASE_URL")
pytestmark = pytest.mark.skipif(URL is None, reason="set TEST_DATABASE_URL")


@pytest.fixture
def store() -> Iterator[tuple[PostgresStore, psycopg.Connection]]:
    assert URL is not None
    schema = f"classifier_test_{uuid.uuid4().hex[:8]}"
    admin = psycopg.connect(URL, autocommit=True)
    admin.execute(f"create schema {schema}")
    admin.execute(f"set search_path to {schema}")
    admin.execute(
        """
        create table video_media (
          author_did text not null, video_cid text not null, status text not null,
          duration_ms integer, ready_at timestamptz,
          screening text check (screening in ('safe', 'review', 'block', 'failed')),
          screened_at timestamptz,
          primary key (author_did, video_cid));
        create table video_post (
          uri text primary key, cid text not null, author_did text not null, video_cid text);
        create table sync_cursor (
          name text primary key, cursor bigint not null,
          updated_at timestamptz not null default now());
        """
    )
    separator = "&" if "?" in URL else "?"
    scoped = f"{URL}{separator}options={quote(f'-csearch_path={schema}')}"
    yield PostgresStore(scoped), admin
    admin.execute(f"drop schema {schema} cascade")
    admin.close()


def test_follows_ready_media_in_order(store: tuple[PostgresStore, psycopg.Connection]) -> None:
    db, admin = store
    admin.execute(
        """
        insert into video_media values
          ('did:plc:a', 'cid1', 'ready', 4000, '2026-12-01T00:00:01.001Z'),
          ('did:plc:a', 'cid2', 'ready', null, '2026-12-01T00:00:02.002Z'),
          ('did:plc:b', 'cid3', 'pending', null, null),
          ('did:plc:b', 'cid4', 'removing', null, '2026-12-01T00:00:00Z');
        insert into video_post values
          ('at://did:plc:a/p/1', 'p1', 'did:plc:a', 'cid1'),
          ('at://did:plc:a/p/2', 'p2', 'did:plc:a', 'cid1');
        """
    )
    assert db.load_cursor() == 0
    rows = db.ready_after(0, 10)
    assert [r.video_cid for r in rows] == ["cid1", "cid2"]
    assert rows[0].ready_us == 1_796_083_201_001_000
    assert rows[0].duration_ms == 4000

    assert [p.uri for p in db.posts_for(rows[0])] == ["at://did:plc:a/p/1", "at://did:plc:a/p/2"]
    assert db.posts_for(rows[1]) == []

    db.save_cursor(rows[0].ready_us)
    db.save_cursor(rows[0].ready_us)
    assert db.load_cursor() == rows[0].ready_us
    assert [r.video_cid for r in db.ready_after(db.load_cursor(), 10)] == ["cid2"]
    assert db.counts(db.load_cursor()) == {"backlog": 1, "ready": 2}

    # The outcome lands on the video's row, and only there.
    db.record_screening(rows[0], "review")
    db.record_screening(rows[0], "failed")
    screened = admin.execute(
        "select video_cid, screening, screened_at is not null from video_media order by video_cid"
    ).fetchall()
    assert screened == [
        ("cid1", "failed", True),
        ("cid2", None, False),
        ("cid3", None, False),
        ("cid4", None, False),
    ]
    db.close()
