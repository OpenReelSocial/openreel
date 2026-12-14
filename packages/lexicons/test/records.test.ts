// Contract tests: representative valid values pass, representative invalid
// values fail, through both the runtime collection and the generated helpers.
// Extend the invalid-case tables when a Lexicon gains constraints.

import { jsonToLex, lexToJson } from '@atproto/lexicon'
import { describe, expect, it } from 'vitest'

import {
  SocialOpenreelEngagementCompletionRate,
  SocialOpenreelEngagementLike,
  SocialOpenreelEngagementWatchEvent,
  SocialOpenreelFeedDefs,
  SocialOpenreelFeedGenerator,
  SocialOpenreelVideoComment,
  SocialOpenreelVideoPost,
  ids,
  lexicons,
} from '../src/index.ts'
import {
  blob,
  comment,
  completionRate,
  feedGenerator,
  generatorView,
  like,
  sampleCid,
  sampleCommentUri,
  sampleDid,
  samplePostUri,
  videoPost,
  watchEvent,
} from './fixtures.ts'

type Mutation = [name: string, mutate: (record: Record<string, unknown>) => void]

const badDatetime: Mutation = [
  'malformed createdAt',
  (r) => {
    r['createdAt'] = '2026-09-15 12:00'
  },
]

function expectRejected(nsid: string, record: Record<string, unknown>) {
  expect(() => lexicons.assertValidRecord(nsid, record)).toThrow()
}

describe(ids.SocialOpenreelVideoPost, () => {
  const nsid = ids.SocialOpenreelVideoPost

  it('accepts a fully populated post', () => {
    expect(() => lexicons.assertValidRecord(nsid, videoPost())).not.toThrow()
    expect(SocialOpenreelVideoPost.validateRecord(videoPost()).success).toBe(true)
    expect(SocialOpenreelVideoPost.isRecord(videoPost())).toBe(true)
  })

  it('accepts a post with only the required fields', () => {
    const minimal = {
      $type: nsid,
      video: blob('video/quicktime'),
      durationMs: 1,
      createdAt: '2026-09-15T12:00:00Z',
    }
    expect(() => lexicons.assertValidRecord(nsid, minimal)).not.toThrow()
  })

  it('declares blob constraints for the PDS to enforce at upload time', () => {
    // @atproto/lexicon only checks that a blob field holds a BlobRef; accept and
    // maxSize are enforced by the PDS when the blob is uploaded, so they are
    // asserted on the schema rather than through record validation.
    const record = lexicons.getDefOrThrow(nsid, ['record'])
    const props = record.record.properties
    expect(props['video']).toMatchObject({
      type: 'blob',
      accept: ['video/*'],
      maxSize: 100_000_000,
    })
    expect(props['thumbnail']).toMatchObject({
      type: 'blob',
      accept: ['image/*'],
      maxSize: 1_000_000,
    })
  })

  it('keeps the labels union open to future self-label types', () => {
    const record = videoPost()
    record.labels = { $type: 'social.openreel.future#labels' }
    expect(() => lexicons.assertValidRecord(nsid, record)).not.toThrow()
  })

  it('keeps visibility an open set of known values, absent meaning public', () => {
    // knownValues, not enum: a value added later must still validate here, so
    // readers (not the schema) decide what an unrecognized value means.
    const props = lexicons.getDefOrThrow(nsid, ['record']).record.properties
    expect(props['visibility']).toMatchObject({
      type: 'string',
      knownValues: ['public', 'unlisted'],
    })
    expect(props['visibility']).not.toHaveProperty('enum')
    expect(props['visibility']).not.toHaveProperty('default')
    for (const visibility of ['public', 'unlisted', 'followers-only']) {
      const record = { ...videoPost(), visibility }
      expect(() => lexicons.assertValidRecord(nsid, record)).not.toThrow()
    }
  })

  it('round-trips through the JSON wire form', () => {
    const wire = lexToJson(videoPost())
    expect(() => lexicons.assertValidRecord(nsid, jsonToLex(wire))).not.toThrow()
  })

  it.each<Mutation>([
    ['missing video', (r) => delete r['video']],
    ['missing durationMs', (r) => delete r['durationMs']],
    ['missing createdAt', (r) => delete r['createdAt']],
    badDatetime,
    ['durationMs as string', (r) => (r['durationMs'] = '1500')],
    ['durationMs of zero', (r) => (r['durationMs'] = 0)],
    ['caption over maxGraphemes', (r) => (r['caption'] = 'x'.repeat(301))],
    ['too many tags', (r) => (r['tags'] = Array.from({ length: 9 }, (_, i) => `t${i}`))],
    ['tag over maxGraphemes', (r) => (r['tags'] = ['x'.repeat(65)])],
    ['aspectRatio with zero height', (r) => (r['aspectRatio'] = { width: 9, height: 0 })],
    ['aspectRatio missing width', (r) => (r['aspectRatio'] = { height: 16 })],
    ['thumbnail that is not a blob ref', (r) => (r['thumbnail'] = { $link: sampleCid })],
    ['langs with an invalid language tag', (r) => (r['langs'] = ['not a language'])],
    ['too many langs', (r) => (r['langs'] = ['en', 'es', 'fr', 'de'])],
    ['labels without a $type', (r) => (r['labels'] = { values: [] })],
    ['visibility that is not a string', (r) => (r['visibility'] = true)],
    ['visibility over maxLength', (r) => (r['visibility'] = 'x'.repeat(65))],
    [
      'selfLabels with a val over maxLength',
      (r) =>
        (r['labels'] = {
          $type: 'com.atproto.label.defs#selfLabels',
          values: [{ val: 'x'.repeat(129) }],
        }),
    ],
  ])('rejects %s', (_name, mutate) => {
    const record: Record<string, unknown> = videoPost()
    mutate(record)
    expectRejected(nsid, record)
    expect(SocialOpenreelVideoPost.validateRecord(record).success).toBe(false)
  })
})

