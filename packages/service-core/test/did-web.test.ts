import { Secp256k1Keypair } from '@atproto/crypto'
import { describe, expect, it, vi } from 'vitest'

import { didWebHost, DidResolver, DidWebResolver } from '../src/did-web.ts'
import { CachedSigningKeys, serviceIssuers, verifyServiceAuth } from '../src/service-auth.ts'
import { serviceJwt } from './service-jwt.ts'

const MOD = 'did:web:mod.example.com'

/** The DID document Ozone serves at /.well-known/did.json. */
function ozoneDocument(did: string, labelKey: string) {
  return {
    '@context': ['https://www.w3.org/ns/did/v1', 'https://w3id.org/security/multikey/v1'],
    id: did,
    verificationMethod: [
      {
        id: `${did}#atproto_label`,
        type: 'Multikey',
        controller: did,
        publicKeyMultibase: labelKey.replace('did:key:', ''),
      },
    ],
    service: [
      {
        id: '#atproto_labeler',
        type: 'AtprotoLabeler',
        serviceEndpoint: 'https://mod.example.com',
      },
    ],
  }
}

function serving(body: unknown, init: ResponseInit = {}) {
  return vi.fn<typeof fetch>(() => Promise.resolve(new Response(JSON.stringify(body), init)))
}

describe('didWebHost', () => {
  it.each([
    ['did:web:mod.example.com', 'mod.example.com'],
    ['did:web:a-b.example.co.uk', 'a-b.example.co.uk'],
  ])('accepts %s', (did, host) => {
    expect(didWebHost(did)).toBe(host)
  })

  it.each([
    'did:web:localhost',
    'did:web:localhost%3A3000',
    'did:web:mod.example.com%3A8443',
    'did:web:example.com:user:alice',
    'did:web:127.0.0.1',
    'did:web:169.254.169.254',
    'did:web:Mod.Example.com',
    'did:web:-bad.example.com',
    'did:web:',
    'did:plc:ewvi7nxzyoun6zhxrhs64oiz',
  ])('refuses %s', (did) => {
    expect(didWebHost(did)).toBeUndefined()
  })
})

describe('DidWebResolver', () => {
  it('fetches the document over HTTPS from the well-known path, without redirects', async () => {
    const keypair = await Secp256k1Keypair.create()
    const fetch = serving(ozoneDocument(MOD, keypair.did()))
    const identity = await new DidWebResolver([MOD], { fetch }).resolve(MOD)
    expect(identity.labelKey).toBe(keypair.did())
    expect(fetch).toHaveBeenCalledOnce()
    const [url, init] = fetch.mock.calls[0] ?? []
    expect(url).toBe('https://mod.example.com/.well-known/did.json')
    expect(init?.redirect).toBe('error')
  })

  it('refuses DIDs it was not configured with, without fetching', async () => {
    const fetch = serving({})
    const resolver = new DidWebResolver([MOD], { fetch })
    await expect(resolver.resolve('did:web:other.example.com')).rejects.toThrow('unlisted')
    expect(fetch).not.toHaveBeenCalled()
  })

  it('refuses unsupported did:web forms at configuration time', () => {
    expect(() => new DidWebResolver(['did:web:localhost%3A3000'])).toThrow()
    expect(() => new DidWebResolver(['did:web:10.0.0.1'])).toThrow()
  })

  it('rejects a document for another DID, an error status, and an oversized body', async () => {
    const keypair = await Secp256k1Keypair.create()
    await expect(
      new DidWebResolver([MOD], {
        fetch: serving(ozoneDocument('did:web:other.example.com', keypair.did())),
      }).resolve(MOD),
    ).rejects.toThrow()
    await expect(
      new DidWebResolver([MOD], { fetch: serving({}, { status: 404 }) }).resolve(MOD),
    ).rejects.toThrow('HTTP 404')
    await expect(
      new DidWebResolver([MOD], {
        fetch: serving({ id: MOD, padding: 'x'.repeat(100_000) }),
      }).resolve(MOD),
    ).rejects.toThrow('too large')
  })
})

describe('DidResolver', () => {
  it('routes by DID method and refuses others', async () => {
    const plc = { resolve: vi.fn((did: string) => Promise.resolve({ did })) }
    const web = { resolve: vi.fn((did: string) => Promise.resolve({ did })) }
    const resolver = new DidResolver({ plc, web })
    await resolver.resolve('did:plc:ewvi7nxzyoun6zhxrhs64oiz')
    await resolver.resolve(MOD)
    expect(plc.resolve).toHaveBeenCalledOnce()
    expect(web.resolve).toHaveBeenCalledOnce()
    await expect(resolver.resolve('did:key:zabc')).rejects.toThrow('unsupported')
    await expect(new DidResolver({ plc }).resolve(MOD)).rejects.toThrow('unsupported')
  })
})

describe('service auth from a did:web labeler, end to end', () => {
  it('verifies an Ozone-style token against the key in its served DID document', async () => {
    const keypair = await Secp256k1Keypair.create()
    const fetch = serving(ozoneDocument(MOD, keypair.did()))
    const keys = new CachedSigningKeys(
      new DidResolver({
        plc: { resolve: () => Promise.reject(new Error('unused')) },
        web: new DidWebResolver([MOD], { fetch }),
      }),
    )
    const options = {
      audience: 'did:web:appview.example.com',
      lxm: 'com.atproto.admin.getAccountInfos',
      keys,
      acceptIssuer: serviceIssuers([MOD]),
    }
    const token = await serviceJwt(keypair, {
      iss: `${MOD}#atproto_labeler`,
      aud: options.audience,
      lxm: options.lxm,
    })
    await expect(verifyServiceAuth(token, options)).resolves.toBe(`${MOD}#atproto_labeler`)

    const impostor = await Secp256k1Keypair.create()
    const forged = await serviceJwt(impostor, {
      iss: `${MOD}#atproto_labeler`,
      aud: options.audience,
      lxm: options.lxm,
    })
    await expect(verifyServiceAuth(forged, options)).rejects.toMatchObject({
      error: 'BadJwtSignature',
    })
  })
})
