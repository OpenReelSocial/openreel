/**
 * GENERATED CODE - DO NOT MODIFY
 */
import {
  XrpcClient,
  type FetchHandler,
  type FetchHandlerOptions,
} from '@atproto/xrpc'
import { schemas } from './lexicons.js'
import { CID } from 'multiformats/cid'
import { type OmitKey, type Un$Typed } from './util.js'
import * as ComAtprotoAdminDefs from './types/com/atproto/admin/defs.js'
import * as ComAtprotoAdminGetAccountInfos from './types/com/atproto/admin/getAccountInfos.js'
import * as ComAtprotoAdminUpdateSubjectStatus from './types/com/atproto/admin/updateSubjectStatus.js'
import * as ComAtprotoLabelDefs from './types/com/atproto/label/defs.js'
import * as ComAtprotoRepoCreateRecord from './types/com/atproto/repo/createRecord.js'
import * as ComAtprotoRepoDefs from './types/com/atproto/repo/defs.js'
import * as ComAtprotoRepoDeleteRecord from './types/com/atproto/repo/deleteRecord.js'
import * as ComAtprotoRepoGetRecord from './types/com/atproto/repo/getRecord.js'
import * as ComAtprotoRepoListRecords from './types/com/atproto/repo/listRecords.js'
import * as ComAtprotoRepoPutRecord from './types/com/atproto/repo/putRecord.js'
import * as ComAtprotoRepoStrongRef from './types/com/atproto/repo/strongRef.js'
import * as ComAtprotoServerDefs from './types/com/atproto/server/defs.js'
import * as SocialOpenreelActorDefs from './types/social/openreel/actor/defs.js'
import * as SocialOpenreelActorGetProfile from './types/social/openreel/actor/getProfile.js'
import * as SocialOpenreelEngagementCompletionRate from './types/social/openreel/engagement/completionRate.js'
import * as SocialOpenreelEngagementLike from './types/social/openreel/engagement/like.js'
import * as SocialOpenreelEngagementWatchEvent from './types/social/openreel/engagement/watchEvent.js'
import * as SocialOpenreelFeedDefs from './types/social/openreel/feed/defs.js'
import * as SocialOpenreelFeedDescribeFeedGenerator from './types/social/openreel/feed/describeFeedGenerator.js'
import * as SocialOpenreelFeedGenerator from './types/social/openreel/feed/generator.js'
import * as SocialOpenreelFeedGetAuthorFeed from './types/social/openreel/feed/getAuthorFeed.js'
import * as SocialOpenreelFeedGetFeed from './types/social/openreel/feed/getFeed.js'
import * as SocialOpenreelFeedGetFeedSkeleton from './types/social/openreel/feed/getFeedSkeleton.js'
import * as SocialOpenreelFeedGetSuggestedFeeds from './types/social/openreel/feed/getSuggestedFeeds.js'
import * as SocialOpenreelGraphDefs from './types/social/openreel/graph/defs.js'
import * as SocialOpenreelGraphGetRelationships from './types/social/openreel/graph/getRelationships.js'
import * as SocialOpenreelVideoComment from './types/social/openreel/video/comment.js'
import * as SocialOpenreelVideoDefs from './types/social/openreel/video/defs.js'
import * as SocialOpenreelVideoGetComments from './types/social/openreel/video/getComments.js'
import * as SocialOpenreelVideoGetModerationStates from './types/social/openreel/video/getModerationStates.js'
import * as SocialOpenreelVideoPost from './types/social/openreel/video/post.js'

