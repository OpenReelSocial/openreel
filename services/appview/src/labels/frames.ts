import { decodeAll } from '@atproto/lex-cbor'

/**
 * One message of an AT Protocol event stream, as `subscribeLabels` sends
 * them: a binary WebSocket frame holding two concatenated DAG-CBOR objects,
 * a header (`op` 1 with a message type `t`, or `op` -1 for an error) and a
 * body.
 */
export type LabelFrame =
  | { type: 'labels'; seq: number; labels: unknown[] }
  | { type: 'info'; name: string; message?: string }
  | { type: 'error'; error: string; message?: string }
  /** A message type this consumer does not know; skipped, per the spec. */
  | { type: 'unknown'; t: string }

export class BadFrame extends Error {}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export function parseFrame(bytes: Uint8Array): LabelFrame {
  let header: unknown
  let body: unknown
  try {
    const values = [...decodeAll(bytes)]
    if (values.length !== 2) throw new BadFrame(`expected 2 CBOR objects, got ${values.length}`)
    ;[header, body] = values
  } catch (error) {
    if (error instanceof BadFrame) throw error
    throw new BadFrame(`not DAG-CBOR: ${(error as Error).message}`)
  }
  if (!isRecord(header) || !isRecord(body)) throw new BadFrame('header and body must be maps')

  if (header['op'] === -1) {
    const { error, message } = body
    if (typeof error !== 'string') throw new BadFrame('error frame without an error name')
    return { type: 'error', error, ...(typeof message === 'string' ? { message } : {}) }
  }
  if (header['op'] !== 1 || typeof header['t'] !== 'string') {
    throw new BadFrame('header must have op 1 and a message type')
  }

  switch (header['t']) {
    case '#labels': {
      const { seq, labels } = body
      if (typeof seq !== 'number' || !Number.isSafeInteger(seq) || seq < 0) {
        throw new BadFrame('#labels without a valid seq')
      }
      if (!Array.isArray(labels)) throw new BadFrame('#labels without a labels array')
      return { type: 'labels', seq, labels }
    }
    case '#info': {
      const { name, message } = body
      if (typeof name !== 'string') throw new BadFrame('#info without a name')
      return { type: 'info', name, ...(typeof message === 'string' ? { message } : {}) }
    }
    default:
      return { type: 'unknown', t: header['t'] }
  }
}
