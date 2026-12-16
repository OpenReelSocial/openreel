import { mkdir, mkdtemp, rename, rm } from 'node:fs/promises'
import { join } from 'node:path'

/** Keys are (author DID, blob CID), so objects are immutable and can be cached forever. */
export interface MediaStore {
  /** As the debug system map labels it. */
  readonly name: 's3' | 'disk'
  workDir(): Promise<string>
  /** Replaces any old copy under the key. */
  publish(workDir: string, did: string, cid: string): Promise<void>
  discard(workDir: string): Promise<void>
  /** Removing a key that is not there is not an error. */
  remove(did: string, cid: string): Promise<void>
}

export function assertSafeKey(did: string, cid: string): void {
  if (!/^did:[a-z]+:[a-zA-Z0-9._:%-]+$/.test(did) || !/^[a-z0-9]+$/.test(cid)) {
    throw new Error(`refusing unsafe media key ${did}/${cid}`)
  }
}

/** The layout the media CDN and AppView URLs assume. */
export function keyPath(root: string, did: string, cid: string): string {
  assertSafeKey(did, cid)
  return join(root, did, cid)
}

export class FileMediaStore implements MediaStore {
  readonly name = 'disk'
  readonly #root: string

  constructor(root: string) {
    this.#root = root
  }

  async workDir(): Promise<string> {
    // Inside the root so publishing is a same-filesystem rename. The leading
    // dot keeps it out of what the CDN serves.
    const scratch = join(this.#root, '.work')
    await mkdir(scratch, { recursive: true })
    return mkdtemp(join(scratch, 'job-'))
  }

  async publish(workDir: string, did: string, cid: string): Promise<void> {
    const target = keyPath(this.#root, did, cid)
    await mkdir(join(target, '..'), { recursive: true })
    // Readers see either the old tree or the new one, never a partial one.
    const old = `${workDir}.old`
    await rename(target, old).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error
    })
    await rename(workDir, target)
    await rm(old, { recursive: true, force: true })
  }

  async discard(workDir: string): Promise<void> {
    await rm(workDir, { recursive: true, force: true })
  }

  async remove(did: string, cid: string): Promise<void> {
    await rm(keyPath(this.#root, did, cid), { recursive: true, force: true })
  }
}