describe(ids.SocialOpenreelEngagementWatchEvent, () => {
  const nsid = ids.SocialOpenreelEngagementWatchEvent

  it('accepts a fully populated watch event', () => {
    expect(() => lexicons.assertValidRecord(nsid, watchEvent())).not.toThrow()
    expect(SocialOpenreelEngagementWatchEvent.validateRecord(watchEvent()).success).toBe(true)
  })

  it('accepts a watch longer than the video (rewatches) and an unknown context', () => {
    const record = watchEvent()
    record.watchDurationMs = record.videoDurationMs * 3
    // knownValues is an open set; new surfaces must not break old readers.
    record.context = 'notification'
    expect(() => lexicons.assertValidRecord(nsid, record)).not.toThrow()
  })

  it.each<Mutation>([
    ['missing subject', (r) => delete r['subject']],
    ['subject without cid', (r) => (r['subject'] = { uri: 'at://did:plc:abc/x.y.z/1' })],
    ['subject with a non-AT URI', (r) => (r['subject'] = { uri: 'https://x', cid: 'bafy' })],
    ['missing watchDurationMs', (r) => delete r['watchDurationMs']],
    ['negative watchDurationMs', (r) => (r['watchDurationMs'] = -1)],
    ['missing videoDurationMs', (r) => delete r['videoDurationMs']],
    ['videoDurationMs of zero', (r) => (r['videoDurationMs'] = 0)],
    ['soundEnabled as string', (r) => (r['soundEnabled'] = 'yes')],
    ['negative rewatchCount', (r) => (r['rewatchCount'] = -1)],
    ['context as number', (r) => (r['context'] = 1)],
    ['missing createdAt', (r) => delete r['createdAt']],
    badDatetime,
  ])('rejects %s', (_name, mutate) => {
    const record: Record<string, unknown> = watchEvent()
    mutate(record)
    expectRejected(nsid, record)
    expect(SocialOpenreelEngagementWatchEvent.validateRecord(record).success).toBe(false)
  })
})

