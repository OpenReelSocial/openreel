import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterAll, describe, expect, it } from 'vitest'

/**
 * The process entrypoint with a bad FEEDGEN_FEEDS_FILE: it must refuse to
 * start rather than fall back to the shipped feeds. It fails before touching
 * the database, so DATABASE_URL only has to be set.
 */
describe('feedgen startup with a bad feeds file', () => {
  const dir = mkdtempSync(join(tmpdir(), 'feedgen-startup-'))
  afterAll(() => rmSync(dir, { recursive: true, force: true }))

  function start(feedsFile: string) {
    const result = spawnSync(process.execPath, ['--experimental-strip-types', 'src/index.ts'], {
      cwd: new URL('..', import.meta.url),
      env: {
        PATH: process.env['PATH'] ?? '',
        DATABASE_URL: 'postgres://nobody:nothing@127.0.0.1:1/none',
        FEEDGEN_FEEDS_FILE: feedsFile,
      },
      encoding: 'utf8',
      timeout: 20_000,
    })
    return { status: result.status, stdout: result.stdout, stderr: result.stderr }
  }

  it.each([
    ['is missing', () => join(dir, 'missing.json'), 'cannot read feeds file'],
    [
      'is not JSON',
      () => {
        const path = join(dir, 'broken.json')
        writeFileSync(path, '{ "feeds": [')
        return path
      },
      'cannot read feeds file',
    ],
    [
      'is invalid',
      () => {
        const path = join(dir, 'invalid.json')
        writeFileSync(path, JSON.stringify({ feeds: [{ id: 'Bad ID' }] }))
        return path
      },
      'invalid feeds file',
    ],
  ])(
    'exits with an error when the file %s',
    (_name, makeFile, message) => {
      const result = start(makeFile())
      expect(result.status).not.toBe(0)
      expect(result.stderr).toContain(message)
      expect(result.stdout).not.toContain('serving feeds')
    },
    30_000,
  )
})
