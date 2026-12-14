import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import request from 'supertest'
import { afterAll, describe, expect, it } from 'vitest'

import { createDb } from '@openreel/db'
import { ids, lexicons, type SocialOpenreelFeedDescribeFeedGenerator } from '@openreel/lexicons'

import { createApp } from '../src/app.ts'
import { loadFeeds, parseFeeds, readLabelPolicy } from '../src/config.ts'

const db = createDb('postgres://nobody:nothing@203.0.113.1:1/none')

function feedsFile(ranking: unknown) {
  return {
    feeds: [{ id: 'trending', displayName: 'Trending', rankingCriteria: 'heuristic', ranking }],
  }
}

describe('feeds file', () => {
  it('ships a valid default with Latest first', () => {
    const feeds = loadFeeds()
    expect(feeds.map((f) => f.id)).toEqual([
      'recent',
      'following',
      'discover',
      'popular',
      'trending',
      'for-you',
      'interests',
      'similar',
    ])
  })

  it('accepts a weighted feed by completion and like ratio', () => {
    const weights = [
      { signal: 'completion', weight: 0.4 },
      { signal: 'likeRatio', weight: 0.3 },
      { signal: 'recency', weight: 0.3, halfLifeHours: 24 },
    ]
    const [feed] = parseFeeds(feedsFile({ type: 'weighted', weights }))
    expect(feed?.ranking).toEqual({ type: 'weighted', weights })
  })

  it('accepts a weighted feed ranked by likes', () => {
    const [feed] = parseFeeds(
      feedsFile({ type: 'weighted', weights: [{ signal: 'likes', weight: 1 }] }),
    )
    expect(feed?.ranking).toEqual({ type: 'weighted', weights: [{ signal: 'likes', weight: 1 }] })
  })

  it('accepts a weighted feed mixing views and recency', () => {
    const [feed] = parseFeeds(
      feedsFile({
        type: 'weighted',
        weights: [
          { signal: 'views', weight: 0.7 },
          { signal: 'recency', weight: 0.3, halfLifeHours: 24 },
        ],
      }),
    )
    expect(feed?.ranking).toEqual({
      type: 'weighted',
      weights: [
        { signal: 'views', weight: 0.7 },
        { signal: 'recency', weight: 0.3, halfLifeHours: 24 },
      ],
    })
  })

  it('accepts a following feed', () => {
    const [feed] = parseFeeds(feedsFile({ type: 'following' }))
    expect(feed?.ranking).toEqual({ type: 'following' })
  })

  it('accepts a social discovery feed', () => {
    const [feed] = parseFeeds(feedsFile({ type: 'socialDiscovery' }))
    expect(feed?.ranking).toEqual({ type: 'socialDiscovery' })
  })

  it.each(['contentBased', 'collaborative', 'hybrid'])('accepts a %s feed', (type) => {
    const [feed] = parseFeeds(feedsFile({ type }))
    expect(feed?.ranking).toEqual({ type })
  })

  it.each([
    ['an unknown ranking type', { type: 'magic' }, 'ranking.type'],
    [
      'an unknown signal',
      { type: 'weighted', weights: [{ signal: 'shares', weight: 1 }] },
      'signal',
    ],
    [
      'weights that do not sum to 1',
      { type: 'weighted', weights: [{ signal: 'views', weight: 0.5 }] },
      'sum to 1',
    ],
    [
      'a half-life on a signal other than recency',
      { type: 'weighted', weights: [{ signal: 'completion', weight: 1, halfLifeHours: 24 }] },
      'only applies to recency',
    ],
    [
      'recency without a half-life',
      { type: 'weighted', weights: [{ signal: 'recency', weight: 1 }] },
      'halfLifeHours',
    ],
  ])('rejects %s', (_name, ranking, message) => {
    expect(() => parseFeeds(feedsFile(ranking))).toThrow(message)
  })

  it('rejects duplicate feed IDs', () => {
    const feed = feedsFile({ type: 'chronological' }).feeds[0]
    expect(() => parseFeeds({ feeds: [feed, feed] })).toThrow('duplicate')
  })

  it('accepts a newest-first feed', () => {
    const [feed] = parseFeeds(feedsFile({ type: 'chronological' }))
    expect(feed).toEqual({
      id: 'trending',
      displayName: 'Trending',
      rankingCriteria: 'heuristic',
      ranking: { type: 'chronological' },
    })
  })

  it('accepts a weighted feed ranked by views alone', () => {
    const weights = [{ signal: 'views', weight: 1 }]
    expect(parseFeeds(feedsFile({ type: 'weighted', weights }))[0]?.ranking).toEqual({
      type: 'weighted',
      weights,
    })
  })

  it('accepts a weighted feed ranked by age alone, with its half-life', () => {
    const weights = [{ signal: 'recency', weight: 1, halfLifeHours: 6 }]
    expect(parseFeeds(feedsFile({ type: 'weighted', weights }))[0]?.ranking).toEqual({
      type: 'weighted',
      weights,
    })
  })

  it.each([
    ['zero', 0],
    ['negative', -1],
    ['not a whole number', 1.5],
    ['missing', undefined],
  ])('rejects a recency half-life that is %s', (_name, halfLifeHours) => {
    const ranking = { type: 'weighted', weights: [{ signal: 'recency', weight: 1, halfLifeHours }] }
    expect(() => parseFeeds(feedsFile(ranking))).toThrow('halfLifeHours')
  })

  it('rejects a weighted feed with no weights', () => {
    expect(() => parseFeeds(feedsFile({ type: 'weighted', weights: [] }))).toThrow(
      'weights: must be a non-empty array',
    )
  })

  it('rejects a signal listed twice', () => {
    const weights = [
      { signal: 'likes', weight: 0.5 },
      { signal: 'likes', weight: 0.5 },
    ]
    expect(() => parseFeeds(feedsFile({ type: 'weighted', weights }))).toThrow('repeated')
  })
})

