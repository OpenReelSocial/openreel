import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { CID } from 'multiformats/cid'
import { identity } from 'multiformats/hashes/identity'
import { sha256, sha512 } from 'multiformats/hashes/sha2'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'

import { BlobError, BlobFetcher } from '../src/blob.ts'

/**
 * BlobFetcher against a local HTTP server standing in for a PDS. The server
 * is on loopback, so it is reachable only through an operator alias; without
 * one the SSRF guard must refuse it.
 */
const DID = 'did:plc:author0000000000000000000'
/** What a DID document names; aliased to the local server. */
const PUBLIC_PDS = 'https://pds.example.test'
const RAW = 0x55

const VIDEO = Buffer.from('pretend these are the bytes of an mp4 upload '.repeat(100))

async function cidOf(bytes: Uint8Array): Promise<string> {
  return CID.create(1, RAW, await sha256.digest(bytes)).toString()
}

interface Served {
  status: number
  body: Buffer
}

let server: Server
let origin: string
let served: Served
const requests: URL[] = []
let dir: string

beforeAll(async () => {
  server = createServer((req, res) => {
    requests.push(new URL(req.url ?? '/', origin))
    res.writeHead(served.status, { 'content-type': 'application/octet-stream' })
    res.end(served.body)
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
})

afterAll(async () => {
  await new Promise((resolve) => server.close(resolve))
})

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'openreel-blob-'))
  requests.length = 0
  served = { status: 200, body: VIDEO }
})

afterEach(async () => {
  await rm(dir, { recursive: true, force: true })
})

const fetcher = (maxBytes = 1_000_000): BlobFetcher =>
  new BlobFetcher({ aliases: new Map([[PUBLIC_PDS, origin]]), maxBytes, timeoutMs: 5_000 })

describe('BlobFetcher.download', () => {
  it('saves a blob whose bytes match its CID, fetched from the aliased PDS', async () => {
    const cid = await cidOf(VIDEO)
    const dest = join(dir, 'source')

    await fetcher().download(`${PUBLIC_PDS}/`, DID, cid, dest)

    expect(await readFile(dest)).toEqual(VIDEO)
    expect(requests).toHaveLength(1)
    expect(requests[0]?.pathname).toBe('/xrpc/com.atproto.sync.getBlob')
    expect(requests[0]?.searchParams.get('did')).toBe(DID)
    expect(requests[0]?.searchParams.get('cid')).toBe(cid)
  })

  it('rejects bytes that do not match the CID', async () => {
    const cid = await cidOf(VIDEO)
    served.body = Buffer.from(VIDEO).fill(0x41, 0, 10)

    await expect(fetcher().download(PUBLIC_PDS, DID, cid, join(dir, 'source'))).rejects.toThrow(
      /does not match its CID/,
    )
  })

  it.each([
    ['sha2-512', async () => CID.create(1, RAW, await sha512.digest(VIDEO)).toString()],
    ['identity', () => Promise.resolve(CID.create(1, RAW, identity.digest(VIDEO)).toString())],
  ])('rejects an unsupported hash (%s) without downloading', async (_name, makeCid) => {
    const cid = await makeCid()
    const download = fetcher().download(PUBLIC_PDS, DID, cid, join(dir, 'source'))

    await expect(download).rejects.toThrow(BlobError)
    await expect(fetcher().download(PUBLIC_PDS, DID, cid, join(dir, 'source'))).rejects.toThrow(
      /unsupported blob hash/,
    )
    expect(requests).toEqual([])
  })

  it('rejects a download over the size limit', async () => {
    const cid = await cidOf(VIDEO)

    await expect(
      fetcher(VIDEO.length - 1).download(PUBLIC_PDS, DID, cid, join(dir, 'source')),
    ).rejects.toThrow(/exceeds/)
  })

  it('accepts a download exactly at the size limit', async () => {
    const cid = await cidOf(VIDEO)
    await expect(
      fetcher(VIDEO.length).download(PUBLIC_PDS, DID, cid, join(dir, 'source')),
    ).resolves.toBeUndefined()
  })

  it.each([404, 500])('fails on HTTP %i', async (status) => {
    served = { status, body: Buffer.from('{"error":"BlobNotFound"}') }
    const cid = await cidOf(VIDEO)

    await expect(fetcher().download(PUBLIC_PDS, DID, cid, join(dir, 'source'))).rejects.toThrow(
      new RegExp(`HTTP ${status}`),
    )
  })

  it('blocks the loopback server when it is not a configured alias', async () => {
    const cid = await cidOf(VIDEO)
    const unaliased = new BlobFetcher({ aliases: new Map(), maxBytes: 1_000_000 })

    // Plain-HTTP PDS URLs are only reachable through an alias.
    await expect(unaliased.download(origin, DID, cid, join(dir, 'source'))).rejects.toThrow(
      /Forbidden protocol/,
    )
    expect(requests).toEqual([])
  })

  it.each([
    'https://127.0.0.1',
    'https://localhost',
    'https://[::1]',
    'https://10.0.0.1',
    'https://192.168.1.1',
    'https://169.254.169.254',
  ])('blocks private-network PDS %s before connecting', async (pds) => {
    const cid = await cidOf(VIDEO)
    const unaliased = new BlobFetcher({ aliases: new Map(), maxBytes: 1_000_000, timeoutMs: 5_000 })

    const error = await unaliased.download(pds, DID, cid, join(dir, 'source')).then(
      () => undefined,
      (e: unknown) => e as Error & { cause?: Error },
    )
    expect(error).toBeDefined()
    expect(`${error?.message} ${error?.cause?.message ?? ''}`).toMatch(
      /non-unicast|not a public domain|Blocked by url policy/,
    )
  })

  it('allows the same loopback server once it is a configured alias', async () => {
    const cid = await cidOf(VIDEO)
    const aliased = new BlobFetcher({ aliases: new Map([[origin, origin]]), maxBytes: 1_000_000 })

    await aliased.download(origin, DID, cid, join(dir, 'source'))
    expect(requests).toHaveLength(1)
  })
})