export * as ComAtprotoAdminDefs from './types/com/atproto/admin/defs.js'
export * as ComAtprotoAdminGetAccountInfos from './types/com/atproto/admin/getAccountInfos.js'
export * as ComAtprotoAdminUpdateSubjectStatus from './types/com/atproto/admin/updateSubjectStatus.js'
export * as ComAtprotoLabelDefs from './types/com/atproto/label/defs.js'
export * as ComAtprotoRepoCreateRecord from './types/com/atproto/repo/createRecord.js'
export * as ComAtprotoRepoDefs from './types/com/atproto/repo/defs.js'
export * as ComAtprotoRepoDeleteRecord from './types/com/atproto/repo/deleteRecord.js'
export * as ComAtprotoRepoGetRecord from './types/com/atproto/repo/getRecord.js'
export * as ComAtprotoRepoListRecords from './types/com/atproto/repo/listRecords.js'
export * as ComAtprotoRepoPutRecord from './types/com/atproto/repo/putRecord.js'
export * as ComAtprotoRepoStrongRef from './types/com/atproto/repo/strongRef.js'
export * as ComAtprotoServerDefs from './types/com/atproto/server/defs.js'
export * as SocialOpenreelActorDefs from './types/social/openreel/actor/defs.js'
export * as SocialOpenreelActorGetProfile from './types/social/openreel/actor/getProfile.js'
export * as SocialOpenreelEngagementCompletionRate from './types/social/openreel/engagement/completionRate.js'
export * as SocialOpenreelEngagementLike from './types/social/openreel/engagement/like.js'
export * as SocialOpenreelEngagementWatchEvent from './types/social/openreel/engagement/watchEvent.js'
export * as SocialOpenreelFeedDefs from './types/social/openreel/feed/defs.js'
export * as SocialOpenreelFeedDescribeFeedGenerator from './types/social/openreel/feed/describeFeedGenerator.js'
export * as SocialOpenreelFeedGenerator from './types/social/openreel/feed/generator.js'
export * as SocialOpenreelFeedGetAuthorFeed from './types/social/openreel/feed/getAuthorFeed.js'
export * as SocialOpenreelFeedGetFeed from './types/social/openreel/feed/getFeed.js'
export * as SocialOpenreelFeedGetFeedSkeleton from './types/social/openreel/feed/getFeedSkeleton.js'
export * as SocialOpenreelFeedGetSuggestedFeeds from './types/social/openreel/feed/getSuggestedFeeds.js'
export * as SocialOpenreelGraphDefs from './types/social/openreel/graph/defs.js'
export * as SocialOpenreelGraphGetRelationships from './types/social/openreel/graph/getRelationships.js'
export * as SocialOpenreelVideoComment from './types/social/openreel/video/comment.js'
export * as SocialOpenreelVideoDefs from './types/social/openreel/video/defs.js'
export * as SocialOpenreelVideoGetComments from './types/social/openreel/video/getComments.js'
export * as SocialOpenreelVideoGetModerationStates from './types/social/openreel/video/getModerationStates.js'
export * as SocialOpenreelVideoPost from './types/social/openreel/video/post.js'

export class AtpBaseClient extends XrpcClient {
  com: ComNS
  social: SocialNS

  constructor(options: FetchHandler | FetchHandlerOptions) {
    super(options, schemas)
    this.com = new ComNS(this)
    this.social = new SocialNS(this)
  }

  /** @deprecated use `this` instead */
  get xrpc(): XrpcClient {
    return this
  }
}

export class ComNS {
  _client: XrpcClient
  atproto: ComAtprotoNS

  constructor(client: XrpcClient) {
    this._client = client
    this.atproto = new ComAtprotoNS(client)
  }
}

export class ComAtprotoNS {
  _client: XrpcClient
  admin: ComAtprotoAdminNS
  repo: ComAtprotoRepoNS

  constructor(client: XrpcClient) {
    this._client = client
    this.admin = new ComAtprotoAdminNS(client)
    this.repo = new ComAtprotoRepoNS(client)
  }
}

export class ComAtprotoAdminNS {
  _client: XrpcClient

  constructor(client: XrpcClient) {
    this._client = client
  }

  getAccountInfos(
    params?: ComAtprotoAdminGetAccountInfos.QueryParams,
    opts?: ComAtprotoAdminGetAccountInfos.CallOptions,
  ): Promise<ComAtprotoAdminGetAccountInfos.Response> {
    return this._client.call(
      'com.atproto.admin.getAccountInfos',
      params,
      undefined,
      opts,
    )
  }

  updateSubjectStatus(
    data?: ComAtprotoAdminUpdateSubjectStatus.InputSchema,
    opts?: ComAtprotoAdminUpdateSubjectStatus.CallOptions,
  ): Promise<ComAtprotoAdminUpdateSubjectStatus.Response> {
    return this._client.call(
      'com.atproto.admin.updateSubjectStatus',
      opts?.qp,
      data,
      opts,
    )
  }
}

