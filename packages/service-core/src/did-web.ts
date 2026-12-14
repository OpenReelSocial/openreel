import { parseDidDocument, type AtprotoIdentity } from './identity.ts'

/**
 * A `did:web` naming a bare DNS hostname: `did:web:mod.example.com`. Ports
 * (`%3A`) and paths (further `:` segments) are refused, as are IP literals and
 * single-label names such as `localhost`: the last label must be alphabetic.
 */
const WEB_DID =
  /^did:web:((?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?)$/

/** DID documents are small; anything larger is refused unread. */
const MAX_DOCUMENT_BYTES = 64 * 1024

/** The hostname a supported `did:web` names, or `undefined` if it is not one. */
export function didWebHost(did: string): string | undefined {
  const host = WEB_DID.exec(did)?.[1]
  return host !== undefined && host.length <= 253 ? host : undefined
}

async function readLimited(res: Response, limit: number): Promise<string> {
  const declared = Number(res.headers.get('content-length') ?? '0')
  if (declared > limit) throw new Error('DID document is too large')
  if (res.body === null) return ''
  const chunks: Buffer[] = []
  let size = 0
  // Leaving the loop early cancels the stream.
  for await (const value of res.body as unknown as AsyncIterable<Uint8Array>) {
    size += value.byteLength
    if (size > limit) throw new Error('DID document is too large')
    chunks.push(Buffer.from(value))
  }
  return Buffer.concat(chunks).toString('utf8')
}

/**
 * Resolves `did:web` identities, but only those the operator listed.
 *
 * A `did:web` names the host its document is fetched from, so resolving one a
 * request supplied would let anyone make this service fetch any URL (SSRF),
 * including internal ones. Resolving only listed DIDs means every fetch goes
 * to a host the operator chose. On top of that it fetches only
 * `https://<host>/.well-known/did.json`, never follows redirects, times out,
 * and refuses large bodies.
 */
export class DidWebResolver {
  readonly #allowed: ReadonlySet<string>
  readonly #timeoutMs: number
  readonly #fetch: typeof fetch

  constructor(
    allowed: Iterable<string>,
    options: { timeoutMs?: number; fetch?: typeof fetch } = {},
  ) {
    const dids = [...allowed]
    for (const did of dids) {
      if (didWebHost(did) === undefined) {
        throw new Error(`unsupported did:web (expected did:web:<hostname>): ${did}`)
      }
    }
    this.#allowed = new Set(dids)
    this.#timeoutMs = options.timeoutMs ?? 5_000
    this.#fetch = options.fetch ?? fetch
  }

  async resolve(did: string): Promise<AtprotoIdentity> {
    const host = didWebHost(did)
    if (host === undefined || !this.#allowed.has(did)) {
      throw new Error(`refusing to resolve unlisted did:web: ${did}`)
    }
    const res = await this.#fetch(`https://${host}/.well-known/did.json`, {
      redirect: 'error',
      headers: { accept: 'application/did+json, application/json' },
      signal: AbortSignal.timeout(this.#timeoutMs),
    })
    if (!res.ok) throw new Error(`did:web lookup for ${did} failed: HTTP ${res.status}`)
    let doc: unknown
    try {
      doc = JSON.parse(await readLimited(res, MAX_DOCUMENT_BYTES))
    } catch (error) {
      throw new Error(`did:web lookup for ${did} failed: ${(error as Error).message}`)
    }
    return parseDidDocument(did, doc)
  }
}

interface Resolver {
  resolve(did: string): Promise<AtprotoIdentity>
}

/** Resolves `did:plc` through the PLC directory and `did:web` through `web`, if given. */
export class DidResolver implements Resolver {
  readonly #plc: Resolver
  readonly #web: Resolver | undefined

  constructor(resolvers: { plc: Resolver; web?: Resolver }) {
    this.#plc = resolvers.plc
    this.#web = resolvers.web
  }

  resolve(did: string): Promise<AtprotoIdentity> {
    if (did.startsWith('did:plc:')) return this.#plc.resolve(did)
    if (did.startsWith('did:web:') && this.#web !== undefined) return this.#web.resolve(did)
    return Promise.reject(new Error(`unsupported DID method: ${did}`))
  }
}
