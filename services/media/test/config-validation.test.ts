import { describe, expect, it } from 'vitest'

import { readConfig } from '../src/config.ts'

const DATABASE_URL = 'postgres://openreel:test@localhost:5432/openreel'

describe('media readConfig validation', () => {
  it('retries a failed job 3 times unless told otherwise', () => {
    expect(readConfig({ DATABASE_URL }).maxAttempts).toBe(3)
    expect(readConfig({ DATABASE_URL, MEDIA_MAX_ATTEMPTS: '' }).maxAttempts).toBe(3)
  })

  it('accepts a positive whole number of attempts', () => {
    expect(readConfig({ DATABASE_URL, MEDIA_MAX_ATTEMPTS: '5' }).maxAttempts).toBe(5)
  })

  it.each(['0', '-1', 'abc', '1.5'])('rejects MEDIA_MAX_ATTEMPTS=%s', (value) => {
    expect(() => readConfig({ DATABASE_URL, MEDIA_MAX_ATTEMPTS: value })).toThrow(
      /Invalid MEDIA_MAX_ATTEMPTS/,
    )
  })

  it.each(['MEDIA_POLL_INTERVAL_MS', 'MEDIA_MAX_BLOB_BYTES'])(
    'validates %s the same way',
    (name) => {
      expect(readConfig({ DATABASE_URL, [name]: '250' })).toMatchObject(
        name === 'MEDIA_POLL_INTERVAL_MS' ? { pollIntervalMs: 250 } : { maxBlobBytes: 250 },
      )
      for (const bad of ['0', '-1', 'abc', '1.5']) {
        expect(() => readConfig({ DATABASE_URL, [name]: bad })).toThrow(`Invalid ${name}`)
      }
    },
  )

  it('needs no bucket for the local filesystem store', () => {
    expect(readConfig({ DATABASE_URL, MEDIA_STORE: 'fs' }).store).toEqual({
      kind: 'fs',
      root: '/media',
    })
  })

  it('requires a bucket for S3 and rejects unknown stores through readConfig', () => {
    expect(() => readConfig({ DATABASE_URL, MEDIA_STORE: 's3' })).toThrow(/MEDIA_S3_BUCKET/)
    expect(() => readConfig({ DATABASE_URL, MEDIA_STORE: 'azure' })).toThrow(/Invalid MEDIA_STORE/)
  })

  it.each([undefined, '', '   '])('requires DATABASE_URL (%j)', (value) => {
    expect(() => readConfig({ DATABASE_URL: value })).toThrow('DATABASE_URL is not set')
  })
})
