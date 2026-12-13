// Builds service-auth JWTs for tests, signed as a PDS's getServiceAuth signs them.

import type { Keypair } from '@atproto/crypto'

// did:plc identifiers are 24 base32 characters (a-z, 2-7).
export const VIEWER = 'did:plc:viewerviewerviewerviewer'
export const SERVICE = 'did:web:openreel.social'
export const LXM = 'social.openreel.feed.getFeedSkeleton'

export const b64 = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url')

/** A service-auth JWT as a PDS's getServiceAuth issues it. */
export async function serviceJwt(
  keypair: Keypair,
  claims: Record<string, unknown> = {},
  header: Record<string, unknown> = {},
): Promise<string> {
  const payload = {
    iss: VIEWER,
    aud: SERVICE,
    lxm: LXM,
    exp: Math.floor(Date.now() / 1000) + 60,
    iat: Math.floor(Date.now() / 1000),
    jti: 'abc',
    ...claims,
  }
  const signing = `${b64({ typ: 'JWT', alg: keypair.jwtAlg, ...header })}.${b64(payload)}`
  const sig = await keypair.sign(Buffer.from(signing, 'utf8'))
  return `${signing}.${Buffer.from(sig).toString('base64url')}`
}
