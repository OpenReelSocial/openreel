/**
 * What services need from an account's DID document: where its repository
 * lives, which handle it claims, and the key its repository and service-auth
 * tokens are signed with.
 */
export interface AtprotoIdentity {
  did: string
  /** Handle from `alsoKnownAs`, unverified: nothing here checks it resolves back. */
  handle?: string
  /** Base URL of the account's PDS (`#atproto_pds` service endpoint). */
  pds?: string
  /**
   * The `#atproto` verification method as a `did:key`: the key that signs the
   * account's repository commits and the service-auth tokens its PDS issues.
   */
  signingKey?: string
  /**
   * The `#atproto_label` verification method as a `did:key`: the key a
   * labeler (Ozone) signs labels and its own service-auth tokens with.
   */
  labelKey?: string
}

const PLC_DID = /^did:plc:[a-z2-7]{24}$/

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Extracts the handle, PDS endpoint, and keys from a DID document, ignoring anything malformed. */
export function parseDidDocument(did: string, doc: unknown): AtprotoIdentity {
  if (!isRecord(doc) || doc['id'] !== did) throw new Error(`DID document does not describe ${did}`)
  const identity: AtprotoIdentity = { did }

  const aka = Array.isArray(doc['alsoKnownAs']) ? doc['alsoKnownAs'] : []
  const handle = aka.find((v): v is string => typeof v === 'string' && v.startsWith('at://'))
  if (handle !== undefined) identity.handle = handle.slice('at://'.length).toLowerCase()

  const services = Array.isArray(doc['service']) ? doc['service'] : []
  const pds = services.find(
    (s): s is Record<string, unknown> =>
      isRecord(s) &&
      (s['id'] === '#atproto_pds' || s['id'] === `${did}#atproto_pds`) &&
      s['type'] === 'AtprotoPersonalDataServer',
  )
  const methods = Array.isArray(doc['verificationMethod']) ? doc['verificationMethod'] : []
  const multikey = (id: string): string | undefined => {
    const key = methods.find(
      (m): m is Record<string, unknown> =>
        isRecord(m) &&
        (m['id'] === `#${id}` || m['id'] === `${did}#${id}`) &&
        m['type'] === 'Multikey',
    )
    const multibase = key?.['publicKeyMultibase']
    // A multikey is the method-specific part of a did:key.
    return typeof multibase === 'string' && multibase.startsWith('z')
      ? `did:key:${multibase}`
      : undefined
  }
  const signingKey = multikey('atproto')
  if (signingKey !== undefined) identity.signingKey = signingKey
  const labelKey = multikey('atproto_label')
  if (labelKey !== undefined) identity.labelKey = labelKey

  const endpoint = pds?.['serviceEndpoint']
  if (typeof endpoint === 'string') {
    const url = new URL(endpoint)
    if (url.protocol === 'https:' || url.protocol === 'http:') {
      identity.pds = url.origin
    }
  }
  return identity
}

/**
 * Resolves `did:plc` identities against an operator-configured PLC directory.
 *
 * Its documents come from a URL the operator chose, so a plain fetch is safe
 * even when that URL is private (the Compose `plc` service). `did:web` fetches
 * a host named in the DID itself; `DidWebResolver` (`did-web.ts`) resolves
 * only the ones the operator lists.
 */
export class PlcResolver {
  readonly #plcUrl: string
  readonly #timeoutMs: number
  readonly #fetch: typeof fetch

  constructor(plcUrl: string, options: { timeoutMs?: number; fetch?: typeof fetch } = {}) {
    this.#plcUrl = plcUrl.replace(/\/+$/, '')
    this.#timeoutMs = options.timeoutMs ?? 5_000
    this.#fetch = options.fetch ?? fetch
  }

  async resolve(did: string): Promise<AtprotoIdentity> {
    if (!PLC_DID.test(did)) throw new Error(`unsupported DID method: ${did}`)
    const res = await this.#fetch(`${this.#plcUrl}/${did}`, {
      signal: AbortSignal.timeout(this.#timeoutMs),
    })
    if (!res.ok) throw new Error(`PLC lookup for ${did} failed: HTTP ${res.status}`)
    return parseDidDocument(did, await res.json())
  }
}
