import { Secp256k1Keypair } from '@atproto/crypto'
import { createDb } from '@openreel/db'
import request from 'supertest'
import { beforeAll, describe, expect, it, vi } from 'vitest'

import { UPDATE_SUBJECT_STATUS } from '../src/admin.ts'
import { createApp, type AppViewDeps } from '../src/app.ts'
import { readConfig } from '../src/config.ts'
import { APPVIEW, MOD, modServiceFixture, type ModServiceFixture } from './mod-service-auth.ts'

const GET_ACCOUNT_INFOS = 'com.atproto.admin.getAccountInfos'
const GET_RECORD = 'com.atproto.repo.getRecord'
const PASSWORD = 'correct horse'
const AUTHOR = 'did:plc:author0000000000000000000'
const POST = `at://${AUTHOR}/social.openreel.video.post/3kposta`

/**
 * Who may call the moderation-service methods, without a database: every
 * refusal is answered before the index is read, and updateSubjectStatus
 * drives a stub. What the methods return and what a takedown removes is in
 * mod-service.integration.test.ts.
 */
function app(overrides: Partial<AppViewDeps> = {}) {
  const takedowns = {
    takedown: vi.fn(() => Promise.resolve()),
    liftTakedown: vi.fn(() => Promise.resolve()),
  }
  const express = createApp({
    // Never connects: these requests are refused before any query.
    db: createDb('postgres://nobody:nothing@203.0.113.1:1/none'),
    skeleton: {
      getFeedSkeleton: () => Promise.resolve({ feed: [] }),
      describeFeeds: () => Promise.resolve([]),
    },
    defaultFeedUri: 'at://openreel.social/social.openreel.feed.generator/recent',
    mediaPublicUrl: 'https://media.test',
    takedowns,
    ...overrides,
  })
  return { express, takedowns }
}

