import { describe, expect, it } from 'vitest'

import { backfillPosts, backfillProfile, readBlueskyProfile } from '../src/bluesky/backfill.ts'
import { subjectDid } from '../src/bluesky/source.ts'
import { BLUESKY_MODERATION_DID, readConfig } from '../src/config.ts'
import { blueskyMediaUrls } from '../src/hydrate.ts'
import { readBlueskyVideoPost } from '../src/indexer/bluesky-post.ts'
import type { JetstreamEvent } from '../src/indexer/events.ts'
import type { Indexer } from '../src/indexer/indexer.ts'
import { optionsUpdate, subscribeUrl } from '../src/indexer/subscription.ts'
import type { PublicJsonFetch } from '../src/public-http.ts'

const DID = 'did:plc:z72i7hdynmk6r22z27h6tvur'
const BLOB = 'bafkreifkpjoytt5meqkkfyn2e2k2pi3egq5nxnqljhybz6adkzkh37uuaq'

function videoEmbed(extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    $type: 'app.bsky.embed.video',
    video: { $type: 'blob', ref: { $link: BLOB }, mimeType: 'video/mp4', size: 510791 },
    aspectRatio: { width: 800, height: 1422 },
    ...extra,
  }
}

function post(extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    $type: 'app.bsky.feed.post',
    text: 'They are doing this to me tomorrow',
    createdAt: '2026-12-14T05:00:13.100Z',
    langs: ['en'],
    embed: videoEmbed(),
    ...extra,
  }
}

describe('reading Bluesky posts (ADR-0015)', () => {
  it('reads a post with a video embed', () => {
    expect(readBlueskyVideoPost(post())).toEqual({
      caption: 'They are doing this to me tomorrow',
      videoCid: BLOB,
      aspectWidth: 800,
      aspectHeight: 1422,
      createdAt: new Date('2026-12-14T05:00:13.100Z'),
    })
  })

  it('reads the video of a quote post (recordWithMedia)', () => {
    const quote = post({
      text: '',
      embed: {
        $type: 'app.bsky.embed.recordWithMedia',
        record: { $type: 'app.bsky.embed.record', record: { uri: 'at://x/y/z', cid: 'c' } },
        media: videoEmbed({ aspectRatio: undefined }),
      },
    })
    expect(readBlueskyVideoPost(quote)).toMatchObject({
      caption: null,
      videoCid: BLOB,
      aspectWidth: null,
      aspectHeight: null,
    })
  })

  it('ignores posts without a video, replies, GIFs, and malformed records', () => {
    const images = { $type: 'app.bsky.embed.images', images: [] }
    expect(readBlueskyVideoPost(post({ embed: undefined }))).toBeUndefined()
    expect(readBlueskyVideoPost(post({ embed: images }))).toBeUndefined()
    expect(
      readBlueskyVideoPost(
        post({ embed: { $type: 'app.bsky.embed.recordWithMedia', media: images } }),
      ),
    ).toBeUndefined()
    expect(readBlueskyVideoPost(post({ reply: { root: {}, parent: {} } }))).toBeUndefined()
    expect(
      readBlueskyVideoPost(post({ embed: videoEmbed({ presentation: 'gif' }) })),
    ).toBeUndefined()
    expect(
      readBlueskyVideoPost(
        post({
          embed: videoEmbed({
            video: { $type: 'blob', ref: { $link: '../x' }, mimeType: 'video/mp4' },
          }),
        }),
      ),
    ).toBeUndefined()
    expect(
      readBlueskyVideoPost(
        post({
          embed: videoEmbed({
            video: { $type: 'blob', ref: { $link: BLOB }, mimeType: 'image/png' },
          }),
        }),
      ),
    ).toBeUndefined()
    expect(readBlueskyVideoPost(post({ createdAt: 'yesterday' }))).toBeUndefined()
    expect(readBlueskyVideoPost(post({ text: 42 }))).toBeUndefined()
    expect(readBlueskyVideoPost(post({ $type: 'social.openreel.video.post' }))).toBeUndefined()
  })
})

