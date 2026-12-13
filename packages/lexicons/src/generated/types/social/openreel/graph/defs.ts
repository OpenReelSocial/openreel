/**
 * GENERATED CODE - DO NOT MODIFY
 */
import { type ValidationResult, BlobRef } from '@atproto/lexicon'
import { CID } from 'multiformats/cid'
import { validate as _validate } from '../../../../lexicons.js'
import {
  type $Typed,
  is$typed as _is$typed,
  type OmitKey,
} from '../../../../util.js'

const is$typed = _is$typed,
  validate = _validate
const id = 'social.openreel.graph.defs'

/** The follows between an actor and one other account. Mirrors app.bsky.graph.defs#relationship. */
export interface Relationship {
  $type?: 'social.openreel.graph.defs#relationship'
  did: string
  /** If the actor follows this DID, the AT-URI of the actor's app.bsky.graph.follow record. */
  following?: string
  /** If this DID follows the actor, the AT-URI of its app.bsky.graph.follow record. */
  followedBy?: string
}

const hashRelationship = 'relationship'

export function isRelationship<V>(v: V) {
  return is$typed(v, id, hashRelationship)
}

export function validateRelationship<V>(v: V) {
  return validate<Relationship & V>(v, id, hashRelationship)
}

/** A handle the AppView has not seen. Mirrors app.bsky.graph.defs#notFoundActor. */
export interface NotFoundActor {
  $type?: 'social.openreel.graph.defs#notFoundActor'
  actor: string
  notFound: true
}

const hashNotFoundActor = 'notFoundActor'

export function isNotFoundActor<V>(v: V) {
  return is$typed(v, id, hashNotFoundActor)
}

export function validateNotFoundActor<V>(v: V) {
  return validate<NotFoundActor & V>(v, id, hashNotFoundActor)
}