/** A one-feed file with `overrides` applied to an otherwise valid feed. */
function feedWith(overrides: Record<string, unknown>) {
  return {
    feeds: [
      {
        id: 'latest',
        displayName: 'Latest',
        rankingCriteria: 'chronological',
        ranking: { type: 'chronological' },
        ...overrides,
      },
    ],
  }
}

describe('feeds file boundaries', () => {
  it.each([
    ['no file contents', null],
    ['no feeds key', {}],
    ['an empty feed list', { feeds: [] }],
    ['feeds that are not a list', { feeds: { latest: {} } }],
  ])('rejects %s', (_name, json) => {
    expect(() => parseFeeds(json)).toThrow('"feeds" must be a non-empty array')
  })

  it.each([
    ['a space', 'my feed'],
    ['uppercase letters', 'Latest'],
    ['a leading hyphen', '-latest'],
    ['an underscore', 'my_feed'],
    ['nothing', ''],
    ['65 characters', 'a'.repeat(65)],
    ['a number', 7],
  ])('rejects an ID with %s', (_name, id) => {
    expect(() => parseFeeds(feedWith({ id }))).toThrow('.id: must be lowercase letters')
  })

  it.each(['latest', 'for-you', '2026', 'a', 'a'.repeat(64)])('accepts the ID %s', (id) => {
    expect(parseFeeds(feedWith({ id }))[0]?.id).toBe(id)
  })

  it('accepts a 24-character name and rejects 25 or none', () => {
    const name = 'x'.repeat(24)
    expect(parseFeeds(feedWith({ displayName: name }))[0]?.displayName).toBe(name)
    expect(() => parseFeeds(feedWith({ displayName: `${name}x` }))).toThrow(
      'displayName: must be 1-24 characters',
    )
    expect(() => parseFeeds(feedWith({ displayName: '' }))).toThrow('displayName')
    expect(() => parseFeeds(feedWith({ displayName: undefined }))).toThrow('displayName')
  })

  it('accepts a 300-character description and rejects 301', () => {
    expect(parseFeeds(feedWith({ description: 'd'.repeat(300) }))[0]?.description).toHaveLength(300)
    expect(() => parseFeeds(feedWith({ description: 'd'.repeat(301) }))).toThrow('description')
  })

  it('requires a ranking criteria disclosure', () => {
    expect(() => parseFeeds(feedWith({ rankingCriteria: '' }))).toThrow('rankingCriteria')
    expect(() => parseFeeds(feedWith({ rankingCriteria: undefined }))).toThrow('rankingCriteria')
  })

  it.each([
    ['0', [0, 1]],
    ['above 1', [1.5, -0.5]],
    ['negative', [-0.25, 1.25]],
    ['not a number', ['0.5', 0.5]],
  ])('rejects a weight of %s, even when the weights sum to 1', (_name, [a, b]) => {
    const ranking = {
      type: 'weighted',
      weights: [
        { signal: 'likes', weight: a },
        { signal: 'views', weight: b },
      ],
    }
    expect(() => parseFeeds(feedWith({ ranking }))).toThrow('weight: must be a number in (0, 1]')
  })

  it('accepts positive weights totaling 1, within rounding', () => {
    const weights = [
      { signal: 'views', weight: 0.1 },
      { signal: 'likes', weight: 0.2 },
      { signal: 'completion', weight: 0.7 },
    ]
    expect(parseFeeds(feedWith({ ranking: { type: 'weighted', weights } }))[0]?.ranking).toEqual({
      type: 'weighted',
      weights,
    })
  })

  it.each(['views', 'likes', 'completion', 'likeRatio'])(
    'rejects an age half-life on %s',
    (signal) => {
      const ranking = { type: 'weighted', weights: [{ signal, weight: 1, halfLifeHours: 24 }] }
      expect(() => parseFeeds(feedWith({ ranking }))).toThrow('only applies to recency')
    },
  )

  it('reports every problem at once', () => {
    let message = ''
    try {
      parseFeeds({ feeds: [{ id: 'Bad ID', displayName: '', ranking: { type: 'magic' } }] })
    } catch (error) {
      message = (error as Error).message
    }
    expect(message).toContain('.id:')
    expect(message).toContain('.displayName:')
    expect(message).toContain('.rankingCriteria:')
    expect(message).toContain('.ranking.type:')
  })
})