describe(ids.SocialOpenreelEngagementLike, () => {
  const nsid = ids.SocialOpenreelEngagementLike

  it('accepts a like', () => {
    expect(() => lexicons.assertValidRecord(nsid, like())).not.toThrow()
    expect(SocialOpenreelEngagementLike.validateRecord(like()).success).toBe(true)
  })

  it.each<Mutation>([
    ['missing subject', (r) => delete r['subject']],
    ['subject without cid', (r) => (r['subject'] = { uri: 'at://did:plc:abc/x.y.z/1' })],
    ['subject with a non-AT URI', (r) => (r['subject'] = { uri: 'https://x', cid: 'bafy' })],
    ['missing createdAt', (r) => delete r['createdAt']],
    badDatetime,
  ])('rejects %s', (_name, mutate) => {
    const record: Record<string, unknown> = like()
    mutate(record)
    expectRejected(nsid, record)
    expect(SocialOpenreelEngagementLike.validateRecord(record).success).toBe(false)
  })
})

describe(ids.SocialOpenreelVideoComment, () => {
  const nsid = ids.SocialOpenreelVideoComment

  it('accepts a top-level comment and a reply', () => {
    const reply = { ...comment(), parent: { uri: sampleCommentUri, cid: sampleCid } }
    for (const record of [comment(), reply]) {
      expect(() => lexicons.assertValidRecord(nsid, record)).not.toThrow()
      expect(SocialOpenreelVideoComment.validateRecord(record).success).toBe(true)
    }
  })

  it.each<Mutation>([
    ['missing subject', (r) => delete r['subject']],
    ['subject without cid', (r) => (r['subject'] = { uri: samplePostUri })],
    ['parent without cid', (r) => (r['parent'] = { uri: sampleCommentUri })],
    ['missing text', (r) => delete r['text']],
    ['empty text', (r) => (r['text'] = '')],
    ['text over 300 graphemes', (r) => (r['text'] = 'a'.repeat(301))],
    ['missing createdAt', (r) => delete r['createdAt']],
    badDatetime,
  ])('rejects %s', (_name, mutate) => {
    const record: Record<string, unknown> = comment()
    mutate(record)
    expectRejected(nsid, record)
    expect(SocialOpenreelVideoComment.validateRecord(record).success).toBe(false)
  })
})

describe(ids.SocialOpenreelVideoGetComments, () => {
  const commentView = (extra: Record<string, unknown> = {}) => ({
    uri: sampleCommentUri,
    cid: sampleCid,
    author: { did: sampleDid, handle: 'alice.openreel.social' },
    record: lexToJson(comment()),
    indexedAt: '2026-09-15T12:07:01.000Z',
    ...extra,
  })
  const valid = (view: Record<string, unknown>) => {
    try {
      lexicons.assertValidXrpcOutput(ids.SocialOpenreelVideoGetComments, { comments: [view] })
      return true
    } catch {
      return false
    }
  }

  it('returns comment views with and without counts and labels', () => {
    expect(valid(commentView())).toBe(true)
    expect(valid(commentView({ replyCount: 3 }))).toBe(true)
    const label = {
      src: sampleDid,
      uri: sampleCommentUri,
      val: 'spam',
      cts: '2026-09-15T12:08:00.000Z',
    }
    expect(valid(commentView({ labels: [label] }))).toBe(true)
  })

  it('rejects a negative reply count and a view without an author', () => {
    expect(valid(commentView({ replyCount: -1 }))).toBe(false)
    expect(valid(commentView({ author: undefined }))).toBe(false)
  })

  it('requires the video URI', () => {
    expect(() =>
      lexicons.assertValidXrpcParams(ids.SocialOpenreelVideoGetComments, { limit: 10 }),
    ).toThrow()
    expect(() =>
      lexicons.assertValidXrpcParams(ids.SocialOpenreelVideoGetComments, { uri: samplePostUri }),
    ).not.toThrow()
  })
})

