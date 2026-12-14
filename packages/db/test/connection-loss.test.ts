import { sql } from 'kysely'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { closeDb, createDb } from '../src/database.ts'

/**
 * Runs when TEST_DATABASE_URL is set (see integration.test.ts). Only reads and
 * ends its own connections, so it is safe beside the other suites.
 */
const url = process.env['TEST_DATABASE_URL'] ?? ''

afterEach(() => vi.restoreAllMocks())

describe.skipIf(url === '')('createDb when an idle connection drops', () => {
  it('keeps the process alive, logs no credentials, and reconnects', async () => {
    const password = decodeURIComponent(new URL(url).password)
    const errors: string[] = []
    vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => {
      errors.push(args.map(String).join(' '))
    })
    const db = createDb(url)
    const killer = createDb(url)
    try {
      // Leaves one idle connection in the pool.
      const { rows } = await sql<{ pid: number }>`select pg_backend_pid() as pid`.execute(db)
      const pid = rows[0]?.pid
      expect(pid).toBeTypeOf('number')

      // What a database restart does to it. Unhandled, this fails the run as
      // an uncaught exception.
      await sql`select pg_terminate_backend(${pid})`.execute(killer)
      await vi.waitFor(() => expect(errors.join('\n')).toMatch(/idle database connection lost/))

      expect(errors.join('\n')).not.toContain(url)
      if (password !== '') expect(errors.join('\n')).not.toContain(password)
      const again = await sql<{ one: number }>`select 1 as one`.execute(db)
      expect(again.rows).toEqual([{ one: 1 }])
    } finally {
      await closeDb(killer)
      await closeDb(db)
    }
  })
})
