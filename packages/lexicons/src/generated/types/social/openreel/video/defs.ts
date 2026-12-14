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
import type * as SocialOpenreelVideoPost from './post.js'
import type * as ComAtprotoLabelDefs from '../../../com/atproto/label/defs.js'

const is$typed = _is$typed,
  validate = _validate
const id = 'social.openreel.video.defs'

/** A video post hydrated by an AppView: the author's record plus derived, playable media. 'playlist' and 'thumbnail' are derived by the AppView from the record's video blob (author DID and blob CID); they are not part of the record. For a social.openreel.video.post they point at renditions the AppView's media pipeline produced; for a Bluesky video post (record $type app.bsky.feed.post) at the video service that already serves it, such as Bluesky's CDN. */
export interface PostView {
  $type?: 'social.openreel.video.defs#postView'
  uri: string
  cid: string
  author: AuthorView
  /** The post record as stored in the author's repository, with its $type: a social.openreel.video.post, or an app.bsky.feed.post whose embed is an app.bsky.embed.video (directly or as the media of an app.bsky.embed.recordWithMedia). Clients should show posts whose $type they do not recognize as unsupported rather than guess at their fields. */
  record: { [_ in string]: unknown }
  /** HLS multivariant playlist (.m3u8) for the video. */
  playlist: string
  /** Poster image shown before playback starts. */
  thumbnail?: string
  aspectRatio?: SocialOpenreelVideoPost.AspectRatio
  /** Duration of the transcoded video in milliseconds, as measured by the media pipeline. */
  durationMs?: number
  /** Number of accounts the AppView has seen like the post (social.openreel.engagement.like records). */
  likeCount?: number
  /** Number of comments (top-level and replies) the AppView has indexed on the post (social.openreel.video.comment records). */
  commentCount?: number
  indexedAt: string
  /** Moderation labels on the post or its author from the labelers the request asked for (atproto-accept-labelers), plus the author's self-labels. For a Bluesky video post, also those of Bluesky's moderation service, which the AppView always applies to them. Retracted (neg) and expired labels may be included; clients resolve them. */
  labels?: ComAtprotoLabelDefs.Label[]
  moderationState?: ModerationState
}

const hashPostView = 'postView'

export function isPostView<V>(v: V) {
  return is$typed(v, id, hashPostView)
}

export function validatePostView<V>(v: V) {
  return validate<PostView & V>(v, id, hashPostView)
}

/** A post's screening state, as shown to its author. 'pending': still processing, or not yet screened. 'approved': screened and labelled safe by the baseline labeler, so it can appear in discovery feeds. 'review': flagged by automated screening and waiting for a moderator. 'labeled': a moderator or the baseline labeler put a label on it (such as nsfw) instead of approving it; it is shown with that label but not in safe-only discovery. 'blocked': taken down, or hidden by the baseline labeler; it is not shown in feeds. 'failed': the video could not be processed or screened, and a moderator has been asked to look at it. Clients should treat a value they do not recognize as 'pending'. */
export type ModerationState =
  | 'pending'
  | 'approved'
  | 'review'
  | 'labeled'
  | 'blocked'
  | 'failed'
  | (string & {})

/** A comment hydrated by an AppView. */
export interface CommentView {
  $type?: 'social.openreel.video.defs#commentView'
  uri: string
  cid: string
  author: AuthorView
  /** The social.openreel.video.comment record as stored in the author's repository. */
  record: { [_ in string]: unknown }
  /** Replies the AppView has indexed. Only set on top-level comments. */
  replyCount?: number
  indexedAt: string
  /** Moderation labels on the comment or its author, as on postView. */
  labels?: ComAtprotoLabelDefs.Label[]
}

const hashCommentView = 'commentView'

export function isCommentView<V>(v: V) {
  return is$typed(v, id, hashCommentView)
}

export function validateCommentView<V>(v: V) {
  return validate<CommentView & V>(v, id, hashCommentView)
}

export interface AuthorView {
  $type?: 'social.openreel.video.defs#authorView'
  did: string
  /** Handle claimed in the author's DID document, if any. */
  handle?: string
}

const hashAuthorView = 'authorView'

export function isAuthorView<V>(v: V) {
  return is$typed(v, id, hashAuthorView)
}

export function validateAuthorView<V>(v: V) {
  return validate<AuthorView & V>(v, id, hashAuthorView)
}
