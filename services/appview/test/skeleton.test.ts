import { once } from 'node:events'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'

import { createDb } from '@openreel/db'
import { ids } from '@openreel/lexicons'
import request from 'supertest'
import { afterEach, describe, expect, it } from 'vitest'

import { createApp } from '../src/app.ts'
import { HttpSkeletonSource, SkeletonError } from '../src/skeleton.ts'

const GEN = 'at://openreel.social/social.openreel.feed.generator'
const POST = 'at://did:plc:alice000000000000000000000/social.openreel.video.post/3kabc'

type Handler = (req: IncomingMessage, res: ServerResponse) => void

/** A stand-in feed generator on a local port, recording the requests it gets. */
async function generator(handler: Handler): Promise<{ url: string; requests: URL[] }> {
  const requests: URL[] = []
  const server = createServer((req, res) => {
    requests.push(new URL(req.url ?? '/', 'http://generator'))
    handler(req, res)
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  servers.push(server)
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, requests }
}

const servers: Server[] = []
afterEach(async () => {
  await Promise.all(
    servers.splice(0).map((server) => new Promise((resolve) => server.close(resolve))),
  )
})

const json =
  (status: number, body: unknown): Handler =>
  (_req, res) => {
    res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body))
  }

/** A port nothing listens on: bind one, then close it. */
async function closedPort(): Promise<string> {
  const server = createServer()
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const { port } = server.address() as AddressInfo
  await new Promise((resolve) => server.close(resolve))
  return `http://127.0.0.1:${port}`
}

describe('HttpSkeletonSource.getFeedSkeleton', () => {
  it('sends the feed, page size, and cursor, and returns the skeleton', async () => {
    const skeleton = { feed: [{ post: POST }], cursor: '1730505600000::' + POST }
    const gen = await generator(json(200, skeleton))
    const source = new HttpSkeletonSource(gen.url)

    const result = await source.getFeedSkeleton(
      { feed: `${GEN}/recent`, limit: 3, cursor: 'c1' },
      { authorization: 'Bearer token' },
    )

    expect(result).toEqual(skeleton)
    const [sent] = gen.requests
    expect(sent?.pathname).toBe(`/xrpc/${ids.SocialOpenreelFeedGetFeedSkeleton}`)
    expect(Object.fromEntries(sent?.searchParams ?? [])).toEqual({
      feed: `${GEN}/recent`,
      limit: '3',
      cursor: 'c1',
    })
  })

  it('leaves out a page size and cursor it was not given', async () => {
    const gen = await generator(json(200, { feed: [] }))
    await new HttpSkeletonSource(gen.url).getFeedSkeleton({ feed: `${GEN}/recent` })

    expect([...(gen.requests[0]?.searchParams.keys() ?? [])]).toEqual(['feed'])
  })

  it('turns a 4xx with a named error into a 400 carrying that error', async () => {
    const gen = await generator(json(400, { error: 'UnknownFeed', message: 'no such feed' }))
    await expect(
      new HttpSkeletonSource(gen.url).getFeedSkeleton({ feed: `${GEN}/nope` }),
    ).rejects.toMatchObject({ status: 400, error: 'UnknownFeed', message: 'no such feed' })

    const notFound = await generator(json(404, { error: 'BadCursor' }))
    await expect(
      new HttpSkeletonSource(notFound.url).getFeedSkeleton({ feed: `${GEN}/recent` }),
    ).rejects.toMatchObject({ status: 400, error: 'BadCursor', message: 'BadCursor' })
  })

  it('keeps a 401 a 401, so the client knows to sign in', async () => {
    const gen = await generator(json(401, { error: 'AuthenticationRequired' }))
    await expect(
      new HttpSkeletonSource(gen.url).getFeedSkeleton({ feed: `${GEN}/following` }),
    ).rejects.toMatchObject({ status: 401, error: 'AuthenticationRequired' })
  })

  it('turns a 5xx, or an error without a readable body, into a 502', async () => {
    const cases: Record<string, Handler> = {
      '500 with a named error': json(500, { error: 'InternalServerError' }),
      '503 empty': (_req, res) => res.writeHead(503).end(),
      '400 not JSON': (_req, res) =>
        res.writeHead(400, { 'content-type': 'text/html' }).end('<h1>'),
      '400 without a name': json(400, { message: 'bad' }),
    }
    for (const [name, handler] of Object.entries(cases)) {
      const gen = await generator(handler)
      await expect(
        new HttpSkeletonSource(gen.url).getFeedSkeleton({ feed: `${GEN}/recent` }),
        name,
      ).rejects.toMatchObject({ status: 502, error: 'UpstreamFailure' })
    }
  })

  it('fails the request when the generator cannot be reached', async () => {
    const source = new HttpSkeletonSource(await closedPort())
    const failure = source.getFeedSkeleton({ feed: `${GEN}/recent` })
    await expect(failure).rejects.toBeInstanceOf(SkeletonError)
    await expect(failure).rejects.toMatchObject({ status: 502, error: 'UpstreamFailure' })
  })
})

describe('HttpSkeletonSource.describeFeeds', () => {
  it("returns the generator's feeds", async () => {
    const feeds = [{ uri: `${GEN}/recent`, displayName: 'Latest' }]
    const gen = await generator(json(200, { did: 'did:web:openreel.social', feeds }))
    expect(await new HttpSkeletonSource(gen.url).describeFeeds()).toEqual(feeds)
    expect(gen.requests[0]?.pathname).toBe(`/xrpc/${ids.SocialOpenreelFeedDescribeFeedGenerator}`)
  })

  it('reports an error status or an unreachable generator as an upstream failure', async () => {
    const gen = await generator(json(500, { error: 'InternalServerError' }))
    await expect(new HttpSkeletonSource(gen.url).describeFeeds()).rejects.toMatchObject({
      status: 502,
      error: 'UpstreamFailure',
    })
    await expect(new HttpSkeletonSource(await closedPort()).describeFeeds()).rejects.toMatchObject({
      status: 502,
      error: 'UpstreamFailure',
    })
  })
})

describe('appview with an unreachable feed generator', () => {
  async function app() {
    return createApp({
      db: createDb('postgres://nobody:nothing@203.0.113.1:1/none'),
      skeleton: new HttpSkeletonSource(await closedPort()),
      defaultFeedUri: `${GEN}/recent`,
      mediaPublicUrl: 'https://media.test',
    })
  }

  it('answers getSuggestedFeeds with an upstream failure, not an empty list', async () => {
    const res = await request(await app()).get(`/xrpc/${ids.SocialOpenreelFeedGetSuggestedFeeds}`)
    expect(res.status).toBe(502)
    expect(res.body).toMatchObject({ error: 'UpstreamFailure' })
  })

  it('answers getFeed with an upstream failure', async () => {
    const res = await request(await app()).get(`/xrpc/${ids.SocialOpenreelFeedGetFeed}`)
    expect(res.status).toBe(502)
    expect(res.body).toMatchObject({ error: 'UpstreamFailure' })
  })
})
