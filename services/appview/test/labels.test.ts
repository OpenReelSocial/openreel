import { P256Keypair, Secp256k1Keypair } from '@atproto/crypto'
import { encode } from '@atproto/lex-cbor'
import { describe, expect, it } from 'vitest'

import { parseLabelers, readConfig } from '../src/config.ts'
import { BadFrame, parseFrame } from '../src/labels/frames.ts'
import { DidLabelerResolver, parseLabelerDocument } from '../src/labels/identity.ts'
import { subscribeLabelsUrl } from '../src/labels/subscription.ts'
import { BadLabelSignature, LabelRejected, verifyLabel } from '../src/labels/verify.ts'
import { formatContentLabelers, parseAcceptLabelers } from '../src/labels/views.ts'
import { frame, labelsFrame, signLabel, type UnsignedLabel } from './labeler.ts'

const LABELER = 'did:web:mod.example.com'
const OTHER = 'did:plc:otherlabeler222222222222'
const POST = 'at://did:plc:author0000000000000000000/social.openreel.video.post/3k'

const label = (overrides: Partial<UnsignedLabel> = {}): UnsignedLabel => ({
  ver: 1,
  src: LABELER,
  uri: POST,
  val: 'spam',
  cts: '2026-12-01T00:00:00.000Z',
  ...overrides,
})

describe('label signatures', () => {
  it.each([
    ['secp256k1', () => Secp256k1Keypair.create()],
    ['p256', () => P256Keypair.create()],
  ])('accepts a label signed by the labeler key (%s)', async (_name, create) => {
    const key = await create()
    const signed = await signLabel(key, label({ neg: true, exp: '2027-01-01T00:00:00.000Z' }))
    const verified = await verifyLabel(signed, LABELER, key.did())
    expect(verified).toMatchObject({ src: LABELER, uri: POST, val: 'spam', neg: true })
    expect(verified.exp).toBe('2027-01-01T00:00:00.000Z')
  })

  it('verifies whatever fields were signed, including an explicit neg: false and a cid', async () => {
    const key = await Secp256k1Keypair.create()
    const signed = await signLabel(
      key,
      label({ neg: false, cid: 'bafyreie5737gdxlw5i64vzichcalba3z2v5n6icifvx5xytvske7mr3hpm' }),
    )
    await expect(verifyLabel(signed, LABELER, key.did())).resolves.toMatchObject({ neg: false })
  })

  it('rejects a label signed by another key', async () => {
    const key = await Secp256k1Keypair.create()
    const impostor = await Secp256k1Keypair.create()
    const signed = await signLabel(impostor, label())
    await expect(verifyLabel(signed, LABELER, key.did())).rejects.toBeInstanceOf(BadLabelSignature)
  })

  it('rejects a label altered after signing', async () => {
    const key = await Secp256k1Keypair.create()
    const signed = await signLabel(key, label({ val: 'safe' }))
    await expect(
      verifyLabel({ ...signed, val: '!hide' }, LABELER, key.did()),
    ).rejects.toBeInstanceOf(BadLabelSignature)
    // Dropping a signed field changes the bytes too: a negation cannot be stripped.
    const negation = await signLabel(key, label({ neg: true }))
    const stripped: Record<string, unknown> = { ...negation }
    delete stripped['neg']
    await expect(verifyLabel(stripped, LABELER, key.did())).rejects.toBeInstanceOf(
      BadLabelSignature,
    )
  })

  it('rejects unsigned labels and empty or garbage signatures', async () => {
    const key = await Secp256k1Keypair.create()
    await expect(verifyLabel(label(), LABELER, key.did())).rejects.toThrow(/unsigned/)
    await expect(
      verifyLabel({ ...label(), sig: new Uint8Array() }, LABELER, key.did()),
    ).rejects.toThrow(/unsigned/)
    await expect(
      verifyLabel({ ...label(), sig: new Uint8Array(64).fill(7) }, LABELER, key.did()),
    ).rejects.toBeInstanceOf(BadLabelSignature)
  })

  it('rejects a validly signed label that claims another labeler as src', async () => {
    const key = await Secp256k1Keypair.create()
    const signed = await signLabel(key, label({ src: OTHER }))
    await expect(verifyLabel(signed, LABELER, key.did())).rejects.toThrow(/is not the labeler/)
  })

  it('rejects labels that do not match the Lexicon or label something odd', async () => {
    const key = await Secp256k1Keypair.create()
    const tooLong = await signLabel(key, label({ val: 'x'.repeat(129) }))
    await expect(verifyLabel(tooLong, LABELER, key.did())).rejects.toBeInstanceOf(LabelRejected)
    const badDate = await signLabel(key, label({ cts: 'yesterday' }))
    await expect(verifyLabel(badDate, LABELER, key.did())).rejects.toBeInstanceOf(LabelRejected)
    const web = await signLabel(key, label({ uri: 'https://example.com/x' }))
    await expect(verifyLabel(web, LABELER, key.did())).rejects.toThrow(/AT-URI or DID/)
    await expect(verifyLabel('nope', LABELER, key.did())).rejects.toBeInstanceOf(LabelRejected)
  })
})

