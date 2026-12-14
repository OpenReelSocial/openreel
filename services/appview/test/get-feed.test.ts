import { createDb } from '@openreel/db'
import { ids, type SocialOpenreelFeedGetFeedSkeleton } from '@openreel/lexicons'
import request from 'supertest'
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest'

import { createApp } from '../src/app.ts'
import { SkeletonError, type SkeletonSource } from '../src/skeleton.ts'

const GEN = 'at://openreel.social/social.openreel.feed.generator'
const DEFAULT_FEED = `${GEN}/recent`
const POST = 'at://did:plc:alice000000000000000000000/social.openreel.video.post/3kabc'

// Nothing listens on port 1, so a query fails at once with ECONNREFUSED. An
// empty skeleton needs no hydration and never touches it.
const unreachableDb = createDb('postgres://nobody:nothing@127.0.0.1:1/none')
afterAll(() => unreachableDb.destroy())
afterEach(() => {
  vi.restoreAllMocks()
})

function app(getFeedSkeleton: SkeletonSource['getFeedSkeleton']) {
  return createApp({
    db: unreachableDb,
    skeleton: { getFeedSkeleton, describeFeeds: () => Promise.resolve([]) },
    defaultFeedUri: DEFAULT_FEED,
    mediaPublicUrl: 'https://media.test',
  })
}

const empty = (
  output: SocialOpenreelFeedGetFeedSkeleton.OutputSchema = { feed: [] },
): ReturnType<typeof vi.fn<SkeletonSource['getFeedSkeleton']>> =>
  vi.fn<SkeletonSource['getFeedSkeleton']>(() => Promise.resolve(output))

const getFeed = (skeleton: SkeletonSource['getFeedSkeleton'], query: Record<string, string> = {}) =>
  request(app(skeleton)).get(`/xrpc/${ids.SocialOpenreelFeedGetFeed}`).query(query)

describe('appview GET getFeed requests', () => {
  it('asks for the default feed, 30 posts at a time, when given no options', async () => {
    const skeleton = empty()
    const res = await getFeed(skeleton)

    expect(res.status).toBe(200)
    expect(res.body).toEqual({ feed: [] })
    expect(skeleton).toHaveBeenCalledOnce()
    expect(skeleton.mock.calls[0]?.[0]).toEqual({ feed: DEFAULT_FEED, limit: 30 })
  })

  it('passes a chosen feed, page size, and cursor through', async () => {
    const skeleton = empty()
    await getFeed(skeleton, { feed: `${GEN}/trending`, limit: '3', cursor: 'next' })

    expect(skeleton.mock.calls[0]?.[0]).toEqual({
      feed: `${GEN}/trending`,
      limit: 3,
      cursor: 'next',
    })
  })

  it('rejects page sizes that are not a whole number from 1 to 100 with HTTP 400', async () => {
    for (const limit of ['0', 'abc', '-1', '1.5', '101', '']) {
      const skeleton = empty()
      const res = await getFeed(skeleton, { limit })
      expect(res.status, limit).toBe(400)
      expect(res.body, limit).toMatchObject({ error: 'InvalidRequest' })
      expect(skeleton, limit).not.toHaveBeenCalled()
    }
  })

  it('rejects a feed that is not an AT-URI with HTTP 400', async () => {
    const skeleton = empty()
    const res = await getFeed(skeleton, { feed: 'recent' })
    expect(res.status).toBe(400)
    expect(skeleton).not.toHaveBeenCalled()
  })

  it("relays the generator's rejection of an unknown feed or a bad cursor as HTTP 400", async () => {
    const unknown = await getFeed(
      () => Promise.reject(new SkeletonError(400, 'UnknownFeed', 'no such feed')),
      { feed: `${GEN}/nope` },
    )
    expect(unknown.status).toBe(400)
    expect(unknown.body).toEqual({ error: 'UnknownFeed', message: 'no such feed' })

    const cursor = await getFeed(
      () => Promise.reject(new SkeletonError(400, 'InvalidRequest', 'malformed cursor')),
      { cursor: 'garbage' },
    )
    expect(cursor.status).toBe(400)
    expect(cursor.body).toEqual({ error: 'InvalidRequest', message: 'malformed cursor' })
  })

  it('answers 500 when the database fails unexpectedly', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const res = await getFeed(empty({ feed: [{ post: POST }] }))

    expect(res.status).toBe(500)
    expect(res.body).toEqual({ error: 'InternalServerError', message: 'failed to load feed' })
  })

  it('answers 500 when the generator fails with something other than an XRPC error', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const res = await getFeed(() => Promise.reject(new Error('boom')))
    expect(res.status).toBe(500)
  })

  it('returns a cursor only when the generator gives one', async () => {
    const withCursor = await getFeed(empty({ feed: [], cursor: 'more' }))
    expect(withCursor.body).toEqual({ feed: [], cursor: 'more' })

    const without = await getFeed(empty({ feed: [] }))
    expect(without.body).toEqual({ feed: [] })
    expect(without.body).not.toHaveProperty('cursor')
  })
})