export class ComAtprotoRepoNS {
  _client: XrpcClient

  constructor(client: XrpcClient) {
    this._client = client
  }

  createRecord(
    data?: ComAtprotoRepoCreateRecord.InputSchema,
    opts?: ComAtprotoRepoCreateRecord.CallOptions,
  ): Promise<ComAtprotoRepoCreateRecord.Response> {
    return this._client
      .call('com.atproto.repo.createRecord', opts?.qp, data, opts)
      .catch((e) => {
        throw ComAtprotoRepoCreateRecord.toKnownErr(e)
      })
  }

  deleteRecord(
    data?: ComAtprotoRepoDeleteRecord.InputSchema,
    opts?: ComAtprotoRepoDeleteRecord.CallOptions,
  ): Promise<ComAtprotoRepoDeleteRecord.Response> {
    return this._client
      .call('com.atproto.repo.deleteRecord', opts?.qp, data, opts)
      .catch((e) => {
        throw ComAtprotoRepoDeleteRecord.toKnownErr(e)
      })
  }

  getRecord(
    params?: ComAtprotoRepoGetRecord.QueryParams,
    opts?: ComAtprotoRepoGetRecord.CallOptions,
  ): Promise<ComAtprotoRepoGetRecord.Response> {
    return this._client
      .call('com.atproto.repo.getRecord', params, undefined, opts)
      .catch((e) => {
        throw ComAtprotoRepoGetRecord.toKnownErr(e)
      })
  }

  listRecords(
    params?: ComAtprotoRepoListRecords.QueryParams,
    opts?: ComAtprotoRepoListRecords.CallOptions,
  ): Promise<ComAtprotoRepoListRecords.Response> {
    return this._client.call(
      'com.atproto.repo.listRecords',
      params,
      undefined,
      opts,
    )
  }

  putRecord(
    data?: ComAtprotoRepoPutRecord.InputSchema,
    opts?: ComAtprotoRepoPutRecord.CallOptions,
  ): Promise<ComAtprotoRepoPutRecord.Response> {
    return this._client
      .call('com.atproto.repo.putRecord', opts?.qp, data, opts)
      .catch((e) => {
        throw ComAtprotoRepoPutRecord.toKnownErr(e)
      })
  }
}

export class SocialNS {
  _client: XrpcClient
  openreel: SocialOpenreelNS

  constructor(client: XrpcClient) {
    this._client = client
    this.openreel = new SocialOpenreelNS(client)
  }
}

export class SocialOpenreelNS {
  _client: XrpcClient
  actor: SocialOpenreelActorNS
  engagement: SocialOpenreelEngagementNS
  feed: SocialOpenreelFeedNS
  graph: SocialOpenreelGraphNS
  video: SocialOpenreelVideoNS

  constructor(client: XrpcClient) {
    this._client = client
    this.actor = new SocialOpenreelActorNS(client)
    this.engagement = new SocialOpenreelEngagementNS(client)
    this.feed = new SocialOpenreelFeedNS(client)
    this.graph = new SocialOpenreelGraphNS(client)
    this.video = new SocialOpenreelVideoNS(client)
  }
}

export class SocialOpenreelActorNS {
  _client: XrpcClient

  constructor(client: XrpcClient) {
    this._client = client
  }

  getProfile(
    params?: SocialOpenreelActorGetProfile.QueryParams,
    opts?: SocialOpenreelActorGetProfile.CallOptions,
  ): Promise<SocialOpenreelActorGetProfile.Response> {
    return this._client
      .call('social.openreel.actor.getProfile', params, undefined, opts)
      .catch((e) => {
        throw SocialOpenreelActorGetProfile.toKnownErr(e)
      })
  }
}

export class SocialOpenreelEngagementNS {
  _client: XrpcClient
  like: SocialOpenreelEngagementLikeRecord
  watchEvent: SocialOpenreelEngagementWatchEventRecord

  constructor(client: XrpcClient) {
    this._client = client
    this.like = new SocialOpenreelEngagementLikeRecord(client)
    this.watchEvent = new SocialOpenreelEngagementWatchEventRecord(client)
  }
}

