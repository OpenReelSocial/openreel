/**
 * GENERATED CODE - DO NOT MODIFY
 */
import { type HeadersMap, XRPCError } from '@atproto/xrpc'
import { type ValidationResult, BlobRef } from '@atproto/lexicon'
import { CID } from 'multiformats/cid'
import { validate as _validate } from '../../../../lexicons.js'
import {
  type $Typed,
  is$typed as _is$typed,
  type OmitKey,
} from '../../../../util.js'
import type * as SocialOpenreelVideoDefs from './defs.js'

const is$typed = _is$typed,
  validate = _validate
const id = 'social.openreel.video.getModerationStates'

export type QueryParams = {
  /** AT-URIs of the requester's video posts. */
  uris: string[]
}
export type InputSchema = undefined

export interface OutputSchema {
  states: PostState[]
}

export interface CallOptions {
  signal?: AbortSignal
  headers?: HeadersMap
}

export interface Response {
  success: boolean
  headers: HeadersMap
  data: OutputSchema
}

export class AuthenticationRequiredError extends XRPCError {
  constructor(src: XRPCError) {
    super(src.status, src.error, src.message, src.headers, { cause: src })
  }
}

export function toKnownErr(e: any) {
  if (e instanceof XRPCError) {
    if (e.error === 'AuthenticationRequired')
      return new AuthenticationRequiredError(e)
  }

  return e
}

export interface PostState {
  $type?: 'social.openreel.video.getModerationStates#postState'
  uri: string
  state: SocialOpenreelVideoDefs.ModerationState
}

const hashPostState = 'postState'

export function isPostState<V>(v: V) {
  return is$typed(v, id, hashPostState)
}

export function validatePostState<V>(v: V) {
  return validate<PostState & V>(v, id, hashPostState)
}
