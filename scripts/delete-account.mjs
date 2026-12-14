#!/usr/bin/env node
// Deletes an account from one of our PDSs at the account holder's request
// (ADR-0016), and waits for the AppView to purge it:
//
//   DID=did:plc:... CONFIRM=did:plc:... make delete-account
//
// CONFIRM must repeat the DID. The script shows the account's handle, calls
// com.atproto.admin.deleteAccount on the PDS, which deletes the repository,
// its blobs, and the account (email, password, sessions, app passwords) and
// announces the deletion on the firehose. The AppView purges what it indexed
// from the account (posts, comments, likes, watch events, follows, handle)
// when that event reaches it through the relay and Jetstream, and queues the
// account's renditions for removal from storage and the CDN. The script then
// polls the AppView until the account's profile is gone (WAIT_SECONDS,
// default 120).
//
// What it does not remove is printed at the end (backups, Ozone's records,
// the DID's PLC history); infra/README.md has the procedure.
//
// Against the shared AWS environment, with the admin password read from
// Parameter Store (never printed):
//   AWS_PROFILE=openreel-dev PUBLIC_URL=https://dev.openreel.social DID=... CONFIRM=... make delete-account
// For the second PDS, set PUBLIC_URL=https://pds2.dev.openreel.social,
// APPVIEW_URL=https://dev.openreel.social/appview, and PDS_ADMIN_PASSWORD to
// the PDS2_ADMIN_PASSWORD parameter. Locally the password is in .env.

import { Buffer } from 'node:buffer'
import { setTimeout as sleep } from 'node:timers/promises'

import { adminPassword, endpoints, jsonRequest } from './lib/atproto.mjs'

const did = (process.env.DID ?? '').trim()
const confirm = (process.env.CONFIRM ?? '').trim()
const waitSeconds = Number(process.env.WAIT_SECONDS ?? 120)
const { pdsUrl, appviewUrl } = endpoints()

if (!/^did:[a-z]+:[a-zA-Z0-9._:%-]+$/.test(did)) {
  throw new Error('set DID to the account DID (did:plc:...)')
}
if (confirm !== did) {
  throw new Error('set CONFIRM to the same DID to confirm the deletion; it cannot be undone')
}
if (!Number.isFinite(waitSeconds) || waitSeconds < 0)
  throw new Error('WAIT_SECONDS must be a number')

const authorization = `Basic ${Buffer.from(`admin:${adminPassword()}`).toString('base64')}`

const info = await jsonRequest(
  `${pdsUrl}/xrpc/com.atproto.admin.getAccountInfo?${new URLSearchParams({ did })}`,
  { headers: { authorization } },
).catch((error) => {
  throw new Error(`the PDS at ${pdsUrl} has no account ${did}: ${error.message}`)
})
console.log(`Deleting @${info.handle ?? '(no handle)'} (${did}) from ${pdsUrl}`)

await jsonRequest(`${pdsUrl}/xrpc/com.atproto.admin.deleteAccount`, {
  method: 'POST',
  headers: { 'content-type': 'application/json', authorization },
  body: JSON.stringify({ did }),
})
console.log('Deleted on the PDS: repository, blobs, and account are gone.')

/** True once the AppView no longer has the account's handle (or the account at all). */
async function purged() {
  const response = await fetch(
    `${appviewUrl}/xrpc/social.openreel.actor.getProfile?${new URLSearchParams({ actor: did })}`,
  )
  if (response.status === 404) return true
  if (!response.ok) throw new Error(`getProfile answered ${response.status}`)
  const profile = await response.json()
  return profile.handle === undefined
}

const deadline = Date.now() + waitSeconds * 1000
let done = false
while (!done && Date.now() <= deadline) {
  done = await purged().catch(() => false)
  if (!done) await sleep(3000)
}
if (done) {
  console.log(`The AppView (${appviewUrl}) has purged the account; its renditions are`)
  console.log('deleted, and on AWS invalidated on CloudFront, within a minute or two.')
} else {
  console.log(`The AppView (${appviewUrl}) still has the account after ${waitSeconds} s.`)
  console.log('It purges it when the deletion event arrives; check the relay and Jetstream')
  console.log('(infra/README.md, "Deleting an account") if it does not.')
}
console.log('')
console.log('Not removed by this script:')
console.log('- backups taken before now, until they expire (30 days on AWS);')
console.log("- Ozone's reports and moderation events about the account;")
console.log("- the DID's history in the PLC directory (handle and server it used);")
console.log("- other accounts' own records that point at it (follows of it, likes and comments")
console.log('  on its videos), which stay in their repositories.')