export class SocialOpenreelEngagementLikeRecord {
  _client: XrpcClient

  constructor(client: XrpcClient) {
    this._client = client
  }

  async list(
    params: OmitKey<ComAtprotoRepoListRecords.QueryParams, 'collection'>,
  ): Promise<{
    cursor?: string
    records: { uri: string; value: SocialOpenreelEngagementLike.Record }[]
  }> {
    const res = await this._client.call('com.atproto.repo.listRecords', {
      collection: 'social.openreel.engagement.like',
      ...params,
    })
    return res.data
  }

  async get(
    params: OmitKey<ComAtprotoRepoGetRecord.QueryParams, 'collection'>,
  ): Promise<{
    uri: string
    cid: string
    value: SocialOpenreelEngagementLike.Record
  }> {
    const res = await this._client.call('com.atproto.repo.getRecord', {
      collection: 'social.openreel.engagement.like',
      ...params,
    })
    return res.data
  }

  async create(
    params: OmitKey<
      ComAtprotoRepoCreateRecord.InputSchema,
      'collection' | 'record'
    >,
    record: Un$Typed<SocialOpenreelEngagementLike.Record>,
    headers?: Record<string, string>,
  ): Promise<{ uri: string; cid: string }> {
    const collection = 'social.openreel.engagement.like'
    const res = await this._client.call(
      'com.atproto.repo.createRecord',
      undefined,
      { collection, ...params, record: { ...record, $type: collection } },
      { encoding: 'application/json', headers },
    )
    return res.data
  }

  async put(
    params: OmitKey<
      ComAtprotoRepoPutRecord.InputSchema,
      'collection' | 'record'
    >,
    record: Un$Typed<SocialOpenreelEngagementLike.Record>,
    headers?: Record<string, string>,
  ): Promise<{ uri: string; cid: string }> {
    const collection = 'social.openreel.engagement.like'
    const res = await this._client.call(
      'com.atproto.repo.putRecord',
      undefined,
      { collection, ...params, record: { ...record, $type: collection } },
      { encoding: 'application/json', headers },
    )
    return res.data
  }

  async delete(
    params: OmitKey<ComAtprotoRepoDeleteRecord.InputSchema, 'collection'>,
    headers?: Record<string, string>,
  ): Promise<void> {
    await this._client.call(
      'com.atproto.repo.deleteRecord',
      undefined,
      { collection: 'social.openreel.engagement.like', ...params },
      { headers },
    )
  }
}

export class SocialOpenreelEngagementWatchEventRecord {
  _client: XrpcClient

  constructor(client: XrpcClient) {
    this._client = client
  }

  async list(
    params: OmitKey<ComAtprotoRepoListRecords.QueryParams, 'collection'>,
  ): Promise<{
    cursor?: string
    records: { uri: string; value: SocialOpenreelEngagementWatchEvent.Record }[]
  }> {
    const res = await this._client.call('com.atproto.repo.listRecords', {
      collection: 'social.openreel.engagement.watchEvent',
      ...params,
    })
    return res.data
  }

  async get(
    params: OmitKey<ComAtprotoRepoGetRecord.QueryParams, 'collection'>,
  ): Promise<{
    uri: string
    cid: string
    value: SocialOpenreelEngagementWatchEvent.Record
  }> {
    const res = await this._client.call('com.atproto.repo.getRecord', {
      collection: 'social.openreel.engagement.watchEvent',
      ...params,
    })
    return res.data
  }

  async create(
    params: OmitKey<
      ComAtprotoRepoCreateRecord.InputSchema,
      'collection' | 'record'
    >,
    record: Un$Typed<SocialOpenreelEngagementWatchEvent.Record>,
    headers?: Record<string, string>,
  ): Promise<{ uri: string; cid: string }> {
    const collection = 'social.openreel.engagement.watchEvent'
    const res = await this._client.call(
      'com.atproto.repo.createRecord',
      undefined,
      { collection, ...params, record: { ...record, $type: collection } },
      { encoding: 'application/json', headers },
    )
    return res.data
  }

