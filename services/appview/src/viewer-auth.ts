import { bearerToken, verifyServiceAuth, type SigningKeyResolver } from '@openreel/service-core'

/**
 * Who is asking, for the few reads that answer the requester differently:
 * an account proves itself to the AppView the way it proves itself to a feed
 * generator (ADR-0012), with a service-auth JWT its PDS signs
 * (`com.atproto.server.getServiceAuth`), addressed to this AppView's DID
 * (`APPVIEW_DID`) and scoped to the method called. Only `did:plc` accounts
 * are accepted, as everywhere in OpenReel.
 *
 * The AppView only uses it to show authors their own posts' screening state
 * (`moderationState`), which nobody else may see.
 */
export class ViewerAuth {
  readonly #audience: string
  readonly #keys: SigningKeyResolver

  constructor(options: { audience: string; keys: SigningKeyResolver }) {
    this.#audience = options.audience
    this.#keys = options.keys
  }

  /**
   * The requesting account's DID, or `undefined` when the request carries no
   * token. A token that is present must verify: anything else throws
   * `AuthError` (answer 401), as feed generators do.
   */
  async viewer(authorization: string | undefined, lxm: string): Promise<string | undefined> {
    const token = bearerToken(authorization)
    if (token === undefined) return undefined
    return verifyServiceAuth(token, { audience: this.#audience, lxm, keys: this.#keys })
  }
}
