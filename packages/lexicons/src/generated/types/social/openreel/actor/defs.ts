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
const id = 'social.openreel.actor.defs'

/** An account as an AppView sees it, with follow counts. Mirrors app.bsky.actor.defs#profileViewDetailed; follows are app.bsky.graph.follow records, so follows written from any AT Protocol app count. */
export interface ProfileViewDetailed {
  $type?: 'social.openreel.actor.defs#profileViewDetailed'
  did: string
  /** Handle claimed in the account's DID document, if the AppView has resolved one. */
  handle?: string
  /** The account's chosen name, from its app.bsky.actor.profile record, when the AppView has read one. */
  displayName?: string
  /** URL of the account's avatar image, when the AppView has read one. */
  avatar?: string
  /** Number of accounts the AppView has seen follow this account. */
  followersCount?: number
  /** Number of accounts the AppView has seen this account follow. */
  followsCount?: number
}

const hashProfileViewDetailed = 'profileViewDetailed'

export function isProfileViewDetailed<V>(v: V) {
  return is$typed(v, id, hashProfileViewDetailed)
}

export function validateProfileViewDetailed<V>(v: V) {
  return validate<ProfileViewDetailed & V>(v, id, hashProfileViewDetailed)
}
