// Service auth as Ozone sends it (ADR-0009), for the AppView's tests: a real
// secp256k1 key, published as the #atproto_label method of a did:web document
// that a stubbed fetch serves, verified through the same resolver chain the
// AppView uses in production.

import { Secp256k1Keypair, type Keypair } from '@atproto/crypto'
import { CachedSigningKeys, DidResolver, DidWebResolver } from '@openreel/service-core'

import { ModServiceAuth } from '../src/mod-service.ts'

export const MOD = 'did:web:mod.example.com'
export const APPVIEW = 'did:web:appview.example.com'

const b64 = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url')

function didDocument(did: string, labelKey: string) {
  return {
    id: did,
    verificationMethod: [
      {
        id: `${did}#atproto_label`,
        type: 'Multikey',
        controller: did,
        publicKeyMultibase: labelKey.replace('did:key:', ''),
      },
    ],
    service: [{ id: '#atproto_labeler', type: 'AtprotoLabeler', serviceEndpoint: 'https://x' }],
  }
}

export interface ModServiceFixture {
  keypair: Keypair
  auth: ModServiceAuth
  /** A token as Ozone's createServiceAuthHeaders builds it. */
  jwt(lxm: string, claims?: Record<string, unknown>, signer?: Keypair): Promise<string>
}

export async function modServiceFixture(): Promise<ModServiceFixture> {
  const keypair = await Secp256k1Keypair.create()
  const fetch = (url: string | URL | Request) =>
    Promise.resolve(
      (url instanceof Request ? url.url : url.toString()) ===
        'https://mod.example.com/.well-known/did.json'
        ? new Response(JSON.stringify(didDocument(MOD, keypair.did())))
        : new Response('not found', { status: 404 }),
    )
  const auth = new ModServiceAuth({
    audience: APPVIEW,
    serviceDids: [MOD],
    keys: new CachedSigningKeys(
      new DidResolver({
        plc: { resolve: () => Promise.reject(new Error('no PLC in this test')) },
        web: new DidWebResolver([MOD], { fetch }),
      }),
    ),
  })
  const jwt = async (lxm: string, claims: Record<string, unknown> = {}, signer = keypair) => {
    const now = Math.floor(Date.now() / 1000)
    const payload = {
      iss: `${MOD}#atproto_labeler`,
      aud: APPVIEW,
      lxm,
      iat: now,
      exp: now + 60,
      jti: crypto.randomUUID(),
      ...claims,
    }
    const signing = `${b64({ typ: 'JWT', alg: signer.jwtAlg })}.${b64(payload)}`
    const sig = await signer.sign(Buffer.from(signing, 'utf8'))
    return `${signing}.${Buffer.from(sig).toString('base64url')}`
  }
  return { keypair, auth, jwt }
}