describe(ids.SocialOpenreelEngagementCompletionRate, () => {
  const nsid = ids.SocialOpenreelEngagementCompletionRate

  it('is an object definition, not a record type', () => {
    expect(lexicons.getDefOrThrow(nsid).type).toBe('object')
    expect(() => lexicons.assertValidRecord(nsid, completionRate())).toThrow()
  })

  it('accepts a fully populated aggregate, with or without $type', () => {
    expect(SocialOpenreelEngagementCompletionRate.validateMain(completionRate()).success).toBe(true)
    const untyped: Record<string, unknown> = { ...completionRate() }
    delete untyped['$type']
    expect(SocialOpenreelEngagementCompletionRate.validateMain(untyped).success).toBe(true)
  })

  it.each<Mutation>([
    ['missing subject', (r) => delete r['subject']],
    ['subject that is not an AT URI', (r) => (r['subject'] = 'https://openreel.social')],
    ['missing totalViews', (r) => delete r['totalViews']],
    ['negative totalViews', (r) => (r['totalViews'] = -1)],
    ['missing avgCompletionRateBps', (r) => delete r['avgCompletionRateBps']],
    ['avgCompletionRateBps above 10000', (r) => (r['avgCompletionRateBps'] = 10_001)],
    ['fractional avgCompletionRateBps', (r) => (r['avgCompletionRateBps'] = 81.5)],
    ['likeRatioBps above 10000', (r) => (r['likeRatioBps'] = 10_001)],
    ['missing computedAt', (r) => delete r['computedAt']],
    ['malformed computedAt', (r) => (r['computedAt'] = 'yesterday')],
  ])('rejects %s', (_name, mutate) => {
    const value: Record<string, unknown> = { ...completionRate() }
    mutate(value)
    expect(SocialOpenreelEngagementCompletionRate.validateMain(value).success).toBe(false)
  })
})

describe(ids.SocialOpenreelFeedGenerator, () => {
  const nsid = ids.SocialOpenreelFeedGenerator

  it('accepts a fully populated generator declaration', () => {
    expect(() => lexicons.assertValidRecord(nsid, feedGenerator())).not.toThrow()
    expect(SocialOpenreelFeedGenerator.validateRecord(feedGenerator()).success).toBe(true)
  })

  it('accepts every documented ranking family and unknown future ones', () => {
    for (const criteria of [
      'chronological',
      'heuristic',
      'social',
      'personalized',
      'collaborative',
      'hybrid',
      'something-new',
    ]) {
      const record = feedGenerator()
      record.rankingCriteria = criteria
      expect(() => lexicons.assertValidRecord(nsid, record)).not.toThrow()
    }
  })

  it.each<Mutation>([
    ['missing did', (r) => delete r['did']],
    ['did that is not a DID', (r) => (r['did'] = 'feeds.openreel.social')],
    ['missing displayName', (r) => delete r['displayName']],
    ['displayName over maxGraphemes', (r) => (r['displayName'] = 'x'.repeat(25))],
    ['description over maxGraphemes', (r) => (r['description'] = 'x'.repeat(301))],
    ['avatar that is not a blob ref', (r) => (r['avatar'] = 'https://example.com/a.png')],
    ['missing rankingCriteria', (r) => delete r['rankingCriteria']],
    ['rankingCriteria as array', (r) => (r['rankingCriteria'] = ['heuristic'])],
    ['missing createdAt', (r) => delete r['createdAt']],
    badDatetime,
  ])('rejects %s', (_name, mutate) => {
    const record: Record<string, unknown> = feedGenerator()
    mutate(record)
    expectRejected(nsid, record)
    expect(SocialOpenreelFeedGenerator.validateRecord(record).success).toBe(false)
  })
})

