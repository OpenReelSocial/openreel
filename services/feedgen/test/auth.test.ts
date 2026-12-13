import { P256Keypair, Secp256k1Keypair, type Keypair } from '@atproto/crypto'
import { describe, expect, it, vi } from 'vitest'

import { bearerToken, CachedSigningKeys, verifyServiceAuth } from '../src/auth.ts'
import { b64, LXM, SERVICE, serviceJwt, VIEWER } from './service-jwt.ts'

function keysFor(keypair: Keypair) {
  return { signingKey: vi.fn(() => Promise.resolve(keypair.did())) }
}

describe('verifyServiceAuth', () => {
  it.each([
    ['secp256k1 (ES256K)', () => Secp256k1Keypair.create()],
    ['P-256 (ES256)', () => P256Keypair.create()],
  ])('accepts a token signed with the issuer’s %s key', async (_name, create) => {
    const keypair = await create()
    const token = await serviceJwt(keypair)
    await expect(
      verifyServiceAuth(token, { serviceDid: SERVICE, lxm: LXM, keys: keysFor(keypair) }),
    ).resolves.toBe(VIEWER)
  })

  it.each([
    ['another audience', { aud: 'did:web:elsewhere.example' }, 'BadJwtAudience'],
    ['another method', { lxm: 'com.atproto.repo.createRecord' }, 'BadJwtLexiconMethod'],
    ['no method', { lxm: undefined }, 'BadJwtLexiconMethod'],
    ['an expired token', { exp: Math.floor(Date.now() / 1000) - 1 }, 'JwtExpired'],
    ['no expiry', { exp: undefined }, 'JwtExpired'],
    ['an issuer that is not a did:plc', { iss: 'did:web:viewer.example' }, 'BadJwt'],
    ['a service issuer', { iss: `${VIEWER}#atproto_labeler` }, 'BadJwt'],
  ])('rejects %s', async (_name, claims, error) => {
    const keypair = await Secp256k1Keypair.create()
    const token = await serviceJwt(keypair, claims)
    await expect(
      verifyServiceAuth(token, { serviceDid: SERVICE, lxm: LXM, keys: keysFor(keypair) }),
    ).rejects.toMatchObject({ error })
  })

  it('rejects an access or refresh token', async () => {
    const keypair = await Secp256k1Keypair.create()
    for (const typ of ['at+jwt', 'refresh+jwt', 'dpop+jwt']) {
      const token = await serviceJwt(keypair, {}, { typ })
      await expect(
        verifyServiceAuth(token, { serviceDid: SERVICE, lxm: LXM, keys: keysFor(keypair) }),
      ).rejects.toMatchObject({ error: 'BadJwt' })
    }
  })

  it('rejects a token signed by a key that is not the issuer’s, after refetching it', async () => {
    const signer = await Secp256k1Keypair.create()
    const issuer = await Secp256k1Keypair.create()
    const keys = keysFor(issuer)
    await expect(
      verifyServiceAuth(await serviceJwt(signer), { serviceDid: SERVICE, lxm: LXM, keys }),
    ).rejects.toMatchObject({ error: 'BadJwtSignature' })
    expect(keys.signingKey.mock.calls).toEqual([
      [VIEWER, false],
      [VIEWER, true],
    ])
  })

  it('accepts a token after the issuer rotated its key', async () => {
    const old = await Secp256k1Keypair.create()
    const current = await Secp256k1Keypair.create()
    const keys = {
      signingKey: vi.fn((_did: string, forceRefresh: boolean) =>
        Promise.resolve(forceRefresh ? current.did() : old.did()),
      ),
    }
    await expect(
      verifyServiceAuth(await serviceJwt(current), { serviceDid: SERVICE, lxm: LXM, keys }),
    ).resolves.toBe(VIEWER)
  })

  it('rejects a tampered payload', async () => {
    const keypair = await Secp256k1Keypair.create()
    const [header, , sig] = (await serviceJwt(keypair)).split('.')
    const payload = {
      iss: 'did:plc:mallorymallorymallorymal',
      aud: SERVICE,
      lxm: LXM,
      exp: Math.floor(Date.now() / 1000) + 60,
    }
    const forged = `${header}.${b64(payload)}.${sig}`
    await expect(
      verifyServiceAuth(forged, { serviceDid: SERVICE, lxm: LXM, keys: keysFor(keypair) }),
    ).rejects.toMatchObject({ error: 'BadJwtSignature' })
  })

  it('rejects an alg that does not match the key', async () => {
    const keypair = await Secp256k1Keypair.create()
    const token = await serviceJwt(keypair, {}, { alg: 'ES256' })
    await expect(
      verifyServiceAuth(token, { serviceDid: SERVICE, lxm: LXM, keys: keysFor(keypair) }),
    ).rejects.toMatchObject({ error: 'BadJwtSignature' })
  })

  it('rejects malformed tokens and an issuer that cannot be resolved', async () => {
    const keypair = await Secp256k1Keypair.create()
    const options = { serviceDid: SERVICE, lxm: LXM, keys: keysFor(keypair) }
    for (const token of ['', 'a.b', 'a.b.c', `${b64({ alg: 'ES256K' })}.e30.!!`]) {
      await expect(verifyServiceAuth(token, options)).rejects.toMatchObject({ error: 'BadJwt' })
    }
    const unresolvable = {
      ...options,
      keys: { signingKey: () => Promise.reject(new Error('PLC lookup failed')) },
    }
    await expect(verifyServiceAuth(await serviceJwt(keypair), unresolvable)).rejects.toMatchObject({
      error: 'BadJwt',
    })
  })
})

describe('bearerToken', () => {
  it('reads a Bearer token and nothing else', () => {
    expect(bearerToken(undefined)).toBeUndefined()
    expect(bearerToken('Bearer abc.def.ghi')).toBe('abc.def.ghi')
    expect(bearerToken('bearer abc')).toBe('abc')
    expect(() => bearerToken('DPoP abc')).toThrow()
    expect(() => bearerToken('Basic dXNlcjpwYXNz')).toThrow()
  })
})

describe('CachedSigningKeys', () => {
  it('caches a key until asked to refresh', async () => {
    const resolve = vi.fn((did: string) =>
      Promise.resolve({
        did,
        signingKey: 'did:key:zQ3shXjHeiBuRCKmM36cuYnm7YEMzhGnCmCyW92sRJ9pribSF',
      }),
    )
    const keys = new CachedSigningKeys({ resolve })
    await keys.signingKey(VIEWER, false)
    await keys.signingKey(VIEWER, false)
    expect(resolve).toHaveBeenCalledOnce()
    await keys.signingKey(VIEWER, true)
    expect(resolve).toHaveBeenCalledTimes(2)
  })

  it('fails for a DID document without an #atproto key', async () => {
    const keys = new CachedSigningKeys({ resolve: (did) => Promise.resolve({ did }) })
    await expect(keys.signingKey(VIEWER, false)).rejects.toThrow('#atproto')
  })
})