  async put(
    params: OmitKey<
      ComAtprotoRepoPutRecord.InputSchema,
      'collection' | 'record'
    >,
    record: Un$Typed<SocialOpenreelEngagementWatchEvent.Record>,
    headers?: Record<string, string>,
  ): Promise<{ uri: string; cid: string }> {
    const collection = 'social.openreel.engagement.watchEvent'
    const res = await this._client.call(
      'com.atproto.repo.putRecord',
      undefined,
      { collection, ...params, record: { ...record, $type: collection } },
      { encoding: 'application/json', headers },
    )
    return res.data
  }

  async delete(
    params: OmitKey<ComAtprotoRepoDeleteRecord.InputSchema, 'collection'>,
    headers?: Record<string, string>,
  ): Promise<void> {
    await this._client.call(
      'com.atproto.repo.deleteRecord',
      undefined,
      { collection: 'social.openreel.engagement.watchEvent', ...params },
      { headers },
    )
  }
}

export class SocialOpenreelFeedNS {
  _client: XrpcClient
  generator: SocialOpenreelFeedGeneratorRecord

  constructor(client: XrpcClient) {
    this._client = client
    this.generator = new SocialOpenreelFeedGeneratorRecord(client)
  }

  describeFeedGenerator(
    params?: SocialOpenreelFeedDescribeFeedGenerator.QueryParams,
    opts?: SocialOpenreelFeedDescribeFeedGenerator.CallOptions,
  ): Promise<SocialOpenreelFeedDescribeFeedGenerator.Response> {
    return this._client.call(
      'social.openreel.feed.describeFeedGenerator',
      params,
      undefined,
      opts,
    )
  }

  getAuthorFeed(
    params?: SocialOpenreelFeedGetAuthorFeed.QueryParams,
    opts?: SocialOpenreelFeedGetAuthorFeed.CallOptions,
  ): Promise<SocialOpenreelFeedGetAuthorFeed.Response> {
    return this._client
      .call('social.openreel.feed.getAuthorFeed', params, undefined, opts)
      .catch((e) => {
        throw SocialOpenreelFeedGetAuthorFeed.toKnownErr(e)
      })
  }

  getFeed(
    params?: SocialOpenreelFeedGetFeed.QueryParams,
    opts?: SocialOpenreelFeedGetFeed.CallOptions,
  ): Promise<SocialOpenreelFeedGetFeed.Response> {
    return this._client
      .call('social.openreel.feed.getFeed', params, undefined, opts)
      .catch((e) => {
        throw SocialOpenreelFeedGetFeed.toKnownErr(e)
      })
  }

  getFeedSkeleton(
    params?: SocialOpenreelFeedGetFeedSkeleton.QueryParams,
    opts?: SocialOpenreelFeedGetFeedSkeleton.CallOptions,
  ): Promise<SocialOpenreelFeedGetFeedSkeleton.Response> {
    return this._client
      .call('social.openreel.feed.getFeedSkeleton', params, undefined, opts)
      .catch((e) => {
        throw SocialOpenreelFeedGetFeedSkeleton.toKnownErr(e)
      })
  }

  getSuggestedFeeds(
    params?: SocialOpenreelFeedGetSuggestedFeeds.QueryParams,
    opts?: SocialOpenreelFeedGetSuggestedFeeds.CallOptions,
  ): Promise<SocialOpenreelFeedGetSuggestedFeeds.Response> {
    return this._client.call(
      'social.openreel.feed.getSuggestedFeeds',
      params,
      undefined,
      opts,
    )
  }
}

export class SocialOpenreelFeedGeneratorRecord {
  _client: XrpcClient

  constructor(client: XrpcClient) {
    this._client = client
  }

  async list(
    params: OmitKey<ComAtprotoRepoListRecords.QueryParams, 'collection'>,
  ): Promise<{
    cursor?: string
    records: { uri: string; value: SocialOpenreelFeedGenerator.Record }[]
  }> {
    const res = await this._client.call('com.atproto.repo.listRecords', {
      collection: 'social.openreel.feed.generator',
      ...params,
    })
    return res.data
  }

  async get(
    params: OmitKey<ComAtprotoRepoGetRecord.QueryParams, 'collection'>,
  ): Promise<{
    uri: string
    cid: string
    value: SocialOpenreelFeedGenerator.Record
  }> {
    const res = await this._client.call('com.atproto.repo.getRecord', {
      collection: 'social.openreel.feed.generator',
      ...params,
    })
    return res.data
  }