describe(ids.SocialOpenreelFeedDefs, () => {
  it('accepts a weighted generator view and a chronological one without weights', () => {
    expect(SocialOpenreelFeedDefs.validateGeneratorView(generatorView()).success).toBe(true)
    const chronological: Record<string, unknown> = { ...generatorView() }
    delete chronological['weights']
    chronological['rankingCriteria'] = 'chronological'
    expect(SocialOpenreelFeedDefs.validateGeneratorView(chronological).success).toBe(true)
  })

  it('accepts an unknown future signal', () => {
    const view = generatorView()
    view.weights = [{ signal: 'completion', weightBps: 10_000 }]
    expect(SocialOpenreelFeedDefs.validateGeneratorView(view).success).toBe(true)
  })

  it("accepts the serving generator's DID", () => {
    const view = { ...generatorView(), did: 'did:web:openreel.social' }
    expect(SocialOpenreelFeedDefs.validateGeneratorView(view).success).toBe(true)
  })

  it('accepts the collections of viewer records a personalized feed reads', () => {
    const view = {
      ...generatorView(),
      rankingCriteria: 'personalized',
      viewerRecords: ['social.openreel.engagement.like', 'social.openreel.engagement.watchEvent'],
    }
    expect(SocialOpenreelFeedDefs.validateGeneratorView(view).success).toBe(true)
  })

  it.each<Mutation>([
    ['missing uri', (r) => delete r['uri']],
    ['did that is not a DID', (r) => (r['did'] = 'openreel.social')],
    ['uri that is not an AT URI', (r) => (r['uri'] = 'https://openreel.social/feeds/trending')],
    ['missing displayName', (r) => delete r['displayName']],
    ['displayName over maxGraphemes', (r) => (r['displayName'] = 'x'.repeat(25))],
    ['missing rankingCriteria', (r) => delete r['rankingCriteria']],
    ['viewerRecords entry that is not an NSID', (r) => (r['viewerRecords'] = ['likes'])],
    ['viewerRecords that is not an array', (r) => (r['viewerRecords'] = 'app.bsky.graph.follow')],
    [
      'more than 16 viewerRecords',
      (r) => (r['viewerRecords'] = Array.from({ length: 17 }, (_, i) => `social.openreel.c${i}.x`)),
    ],
    ['weight without signal', (r) => (r['weights'] = [{ weightBps: 10_000 }])],
    ['weightBps above 10000', (r) => (r['weights'] = [{ signal: 'views', weightBps: 10_001 }])],
    ['fractional weightBps', (r) => (r['weights'] = [{ signal: 'views', weightBps: 0.5 }])],
    [
      'halfLifeHours of zero',
      (r) => (r['weights'] = [{ signal: 'recency', weightBps: 10_000, halfLifeHours: 0 }]),
    ],
  ])('rejects %s', (_name, mutate) => {
    const value: Record<string, unknown> = { ...generatorView() }
    mutate(value)
    expect(SocialOpenreelFeedDefs.validateGeneratorView(value).success).toBe(false)
  })
})

describe(ids.SocialOpenreelFeedGetAuthorFeed, () => {
  const params = (value: Record<string, unknown>) => {
    try {
      lexicons.assertValidXrpcParams(ids.SocialOpenreelFeedGetAuthorFeed, value)
      return true
    } catch {
      return false
    }
  }

  it('takes a DID or a handle as the actor', () => {
    expect(params({ actor: sampleDid })).toBe(true)
    expect(params({ actor: 'alice.openreel.social', limit: 10, cursor: 'x' })).toBe(true)
  })

  it('requires an actor that is a DID or handle, and a limit of 1-100', () => {
    expect(params({})).toBe(false)
    expect(params({ actor: 'not a handle' })).toBe(false)
    expect(params({ actor: sampleDid, limit: 0 })).toBe(false)
    expect(params({ actor: sampleDid, limit: 101 })).toBe(false)
  })

  it('returns post views', () => {
    const post = {
      uri: samplePostUri,
      cid: sampleCid,
      author: { did: sampleDid },
      record: lexToJson(videoPost()),
      playlist: 'https://media.openreel.social/did/cid/playlist.m3u8',
      indexedAt: '2026-09-15T12:00:01.000Z',
    }
    expect(() =>
      lexicons.assertValidXrpcOutput(ids.SocialOpenreelFeedGetAuthorFeed, { feed: [post] }),
    ).not.toThrow()
    expect(() => lexicons.assertValidXrpcOutput(ids.SocialOpenreelFeedGetAuthorFeed, {})).toThrow()
  })
})

