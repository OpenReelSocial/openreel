# ADR-0016: Account deletion by operator request, data deletion in the app

- **Status:** Proposed
- **Date:** 2026-12-13
- **Deciders:** (proposed; for team review)

## Context

The project plan's compliance requirements (§3.3.5) include "users must have
the ability to request deletion of their data from the application". The
iOS client signs in with AT Protocol OAuth (ADR-0004) and never sees a
password; ordinary sessions carry `atproto transition:generic`.

The protocol's self-service deletion is two calls on the account's PDS:
`com.atproto.server.requestAccountDelete` emails a code, and
`com.atproto.server.deleteAccount` takes the DID, the **account password**,
and that code. Read from the pinned PDS (`ghcr.io/bluesky-social/pds:0.4.219`,
`dist/api/com/atproto/server/`):

| Call | Authorization | With our OAuth session |
|---|---|---|
| `requestAccountDelete` | full-access session; the handler throws "OAuth credentials are not supported for this endpoint" for every OAuth token, whatever its scopes | **impossible** |
| `deleteAccount` | no session: DID + password + emailed `delete_account` token | needs the password |
| `com.atproto.admin.deleteAccount` | PDS admin password | operator only |
| `com.atproto.repo.deleteRecord`, `applyWrites` (deletes) | `repo:` permission | allowed |
| `com.atproto.moderation.createReport` | `rpc:` permission | allowed (reports already work) |

No granular `account:` scope reaches `requestAccountDelete`, as with
`deactivateAccount` in ADR-0011. Our PDSs send no email, so even a password
flow would need an operator to read the code from the PDS database.

`admin.deleteAccount` and `server.deleteAccount` both destroy the
repository and blobs, delete the account row, and sequence an `#account`
event with status `deleted`, which reaches the AppView through the relay
and Jetstream. The AppView purged a deleted account's indexed content on
that event already. It left the account's `actor` row (DID and handle), and
renditions of blobs no indexed post used any more (a post edited to another
video), and a transcode finishing after its post was deleted turned its row
back to `ready`.

## Decision

1. **Deleting records is self-service, in the app.** Account > Your Data
   offers **Delete Watch History** and **Delete All OpenReel Data**: the app
   lists the account's `social.openreel.*` records
   (`video.post`, `video.comment`, `engagement.like`,
   `engagement.watchEvent`) and deletes them with `applyWrites` in batches
   of 100, through the ordinary OAuth session. It works on any PDS. Follows
   (`app.bsky.graph.follow`) are left alone, because other Bluesky apps
   share them. A single video is deleted from the profile grid
   (`deleteRecord`). The AppView and media pipeline remove what they hold
   when the deletes arrive, as for any delete.
2. **Deleting the account is an operator action, requested from the app.**
   On an OpenReel PDS (the build's PDS host or a subdomain of it), **Request
   Account Deletion** files `com.atproto.moderation.createReport` on the
   user's own account (`com.atproto.admin.defs#repoRef`,
   `reasonOther`), with a fixed text starting `[account-deletion-request]`.
   It routes like every report (to the baseline labeler when set, else to
   the PDS's report service, which is Ozone on AWS), so it lands where
   operators already look (`make aws-reports`). The request is authenticated
   by the session that files it, so the operator knows the account holder
   asked. The operator runs `make delete-account DID=... CONFIRM=...`,
   which calls `com.atproto.admin.deleteAccount` and waits for the AppView
   purge (`infra/README.md`). On another PDS the app says to delete the
   account in that server's settings.
3. **The AppView forgets a deleted account completely.** On an `#account`
   event with status `deleted` it also deletes the `actor` row; a takedown
   keeps it (with the DID in `moderation_takedown`). For both, every
   rendition of the account's blobs is queued for removal, not just those of
   the posts it deleted. The media worker no longer marks a job `ready` or
   `failed` if its row was queued for removal while transcoding, so the
   removal still runs.
4. **Disclosure.** The draft privacy notice (`docs/policies/privacy.md`)
   says what deletion removes and what it cannot (copies others made, Ozone
   history, backups for 30 days, the DID's PLC history).

## Alternatives considered

| Option | Why not |
|---|---|
| Ask for the password in the app and run `requestAccountDelete` + `deleteAccount` | Contradicts ADR-0004 and ADR-0011's reasoning (the credential that controls the identity in the app, bypassing the server's login page). Still needs an operator to read the emailed code from our PDSs. |
| Open the PDS's web UI for deletion | The pinned PDS has no account-deletion page; its OAuth UI covers sign-in and consent only. |
| A new OpenReel service endpoint that deletes accounts on request | Would hold the PDS admin password in an internet-facing service and act on a bearer of any valid service-auth token, for a rare operation. The report channel already authenticates the requester. |
| A new Lexicon (`social.openreel.account.requestDeletion`) | A public protocol contract for something `createReport` with a fixed reason already carries; nothing else would read it. |
| Email to an operator address | No verified link to the account; an operator must still prove the sender holds it. Kept as a fallback ("[operator contact]") in the notice. |
| Delete follows too in "Delete All OpenReel Data" | They are Bluesky records the user may rely on in other apps; deleting them is not "OpenReel data". |
| Take the account down on the AppView instead of deleting the `actor` row | A takedown keeps the DID listed and is a moderation decision, not the user's; a deleted account should not leave a takedown behind. |

## Consequences

- Users can remove everything OpenReel shows from them without operator
  help, from any PDS. Deleting thousands of watch events takes one
  `applyWrites` call per 100, each counting against the PDS's write rate
  limit (1 point per delete).
- Account deletion needs a human. Until an operator acts, the account keeps
  working; the notice must state a response time ("[operator commitment]").
  Requests sit in Ozone with ordinary reports, distinguishable only by the
  `[account-deletion-request]` prefix, and Ozone may apply a report tag. If
  Ozone is not running (locally, or before `OZONE_SIGNING_KEY_HEX` exists on
  AWS), the request fails with "Reporting isn't set up on this server yet."
- An operator can delete any account on our PDSs. `make delete-account`
  requires the DID twice and prints the handle first; it is not undoable.
- What the account holder asked to delete still exists in backups for up to
  30 days, in Ozone's records, and in the PLC directory's history; the PLC
  operation log is append-only, and deleting the account does not tombstone
  the DID.
- Reversal is cheap: the app feature is one screen and one package file; the
  AppView and media changes only delete more on events that already purge.

## Revisit if

- The PDS lets OAuth tokens request account deletion (a granular `account:`
  permission), or our PDSs get working email: the app can then run the
  protocol's own flow, with the server's confirmation.
- Ozone's report volume makes deletion requests hard to find: give them
  their own queue (a tag or a dedicated moderation service).
- The deployment becomes a production service: decide a response time,
  whether to tombstone the DID in our PLC directory, and how backups honour
  deletions.
