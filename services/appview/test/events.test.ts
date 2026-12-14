import { describe, expect, it } from 'vitest'

import { parseEvent } from '../src/indexer/events.ts'
import { VIDEO_POST_COLLECTION } from '../src/indexer/indexer.ts'

const DID = 'did:plc:events00000000000000000000'
const CID = 'bafyreie5737gdxlw5i64vzichcalba3z2v5n6icifvx5xytvske7mr3hpm'
const TIME_US = 1_725_911_162_329_308

const record = { $type: VIDEO_POST_COLLECTION, durationMs: 5000 }

function commit(commitFields: Record<string, unknown>, extra: Record<string, unknown> = {}) {
  return JSON.stringify({
    did: DID,
    time_us: TIME_US,
    kind: 'commit',
    commit: commitFields,
    ...extra,
  })
}

describe('parseEvent', () => {
  describe('commit events', () => {
    it('accepts a create with its collection, rkey, record, and cid', () => {
      const event = parseEvent(
        commit({
          rev: 'rev',
          operation: 'create',
          collection: VIDEO_POST_COLLECTION,
          rkey: '3kpost',
          record,
          cid: CID,
        }),
      )
      expect(event).toEqual({
        did: DID,
        time_us: TIME_US,
        kind: 'commit',
        commit: {
          rev: 'rev',
          operation: 'create',
          collection: VIDEO_POST_COLLECTION,
          rkey: '3kpost',
          record,
          cid: CID,
        },
      })
    })

    it('accepts an update (an edit) the same way', () => {
      const event = parseEvent(
        commit({
          operation: 'update',
          collection: VIDEO_POST_COLLECTION,
          rkey: '3kpost',
          record,
          cid: CID,
        }),
      )
      expect(event).toMatchObject({ kind: 'commit', commit: { operation: 'update', cid: CID } })
    })

    it('accepts a delete, which carries no record or cid', () => {
      const event = parseEvent(
        commit({ operation: 'delete', collection: VIDEO_POST_COLLECTION, rkey: '3kpost' }),
      )
      expect(event).toMatchObject({
        kind: 'commit',
        commit: { operation: 'delete', collection: VIDEO_POST_COLLECTION, rkey: '3kpost' },
      })
      expect(event?.kind === 'commit' && event.commit.record).toBeUndefined()
    })

    it('rejects a commit missing a required field or with one of the wrong type', () => {
      const valid = {
        operation: 'create',
        collection: VIDEO_POST_COLLECTION,
        rkey: '3kpost',
        record,
        cid: CID,
      }
      const broken: Record<string, Record<string, unknown>> = {
        'no collection': { ...valid, collection: undefined },
        'no rkey': { ...valid, rkey: undefined },
        'numeric rkey': { ...valid, rkey: 7 },
        'array record': { ...valid, record: [record] },
        'string record': { ...valid, record: 'post' },
        'numeric cid': { ...valid, cid: 42 },
      }
      for (const [name, fields] of Object.entries(broken)) {
        expect(parseEvent(commit(fields)), name).toBeUndefined()
      }
      expect(parseEvent(JSON.stringify({ did: DID, time_us: TIME_US, kind: 'commit' }))).toBe(
        undefined,
      )
    })

    it('ignores unknown operations', () => {
      for (const operation of ['upsert', 'CREATE', '', undefined, 1]) {
        expect(
          parseEvent(commit({ operation, collection: VIDEO_POST_COLLECTION, rkey: '3kpost' })),
          String(operation),
        ).toBeUndefined()
      }
    })

    it('parses commits from unrelated collections; the indexer is what ignores them', () => {
      // Jetstream is asked only for wantedCollections, but parsing stays
      // collection-agnostic; see the indexer test for records it skips.
      const event = parseEvent(
        commit({ operation: 'create', collection: 'app.bsky.feed.post', rkey: '3k', record: {} }),
      )
      expect(event).toMatchObject({ commit: { collection: 'app.bsky.feed.post' } })
    })
  })

  it('ignores invalid JSON and payloads that are not objects', () => {
    for (const payload of ['', '{', 'not json', '[]', 'null', '42', '"commit"']) {
      expect(parseEvent(payload), payload).toBeUndefined()
    }
  })

  it('ignores events without an account DID', () => {
    const fields = { operation: 'delete', collection: VIDEO_POST_COLLECTION, rkey: '3k' }
    expect(parseEvent(JSON.stringify({ time_us: TIME_US, kind: 'commit', commit: fields }))).toBe(
      undefined,
    )
    expect(parseEvent(commit(fields, { did: 42 }))).toBeUndefined()
  })

  it('ignores events with a missing or non-numeric event time', () => {
    const fields = { operation: 'delete', collection: VIDEO_POST_COLLECTION, rkey: '3k' }
    expect(parseEvent(JSON.stringify({ did: DID, kind: 'commit', commit: fields }))).toBe(undefined)
    for (const time_us of ['1725911162329308', null, true]) {
      expect(parseEvent(commit(fields, { time_us })), String(time_us)).toBeUndefined()
    }
  })

  it('ignores unknown event kinds', () => {
    for (const kind of ['info', 'Commit', undefined]) {
      expect(
        parseEvent(JSON.stringify({ did: DID, time_us: TIME_US, kind })),
        String(kind),
      ).toBeUndefined()
    }
  })

  describe('identity events', () => {
    it('accepts one with identity details, with or without a handle', () => {
      const withHandle = {
        did: DID,
        time_us: TIME_US,
        kind: 'identity',
        identity: { did: DID, handle: 'a.test' },
      }
      expect(parseEvent(JSON.stringify(withHandle))).toEqual(withHandle)
      const bare = { did: DID, time_us: TIME_US, kind: 'identity', identity: { did: DID } }
      expect(parseEvent(JSON.stringify(bare))).toEqual(bare)
    })

    it('rejects one without identity details', () => {
      for (const identity of [undefined, null, 'a.test', [DID]]) {
        expect(
          parseEvent(JSON.stringify({ did: DID, time_us: TIME_US, kind: 'identity', identity })),
          String(identity),
        ).toBeUndefined()
      }
    })
  })

  describe('account events', () => {
    it('accepts one that says whether the account is active', () => {
      const active = {
        did: DID,
        time_us: TIME_US,
        kind: 'account',
        account: { did: DID, active: true },
      }
      expect(parseEvent(JSON.stringify(active))).toEqual(active)
      const deleted = {
        did: DID,
        time_us: TIME_US,
        kind: 'account',
        account: { did: DID, active: false, status: 'deleted' },
      }
      expect(parseEvent(JSON.stringify(deleted))).toEqual(deleted)
    })

    it('rejects one that does not say whether the account is active', () => {
      for (const account of [
        undefined,
        { did: DID },
        { did: DID, status: 'deleted' },
        { did: DID, active: 'false' },
        { did: DID, active: null },
      ]) {
        expect(
          parseEvent(JSON.stringify({ did: DID, time_us: TIME_US, kind: 'account', account })),
          JSON.stringify(account),
        ).toBeUndefined()
      }
    })
  })
})