describe(ids.SocialOpenreelFeedGetFeed, () => {
  const postView = (extra: Record<string, unknown> = {}) => ({
    uri: samplePostUri,
    cid: sampleCid,
    author: { did: sampleDid, handle: 'alice.openreel.social' },
    record: lexToJson(videoPost()),
    playlist: 'https://media.openreel.social/did/cid/playlist.m3u8',
    indexedAt: '2026-09-15T12:00:01.000Z',
    ...extra,
  })
  const valid = (post: Record<string, unknown>) => {
    try {
      lexicons.assertValidXrpcOutput(ids.SocialOpenreelFeedGetFeed, { feed: [post] })
      return true
    } catch {
      return false
    }
  }

  it('returns post views with and without a like count', () => {
    expect(valid(postView())).toBe(true)
    expect(valid(postView({ likeCount: 0 }))).toBe(true)
    expect(valid(postView({ likeCount: 42 }))).toBe(true)
  })

  it('rejects a negative or fractional like count', () => {
    expect(valid(postView({ likeCount: -1 }))).toBe(false)
    expect(valid(postView({ likeCount: 1.5 }))).toBe(false)
  })

  it('accepts a comment count and moderation labels', () => {
    expect(valid(postView({ commentCount: 12 }))).toBe(true)
    expect(valid(postView({ commentCount: -1 }))).toBe(false)
    const label = {
      src: sampleDid,
      uri: samplePostUri,
      val: 'nsfw',
      cts: '2026-09-15T12:08:00.000Z',
    }
    expect(valid(postView({ labels: [label] }))).toBe(true)
  })

  it("accepts the author's moderation state as an open set of known values", () => {
    const state = lexicons.getDefOrThrow('social.openreel.video.defs#moderationState')
    expect(state).toMatchObject({
      type: 'string',
      knownValues: ['pending', 'approved', 'review', 'labeled', 'blocked', 'failed'],
    })
    expect(state).not.toHaveProperty('enum')
    for (const moderationState of ['pending', 'review', 'blocked', 'some-future-state']) {
      expect(valid(postView({ moderationState }))).toBe(true)
    }
    expect(valid(postView({ moderationState: 3 }))).toBe(false)
  })

  it('carries a Bluesky video post as the record, played from its CDN (ADR-0015)', () => {
    const did = 'did:plc:z72i7hdynmk6r22z27h6tvur'
    const blob = 'bafkreifkpjoytt5meqkkfyn2e2k2pi3egq5nxnqljhybz6adkzkh37uuaq'
    const bluesky = postView({
      uri: `at://${did}/app.bsky.feed.post/3lbzbqdquqk2c`,
      author: { did, handle: 'bsky.app' },
      record: {
        $type: 'app.bsky.feed.post',
        text: 'Sharing posts as images',
        createdAt: '2026-12-01T00:00:00.000Z',
        embed: {
          $type: 'app.bsky.embed.video',
          video: { $type: 'blob', ref: { $link: blob }, mimeType: 'video/mp4', size: 1000 },
          aspectRatio: { width: 1080, height: 1620 },
        },
      },
      playlist: `https://video.bsky.app/watch/${encodeURIComponent(did)}/${blob}/playlist.m3u8`,
      thumbnail: `https://video.bsky.app/watch/${encodeURIComponent(did)}/${blob}/thumbnail.jpg`,
      aspectRatio: { width: 1080, height: 1620 },
    })
    expect(valid(bluesky)).toBe(true)
    // The record is `unknown`: still an object, whatever its $type.
    expect(valid({ ...bluesky, record: 'app.bsky.feed.post' })).toBe(false)
  })
})

describe(ids.SocialOpenreelFeedGetSuggestedFeeds, () => {
  it('returns generator views', () => {
    const output = { feeds: [generatorView()] }
    expect(() =>
      lexicons.assertValidXrpcOutput(ids.SocialOpenreelFeedGetSuggestedFeeds, output),
    ).not.toThrow()
    expect(() =>
      lexicons.assertValidXrpcOutput(ids.SocialOpenreelFeedDescribeFeedGenerator, output),
    ).not.toThrow()
    expect(() =>
      lexicons.assertValidXrpcOutput(ids.SocialOpenreelFeedGetSuggestedFeeds, {}),
    ).toThrow()
  })
})