describe('moderation service auth on the AppView', () => {
  let mod: ModServiceFixture

  beforeAll(async () => {
    mod = await modServiceFixture()
  })

  const takedownBody = {
    subject: { uri: POST, cid: 'bafy' },
    takedown: { applied: true, ref: 'r' },
  }

  it('applies and reverses a takedown pushed by the moderation service', async () => {
    const { express, takedowns } = app({ modService: mod.auth, adminPassword: PASSWORD })
    const apply = await request(express)
      .post(`/xrpc/${UPDATE_SUBJECT_STATUS}`)
      .set('authorization', `Bearer ${await mod.jwt(UPDATE_SUBJECT_STATUS)}`)
      .send({
        subject: { $type: 'com.atproto.admin.defs#repoRef', did: AUTHOR },
        takedown: { applied: true, ref: 'ozone-1' },
      })
    expect(apply.status).toBe(200)
    expect(takedowns.takedown).toHaveBeenCalledWith(AUTHOR, 'ozone-1')

    const reverse = await request(express)
      .post(`/xrpc/${UPDATE_SUBJECT_STATUS}`)
      .set('authorization', `Bearer ${await mod.jwt(UPDATE_SUBJECT_STATUS)}`)
      .send({
        subject: { $type: 'com.atproto.repo.strongRef', uri: POST, cid: 'bafy' },
        takedown: { applied: false },
      })
    expect(reverse.status).toBe(200)
    expect(takedowns.liftTakedown).toHaveBeenCalledWith(POST)
  })

  it('still accepts the admin password beside service auth', async () => {
    const { express, takedowns } = app({ modService: mod.auth, adminPassword: PASSWORD })
    const res = await request(express)
      .post(`/xrpc/${UPDATE_SUBJECT_STATUS}`)
      .auth('admin', PASSWORD)
      .send(takedownBody)
    expect(res.status).toBe(200)
    expect(takedowns.takedown).toHaveBeenCalledWith(POST, 'r')
  })

  it('accepts service auth with no admin password configured, and Basic auth then fails', async () => {
    const { express, takedowns } = app({ modService: mod.auth })
    const basic = await request(express)
      .post(`/xrpc/${UPDATE_SUBJECT_STATUS}`)
      .auth('admin', '')
      .send(takedownBody)
    expect(basic.status).toBe(401)
    const bearer = await request(express)
      .post(`/xrpc/${UPDATE_SUBJECT_STATUS}`)
      .set('authorization', `Bearer ${await mod.jwt(UPDATE_SUBJECT_STATUS)}`)
      .send(takedownBody)
    expect(bearer.status).toBe(200)
    expect(takedowns.takedown).toHaveBeenCalledOnce()
  })

  it('refuses a blob subject instead of taking down its account', async () => {
    const { express, takedowns } = app({ modService: mod.auth, adminPassword: PASSWORD })
    for (const subject of [
      { $type: 'com.atproto.admin.defs#repoBlobRef', did: AUTHOR, cid: 'bafkrei' },
      { did: AUTHOR, cid: 'bafkrei' },
    ]) {
      const res = await request(express)
        .post(`/xrpc/${UPDATE_SUBJECT_STATUS}`)
        .set('authorization', `Bearer ${await mod.jwt(UPDATE_SUBJECT_STATUS)}`)
        .send({ subject, takedown: { applied: true } })
      expect(res.status).toBe(400)
      const basic = await request(express)
        .post(`/xrpc/${UPDATE_SUBJECT_STATUS}`)
        .auth('admin', PASSWORD)
        .send({ subject, takedown: { applied: true } })
      expect(basic.status).toBe(400)
    }
    expect(takedowns.takedown).not.toHaveBeenCalled()
  })

  describe('refuses updateSubjectStatus', () => {
    it.each<[string, (m: ModServiceFixture) => Promise<string>, string]>([
      ['with no credentials', () => Promise.resolve(''), 'AuthRequired'],
      ['with a token for another method', (m) => m.jwt(GET_RECORD), 'BadJwtLexiconMethod'],
      [
        'with a token for another audience',
        (m) => m.jwt(UPDATE_SUBJECT_STATUS, { aud: 'did:web:pds.example.com' }),
        'BadJwtAudience',
      ],
      [
        'from an unlisted issuer',
        (m) => m.jwt(UPDATE_SUBJECT_STATUS, { iss: 'did:web:evil.example.com#atproto_labeler' }),
        'UntrustedIss',
      ],
      [
        'from an account rather than the service',
        (m) => m.jwt(UPDATE_SUBJECT_STATUS, { iss: AUTHOR }),
        'UntrustedIss',
      ],
      [
        'with an expired token',
        (m) => m.jwt(UPDATE_SUBJECT_STATUS, { exp: Math.floor(Date.now() / 1000) - 5 }),
        'JwtExpired',
      ],
      [
        'signed by another key',
        async (m) => m.jwt(UPDATE_SUBJECT_STATUS, {}, await Secp256k1Keypair.create()),
        'BadJwtSignature',
      ],
    ])('%s', async (_name, token, error) => {
      const { express, takedowns } = app({ modService: mod.auth, adminPassword: PASSWORD })
      const req = request(express).post(`/xrpc/${UPDATE_SUBJECT_STATUS}`)
      const value = await token(mod)
      if (value !== '') void req.set('authorization', `Bearer ${value}`)
      const res = await req.send(takedownBody)
      expect(res.status).toBe(401)
      expect(res.body).toMatchObject({ error })
      expect(takedowns.takedown).not.toHaveBeenCalled()
    })

    it('with a Bearer token when service auth is not configured', async () => {
      const { express, takedowns } = app({ adminPassword: PASSWORD })
      const res = await request(express)
        .post(`/xrpc/${UPDATE_SUBJECT_STATUS}`)
        .set('authorization', `Bearer ${await mod.jwt(UPDATE_SUBJECT_STATUS)}`)
        .send(takedownBody)
      expect(res.status).toBe(401)
      expect(takedowns.takedown).not.toHaveBeenCalled()
    })

    it('with a wrong password, even with service auth configured', async () => {
      const { express, takedowns } = app({ modService: mod.auth, adminPassword: PASSWORD })
      const res = await request(express)
        .post(`/xrpc/${UPDATE_SUBJECT_STATUS}`)
        .auth('admin', 'wrong')
        .send(takedownBody)
      expect(res.status).toBe(401)
      expect(takedowns.takedown).not.toHaveBeenCalled()
    })
  })

  describe.each([
    [GET_ACCOUNT_INFOS, { dids: AUTHOR }],
    [GET_RECORD, { repo: AUTHOR, collection: 'social.openreel.video.post', rkey: '3kposta' }],
  ])('%s', (method, query) => {
    it('is not offered without service auth configured', async () => {
      const { express } = app({ adminPassword: PASSWORD })
      const res = await request(express)
        .get(`/xrpc/${method}`)
        .query(query)
        .set('authorization', `Bearer ${await mod.jwt(method)}`)
      expect(res.status).toBe(501)
    })

    it('refuses anonymous callers, the admin password, and tokens for other methods', async () => {
      const { express } = app({ modService: mod.auth, adminPassword: PASSWORD })
      const anonymous = await request(express).get(`/xrpc/${method}`).query(query)
      expect(anonymous.status).toBe(401)
      const basic = await request(express)
        .get(`/xrpc/${method}`)
        .query(query)
        .auth('admin', PASSWORD)
      expect(basic.status).toBe(401)
      const other = await request(express)
        .get(`/xrpc/${method}`)
        .query(query)
        .set('authorization', `Bearer ${await mod.jwt(UPDATE_SUBJECT_STATUS)}`)
      expect(other.status).toBe(401)
      expect(other.body).toMatchObject({ error: 'BadJwtLexiconMethod' })
      const unlisted = await request(express)
        .get(`/xrpc/${method}`)
        .query(query)
        .set(
          'authorization',
          `Bearer ${await mod.jwt(method, { iss: 'did:web:evil.example.com#atproto_labeler' })}`,
        )
      expect(unlisted.status).toBe(401)
      expect(unlisted.body).toMatchObject({ error: 'UntrustedIss' })
    })
  })
})

describe('readConfig service auth settings', () => {
  const base = { DATABASE_URL: 'postgres://x' }

  it('is off by default', () => {
    expect(readConfig(base)).toMatchObject({ appviewDid: undefined, modServiceDids: [] })
  })

  it('reads the AppView DID and a list of moderation services', () => {
    expect(
      readConfig({
        ...base,
        APPVIEW_DID: APPVIEW,
        MOD_SERVICE_DIDS: ` ${MOD}, did:plc:ewvi7nxzyoun6zhxrhs64oiz `,
      }),
    ).toMatchObject({
      appviewDid: APPVIEW,
      modServiceDids: [MOD, 'did:plc:ewvi7nxzyoun6zhxrhs64oiz'],
    })
  })

  it('refuses moderation services without an AppView DID, and malformed DIDs', () => {
    expect(() => readConfig({ ...base, MOD_SERVICE_DIDS: MOD })).toThrow('APPVIEW_DID')
    for (const did of ['did:web:localhost%3A3000', 'did:web:10.0.0.1', 'mod.example.com']) {
      expect(() => readConfig({ ...base, APPVIEW_DID: APPVIEW, MOD_SERVICE_DIDS: did })).toThrow(
        'MOD_SERVICE_DIDS',
      )
    }
    expect(() => readConfig({ ...base, APPVIEW_DID: 'appview.example.com' })).toThrow()
  })
})
