// Waiting on the upload pipeline from outside a deployment, shared by
// e2e-upload, perf-upload, and interop: a post is "playable" once the AppView's
// getFeed lists it with a playlist, which happens only after it was indexed
// from the firehose and its media was transcoded to HLS.

import { getFeed, jsonRequest } from './atproto.mjs'

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

/**
 * Polls getFeed until it lists `uri` with a playlist; returns the post view, or
 * undefined once `deadline` (a Date.now() value) passes.
 */
export async function waitForPlayable(appviewUrl, uri, deadline, { intervalMs = 1_000 } = {}) {
  while (Date.now() < deadline) {
    const { feed } = await getFeed(appviewUrl, 100)
    const found = feed.find((post) => post.uri === uri)
    if (found?.playlist) return found
    await sleep(intervalMs)
  }
  return undefined
}

/** Every post the AppView serves for an author (getAuthorFeed, all pages). */
export async function authorFeed(appviewUrl, actor) {
  const posts = []
  let cursor
  do {
    const params = new URLSearchParams({ actor, limit: '100' })
    if (cursor) params.set('cursor', cursor)
    const page = await jsonRequest(
      `${appviewUrl}/xrpc/social.openreel.feed.getAuthorFeed?${params}`,
    )
    posts.push(...page.feed)
    cursor = page.cursor
  } while (cursor)
  return posts
}

/**
 * The media service's queue counts (pending, processing, ready, failed), or
 * undefined when MEDIA_STATUS_URL is unset or unreachable. Only the local
 * stack publishes it (loopback port MEDIA_PORT).
 */
export async function mediaQueue(env = process.env) {
  if (!env.MEDIA_STATUS_URL) return undefined
  try {
    const { jobs } = await jsonRequest(env.MEDIA_STATUS_URL)
    return jobs
  } catch {
    return undefined
  }
}