describe(ids.SocialOpenreelActorGetProfile, () => {
  const output = (value: Record<string, unknown>) => {
    try {
      lexicons.assertValidXrpcOutput(ids.SocialOpenreelActorGetProfile, value)
      return true
    } catch {
      return false
    }
  }

  it('takes a DID or a handle as the actor', () => {
    const params = (value: Record<string, unknown>) => () =>
      lexicons.assertValidXrpcParams(ids.SocialOpenreelActorGetProfile, value)
    expect(params({ actor: sampleDid })).not.toThrow()
    expect(params({ actor: 'alice.openreel.social' })).not.toThrow()
    expect(params({})).toThrow()
    expect(params({ actor: 'not a handle' })).toThrow()
  })

  it('returns a profile with follow counts', () => {
    expect(output({ did: sampleDid })).toBe(true)
    expect(
      output({
        did: sampleDid,
        handle: 'alice.openreel.social',
        followersCount: 3,
        followsCount: 0,
      }),
    ).toBe(true)
  })

  it('rejects a missing DID and negative or fractional counts', () => {
    expect(output({ followersCount: 1 })).toBe(false)
    expect(output({ did: sampleDid, followersCount: -1 })).toBe(false)
    expect(output({ did: sampleDid, followsCount: 1.5 })).toBe(false)
  })
})

describe(ids.SocialOpenreelVideoGetModerationStates, () => {
  const params = (value: Record<string, unknown>) => {
    try {
      lexicons.assertValidXrpcParams(ids.SocialOpenreelVideoGetModerationStates, value)
      return true
    } catch {
      return false
    }
  }
  const output = (value: Record<string, unknown>) => {
    try {
      lexicons.assertValidXrpcOutput(ids.SocialOpenreelVideoGetModerationStates, value)
      return true
    } catch {
      return false
    }
  }

  it('takes 1-25 post URIs', () => {
    expect(params({ uris: [samplePostUri] })).toBe(true)
    expect(params({ uris: Array<string>(25).fill(samplePostUri) })).toBe(true)
    expect(params({})).toBe(false)
    expect(params({ uris: [] })).toBe(false)
    expect(params({ uris: Array<string>(26).fill(samplePostUri) })).toBe(false)
    expect(params({ uris: ['not a uri'] })).toBe(false)
  })

  it('returns a state per post, unknown states included', () => {
    expect(output({ states: [] })).toBe(true)
    expect(
      output({
        states: [
          { uri: samplePostUri, state: 'review' },
          { uri: samplePostUri, state: 'some-future-state' },
        ],
      }),
    ).toBe(true)
    expect(output({})).toBe(false)
    expect(output({ states: [{ uri: samplePostUri }] })).toBe(false)
    expect(output({ states: [{ state: 'pending' }] })).toBe(false)
  })
})

describe(ids.SocialOpenreelGraphGetRelationships, () => {
  const params = (value: Record<string, unknown>) => {
    try {
      lexicons.assertValidXrpcParams(ids.SocialOpenreelGraphGetRelationships, value)
      return true
    } catch {
      return false
    }
  }
  const output = (value: Record<string, unknown>) => {
    try {
      lexicons.assertValidXrpcOutput(ids.SocialOpenreelGraphGetRelationships, value)
      return true
    } catch {
      return false
    }
  }
  const followUri = `at://${sampleDid}/app.bsky.graph.follow/3kfollow`
  const relationship = 'social.openreel.graph.defs#relationship'

  it('takes an actor and up to 30 others', () => {
    expect(params({ actor: sampleDid })).toBe(true)
    expect(params({ actor: sampleDid, others: [sampleDid, 'bob.openreel.social'] })).toBe(true)
    expect(params({ others: [sampleDid] })).toBe(false)
    expect(params({ actor: sampleDid, others: Array<string>(31).fill(sampleDid) })).toBe(false)
    expect(params({ actor: sampleDid, others: ['not a handle'] })).toBe(false)
  })

  it('returns relationships and not-found actors', () => {
    expect(output({ relationships: [] })).toBe(true)
    expect(
      output({
        actor: sampleDid,
        relationships: [
          { $type: relationship, did: sampleDid, following: followUri, followedBy: followUri },
          { $type: relationship, did: sampleDid },
          {
            $type: 'social.openreel.graph.defs#notFoundActor',
            actor: 'nobody.openreel.social',
            notFound: true,
          },
        ],
      }),
    ).toBe(true)
  })

  it('rejects a relationship without a DID or with a non-URI follow', () => {
    expect(output({})).toBe(false)
    expect(output({ relationships: [{ $type: relationship }] })).toBe(false)
    expect(
      output({ relationships: [{ $type: relationship, did: sampleDid, following: 'nope' }] }),
    ).toBe(false)
  })
})
