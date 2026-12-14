import request from 'supertest'
import { describe, expect, it } from 'vitest'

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