describe('Bluesky configuration', () => {
  const base = { DATABASE_URL: 'postgres://localhost/openreel' }

  it('is off by default', () => {
    expect(readConfig(base).bluesky).toBeUndefined()
    expect(readConfig({ ...base, BLUESKY_VIDEOS: 'off' }).bluesky).toBeUndefined()
  })

  it('defaults to the public Jetstream, PLC directory, CDN, and Bluesky moderation', () => {
    expect(readConfig({ ...base, BLUESKY_VIDEOS: 'on' }).bluesky).toEqual({
      jetstreamUrl: 'wss://jetstream2.us-east.bsky.network/subscribe',
      plcUrl: 'https://plc.directory',
      allowList: [],
      maxAuthors: 2000,
      labeler: BLUESKY_MODERATION_DID,
      playlistUrl: 'https://video.bsky.app/watch/{did}/{cid}/playlist.m3u8',
      thumbnailUrl: 'https://video.bsky.app/watch/{did}/{cid}/thumbnail.jpg',
      avatarUrl: 'https://cdn.bsky.app/img/avatar/plain/{did}/{cid}@jpeg',
    })
  })

  it('reads the allow-list, cap, and labeler, and refuses bad values', () => {
    const on = { ...base, BLUESKY_VIDEOS: 'on' }
    expect(
      readConfig({
        ...on,
        BLUESKY_AUTHORS: ` ${DID}, ${DID} `,
        BLUESKY_MAX_AUTHORS: '10',
        BLUESKY_LABELER: 'off',
      }).bluesky,
    ).toMatchObject({ allowList: [DID], maxAuthors: 10, labeler: undefined })
    expect(() => readConfig({ ...base, BLUESKY_VIDEOS: 'yes' })).toThrow(/"on" or "off"/)
    expect(() => readConfig({ ...on, BLUESKY_AUTHORS: 'bsky.app' })).toThrow(/did:plc/)
    expect(() => readConfig({ ...on, BLUESKY_MAX_AUTHORS: '20000' })).toThrow(/1-10000/)
    expect(() => readConfig({ ...on, BLUESKY_PLAYLIST_URL: 'http://cdn/{cid}' })).toThrow(/https/)
    expect(() => readConfig({ ...on, BLUESKY_JETSTREAM_URL: 'https://x' })).toThrow(/wss/)
    // One labeler, one cursor: it is subscribed filtered, not through LABELERS.
    expect(() => readConfig({ ...on, LABELERS: BLUESKY_MODERATION_DID })).toThrow(/LABELERS/)
  })

  it('fills the CDN templates with the encoded DID and the blob CID', () => {
    const urls = blueskyMediaUrls(
      {
        playlistUrl: 'https://video.bsky.app/watch/{did}/{cid}/playlist.m3u8',
        thumbnailUrl: 'https://video.bsky.app/watch/{did}/{cid}/thumbnail.jpg',
        avatarUrl: 'https://cdn.bsky.app/img/avatar/plain/{did}/{cid}@jpeg',
      },
      DID,
      BLOB,
    )
    expect(urls).toEqual({
      playlist: `https://video.bsky.app/watch/did%3Aplc%3Az72i7hdynmk6r22z27h6tvur/${BLOB}/playlist.m3u8`,
      thumbnail: `https://video.bsky.app/watch/did%3Aplc%3Az72i7hdynmk6r22z27h6tvur/${BLOB}/thumbnail.jpg`,
    })
  })
})

describe('Bluesky Jetstream subscription', () => {
  it('starts live and waits for a DID filter', () => {
    const url = new URL(
      subscribeUrl('wss://jetstream.test/subscribe', ['app.bsky.feed.post'], undefined, {
        startLive: true,
        requireHello: true,
      }),
    )
    expect(url.searchParams.get('cursor')).toBeNull()
    expect(url.searchParams.get('requireHello')).toBe('true')
    const resumed = new URL(
      subscribeUrl('wss://jetstream.test/subscribe', ['app.bsky.feed.post'], 42, {
        startLive: true,
      }),
    )
    expect(resumed.searchParams.get('cursor')).toBe('42')
  })

  it('sets the DID filter with an options_update', () => {
    expect(JSON.parse(optionsUpdate(['app.bsky.feed.post'], [DID]))).toEqual({
      type: 'options_update',
      payload: {
        wantedCollections: ['app.bsky.feed.post'],
        wantedDids: [DID],
        maxMessageSizeBytes: 0,
      },
    })
  })

  it('finds the account a label subject belongs to', () => {
    expect(subjectDid(DID)).toBe(DID)
    expect(subjectDid(`at://${DID}/app.bsky.feed.post/3k`)).toBe(DID)
    expect(subjectDid(`at://${DID}`)).toBe(DID)
  })
})

