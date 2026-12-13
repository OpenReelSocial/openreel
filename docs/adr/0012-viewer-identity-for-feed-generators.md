# ADR-0012: Telling a feed generator who is asking

- **Status:** Proposed
- **Date:** 2026-12-12
- **Deciders:** (proposed; for team review)

## Context

Until now every feed was the same for everyone. `getFeed` and
`getFeedSkeleton` were anonymous: the AppView never authenticated a client,
and the feed generator never knew who was asking. The Following feed (plan
tier 1, "recent videos from accounts the viewer follows") cannot be built
without knowing the viewer.

Constraints:

- **Feedgen is public.** nginx exposes it at `/feedgen/` on the AWS host, so it
  cannot trust a header that only the AppView is supposed to set.
- **The app has no AppView session.** It signs in to its PDS with OAuth
  (ADR-0004), and its DPoP-bound access token is for the PDS alone.
- **AT Protocol already has a convention for this.** A Bluesky feed generator
  gets the viewer as the `iss` of a service-auth JWT that the viewer's PDS
  signs (`com.atproto.server.getServiceAuth`). The token's `aud` is the
  generator's DID and its `lxm` is `getFeedSkeleton`, and it reaches the
  generator through the AppView.
- **ADR-0010 sends feeds to third-party hosts,** and defers sending them
  viewer data until a separate decision.

## Decision

- **Use service auth, as Bluesky feed generators do.** The app asks its PDS
  for a token with `aud` set to the generator's service DID and `lxm` set to
  `social.openreel.feed.getFeedSkeleton`. It sends the token with `getFeed` as
  `Authorization: Bearer`.
- **Advertise the audience.** `social.openreel.feed.defs#generatorView` gains
  an optional `did` (as in `app.bsky.feed.defs#generatorView`), set from
  `FEEDGEN_SERVICE_DID` (default `did:web:<FEEDGEN_PUBLISHER>`).
- **The AppView passes the header through to our own generator only.** It does
  not verify the token, because it is not the audience. It never sends the
  token to an external generator: ADR-0010's third-party feeds stay anonymous.
  The app also only asks for tokens for feeds the AppView listed.
- **The generator verifies.** The checks match `@atproto/xrpc-server`'s
  `verifyJwt`: the token is for this `aud` and this `lxm`, it has not expired,
  and it is signed by the `#atproto` key in the issuer's DID document (resolved
  from the operator's PLC). Signature checks use `@atproto/crypto`. A token
  that is present must be valid. Feeds that need a viewer answer
  `AuthenticationRequired` (401) when there is none.

## Alternatives considered

| Option | Why not |
|---|---|
| AppView verifies a token addressed to it and tells feedgen the viewer's DID in a header | Feedgen is publicly reachable, so the header could be forged unless the hop were itself authenticated (a shared secret or AppView-signed token). That is more moving parts than the convention, and it would not work for any generator other than ours. |
| A `viewer` query parameter | Unauthenticated: anyone could read anyone's Following feed. The follow graph is public, but this would still be impersonation. |
| Build Following into the AppView (as Bluesky's is) | It bypasses the user-selectable feed model the project is built around, and the feed would not be disclosed like the others. |
| Proxy `getFeed` through the viewer's PDS (`atproto-proxy`), letting the PDS mint the token | It needs the AppView to have a resolvable service DID and the PDS to know it. Possible later, and it uses the same token on the feedgen side. |
| Hand-rolled JWT verification on `node:crypto` | Possible, since Node verifies P-256 and secp256k1, but key decoding and signature-format edge cases are where bugs hide. `@atproto/crypto` is upstream's own implementation and is small. |

## Consequences

- Feeds can depend on the viewer without the AppView handling credentials.
  Tier-2 personalized feeds would use the same channel, but they still need
  their own decision about which data they read.
- A signed-in app makes one extra PDS call about every 30 minutes per
  generator, to fetch a token it then reuses.
- Feedgen now resolves DIDs (`PLC_URL`) and depends on `@atproto/crypto`.
- Tokens are bearer tokens for up to an hour (the PDS's limit). Anyone who
  captures one can read that viewer's Following feed from our generator until
  it expires. That is the same exposure Bluesky feed generators accept.
- Only `did:plc` viewers are supported, as elsewhere in OpenReel.

## Revisit if

- Third-party generators need viewer identity (ADR-0010). Forwarding the
  token is mechanical, but it reveals who is watching to another operator.
- We proxy reads through the PDS, or the AppView gains its own service DID.
- Generator records are published and their `did` must resolve, which would
  mean serving feedgen's `did:web` document.
