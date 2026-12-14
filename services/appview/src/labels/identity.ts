/**
 * What the AppView needs from a labeler's DID document: where it serves
 * `com.atproto.label.subscribeLabels`, and the key its labels are signed with.
 */
export interface LabelerIdentity {
  did: string
  /** `#atproto_labeler` service endpoint (an `https:` or `http:` origin). */
  endpoint?: string
  /** `#atproto_label` verification method as a `did:key`. */
  signingKey?: string
}

export interface LabelerResolver {
  resolve(did: string): Promise<LabelerIdentity>
}

const PLC_DID = /^did:plc:[a-z2-7]{24}$/
// did:web with an optional percent-encoded port; no paths (atproto allows host-level only).
const WEB_DID = /^did:web:([a-z0-9.-]+(?:%3a\d{1,5})?)$/i

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function hasId(entry: Record<string, unknown>, did: string, fragment: string): boolean {
  return entry['id'] === fragment || entry['id'] === `${did}${fragment}`
}

/** Extracts the labeler service and label key from a DID document, ignoring anything malformed. */
export function parseLabelerDocument(did: string, doc: unknown): LabelerIdentity {
  if (!isRecord(doc) || doc['id'] !== did) throw new Error(`DID document does not describe ${did}`)
  const identity: LabelerIdentity = { did }

  const methods = Array.isArray(doc['verificationMethod']) ? doc['verificationMethod'] : []
  const key = methods.find(
    (m): m is Record<string, unknown> =>
      isRecord(m) && hasId(m, did, '#atproto_label') && m['type'] === 'Multikey',
  )
  const multibase = key?.['publicKeyMultibase']
  if (typeof multibase === 'string' && multibase.startsWith('z')) {
    identity.signingKey = `did:key:${multibase}`
  }

  const services = Array.isArray(doc['service']) ? doc['service'] : []
  const service = services.find(
    (s): s is Record<string, unknown> =>
      isRecord(s) && hasId(s, did, '#atproto_labeler') && s['type'] === 'AtprotoLabeler',
  )
  const endpoint = service?.['serviceEndpoint']
  if (typeof endpoint === 'string') {
    try {
      const url = new URL(endpoint)
      if (url.protocol === 'https:' || url.protocol === 'http:') identity.endpoint = url.origin
    } catch {
      // Not a URL; leave the endpoint unset.
    }
  }
  return identity
}

/**
 * Resolves labeler DIDs: `did:plc` from the operator's PLC directory, and
 * `did:web` from `https://<host>/.well-known/did.json`.
 *
 * Only the labelers named in `LABELERS` are ever resolved, so the hosts
 * fetched are operator-chosen, not attacker-chosen. That is why a plain fetch
 * is acceptable here, unlike for arbitrary accounts' `did:web` documents.
 */
export class DidLabelerResolver implements LabelerResolver {
  readonly #plcUrl: string
  readonly #fetch: typeof fetch
  readonly #timeoutMs: number

  constructor(plcUrl: string, options: { fetch?: typeof fetch; timeoutMs?: number } = {}) {
    this.#plcUrl = plcUrl.replace(/\/+$/, '')
    this.#fetch = options.fetch ?? fetch
    this.#timeoutMs = options.timeoutMs ?? 5_000
  }

  async resolve(did: string): Promise<LabelerIdentity> {
    let url: string
    if (PLC_DID.test(did)) {
      url = `${this.#plcUrl}/${did}`
    } else {
      const host = WEB_DID.exec(did)?.[1]
      if (host === undefined) throw new Error(`unsupported labeler DID: ${did}`)
      url = `https://${decodeURIComponent(host)}/.well-known/did.json`
    }
    const res = await this.#fetch(url, {
      signal: AbortSignal.timeout(this.#timeoutMs),
      redirect: 'error',
    })
    if (!res.ok) throw new Error(`resolving ${did} failed: HTTP ${res.status}`)
    return parseLabelerDocument(did, await res.json())
  }
}
