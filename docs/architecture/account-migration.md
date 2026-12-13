# Account migration

How an account moves from one PDS to another while keeping its DID, and what
each part of OpenReel does about it. The decision record is ADR-0011; the
relay and second PDS that make a move visible are ADR-0008.

## What moves

Everything in the account's repository and every blob its records reference:
the profile, `social.openreel.video.post` records and their videos,
follows, likes, comments, and watch events. The DID does not change, so
AT-URIs (`at://did:plc:…/social.openreel.video.post/…`) and every link built
from them keep working. The handle changes to one the new PDS serves, unless
the user keeps a handle on a domain they control.

Not moved: anything kept on the device (feed arrangement, moderation
preferences) is unaffected; Bluesky preferences (`app.bsky.actor.*Preferences`)
are not copied, since OpenReel keeps none on the PDS.

## The flow (iOS)

Account → **Move to Another Server** (`AccountMigrationView`), backed by
`AccountMigrator` in `apps/ios/Packages/OpenReelATProto/Sources/OpenReelATProto/Migration/`.

| # | User sees | Calls | Saved phase |
|---|---|---|---|
| 0 | Allow Identity Changes | OAuth again for the same DID with `atproto transition:generic identity:*` | — |
| 1 | New server address | destination `describeServer` | — |
| 2 | Handle, email, new password, invite code | source `getServiceAuth(aud: destination DID, lxm: createAccount)` (OAuth); destination `createAccount` with that token, creating a **deactivated** account with the same DID | `accountCreated` |
| 3 | Copy progress | source `sync.getRepo` → destination `importRepo`; destination `listMissingBlobs` → source `sync.getBlob` → destination `uploadBlob`; then the check below | `dataCopied` |
| 4 | Email Me a Code | source `requestPlcOperationSignature` (OAuth, `identity:*`) | `confirmationRequested` |
| 5 | Code → Switch | check again; destination `getRecommendedDidCredentials`; source `signPlcOperation` with the code (OAuth, `identity:*`); destination `submitPlcOperation`; re-read the DID document from PLC | `identityUpdated` |
| 6 | (automatic) | destination `activateAccount`, then `checkAccountStatus` must say activated | `activated` |
| 7 | Sign In to new server | sign out of the source, OAuth sign-in by DID (now resolves to the destination) | cleared |

**The check** (steps 3 and 5): the destination's `checkAccountStatus`
`repoCommit` must equal the source's `sync.getLatestCommit` `cid` (the import
keeps the source's head commit), and `importedBlobs` must be at least
`expectedBlobs`. If the source moved on during the copy, step 3 copies once
more; if it moved on before step 5, the switch is refused until the user
copies again. A destination that rejects large blobs (the upstream default is
5 MB; videos can be 100 MB) therefore fails the check rather than switching
the identity to an incomplete copy.

**Safety properties**

- Nothing on the source changes before step 5. Until then **Stop Moving**
  drops the saved state; the deactivated destination account stays behind,
  unreachable through the DID, and starting again with the same password
  resumes it.
- Every step is saved only after it succeeds and is safe to repeat, so a
  crash, a lost connection, or a relaunch resumes at the failed step. If the
  PLC submission went through but its response was lost, the next attempt
  sees the DID document already names the destination and moves on.
- The destination's session tokens live in the Keychain
  (`social.openreel.ios.account-migration`, this device only) until the move
  finishes. The destination password is never stored; if those tokens stop
  working, the app asks for it once to sign in again.
- The destination's `describeServer` DID must be `did:web:<the host the user
  typed>`. The service-auth token from step 2 is minted for that DID, so a
  server naming some other service could otherwise replay it there.
- The step-up replaces the stored session and revokes the grant it
  replaced; the wider `identity:*` grant lasts until sign-out, which step 7
  does.
- The source account is **not deactivated** (no OAuth token may; ADR-0011).
  The finished screen tells the user to deactivate or delete it from the old
  server's own settings.

## Permissions

The pinned PDS (0.4.219) refuses the identity calls to `transition:generic`
tokens and refuses `activateAccount`/`deactivateAccount` to every OAuth
token. The source side therefore runs on an OAuth session stepped up to
`identity:*`, and the destination side on the session `createAccount`
returns. Every client-metadata document must declare `identity:*`:

- `apps/ios/OAuth/ios-client-metadata.json` (release, hosted at
  `https://openreel.social/oauth/ios-client-metadata.json`),
- `infra/aws/nginx/openreel.conf` (AWS debug builds),
- `infra/dev-server/nginx/openreel.zackmurry.com` (Hetzner debug builds),
- the loopback `client_id` built in `AppAuthConfiguration` (local stack).

## The emailed code on OpenReel's PDSs

`requestPlcOperationSignature` emails a code to the account's address and
fails for an account without one. OpenReel's PDSs have no mail server, so the
code only exists in the PDS database. Until SMTP is configured an operator
reads it and passes it on:

```bash
AWS_PROFILE=openreel-dev make aws-plc-token DID=did:plc:...   # SERVICE=pds2 for the second PDS
```

## What the rest of OpenReel does

- **Relay and AppView.** The relay accepts an account's events only from the
  host its DID document names (ADR-0008), so after step 5 the destination's
  events count and the source's are dropped. Records already indexed keep
  their AT-URIs and stay; activation emits `#identity` and `#account` events
  that update the handle. A deactivated status does not purge an account from
  the index (only `deleted` and `takendown` do). The destination must be on
  the relay's crawl allowlist and register DIDs in the same PLC directory: on
  AWS that is `pds` and `pds2`. A move to any other PDS leaves the account's
  later posts invisible to the AppView until the relay crawls it.
- **Media.** Renditions are keyed by `(DID, blob CID)`, which a move does not
  change, so existing videos keep playing from the CDN. The media worker
  resolves the author's PDS from the DID document on every job
  (`services/media/src/worker.ts`), so new uploads are fetched from the
  destination. `PDS_ALIASES` on AWS covers both PDSs.
- **iOS sessions.** A session is bound to the PDS it signed in to. On launch
  the app re-resolves the DID (`ATProtoSessionManager.movedPDS`); if the
  document names another PDS and no move is in progress on this device, it
  signs out with "Your account moved to …" so other devices follow the move.
- **Local stack.** There is one PDS and Jetstream reads it directly, so a
  move cannot be exercised locally; use the AWS host (ADR-0008).

## Known gaps

- The old account stays active (see above).
- Handles on the second PDS (`*.pds2.dev.openreel.social`) do not resolve over
  HTTPS or DNS, and the app resolves handles through the first PDS, so the
  Account screen shows a moved account's handle as unverified. The DID and
  everything keyed by it are unaffected.
- `scripts/takedown.mjs` acts on one PDS (`PUBLIC_URL`); a moved account must
  be taken down on the PDS it now lives on.
- Large blobs are held in memory while copied (one at a time, up to the
  100 MB video limit).
