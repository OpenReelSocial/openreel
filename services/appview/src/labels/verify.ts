import { verifySignature } from '@atproto/crypto'
import { encode, type LexValue } from '@atproto/lex-cbor'
import { lexicons } from '@openreel/lexicons'

/** A `com.atproto.label.defs#label` whose signature verified. */
export interface VerifiedLabel {
  ver?: number
  src: string
  uri: string
  cid?: string
  val: string
  neg: boolean
  cts: string
  exp?: string
  sig: Uint8Array
}

/** Why a label was not accepted; logged, never sent anywhere. */
export class LabelRejected extends Error {}

/** The label is well formed but its signature does not verify with the key given. */
export class BadLabelSignature extends LabelRejected {}

const LABEL_DEF = 'com.atproto.label.defs#label'

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * Checks a label from `labeler`'s stream: it must match the Lexicon, name the
 * labeler as `src`, apply to an AT-URI or DID, and carry a signature by
 * `signingKey` (the labeler's `#atproto_label` key) over the DAG-CBOR
 * encoding of the label without `sig`.
 *
 * The bytes verified are the decoded label re-encoded. DAG-CBOR is canonical,
 * so that is exactly what the labeler signed, whatever fields it included.
 */
export async function verifyLabel(
  raw: unknown,
  labeler: string,
  signingKey: string,
): Promise<VerifiedLabel> {
  if (!isRecord(raw)) throw new LabelRejected('label is not an object')
  const result = lexicons.validate(LABEL_DEF, raw)
  if (!result.success) throw new LabelRejected(`invalid label: ${result.error.message}`)

  const { sig, ...unsigned } = raw
  if (!(sig instanceof Uint8Array) || sig.length === 0) {
    throw new LabelRejected('label is unsigned')
  }
  const label = raw as unknown as Omit<VerifiedLabel, 'neg'> & { neg?: boolean }
  if (label.src !== labeler) {
    throw new LabelRejected(`label src ${label.src} is not the labeler ${labeler}`)
  }
  if (!label.uri.startsWith('at://') && !label.uri.startsWith('did:')) {
    throw new LabelRejected(`label subject ${label.uri} is not an AT-URI or DID`)
  }
  if (Number.isNaN(Date.parse(label.cts))) throw new LabelRejected('label cts is not a date')
  if (label.exp !== undefined && Number.isNaN(Date.parse(label.exp))) {
    throw new LabelRejected('label exp is not a date')
  }

  let valid: boolean
  try {
    valid = await verifySignature(signingKey, encode(unsigned as LexValue), sig)
  } catch {
    valid = false
  }
  if (!valid) throw new BadLabelSignature('label signature does not verify')

  return {
    ...(label.ver === undefined ? {} : { ver: label.ver }),
    src: label.src,
    uri: label.uri,
    ...(label.cid === undefined ? {} : { cid: label.cid }),
    val: label.val,
    neg: label.neg === true,
    cts: label.cts,
    ...(label.exp === undefined ? {} : { exp: label.exp }),
    sig,
  }
}
