"""Reads the AppView's index; writes its resume cursor and its outcomes.

The classifier follows `video_media` rows as they become `ready`, in
`ready_at` order, and keeps its place in the existing `sync_cursor` table
under the name `classifier` (microseconds since the epoch, like the
AppView's Jetstream cursor). It adds no tables (ADR-0013).

It also records each video's outcome in `video_media.screening` (migration
`0011_video_screening`), the only columns of that table it writes, so the
AppView can show authors that a post is in review or could not be checked:
states Ozone knows but labels do not carry.
"""

from __future__ import annotations

from dataclasses import dataclass
from typing import Protocol

import psycopg

CURSOR_NAME = "classifier"


@dataclass(frozen=True)
class ReadyMedia:
    author_did: str
    video_cid: str
    #: `ready_at` in microseconds since the epoch: the cursor position.
    ready_us: int
    duration_ms: int | None


@dataclass(frozen=True)
class Post:
    uri: str
    cid: str


class Store(Protocol):
    def load_cursor(self) -> int: ...
    def save_cursor(self, ready_us: int) -> None: ...
    def ready_after(self, ready_us: int, limit: int) -> list[ReadyMedia]: ...
    def posts_for(self, media: ReadyMedia) -> list[Post]: ...
    def counts(self, ready_us: int) -> dict[str, int]: ...
    def record_screening(self, media: ReadyMedia, outcome: str) -> None: ...


class PostgresStore:
    def __init__(self, url: str) -> None:
        self._url = url
        self._conn: psycopg.Connection | None = None

    def _connection(self) -> psycopg.Connection:
        if self._conn is None or self._conn.closed or self._conn.broken:
            self._conn = psycopg.connect(self._url, autocommit=True, connect_timeout=10)
        return self._conn

    def close(self) -> None:
        if self._conn is not None:
            self._conn.close()

    def load_cursor(self) -> int:
        row = (
            self._connection()
            .execute("select cursor from sync_cursor where name = %s", (CURSOR_NAME,))
            .fetchone()
        )
        return int(row[0]) if row else 0

    def save_cursor(self, ready_us: int) -> None:
        self._connection().execute(
            """
            insert into sync_cursor (name, cursor, updated_at) values (%s, %s, now())
            on conflict (name) do update set cursor = excluded.cursor, updated_at = now()
            """,
            (CURSOR_NAME, ready_us),
        )

    def ready_after(self, ready_us: int, limit: int) -> list[ReadyMedia]:
        rows = (
            self._connection()
            .execute(
                """
                select author_did, video_cid,
                       floor(extract(epoch from ready_at) * 1000000)::bigint as ready_us,
                       duration_ms
                from video_media
                where status = 'ready'
                  and ready_at > to_timestamp(%s::double precision / 1000000)
                order by ready_at, author_did, video_cid
                limit %s
                """,
                (ready_us, limit),
            )
            .fetchall()
        )
        return [ReadyMedia(r[0], r[1], int(r[2]), r[3]) for r in rows]

    def posts_for(self, media: ReadyMedia) -> list[Post]:
        rows = (
            self._connection()
            .execute(
                "select uri, cid from video_post where author_did = %s and video_cid = %s",
                (media.author_did, media.video_cid),
            )
            .fetchall()
        )
        return [Post(r[0], r[1]) for r in rows]

    def record_screening(self, media: ReadyMedia, outcome: str) -> None:
        """Stores the outcome: 'safe', 'review', 'block', or 'failed'."""
        self._connection().execute(
            """
            update video_media set screening = %s, screened_at = now()
            where author_did = %s and video_cid = %s
            """,
            (outcome, media.author_did, media.video_cid),
        )

    def counts(self, ready_us: int) -> dict[str, int]:
        row = (
            self._connection()
            .execute(
                """
                select count(*) filter (
                         where ready_at > to_timestamp(%s::double precision / 1000000)),
                       count(*)
                from video_media where status = 'ready'
                """,
                (ready_us,),
            )
            .fetchone()
        )
        if row is None:
            return {}
        return {"backlog": int(row[0]), "ready": int(row[1])}
