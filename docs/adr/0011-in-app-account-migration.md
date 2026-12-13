# ADR-0011: In-app account migration with an OAuth identity scope

- **Status:** Proposed
- **Date:** 2026-12-12
- **Deciders:** Zack Murry (proposed; for team review)

## Context

The project plan's portability requirement (§3.2.1, use case §3.2.2.3,
§3.3.3) is that a user can start a move to another PDS from account settings,
and that their DID, profile, videos, follows, and engagement records move
with it. ADR-0008 gave the AWS host a second PDS and an operator script
(`scripts/migrate-account.mjs`) that runs the protocol's migration sequence
with the account password. The iOS client signs in with AT Protocol OAuth
(ADR-0004) and never sees a password.

The migration sequence (atproto.com/guides/account-migration) calls, on the
**source** PDS, `getServiceAuth` (for `createAccount`),
`requestPlcOperationSignature`, `signPlcOperation`, and `deactivateAccount`;
and on the **destination**, `createAccount`, `importRepo`, `uploadBlob`,
`getRecommendedDidCredentials`, `submitPlcOperation`, and `activateAccount`.

What the pinned PDS (`ghcr.io/bluesky-social/pds:0.4.219`, with
`@atproto/oauth-scopes` 0.3.2 and `@atproto/oauth-provider` 0.16.0) allows an
OAuth token, read from its handlers and checked by evaluating its permission
class inside the image:

| Call | OAuth requirement | `atproto transition:generic` |
|---|---|---|
| `getServiceAuth` for `createAccount` | `rpc:` permission for that method | allowed |
| `requestPlcOperationSignature`, `signPlcOperation`, `submitPlcOperation` | `identity:*` | **refused** |
| `importRepo` | `account:repo?action=manage` | refused |
| `uploadBlob` | `blob:` permission | allowed |
| `activateAccount`, `deactivateAccount` | none: the handler throws "OAuth credentials are not supported for this endpoint" for every OAuth token | **impossible** |
| `getRepo`, `getBlob`, `getLatestCommit` | public | — |

The PDS accepts the granular scope `identity:*` from any client whose
metadata declares it and shows it on its consent screen. Nothing grants
OAuth access to `deactivateAccount`.

The destination account does not exist before the move, so there is no
OAuth grant for it: `createAccount` (authorized by the source's service-auth
token) returns ordinary session tokens with full access, and the new account
needs a password for the user to sign in to it later.

## Decision

The iOS client moves the signed-in account itself, in
`OpenReelATProto/Migration/` (`AccountMigrator`), with:

- **Source: the user's OAuth session, stepped up to `identity:*`.** Ordinary
  sign-in still requests only `atproto transition:generic`. When the user
  starts a move, the app runs the OAuth flow again for the same DID with
  `OAuthClientConfiguration.accountMigrationScope`
  (`atproto transition:generic identity:*`); the user approves it on their
  server's own page. Every client-metadata document the app uses (the
  committed `apps/ios/OAuth/ios-client-metadata.json`, the copies nginx serves
  on AWS and the Hetzner server, and the loopback `client_id`) declares
  `identity:*` so the step-up is allowed.
- **Destination: a new password the user chooses for that server.** It goes
  only to the destination's `createAccount` (or `createSession`, to resume)
  and is never stored. The session tokens `createAccount` returns are kept in
  the Keychain (`AfterFirstUnlockThisDeviceOnly`) for the duration of the move
  and deleted when it finishes; afterwards the app signs in to the
  destination with OAuth like any other account.
- **The source account is not deactivated.** No OAuth token can, and asking
  for the source password to do it would bypass ADR-0004. Once the DID
  document names the destination, the relay drops the source's events
  (ADR-0008) and every OpenReel service resolves the account to the
  destination; the user is told to deactivate or delete the old account from
  that server's own settings.
- **Ordering that keeps the old account authoritative until the new one is
  proven.** Create (deactivated) → copy repository and missing blobs → verify
  (destination head commit equals the source's, no referenced blob missing) →
  emailed code → verify again → sign and submit the PLC operation → re-read
  the DID document → activate → confirm active. Each completed step is saved,
  each step is safe to repeat, and the move can be abandoned at any point
  before the PLC operation.
- **Sessions follow the DID.** On launch the app re-resolves the signed-in
  DID; if its document names a different PDS (a move from another device or
  by an operator), it signs out and asks the user to sign in again.

## Alternatives considered

| Option | Why not |
|---|---|
| Ask for the source account's password and use `createSession` (what `goat`, the operator script, and most migration tools do) | Puts the credential that controls the user's identity into the app, bypasses the server's login page and any second factor, and contradicts ADR-0004. It buys only `deactivateAccount`, which the move does not need for correctness. |
| App password for the source | App passwords cannot call `requestPlcOperationSignature`/`signPlcOperation`/`deactivateAccount` either (they need full access), and they are still a pasted credential. |
| Request `identity:*` at every sign-in | Every session would carry the power to rewrite the account's identity (with an emailed code) for a feature most users never use. A step-up keeps the grant to the sessions that asked for it. |
| OAuth to the destination as well | Impossible before the account exists; afterwards the session tokens from `createAccount` already cover `importRepo`, `submitPlcOperation`, and `activateAccount`, which an OAuth token could not call (`account:repo?action=manage`; `activateAccount` refuses OAuth outright). |
| Do the move server-side (an OpenReel service holding tokens for both PDSs) | Makes OpenReel a custodian of credentials for accounts on arbitrary PDSs, rejected in ADR-0004, and adds a service for a rare operation. |
| Keep migration operator-only (`make migrate-account`) | Fails the plan's requirement that users can start it themselves, and needs the user's password in an operator's terminal. |

## Consequences

- A user can move their account from the app to any PDS that accepts
  imports, without giving OpenReel the password of the account they are
  leaving.
- The hosted client-metadata documents change in lock-step with the app
  (ADR-0004). Until `https://openreel.social/oauth/ios-client-metadata.json`
  and the AWS nginx copy are redeployed with `identity:*`, the step-up fails
  with `invalid_scope`; ordinary sign-in is unaffected.
- After the step-up the stored session carries `identity:*` until the user
  signs out. On its own it can change the handle or submit an operation the
  PDS accepts, but a PLC change still needs the emailed code.
- The source account stays active. Anything written to it through another
  client after the move is not seen by the network. Its blobs and records
  stay on the old server until the user removes them.
- The emailed code is a hard dependency: OpenReel's own PDSs send no mail, so
  on them an operator reads the code (`make aws-plc-token`) until SMTP is
  configured.
- OpenReel's services need no change for a move between PDSs the relay
  crawls (ADR-0008): records keep their AT-URIs, renditions their
  `(DID, CID)` keys, and the media worker resolves the author's PDS from the
  DID document on every job. A destination outside the relay's allowlist, or
  outside our private PLC directory, cannot be followed by the AppView today.
- Reversal cost is low: the feature is one Account screen and one package
  directory; dropping it means removing `identity:*` from the metadata.

## Revisit if

- The PDS lets OAuth tokens call `deactivateAccount` (a granular `account:`
  permission), so the old account can be closed in the same flow.
- Permission sets (`include:`) or a standard migration scope replace the raw
  `identity:*` grant.
- OpenReel's PDSs get working email, or PLC changes can be authorized without
  an emailed code (e.g. a user-held rotation key).
- The AppView should follow accounts to PDSs the relay does not crawl.