describe('event-stream frames', () => {
  it('parses #labels, #info, error, and unknown messages', () => {
    expect(parseFrame(labelsFrame(7, [{ a: 1 }]))).toEqual({
      type: 'labels',
      seq: 7,
      labels: [{ a: 1 }],
    })
    expect(parseFrame(frame({ op: 1, t: '#info' }, { name: 'OutdatedCursor' }))).toEqual({
      type: 'info',
      name: 'OutdatedCursor',
    })
    expect(parseFrame(frame({ op: -1 }, { error: 'FutureCursor', message: 'no' }))).toEqual({
      type: 'error',
      error: 'FutureCursor',
      message: 'no',
    })
    expect(parseFrame(frame({ op: 1, t: '#future' }, {}))).toEqual({
      type: 'unknown',
      t: '#future',
    })
  })

  it('rejects malformed frames', () => {
    expect(() => parseFrame(new Uint8Array([0xff, 0x00]))).toThrow(BadFrame)
    expect(() => parseFrame(encode({ op: 1, t: '#labels' }))).toThrow(/expected 2/)
    expect(() => parseFrame(frame({ op: 1, t: '#labels' }, { seq: -1, labels: [] }))).toThrow(
      BadFrame,
    )
    expect(() => parseFrame(frame({ op: 1, t: '#labels' }, { seq: 1 }))).toThrow(BadFrame)
    expect(() => parseFrame(frame({ op: 2 }, {}))).toThrow(BadFrame)
  })
})

describe('labeler identity', () => {
  const doc = (did: string) => ({
    id: did,
    verificationMethod: [
      { id: `${did}#atproto`, type: 'Multikey', controller: did, publicKeyMultibase: 'zRepoKey' },
      { id: '#atproto_label', type: 'Multikey', controller: did, publicKeyMultibase: 'zLabelKey' },
    ],
    service: [
      {
        id: '#atproto_labeler',
        type: 'AtprotoLabeler',
        serviceEndpoint: 'https://mod.example.com/',
      },
    ],
  })

  it('takes the #atproto_label key and #atproto_labeler endpoint, not the repo key', () => {
    expect(parseLabelerDocument(LABELER, doc(LABELER))).toEqual({
      did: LABELER,
      signingKey: 'did:key:zLabelKey',
      endpoint: 'https://mod.example.com',
    })
    expect(() => parseLabelerDocument(LABELER, doc(OTHER))).toThrow(/does not describe/)
    expect(parseLabelerDocument(LABELER, { id: LABELER })).toEqual({ did: LABELER })
  })

  it('resolves did:web over HTTPS and did:plc from the configured PLC', async () => {
    const urls: string[] = []
    const fetchStub = ((input: string) => {
      urls.push(input)
      const did = input.includes('/.well-known/') ? 'did:web:mod.example.com%3A8443' : OTHER
      return Promise.resolve(Response.json(doc(did)))
    }) as typeof fetch
    const resolver = new DidLabelerResolver('http://plc.test/', { fetch: fetchStub })
    expect((await resolver.resolve('did:web:mod.example.com%3A8443')).signingKey).toBe(
      'did:key:zLabelKey',
    )
    expect((await resolver.resolve(OTHER)).endpoint).toBe('https://mod.example.com')
    expect(urls).toEqual([
      'https://mod.example.com:8443/.well-known/did.json',
      `http://plc.test/${OTHER}`,
    ])
    await expect(resolver.resolve('did:web:example.com:path')).rejects.toThrow(/unsupported/)
    await expect(resolver.resolve('did:key:zabc')).rejects.toThrow(/unsupported/)
  })
})

