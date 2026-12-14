import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, relative } from 'node:path'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { FileMediaStore } from '../src/store.ts'

/** Writes `files` (path -> contents) into a fresh work dir from the store. */
async function stage(store: FileMediaStore, files: Record<string, string>): Promise<string> {
  const work = await store.workDir()
  for (const [file, contents] of Object.entries(files)) {
    await mkdir(join(work, file, '..'), { recursive: true })
    await writeFile(join(work, file), contents)
  }
  return work
}

/** Every file under `dir`, relative, with its contents. */
async function tree(dir: string): Promise<Record<string, string>> {
  const entries = await readdir(dir, { recursive: true, withFileTypes: true })
  const files: Record<string, string> = {}
  for (const entry of entries.filter((e) => e.isFile())) {
    const path = join(entry.parentPath, entry.name)
    files[relative(dir, path)] = await readFile(path, 'utf8')
  }
  return files
}

const DID = 'did:plc:abc123'
const CID = 'bafkreiexample'

const FIRST = {
  'playlist.m3u8': '#EXTM3U first',
  'poster.jpg': 'first poster',
  'avc_720/index.m3u8': '#EXTM3U 720 first',
  'avc_720/init_0.mp4': 'init 720',
  'avc_720/seg_000.m4s': 'seg 720 0',
  'avc_720/seg_001.m4s': 'seg 720 1',
  'avc_360/index.m3u8': '#EXTM3U 360 first',
  'avc_360/init_1.mp4': 'init 360',
  'avc_360/seg_000.m4s': 'seg 360 0',
}

/** A re-transcode with fewer renditions and segments than the first. */
const SECOND = {
  'playlist.m3u8': '#EXTM3U second',
  'poster.jpg': 'second poster',
  'avc_360/index.m3u8': '#EXTM3U 360 second',
  'avc_360/init_0.mp4': 'init 360 second',
  'avc_360/seg_000.m4s': 'seg 360 0 second',
}

describe('FileMediaStore.publish (row 11)', () => {
  let root: string
  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'openreel-store-'))
  })
  afterEach(async () => {
    await rm(root, { recursive: true, force: true })
  })

  it('publishes into an empty root under <did>/<cid>, leaving no scratch behind', async () => {
    const store = new FileMediaStore(root)
    const work = await stage(store, FIRST)

    await store.publish(work, DID, CID)

    expect(await tree(join(root, DID, CID))).toEqual(FIRST)
    expect((await readdir(root)).sort()).toEqual(['.work', DID])
    expect(await readdir(join(root, '.work'))).toEqual([])
  })

  it('replaces an earlier copy completely, with no temporary folder left behind', async () => {
    const store = new FileMediaStore(root)
    await store.publish(await stage(store, FIRST), DID, CID)
    expect(await tree(join(root, DID, CID))).toEqual(FIRST)

    await store.publish(await stage(store, SECOND), DID, CID)

    // Exactly the new tree: nothing stale from the first publish survives.
    expect(await tree(join(root, DID, CID))).toEqual(SECOND)
    expect(await readdir(join(root, DID))).toEqual([CID])
    expect(await readdir(join(root, '.work'))).toEqual([])
  })

  it('never shows a reader half of a tree while replacing', async () => {
    const store = new FileMediaStore(root)
    await store.publish(await stage(store, FIRST), DID, CID)
    const work = await stage(store, SECOND)

    // Scan the published key repeatedly while the swap happens.
    const seen: Record<string, string>[] = []
    let done = false
    const reader = (async () => {
      while (!done) {
        // A scan racing the renames may find no tree at all; that is not a partial one.
        const files = await tree(join(root, DID, CID)).catch(() => undefined)
        if (files !== undefined && Object.keys(files).length > 0) seen.push(files)
        await new Promise((resolve) => setImmediate(resolve))
      }
    })()
    await store.publish(work, DID, CID)
    done = true
    await reader

    for (const files of seen) expect([FIRST, SECOND]).toContainEqual(files)
    expect(await tree(join(root, DID, CID))).toEqual(SECOND)
  })

  it('leaves other keys untouched', async () => {
    const store = new FileMediaStore(root)
    await store.publish(await stage(store, FIRST), DID, 'bafkreiother')
    await store.publish(await stage(store, SECOND), DID, CID)

    expect(await tree(join(root, DID, 'bafkreiother'))).toEqual(FIRST)
  })

  it('discard removes a work dir', async () => {
    const store = new FileMediaStore(root)
    await store.discard(await stage(store, FIRST))
    expect(await readdir(join(root, '.work'))).toEqual([])
  })
})

describe('FileMediaStore key safety (row 93)', () => {
  let parent: string
  let root: string
  beforeEach(async () => {
    // The root sits inside a parent so a write escaping it would be visible.
    parent = await mkdtemp(join(tmpdir(), 'openreel-store-'))
    root = join(parent, 'media')
    await mkdir(root)
  })
  afterEach(async () => {
    await rm(parent, { recursive: true, force: true })
  })

  it.each([
    ['did:plc:../../escape', CID],
    ['did:plc:a/../../escape', CID],
    ['did:plc:a/b', CID],
    ['../did:plc:abc123', CID],
    ['did:PLC:abc123', CID],
    ['DID:plc:abc123', CID],
    ['not-a-did', CID],
    ['', CID],
    [DID, '..'],
    [DID, '../../escape'],
    [DID, 'bafy/../../escape'],
    [DID, 'BAFKREIEXAMPLE'],
    [DID, 'bafkreiExample'],
    [DID, ''],
  ])('refuses %j / %j before writing anything', async (did, cid) => {
    const store = new FileMediaStore(root)
    const work = await stage(store, FIRST)

    await expect(store.publish(work, did, cid)).rejects.toThrow(/unsafe media key/)
    await expect(store.remove(did, cid)).rejects.toThrow(/unsafe media key/)

    // Nothing published, nothing outside the root, the staged work untouched.
    expect(await readdir(parent)).toEqual(['media'])
    expect(await readdir(root)).toEqual(['.work'])
    expect(await tree(work)).toEqual(FIRST)
  })

  it.each([
    ['did:plc:abc123', 'bafkreiexample'],
    ['did:web:example.com', 'bafkreiexample'],
    [
      'did:plc:ewvi7nxzyoun6zhxrhs64oiz',
      'bafkreihdwdcefgh4dqkjv67uzcmw7ojee6xedzdetojuzjevtenxquvyku',
    ],
  ])('publishes valid key %s / %s under the root', async (did, cid) => {
    const store = new FileMediaStore(root)
    await store.publish(await stage(store, FIRST), did, cid)

    expect(await tree(join(root, did, cid))).toEqual(FIRST)
    expect(await readdir(parent)).toEqual(['media'])
  })
})