  async create(
    params: OmitKey<
      ComAtprotoRepoCreateRecord.InputSchema,
      'collection' | 'record'
    >,
    record: Un$Typed<SocialOpenreelFeedGenerator.Record>,
    headers?: Record<string, string>,
  ): Promise<{ uri: string; cid: string }> {
    const collection = 'social.openreel.feed.generator'
    const res = await this._client.call(
      'com.atproto.repo.createRecord',
      undefined,
      { collection, ...params, record: { ...record, $type: collection } },
      { encoding: 'application/json', headers },
    )
    return res.data
  }

  async put(
    params: OmitKey<
      ComAtprotoRepoPutRecord.InputSchema,
      'collection' | 'record'
    >,
    record: Un$Typed<SocialOpenreelFeedGenerator.Record>,
    headers?: Record<string, string>,
  ): Promise<{ uri: string; cid: string }> {
    const collection = 'social.openreel.feed.generator'
    const res = await this._client.call(
      'com.atproto.repo.putRecord',
      undefined,
      { collection, ...params, record: { ...record, $type: collection } },
      { encoding: 'application/json', headers },
    )
    return res.data
  }

  async delete(
    params: OmitKey<ComAtprotoRepoDeleteRecord.InputSchema, 'collection'>,
    headers?: Record<string, string>,
  ): Promise<void> {
    await this._client.call(
      'com.atproto.repo.deleteRecord',
      undefined,
      { collection: 'social.openreel.feed.generator', ...params },
      { headers },
    )
  }
}

export class SocialOpenreelGraphNS {
  _client: XrpcClient

  constructor(client: XrpcClient) {
    this._client = client
  }

  getRelationships(
    params?: SocialOpenreelGraphGetRelationships.QueryParams,
    opts?: SocialOpenreelGraphGetRelationships.CallOptions,
  ): Promise<SocialOpenreelGraphGetRelationships.Response> {
    return this._client
      .call('social.openreel.graph.getRelationships', params, undefined, opts)
      .catch((e) => {
        throw SocialOpenreelGraphGetRelationships.toKnownErr(e)
      })
  }
}

export class SocialOpenreelVideoNS {
  _client: XrpcClient
  comment: SocialOpenreelVideoCommentRecord
  post: SocialOpenreelVideoPostRecord

  constructor(client: XrpcClient) {
    this._client = client
    this.comment = new SocialOpenreelVideoCommentRecord(client)
    this.post = new SocialOpenreelVideoPostRecord(client)
  }

  getComments(
    params?: SocialOpenreelVideoGetComments.QueryParams,
    opts?: SocialOpenreelVideoGetComments.CallOptions,
  ): Promise<SocialOpenreelVideoGetComments.Response> {
    return this._client
      .call('social.openreel.video.getComments', params, undefined, opts)
      .catch((e) => {
        throw SocialOpenreelVideoGetComments.toKnownErr(e)
      })
  }

  getModerationStates(
    params?: SocialOpenreelVideoGetModerationStates.QueryParams,
    opts?: SocialOpenreelVideoGetModerationStates.CallOptions,
  ): Promise<SocialOpenreelVideoGetModerationStates.Response> {
    return this._client
      .call(
        'social.openreel.video.getModerationStates',
        params,
        undefined,
        opts,
      )
      .catch((e) => {
        throw SocialOpenreelVideoGetModerationStates.toKnownErr(e)
      })
  }
}

export class SocialOpenreelVideoCommentRecord {
  _client: XrpcClient

  constructor(client: XrpcClient) {
    this._client = client
  }

  async list(
    params: OmitKey<ComAtprotoRepoListRecords.QueryParams, 'collection'>,
  ): Promise<{
    cursor?: string
    records: { uri: string; value: SocialOpenreelVideoComment.Record }[]
  }> {
    const res = await this._client.call('com.atproto.repo.listRecords', {
      collection: 'social.openreel.video.comment',
      ...params,
    })
    return res.data
  }

