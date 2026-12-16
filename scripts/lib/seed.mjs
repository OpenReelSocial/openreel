import { setTimeout as sleep } from 'node:timers/promises'

import { jsonRequest, session } from './atproto.mjs'

export function feedUrl(appviewUrl, feed) {
  const query = new URLSearchParams({ limit: '100', ...(feed ? { feed } : {}) })
  return `${appviewUrl}/xrpc/social.openreel.feed.getFeed?${query}`
}

export function shuffle(items) {
  const out = [...items]
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1))
    ;[out[i], out[j]] = [out[j], out[i]]
  }
  return out
}

export const label = (post) => post.record?.caption ?? post.uri.split('/').pop()

/** `count` new accounts named `<HANDLE_PREFIX ?? prefix>-xxxxxx`. */
export async function demoAccounts(pdsUrl, count, prefix) {
  const env = { ...process.env, HANDLE_PREFIX: process.env.HANDLE_PREFIX ?? prefix }
  const accounts = []
  for (let i = 0; i < count; i++) accounts.push(await session(pdsUrl, env))
  return accounts
}

/** Polls a feed for up to 60 s until `isReady(posts)`; returns those posts. */
export async function waitForFeed(appviewUrl, feed, isReady, timeoutMessage) {
  process.stdout.write('\nWaiting for the AppView to count them')
  const deadline = Date.now() + 60_000
  for (;;) {
    const { feed: posts } = await jsonRequest(feedUrl(appviewUrl, feed))
    if (isReady(posts)) return posts
    if (Date.now() > deadline) throw new Error(timeoutMessage)
    process.stdout.write('.')
    await sleep(1_000)
  }
}
