import { describe, expect, it } from 'vitest'

import { readLike } from '../src/indexer/like.ts'
import { readVideoPost } from '../src/indexer/video-post.ts'
import { readWatchEvent } from '../src/indexer/watch-event.ts'

const AUTHOR = 'did:plc:records0000000000000000000'
const CID = 'bafyreie5737gdxlw5i64vzichcalba3z2v5n6icifvx5xytvske7mr3hpm'
const BLOB = 'bafkreihdwdcefgh4dqkjv67uzcmw7ojee6xedzdetojuzjevtenxquvyku'
const THUMB = 'bafkreihvl7yw6zxugnqcm24v3nxy73ab25qdcbkda2xeuszyawmpnt6rcq'
const POST = `at://${AUTHOR}/social.openreel.video.post/3kpost`
const COMMENT = `at://${AUTHOR}/social.openreel.video.comment/3kcomment`
const BSKY_POST = `at://${AUTHOR}/app.bsky.feed.post/3kbsky`
/** A record that is not a video post in either namespace (ADR-0015 admits Bluesky posts). */
const BSKY_FOLLOW = `at://${AUTHOR}/app.bsky.graph.follow/3kfollow`
const CREATED = '2026-11-02T00:00:00.000Z'

const blob = (link: string, mimeType: string) => ({
  $type: 'blob',
  ref: { $link: link },
  mimeType,
  size: 1000,
})

function without(record: Record<string, unknown>, field: string): Record<string, unknown> {
  const copy = { ...record }
  delete copy[field]
  return copy
}

/** A minimal valid post, as Jetstream delivers it (JSON form). */
const post = (extra: Record<string, unknown> = {}) => ({
  $type: 'social.openreel.video.post',
  video: blob(BLOB, 'video/mp4'),
  durationMs: 5000,
  createdAt: CREATED,
  ...extra,
})

describe('readVideoPost', () => {
  it('returns the fields of a complete post', () => {
    expect(
      readVideoPost(
        post({
          caption: 'hello',
          thumbnail: blob(THUMB, 'image/jpeg'),
          aspectRatio: { width: 9, height: 16 },
          visibility: 'unlisted',
        }),
      ),
    ).toEqual({
      caption: 'hello',
      durationMs: 5000,
      videoCid: BLOB,
      thumbnailCid: THUMB,
      aspectWidth: 9,
      aspectHeight: 16,
      createdAt: new Date(CREATED),
      visibility: 'unlisted',
    })
  })

  it('leaves an absent caption, thumbnail, and aspect ratio absent', () => {
    expect(readVideoPost(post())).toEqual({
      caption: null,
      durationMs: 5000,
      videoCid: BLOB,
      thumbnailCid: null,
      aspectWidth: null,
      aspectHeight: null,
      createdAt: new Date(CREATED),
      visibility: 'public',
    })
  })

  it('rejects a post without a video blob, or whose video is not a blob', () => {
    expect(readVideoPost(without(post(), 'video'))).toBeUndefined()
    expect(readVideoPost(post({ video: BLOB }))).toBeUndefined()
    expect(readVideoPost(post({ video: { ...blob(BLOB, 'video/mp4'), ref: {} } }))).toBeUndefined()
  })

  it('rejects a missing or invalid date', () => {
    expect(readVideoPost(without(post(), 'createdAt'))).toBeUndefined()
    for (const createdAt of ['yesterday', '2026-13-45T00:00:00Z', '', 1_700_000_000_000]) {
      expect(readVideoPost(post({ createdAt })), String(createdAt)).toBeUndefined()
    }
  })

  it('rejects a post missing its duration', () => {
    expect(readVideoPost(without(post(), 'durationMs'))).toBeUndefined()
  })
})

const like = (subject: Record<string, unknown>, extra: Record<string, unknown> = {}) => ({
  $type: 'social.openreel.engagement.like',
  subject,
  createdAt: CREATED,
  ...extra,
})

describe('readLike', () => {
  it('keeps the liked post as its target', () => {
    expect(readLike(like({ uri: POST, cid: CID }))).toEqual({
      subjectUri: POST,
      subjectCid: CID,
      createdAt: new Date(CREATED),
    })
  })

  it('rejects a like whose target is not a video post', () => {
    expect(readLike(like({ uri: COMMENT, cid: CID }))).toBeUndefined()
    expect(readLike(like({ uri: BSKY_FOLLOW, cid: CID }))).toBeUndefined()
  })

  it('accepts a like on a Bluesky post (ADR-0015)', () => {
    expect(readLike(like({ uri: BSKY_POST, cid: CID }))?.subjectUri).toBe(BSKY_POST)
  })

  it('rejects a like without a full target or a valid date', () => {
    expect(readLike(like({ uri: POST }))).toBeUndefined()
    expect(readLike(like({ cid: CID }))).toBeUndefined()
    expect(readLike(like({ uri: POST, cid: CID }, { createdAt: 'never' }))).toBeUndefined()
  })
})

const watch = (extra: Record<string, unknown> = {}) => ({
  $type: 'social.openreel.engagement.watchEvent',
  subject: { uri: POST, cid: CID },
  watchDurationMs: 5000,
  videoDurationMs: 10_000,
  createdAt: CREATED,
  ...extra,
})

describe('readWatchEvent', () => {
  it('turns time watched into completion, capped at the whole video', () => {
    const completion = (watchDurationMs: number) =>
      readWatchEvent(watch({ watchDurationMs }))?.completionRate
    expect(completion(5000)).toBe(0.5)
    expect(completion(10_000)).toBe(1)
    // A rewatch can add up to more than the video; it still counts as complete.
    expect(completion(15_000)).toBe(1)
  })

  it('keeps the other fields, leaving absent sound and rewatch fields absent', () => {
    expect(readWatchEvent(watch())).toEqual({
      subjectUri: POST,
      subjectCid: CID,
      watchDurationMs: 5000,
      completionRate: 0.5,
      soundEnabled: null,
      rewatchCount: null,
      createdAt: new Date(CREATED),
    })
    expect(readWatchEvent(watch({ soundEnabled: false, rewatchCount: 2 }))).toMatchObject({
      soundEnabled: false,
      rewatchCount: 2,
    })
  })

  it('rejects a zero video duration', () => {
    expect(readWatchEvent(watch({ videoDurationMs: 0 }))).toBeUndefined()
  })

  it('rejects an invalid date', () => {
    expect(readWatchEvent(watch({ createdAt: 'not a date' }))).toBeUndefined()
  })

  it('rejects a record missing a required field', () => {
    for (const field of ['subject', 'watchDurationMs', 'videoDurationMs', 'createdAt']) {
      expect(readWatchEvent(without(watch(), field)), field).toBeUndefined()
    }
  })

  it('rejects a watch whose target is not a video post', () => {
    expect(readWatchEvent(watch({ subject: { uri: COMMENT, cid: CID } }))).toBeUndefined()
    expect(readWatchEvent(watch({ subject: { uri: BSKY_FOLLOW, cid: CID } }))).toBeUndefined()
  })

  it('accepts a watch of a Bluesky post (ADR-0015)', () => {
    expect(readWatchEvent(watch({ subject: { uri: BSKY_POST, cid: CID } }))).toBeDefined()
  })
})
