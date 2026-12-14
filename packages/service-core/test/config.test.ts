import { describe, expect, it } from 'vitest'

import { readPort } from '../src/config.ts'

describe('readPort', () => {
  it('falls back when unset or empty', () => {
    expect(readPort(undefined, 3001)).toBe(3001)
    expect(readPort('', 3001)).toBe(3001)
  })

  it('parses a valid port', () => {
    expect(readPort('8080', 3001)).toBe(8080)
  })

  it.each(['1', '3000', '65535'])('accepts %s', (value) => {
    expect(readPort(value, 3001)).toBe(Number(value))
  })

  it.each(['0', '-1', '70000', '65536', 'abc', '3.5', ' '])('rejects %j', (value) => {
    expect(() => readPort(value, 3001)).toThrow(/Invalid PORT/)
  })
})