describe('reading a feeds file', () => {
  const dir = mkdtempSync(join(tmpdir(), 'feedgen-feeds-'))
  afterAll(() => rmSync(dir, { recursive: true, force: true }))

  function file(name: string, contents: string): string {
    const path = join(dir, name)
    writeFileSync(path, contents)
    return path
  }

  it('returns the feed definitions in a valid file', () => {
    const path = file(
      'valid.json',
      JSON.stringify({
        feeds: [
          {
            id: 'newest',
            displayName: 'Newest',
            rankingCriteria: 'chronological',
            ranking: { type: 'chronological' },
          },
          {
            id: 'liked',
            displayName: 'Liked',
            description: 'Most liked first.',
            rankingCriteria: 'heuristic',
            ranking: { type: 'weighted', weights: [{ signal: 'likes', weight: 1 }] },
          },
        ],
      }),
    )
    expect(loadFeeds(path)).toEqual([
      {
        id: 'newest',
        displayName: 'Newest',
        rankingCriteria: 'chronological',
        ranking: { type: 'chronological' },
      },
      {
        id: 'liked',
        displayName: 'Liked',
        description: 'Most liked first.',
        rankingCriteria: 'heuristic',
        ranking: { type: 'weighted', weights: [{ signal: 'likes', weight: 1 }] },
      },
    ])
  })

  it('accepts a file URL', () => {
    const path = file('url.json', JSON.stringify(feedWith({})))
    expect(loadFeeds(new URL(`file://${path}`)).map((feed) => feed.id)).toEqual(['latest'])
  })

  it('fails on a missing file instead of using another', () => {
    const missing = join(dir, 'missing.json')
    expect(() => loadFeeds(missing)).toThrow(`cannot read feeds file ${missing}`)
  })

  it('fails on a file that is not JSON', () => {
    const path = file('broken.json', '{ "feeds": [ { "id": "latest", ')
    expect(() => loadFeeds(path)).toThrow(`cannot read feeds file ${path}`)
  })

  it('fails on JSON that is not a valid feeds file', () => {
    const path = file('empty.json', '{ "feeds": [] }')
    expect(() => loadFeeds(path)).toThrow('"feeds" must be a non-empty array')
  })
})

