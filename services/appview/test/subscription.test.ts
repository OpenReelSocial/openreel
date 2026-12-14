import { describe, expect, it } from 'vitest'

import { cursorName, subscribeUrl, UnparseableLog } from '../src/indexer/subscription.ts'

describe('Jetstream subscription', () => {
  it('names the cursor after the collection set, in any order', () => {
    expect(cursorName(['b.c', 'a.b'])).toBe(cursorName(['a.b', 'b.c']))
    // Adding a collection starts a fresh cursor, so retained history replays.
    expect(cursorName(['a.b', 'b.c', 'c.d'])).not.toBe(cursorName(['a.b', 'b.c']))
  })

  it('starts from the oldest retained event without a saved cursor', () => {
    const url = new URL(subscribeUrl('ws://jetstream/subscribe', ['a.b', 'c.d'], undefined))
    expect(url.searchParams.getAll('wantedCollections')).toEqual(['a.b', 'c.d'])
    expect(url.searchParams.get('cursor')).toBe('1')
  })
})

describe('unparseable message warnings', () => {
  function setup() {
    let now = 0
    const warnings: string[] = []
    const log = new UnparseableLog({
      intervalMs: 60_000,
      now: () => now,
      warn: (message) => warnings.push(message),
    })
    return { log, warnings, advance: (ms: number) => (now += ms) }
  }

  it('warns about the first dropped message with a short, quoted prefix', () => {
    const { log, warnings } = setup()
    log.dropped(`not json ${'x'.repeat(500)}`)
    expect(warnings).toHaveLength(1)
    expect(warnings[0]).toContain('509 chars')
    expect(warnings[0]).toContain(JSON.stringify(`not json ${'x'.repeat(71)}`))
    expect(warnings[0]).not.toContain('x'.repeat(72))
  })

  it('warns at most once per interval and counts the messages skipped in between', () => {
    const { log, warnings, advance } = setup()
    log.dropped('one')
    advance(1_000)
    log.dropped('two')
    log.dropped('three')
    expect(warnings).toHaveLength(1)

    advance(59_000)
    log.dropped('four')
    expect(warnings).toHaveLength(2)
    expect(warnings[1]).toContain('"four"')
    expect(warnings[1]).toContain('2 more dropped since the last warning')

    advance(60_000)
    log.dropped('five')
    expect(warnings[2]).not.toContain('more dropped')
  })
})
