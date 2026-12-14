import { describe, expect, it } from 'vitest'

import {
  decodeCursor,
  decodeOffset,
  encodeCursor,
  InvalidCursorError,
  MAX_OFFSET,
} from '../src/feeds.ts'

const POST = 'at://did:plc:alice000000000000000000000/social.openreel.video.post/3kabc'

describe('keyset cursor (chronological feeds)', () => {
  it('encodes a timestamp and post URI and reads them back unchanged', () => {
    const sortAt = new Date('2026-11-05T12:34:56.789Z')
    const cursor = encodeCursor(sortAt, POST)
    expect(cursor).toBe(`${sortAt.getTime()}::${POST}`)
    expect(decodeCursor(cursor)).toEqual({ sortAt, uri: POST })
  })

  it('keeps millisecond precision and the epoch itself', () => {
    for (const sortAt of [new Date(0), new Date(1), new Date('2030-01-01T00:00:00.001Z')]) {
      expect(decodeCursor(encodeCursor(sortAt, POST)).sortAt.getTime()).toBe(sortAt.getTime())
    }
  })

  it('keeps a URI that itself contains the separator', () => {
    const uri = 'at://did:plc:alice000000000000000000000/social.openreel.video.post/a::b'
    expect(decodeCursor(encodeCursor(new Date(5), uri))).toEqual({ sortAt: new Date(5), uri })
  })

  it.each([
    ['no separator', `1700000000000${POST}`],
    ['a single colon', `1700000000000:${POST}`],
    ['nothing before the separator', `::${POST}`],
    ['a non-numeric timestamp', `yesterday::${POST}`],
    ['a fractional timestamp', `1700000000000.5::${POST}`],
    ['an unsafe integer timestamp', `${2 ** 60}::${POST}`],
    ['a reference that is not at://', '1700000000000::https://example.com/post'],
    ['no reference', '1700000000000::'],
    ['an empty cursor', ''],
  ])('rejects %s', (_name, cursor) => {
    expect(() => decodeCursor(cursor)).toThrow(InvalidCursorError)
  })
})

describe('offset cursor (weighted, discovery, and personalized feeds)', () => {
  it('accepts 0 and the deepest offset', () => {
    expect(decodeOffset('0')).toBe(0)
    expect(decodeOffset('30')).toBe(30)
    expect(MAX_OFFSET).toBe(10_000)
    expect(decodeOffset('10000')).toBe(10_000)
  })

  it.each(['-1', 'abc', '10001', '99999', '100000', '', '1.5', ' 1', '1e3', '0x10'])(
    'rejects %j',
    (cursor) => {
      expect(() => decodeOffset(cursor)).toThrow(InvalidCursorError)
    },
  )
})