describe('backfilling a Bluesky author', () => {
  it('indexes only the video posts listed on the PDS the DID document names', async () => {
    const requested: string[] = []
    const fetchJson: PublicJsonFetch = (url) => {
      requested.push(url.toString())
      return Promise.resolve({
        status: 200,
        body: {
          records: [
            { uri: `at://${DID}/app.bsky.feed.post/3kvideo`, cid: 'bafyreivideo', value: post() },
            {
              uri: `at://${DID}/app.bsky.feed.post/3ktext`,
              cid: 'bafyreitext',
              value: post({ embed: undefined }),
            },
            // Another account's record cannot be smuggled in.
            {
              uri: 'at://did:plc:someoneelse0000000000000/app.bsky.feed.post/3k',
              cid: 'bafyreiother',
              value: post(),
            },
          ],
        },
      })
    }
    const handled: JetstreamEvent[] = []
    const indexer = { handle: (event: JetstreamEvent) => Promise.resolve(void handled.push(event)) }
    const indexed = await backfillPosts(DID, {
      identity: { resolve: (did) => Promise.resolve({ did, pds: 'https://pds.bsky.test' }) },
      fetchJson,
      indexer: indexer as unknown as Indexer,
    })
    expect(indexed).toEqual([`at://${DID}/app.bsky.feed.post/3kvideo`])
    expect(requested).toEqual([
      `https://pds.bsky.test/xrpc/com.atproto.repo.listRecords?repo=${encodeURIComponent(DID)}&collection=app.bsky.feed.post&limit=100`,
    ])
    expect(handled).toMatchObject([
      {
        kind: 'commit',
        did: DID,
        commit: {
          operation: 'create',
          collection: 'app.bsky.feed.post',
          rkey: '3kvideo',
          cid: 'bafyreivideo',
        },
      },
    ])
  })

  it('fails (to be retried) when the author has no PDS or the PDS refuses', async () => {
    const indexer = { handle: () => Promise.resolve() } as unknown as Indexer
    await expect(
      backfillPosts(DID, {
        identity: { resolve: (did) => Promise.resolve({ did }) },
        fetchJson: () => Promise.reject(new Error('unused')),
        indexer,
      }),
    ).rejects.toThrow(/no PDS/)
    await expect(
      backfillPosts(DID, {
        identity: { resolve: (did) => Promise.resolve({ did, pds: 'https://pds.bsky.test' }) },
        fetchJson: () => Promise.resolve({ status: 500, body: undefined }),
        indexer,
      }),
    ).rejects.toThrow(/HTTP 500/)
  })
})

describe('reading a Bluesky profile', () => {
  const AVATAR = 'bafkreia6u5whoe7hjodgs2umy6jcg2zlebfxejpptfpfuhlzxjsznnmyrq'
  const avatar = (mimeType = 'image/jpeg', link: unknown = AVATAR) => ({
    $type: 'blob',
    ref: { $link: link },
    mimeType,
    size: 1,
  })

  it('reads the display name and avatar blob', () => {
    expect(readBlueskyProfile({ displayName: ' Bluesky ', avatar: avatar() })).toEqual({
      displayName: 'Bluesky',
      avatarCid: AVATAR,
    })
  })

  it('leaves out blank or overlong names and odd avatars', () => {
    const none = { displayName: undefined, avatarCid: undefined }
    expect(readBlueskyProfile(undefined)).toEqual(none)
    expect(readBlueskyProfile({ displayName: '   ', avatar: avatar('image/gif') })).toEqual(none)
    expect(
      readBlueskyProfile({ displayName: 'x'.repeat(65), avatar: avatar(undefined, 42) }),
    ).toEqual(none)
    expect(readBlueskyProfile({ displayName: 7, avatar: { ref: { $link: AVATAR } } })).toEqual(none)
    // 64 graphemes is fine even when each is several code points.
    expect(readBlueskyProfile({ displayName: '👍🏽'.repeat(64) }).displayName).toBe('👍🏽'.repeat(64))
  })

  it('reads the self record from the PDS, and an author without one has none', async () => {
    const requested: string[] = []
    const identity = {
      resolve: (did: string) => Promise.resolve({ did, pds: 'https://pds.bsky.test' }),
    }
    const profile = await backfillProfile(DID, {
      identity,
      fetchJson: (url) => {
        requested.push(url.toString())
        return Promise.resolve({ status: 200, body: { value: { displayName: 'Bluesky' } } })
      },
    })
    expect(profile).toEqual({ displayName: 'Bluesky', avatarCid: undefined })
    expect(requested).toEqual([
      `https://pds.bsky.test/xrpc/com.atproto.repo.getRecord?repo=${encodeURIComponent(DID)}&collection=app.bsky.actor.profile&rkey=self`,
    ])
    await expect(
      backfillProfile(DID, {
        identity,
        fetchJson: () => Promise.resolve({ status: 400, body: { error: 'RecordNotFound' } }),
      }),
    ).resolves.toEqual({ displayName: undefined, avatarCid: undefined })
    await expect(
      backfillProfile(DID, {
        identity,
        fetchJson: () => Promise.resolve({ status: 502, body: undefined }),
      }),
    ).rejects.toThrow(/HTTP 502/)
  })
})
