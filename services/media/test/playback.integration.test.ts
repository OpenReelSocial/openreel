import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer, type RequestListener, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { extname, join, normalize, sep } from 'node:path'

import {
  DeleteObjectsCommand,
  ListObjectsV2Command,
  PutObjectCommand,
  type PutObjectCommandInput,
} from '@aws-sdk/client-s3'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { S3MediaStore } from '../src/s3-store.ts'
import { FileMediaStore } from '../src/store.ts'
import { transcode } from '../src/transcode.ts'
import { decodeAll, hasFfmpeg, makeClip } from './support/media.ts'

/**
 * Row 10: a published clip fetched the way a player does, through its public
 * media URL (`<base>/<percent-encoded did>/<cid>/playlist.m3u8`, as the
 * AppView's `mediaUrls` builds it), over real HTTP. Two origins stand in for
 * what serves the store in each environment:
 *
 * - disk: a static server following `cdn.conf` (dot paths hidden, the same
 *   content types), in front of `FileMediaStore`;
 * - S3: an in-memory bucket served with the headers each object was put with,
 *   decoding the path before lookup as S3 does, in front of `S3MediaStore`.
 *
 * What stays manual: real nginx/CloudFront behavior and playback on a device
 * (`make smoke` against a running stack, then the iOS app).
 */
const DID = 'did:plc:ewvi7nxzyoun6zhxrhs64oiz'
const CID = 'bafkreihdwdcefgh4dqkjv67uzcmw7ojee6xedzdetojuzjevtenxquvyku'
const UNPUBLISHED = 'bafkreiunpublished'

const TYPES: Record<string, string> = {
  '.m3u8': 'application/vnd.apple.mpegurl',
  '.m4s': 'video/iso.segment',
  '.mp4': 'video/mp4',
  '.jpg': 'image/jpeg',
}

async function listen(handler: RequestListener): Promise<{ server: Server; base: string }> {
  const server = createServer(handler)
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  return { server, base: `http://127.0.0.1:${(server.address() as AddressInfo).port}` }
}

/** The media-cdn container's rules (cdn.conf), over a directory. */
function diskOrigin(root: string): RequestListener {
  return (req, res) => {
    void (async () => {
      const path = decodeURIComponent(new URL(req.url ?? '/', 'http://x').pathname)
      const type = TYPES[extname(path)]
      if (path.split('/').some((part) => part.startsWith('.')) || type === undefined) {
        res.writeHead(404).end()
        return
      }
      const file = normalize(join(root, path))
      if (!file.startsWith(root + sep)) {
        res.writeHead(404).end()
        return
      }
      try {
        const body = await readFile(file)
        res.writeHead(200, { 'content-type': type, 'content-length': body.length }).end(body)
      } catch {
        res.writeHead(404).end()
      }
    })()
  }
}

/** An in-memory bucket, with an HTTP view of it like S3 behind CloudFront. */
class FakeBucket {
  readonly objects = new Map<string, PutObjectCommandInput>()
  failOn: RegExp | undefined

  send(command: PutObjectCommand | ListObjectsV2Command | DeleteObjectsCommand): Promise<unknown> {
    if (!(command instanceof PutObjectCommand)) return Promise.reject(new Error('unexpected'))
    const key = command.input.Key ?? ''
    if (this.failOn?.test(key) === true) return Promise.reject(new Error(`put ${key} failed`))
    this.objects.set(key, command.input)
    return Promise.resolve({})
  }

  readonly handler: RequestListener = (req, res) => {
    // S3 decodes the request path, so `did%3Aplc%3A...` finds `did:plc:...`.
    const key = decodeURIComponent(new URL(req.url ?? '/', 'http://x').pathname.slice(1))
    const object = this.objects.get(key)
    if (object === undefined) {
      res.writeHead(403).end() // what S3 answers for a missing key without ListBucket
      return
    }
    const body = Buffer.from(object.Body as Uint8Array)
    res.writeHead(200, {
      'content-type': object.ContentType ?? 'binary/octet-stream',
      'content-length': body.length,
      'cache-control': object.CacheControl ?? '',
    })
    res.end(body)
  }
}

interface Fetched {
  url: string
  status: number
  type: string
  cacheControl: string
  body: Buffer
}

async function get(url: string): Promise<Fetched> {
  const response = await fetch(url)
  return {
    url,
    status: response.status,
    type: response.headers.get('content-type') ?? '',
    cacheControl: response.headers.get('cache-control') ?? '',
    body: Buffer.from(await response.arrayBuffer()),
  }
}

/** URIs a playlist references: variants, segments, and EXT-X-MAP init segments. */
function references(playlist: string, base: string): string[] {
  const uris: string[] = []
  for (const raw of playlist.split('\n')) {
    const line = raw.trim()
    const map = /^#EXT-X-MAP:.*URI="([^"]+)"/.exec(line)
    if (map?.[1] !== undefined) uris.push(new URL(map[1], base).href)
    if (line !== '' && !line.startsWith('#')) uris.push(new URL(line, base).href)
  }
  return uris
}

/** Fetches the playlist and, recursively, everything it references, plus the poster. */
async function crawl(base: string): Promise<Fetched[]> {
  const playlistUrl = `${base}/${encodeURIComponent(DID)}/${CID}/playlist.m3u8`
  const fetched: Fetched[] = []
  const queue = [playlistUrl, `${base}/${encodeURIComponent(DID)}/${CID}/poster.jpg`]
  for (let url = queue.shift(); url !== undefined; url = queue.shift()) {
    const result = await get(url)
    fetched.push(result)
    if (result.status === 200 && url.endsWith('.m3u8')) {
      queue.push(...references(result.body.toString(), url))
    }
  }
  return fetched
}