describe('GET describeFeedGenerator', () => {
  it('lists every configured feed with its weights in basis points', async () => {
    const res = await request(
      createApp({
        db,
        feeds: loadFeeds(),
        publisher: 'openreel.social',
        serviceDid: 'did:web:openreel.social',
        keys: { signingKey: () => Promise.reject(new Error('unused')) },
      }),
    ).get(`/xrpc/${ids.SocialOpenreelFeedDescribeFeedGenerator}`)

    expect(res.status).toBe(200)
    expect(() =>
      lexicons.assertValidXrpcOutput(ids.SocialOpenreelFeedDescribeFeedGenerator, res.body),
    ).not.toThrow()
    const body = res.body as SocialOpenreelFeedDescribeFeedGenerator.OutputSchema
    expect(body.feeds).toEqual([
      expect.objectContaining({
        uri: 'at://openreel.social/social.openreel.feed.generator/recent',
        did: 'did:web:openreel.social',
        displayName: 'Latest',
        rankingCriteria: 'chronological',
      }),
      expect.objectContaining({
        uri: 'at://openreel.social/social.openreel.feed.generator/following',
        did: 'did:web:openreel.social',
        displayName: 'Following',
        rankingCriteria: 'social',
        viewerRecords: ['app.bsky.graph.follow'],
      }),
      expect.objectContaining({
        uri: 'at://openreel.social/social.openreel.feed.generator/discover',
        did: 'did:web:openreel.social',
        displayName: 'Friends of friends',
        rankingCriteria: 'social',
        viewerRecords: ['app.bsky.graph.follow'],
      }),
      expect.objectContaining({
        uri: 'at://openreel.social/social.openreel.feed.generator/popular',
        displayName: 'Popular',
        rankingCriteria: 'heuristic',
        weights: [{ signal: 'likes', weightBps: 10_000 }],
      }),
      expect.objectContaining({
        uri: 'at://openreel.social/social.openreel.feed.generator/trending',
        displayName: 'Trending',
        rankingCriteria: 'heuristic',
        weights: [
          { signal: 'completion', weightBps: 4_000 },
          { signal: 'likeRatio', weightBps: 3_000 },
          { signal: 'recency', weightBps: 3_000, halfLifeHours: 24 },
        ],
      }),
      ...(
        [
          ['for-you', 'For you', 'hybrid'],
          ['interests', 'Your interests', 'personalized'],
          ['similar', 'Similar viewers', 'collaborative'],
        ] as const
      ).map(([id, displayName, rankingCriteria]): unknown =>
        expect.objectContaining({
          uri: `at://openreel.social/social.openreel.feed.generator/${id}`,
          did: 'did:web:openreel.social',
          displayName,
          rankingCriteria,
          viewerRecords: [
            'social.openreel.engagement.like',
            'social.openreel.engagement.watchEvent',
          ],
        }),
      ),
    ])
    expect(body.feeds[0]).not.toHaveProperty('weights')
    // Feeds that are the same for everyone read none of the viewer's records.
    for (const index of [0, 3, 4]) expect(body.feeds[index]).not.toHaveProperty('viewerRecords')
  })
})

describe('label policy', () => {
  it('ignores labels by default and keeps safe-only off', () => {
    expect(readLabelPolicy({})).toEqual({ safeOnly: false })
    expect(readLabelPolicy({ FEEDGEN_BASELINE_LABELER: 'did:web:mod.example.com' })).toEqual({
      baselineLabeler: 'did:web:mod.example.com',
      safeOnly: false,
    })
  })

  it('turns safe-only on only with a baseline labeler', () => {
    expect(
      readLabelPolicy({
        FEEDGEN_BASELINE_LABELER: 'did:web:mod.example.com',
        FEEDGEN_SAFE_ONLY: 'on',
      }),
    ).toEqual({ baselineLabeler: 'did:web:mod.example.com', safeOnly: true })
    expect(() => readLabelPolicy({ FEEDGEN_SAFE_ONLY: 'on' })).toThrow(/needs/)
    expect(() => readLabelPolicy({ FEEDGEN_SAFE_ONLY: 'yes' })).toThrow(/"on" or "off"/)
    expect(() => readLabelPolicy({ FEEDGEN_BASELINE_LABELER: 'mod.example.com' })).toThrow(
      /did:plc or did:web/,
    )
  })
})