describe('atproto-accept-labelers', () => {
  const supported = new Set([LABELER, OTHER])

  it('parses DIDs and the redact parameter, keeping only labelers the AppView has', () => {
    const accepted = parseAcceptLabelers(
      `${LABELER};redact, did:plc:unknown000000000000000;redact,${OTHER}, not-a-did`,
      supported,
    )
    expect(accepted.dids).toEqual([LABELER, OTHER])
    expect([...accepted.redact]).toEqual([LABELER])
    expect(formatContentLabelers(accepted)).toBe(`${LABELER};redact,${OTHER}`)
  })

  it('accepts the structured-field forms of redact', () => {
    expect([...parseAcceptLabelers(`${LABELER};redact=?1`, supported).redact]).toEqual([LABELER])
    expect([...parseAcceptLabelers(`${LABELER};redact=?0`, supported).redact]).toEqual([])
    expect(parseAcceptLabelers(`"${OTHER}"`, supported).dids).toEqual([OTHER])
  })

  it('applies no labelers without the header or without configured labelers', () => {
    expect(parseAcceptLabelers(undefined, supported).dids).toEqual([])
    expect(parseAcceptLabelers(LABELER, new Set()).dids).toEqual([])
    expect(parseAcceptLabelers('', supported).dids).toEqual([])
  })
})

describe('LABELERS', () => {
  it('parses DIDs with optional endpoint overrides', () => {
    expect(parseLabelers(undefined)).toEqual([])
    expect(parseLabelers(` ${LABELER} , ${OTHER}=http://ozone:3000 `)).toEqual([
      { did: LABELER },
      { did: OTHER, endpoint: 'http://ozone:3000' },
    ])
  })

  it('refuses entries that are not labelers it can resolve', () => {
    expect(() => parseLabelers('did:key:zabc')).toThrow(/did:plc or did:web/)
    expect(() => parseLabelers(`${LABELER}=ftp://x`)).toThrow(/endpoint/)
    expect(() => parseLabelers(`${LABELER},${LABELER}`)).toThrow(/twice/)
  })

  it('takes the first labeler as the baseline one unless BASELINE_LABELER says otherwise', () => {
    const base = { DATABASE_URL: 'postgres://x' }
    expect(readConfig(base).baselineLabeler).toBeUndefined()
    expect(readConfig({ ...base, LABELERS: `${LABELER},${OTHER}` }).baselineLabeler).toBe(LABELER)
    expect(
      readConfig({ ...base, LABELERS: `${LABELER},${OTHER}`, BASELINE_LABELER: OTHER })
        .baselineLabeler,
    ).toBe(OTHER)
    expect(
      readConfig({ ...base, LABELERS: LABELER, BASELINE_LABELER: 'off' }).baselineLabeler,
    ).toBeUndefined()
    // Its labels are only stored if the AppView subscribes to it.
    expect(() => readConfig({ ...base, LABELERS: LABELER, BASELINE_LABELER: OTHER })).toThrow(
      /BASELINE_LABELER/,
    )
  })

  it('builds the subscribeLabels URL from an http(s) or ws(s) base', () => {
    expect(subscribeLabelsUrl('https://mod.example.com', 0)).toBe(
      'wss://mod.example.com/xrpc/com.atproto.label.subscribeLabels?cursor=0',
    )
    expect(subscribeLabelsUrl('http://ozone:3000/', 42)).toBe(
      'ws://ozone:3000/xrpc/com.atproto.label.subscribeLabels?cursor=42',
    )
  })
})