function expectCompletePlayback(fetched: Fetched[]): void {
  for (const result of fetched) {
    expect({ url: result.url, status: result.status }).toEqual({ url: result.url, status: 200 })
    expect(result.type).toBe(TYPES[extname(new URL(result.url).pathname)])
    expect(result.body.length).toBeGreaterThan(0)
  }
  const kinds = fetched.map((r) => extname(new URL(r.url).pathname))
  // Multivariant + 2 variant playlists, 2 init segments, at least 2 segments each, a poster.
  expect(kinds.filter((k) => k === '.m3u8')).toHaveLength(3)
  expect(kinds.filter((k) => k === '.mp4')).toHaveLength(2)
  expect(kinds.filter((k) => k === '.m4s').length).toBeGreaterThanOrEqual(4)
  expect(kinds.filter((k) => k === '.jpg')).toHaveLength(1)
}

describe.skipIf(!hasFfmpeg)('published media through a CDN origin (row 10)', () => {
  let dir: string
  let renditions: Record<string, Buffer>

  /** Copies the transcoded tree into a store's fresh work dir. */
  async function stage(workDir: string): Promise<void> {
    for (const [file, body] of Object.entries(renditions)) {
      await mkdir(join(workDir, file, '..'), { recursive: true })
      await writeFile(join(workDir, file), body)
    }
  }

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), 'openreel-playback-'))
    const input = join(dir, 'clip.mp4')
    // Five seconds: two 4-second segments per variant.
    await makeClip(input, { width: 720, height: 1280, seconds: 5, audio: true })
    const out = join(dir, 'out')
    await transcode(input, out)
    renditions = {}
    for (const file of [
      'playlist.m3u8',
      'poster.jpg',
      'avc_720/index.m3u8',
      'avc_720/init_0.mp4',
      'avc_360/index.m3u8',
      'avc_360/init_1.mp4',
    ]) {
      renditions[file] = await readFile(join(out, file))
    }
    for (const variant of ['avc_720', 'avc_360']) {
      const playlist = renditions[`${variant}/index.m3u8`]?.toString() ?? ''
      for (const line of playlist.split('\n').filter((l) => l.endsWith('.m4s'))) {
        renditions[`${variant}/${line}`] = await readFile(join(out, variant, line))
      }
    }
  }, 120_000)

  afterAll(async () => {
    await rm(dir, { recursive: true, force: true })
  })

  describe('disk store behind the media-cdn rules', () => {
    let root: string
    let store: FileMediaStore
    let origin: { server: Server; base: string }

    beforeAll(async () => {
      root = join(dir, 'media')
      store = new FileMediaStore(root)
      origin = await listen(diskOrigin(root))
    })

    afterAll(async () => {
      await new Promise((resolve) => origin.server.close(resolve))
    })

    it('has no working playlist before publishing, even with renditions in scratch', async () => {
      const work = await store.workDir()
      await stage(work)
      const scratch = work.slice(root.length)

      expect((await get(`${origin.base}${scratch}/playlist.m3u8`)).status).toBe(404)
      expect(
        (await get(`${origin.base}/${encodeURIComponent(DID)}/${CID}/playlist.m3u8`)).status,
      ).toBe(404)
      await store.publish(work, DID, CID)
    })

    it('serves the playlist, every segment, and the thumbnail once published', async () => {
      expectCompletePlayback(await crawl(origin.base))
    })

    it('plays end to end from the public URL', async () => {
      const url = `${origin.base}/${encodeURIComponent(DID)}/${CID}/playlist.m3u8`
      await expect(decodeAll(url)).resolves.toBeUndefined()
    })

    it('has no playlist for a video that was never published', async () => {
      const url = `${origin.base}/${encodeURIComponent(DID)}/${UNPUBLISHED}/playlist.m3u8`
      expect((await get(url)).status).toBe(404)
    })
  })

  describe('S3 store behind a CloudFront-like origin', () => {
    let bucket: FakeBucket
    let store: S3MediaStore
    let origin: { server: Server; base: string }

    beforeAll(async () => {
      bucket = new FakeBucket()
      store = new S3MediaStore(bucket, 'media-bucket')
      origin = await listen(bucket.handler)
      const work = await store.workDir()
      await stage(work)
      await store.publish(work, DID, CID)
      await store.discard(work)
    })

    afterAll(async () => {
      await new Promise((resolve) => origin.server.close(resolve))
    })

    it('serves every object with its content type and an immutable cache header', async () => {
      const fetched = await crawl(origin.base)
      expectCompletePlayback(fetched)
      for (const result of fetched) {
        expect(result.cacheControl).toBe('public, max-age=31536000, immutable')
      }
    })

    it('plays end to end from the public URL', async () => {
      const url = `${origin.base}/${encodeURIComponent(DID)}/${CID}/playlist.m3u8`
      await expect(decodeAll(url)).resolves.toBeUndefined()
    })

    it('has no playlist for a video that was never published', async () => {
      const url = `${origin.base}/${encodeURIComponent(DID)}/${UNPUBLISHED}/playlist.m3u8`
      expect((await get(url)).status).not.toBe(200)
    })

    it('has no playlist for a video whose publish failed part way', async () => {
      bucket.failOn = new RegExp(`/${UNPUBLISHED}/avc_360/seg_001\\.m4s$`)
      const work = await store.workDir()
      await stage(work)
      await expect(store.publish(work, DID, UNPUBLISHED)).rejects.toThrow(/failed/)
      await store.discard(work)

      const base = `${origin.base}/${encodeURIComponent(DID)}/${UNPUBLISHED}`
      expect((await get(`${base}/playlist.m3u8`)).status).not.toBe(200)
      await expect(decodeAll(`${base}/playlist.m3u8`)).rejects.toThrow()
    })
  })
})