  async get(
    params: OmitKey<ComAtprotoRepoGetRecord.QueryParams, 'collection'>,
  ): Promise<{
    uri: string
    cid: string
    value: SocialOpenreelVideoComment.Record
  }> {
    const res = await this._client.call('com.atproto.repo.getRecord', {
      collection: 'social.openreel.video.comment',
      ...params,
    })
    return res.data
  }

  async create(
    params: OmitKey<
      ComAtprotoRepoCreateRecord.InputSchema,
      'collection' | 'record'
    >,
    record: Un$Typed<SocialOpenreelVideoComment.Record>,
    headers?: Record<string, string>,
  ): Promise<{ uri: string; cid: string }> {
    const collection = 'social.openreel.video.comment'
    const res = await this._client.call(
      'com.atproto.repo.createRecord',
      undefined,
      { collection, ...params, record: { ...record, $type: collection } },
      { encoding: 'application/json', headers },
    )
    return res.data
  }

  async put(
    params: OmitKey<
      ComAtprotoRepoPutRecord.InputSchema,
      'collection' | 'record'
    >,
    record: Un$Typed<SocialOpenreelVideoComment.Record>,
    headers?: Record<string, string>,
  ): Promise<{ uri: string; cid: string }> {
    const collection = 'social.openreel.video.comment'
    const res = await this._client.call(
      'com.atproto.repo.putRecord',
      undefined,
      { collection, ...params, record: { ...record, $type: collection } },
      { encoding: 'application/json', headers },
    )
    return res.data
  }

  async delete(
    params: OmitKey<ComAtprotoRepoDeleteRecord.InputSchema, 'collection'>,
    headers?: Record<string, string>,
  ): Promise<void> {
    await this._client.call(
      'com.atproto.repo.deleteRecord',
      undefined,
      { collection: 'social.openreel.video.comment', ...params },
      { headers },
    )
  }
}

export class SocialOpenreelVideoPostRecord {
  _client: XrpcClient

  constructor(client: XrpcClient) {
    this._client = client
  }

  async list(
    params: OmitKey<ComAtprotoRepoListRecords.QueryParams, 'collection'>,
  ): Promise<{
    cursor?: string
    records: { uri: string; value: SocialOpenreelVideoPost.Record }[]
  }> {
    const res = await this._client.call('com.atproto.repo.listRecords', {
      collection: 'social.openreel.video.post',
      ...params,
    })
    return res.data
  }

  async get(
    params: OmitKey<ComAtprotoRepoGetRecord.QueryParams, 'collection'>,
  ): Promise<{
    uri: string
    cid: string
    value: SocialOpenreelVideoPost.Record
  }> {
    const res = await this._client.call('com.atproto.repo.getRecord', {
      collection: 'social.openreel.video.post',
      ...params,
    })
    return res.data
  }

  async create(
    params: OmitKey<
      ComAtprotoRepoCreateRecord.InputSchema,
      'collection' | 'record'
    >,
    record: Un$Typed<SocialOpenreelVideoPost.Record>,
    headers?: Record<string, string>,
  ): Promise<{ uri: string; cid: string }> {
    const collection = 'social.openreel.video.post'
    const res = await this._client.call(
      'com.atproto.repo.createRecord',
      undefined,
      { collection, ...params, record: { ...record, $type: collection } },
      { encoding: 'application/json', headers },
    )
    return res.data
  }

  async put(
    params: OmitKey<
      ComAtprotoRepoPutRecord.InputSchema,
      'collection' | 'record'
    >,
    record: Un$Typed<SocialOpenreelVideoPost.Record>,
    headers?: Record<string, string>,
  ): Promise<{ uri: string; cid: string }> {
    const collection = 'social.openreel.video.post'
    const res = await this._client.call(
      'com.atproto.repo.putRecord',
      undefined,
      { collection, ...params, record: { ...record, $type: collection } },
      { encoding: 'application/json', headers },
    )
    return res.data
  }

  async delete(
    params: OmitKey<ComAtprotoRepoDeleteRecord.InputSchema, 'collection'>,
    headers?: Record<string, string>,
  ): Promise<void> {
    await this._client.call(
      'com.atproto.repo.deleteRecord',
      undefined,
      { collection: 'social.openreel.video.post', ...params },
      { headers },
    )
  }
}
