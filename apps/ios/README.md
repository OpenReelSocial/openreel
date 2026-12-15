# OpenReel iOS

Native SwiftUI client. The Xcode project is generated, not committed — see
`.gitignore` and `AGENTS.md` § iOS Conventions.

## Setup

Requires [XcodeGen](https://github.com/yonaskolb/XcodeGen) (`brew install xcodegen`).

```bash
cd apps/ios
xcodegen generate
open OpenReel.xcodeproj
```

Run from Xcode (`Cmd+R`) with an iOS Simulator destination selected.

Regenerate the project any time `project.yml` or the file layout under
`Sources/` changes. `project.yml` defines the shared `OpenReel` scheme, so
regenerating also resets edits to it, such as an `OPENREEL_BACKEND`
environment variable.

## Layout

| Path | Contents |
| --- | --- |
| `Sources/OpenReel/` | App target: feed (`Feed/`), pooled HLS playback (`Player/`), posting videos and recording them in the app (`Create/`, `Create/Capture/`), comments (`Comments/`, see `docs/architecture/comments.md`), content filters, blur covers and reporting (`Moderation/`, see `docs/architecture/moderation.md`), onboarding (create an account or sign in) and the account UI under `Auth/` (including Your data, ADR-0016), and the bundled policies and public-data notices (`Legal/`) |
| `Packages/OpenReelATProto/` | Local Swift package: identity resolution, AT Protocol OAuth (PAR, PKCE, DPoP), session persistence and refresh, service-auth tokens, record writes and blob uploads, the AppView `getFeed` client, moderation labels and reports (`Moderation/`), comments (`Comments/`), follows (`Graph/`), moving an account to another PDS (`Migration/`, ADR-0011), deleting the account's OpenReel records and requesting account deletion (`Account/`, ADR-0016), the policy-document parser (`Legal/`), and the app's feed-paging and playback decisions (`Feed/FeedPaging.swift`; `Playback/`: preload window, watch timing, when a watch is shared), kept here so they are unit-tested. No UI. See ADR-0004 |
| `OAuth/ios-client-metadata.json` | The OAuth client-metadata document; must be hosted at `https://openreel.social/oauth/ios-client-metadata.json` for release builds. Declares `identity:*` for account migration (ADR-0011) |
| `Supporting/Info.plist` | URL schemes for the OAuth redirects (release, AWS, Hetzner dev server) and the local-networking ATS exception |

## Signing in

The app signs in with AT Protocol OAuth (ADR-0004): the user enters a handle,
DID, or server address, approves OpenReel in their server's login page, and the
app receives DPoP-bound tokens that are stored in the Keychain and refreshed on
launch. Sign-out clears the Keychain before revoking the tokens, so it works
even when the server is down.

### Debug builds

Debug builds sign in against the backend chosen in
`Sources/OpenReel/Backend.swift`. Against a deployed backend they are a native
client whose metadata that server's nginx hosts; against the local stack they
use the spec's loopback development client. Choose with `OPENREEL_BACKEND`
under Product → Scheme → Edit Scheme → Run → Arguments → Environment
Variables. The variable only applies to launches from Xcode; opened from the
home screen, the app uses the default.

- **AWS (default):** the shared dev/demo backend from ADR-0007 at
  `dev.openreel.social` — PDS, private PLC (`/plc`), AppView (`/appview`),
  and media on CloudFront (`media.dev.openreel.social`). The client metadata
  is at `https://dev.openreel.social/oauth/ios-client-metadata.json`,
  redirecting to `social.openreel.dev:/oauth/callback`. The PDS requires an
  invite and handles end in `.dev.openreel.social`; `infra/README.md` shows
  how to make an invite, and the seed script can make an account for you
  (it prints the handle and password):

  ```bash
  PUBLIC_URL=https://dev.openreel.social PDS_ADMIN_PASSWORD=... make seed-videos
  ```

  Works on a device as well as the Simulator.
- **Hetzner dev server (`OPENREEL_BACKEND=dev-server`):** the earlier shared
  server from ADR-0005 at `openreel.zackmurry.com`, superseded by ADR-0007
  and kept only until it is shut down. Same layout, media under `/media`,
  client metadata hosted there, redirect `com.zackmurry.openreel:/oauth/callback`.
- **Local stack (`OPENREEL_BACKEND=local`):** Simulator only: a device cannot
  reach your Mac's `localhost`, and plain-http servers are only accepted for
  loopback hosts.

For the local stack:

```bash
make up                      # PDS on localhost:3000, private PLC on 127.0.0.1:2582
```

Tap **Create account** to make one on the local PDS (no invite needed there,
handles end in `.pds.example.com`), or create one with a password you know
(the demo script generates a random one it does not print):

```bash
curl -s http://localhost:3000/xrpc/com.atproto.server.createAccount \
  -H 'content-type: application/json' \
  -d '{"handle":"alice.pds.example.com","email":"alice@example.com","password":"alice-dev-password"}'
```

Then run the app, enter `alice.pds.example.com` (or `localhost:3000` to pick
the account on the server's page), and sign in with that password in the
browser sheet. The redirect lands on a one-shot listener inside the app, which
dismisses the sheet.

### Release builds

Release builds use `client_id`
`https://openreel.social/oauth/ios-client-metadata.json` and the redirect
`social.openreel:/oauth/callback`. Sign-in fails with
`invalid_client_metadata` until `OAuth/ios-client-metadata.json` is served at
that URL. Keep the hosted copy identical to the committed file.

## Creating an account

The first screen (project plan §5.6.2) is the wordmark and three choices:

- **Create account** registers on this build's deployment PDS
  (`Backend.swift`) in one tap.
- **Sign in** opens a screen with one field for a handle, DID, or server
  address, and **Continue**.
- **Sign up on another server** asks for any PDS address
  (`pds.example.com`; `https://` is assumed) and does the same there.

Below them are the public-data notice and links to the policies. The
onboarding screens share the building blocks in
`Sources/OpenReel/Auth/OnboardingStyle.swift` (pill buttons, the drawn
mark, the large field); settings-style screens use `monoList()` and
`MonoRowLabel` from `Theme/MonoTheme.swift`.

Creating an account is AT Protocol OAuth with `prompt=create` on the pushed
authorization request: the server's own page collects the handle, email,
password, and an invite code if the server requires one (ours do; see
`infra/README.md` for making one), then asks the user to approve OpenReel
and redirects back like an ordinary sign-in. The app never sees the
password. It finishes as a server-first sign-in: the new DID comes from the
token, and its PDS must be served by the authorization server the app
started at. A server that does not list `create` in its
`prompt_values_supported` metadata gets a message to sign up on its website
instead; the pinned PDS (0.4.219) lists it.

Debug builds resolve DIDs at the deployment's private PLC directory, so an
account created on a server outside that deployment (which registers its
DID at plc.directory) is created but cannot finish signing in from a Debug
build. Release builds resolve at plc.directory, which in turn cannot see the
dev deployments' accounts.

## Moving your account to another server

Account → **Move to another server** moves the signed-in account to another
PDS and keeps its DID, so posts, follows, likes, and links keep working
(`docs/architecture/account-migration.md`, ADR-0011). In order:

1. **Allow Identity Changes.** The app runs OAuth again for the same account,
   asking for `identity:*` on top of the usual scope; approve it on your
   server's page. Ordinary sign-in never asks for it.
2. **New server, then handle, email, a new password, and an invite code** if
   that server needs one. The password is for the account on the new server
   and goes only there. The app creates that account deactivated, copies the
   repository and every video and image, and checks the copy.
3. **Email Me a Code**, then enter it and **Switch**. The copy is checked
   again, the DID document is pointed at the new server, and the account
   there is activated.
4. **Sign In** to the new server with the new password.

Until step 3 nothing changes on the current server and **Stop Moving** is
available. Each step is saved, so leaving the app or losing the connection
resumes at the step that failed. The old account is not deactivated (OAuth
cannot); do that from its own server.

On the AWS backend the account can move between `dev.openreel.social` and
the second PDS from ADR-0008 (`pds2.dev.openreel.social`), the only PDSs the
relay reads. Neither sends email, so ask an operator for the code:
`AWS_PROFILE=openreel-dev make aws-plc-token DID=did:plc:...` (add
`SERVICE=pds2` when moving away from the second PDS). The step-up in step 1
needs the AWS nginx client metadata with `identity:*`, which deploys with
`main`; release builds need the copy hosted on `openreel.social` updated.
The local stack has only one PDS, so it cannot exercise a move.

When the app launches with a session whose DID now names another PDS (the
account was moved from another device or by an operator), it signs out and
asks you to sign in again.

## Privacy and your data

The short privacy notice and the draft moderation policy (`docs/policies/`)
are bundled into the app by `project.yml` and shown from the first screen
and Account > Privacy, offline. The first screen says that posts, comments,
likes, and follows are public AT Protocol records, and the composer says it
again, once per device, before the first post.

Account > Your data (ADR-0016):

- **Delete watch history** and **Delete all OpenReel data** delete the
  account's `social.openreel.*` records (videos, comments, likes, watch
  events) with `applyWrites`, through the ordinary OAuth session, on any
  PDS. Follows are kept: they are Bluesky records other apps share.
- **Request account deletion**, for accounts on this build's PDS (or a
  subdomain of it, like the second PDS), files a report on the account
  itself that starts `[account-deletion-request]`. OAuth cannot delete an
  account and our PDSs send no email, so an operator deletes it with
  `make delete-account` (`infra/README.md`, "Deleting an account"). Like
  any report it fails with "Reporting isn't set up on this server yet"
  where no moderation service is configured, including the local stack.
  Accounts on other servers are told to delete them there.

Your own videos can be deleted from the Profile tab: hold a thumbnail and
choose **Delete Video**.

## Watching the feed

After sign-in the app shows `social.openreel.feed.getFeed` from the backend's
AppView (ADR-0006, `docs/architecture/media.md`): a page-snapped vertical feed
of HLS videos, paged by cursor as you scroll, with pull-to-refresh and tap to
pause. It comes from the AWS backend in Release builds and by default in
Debug builds. The feed is public data; for a feed that depends on the viewer
(Following), the app sends a service-auth token from the viewer's PDS that
only the feed generator can use (ADR-0012, `docs/architecture/feeds.md`).
Personalized feeds (For you, Your interests, Similar viewers) get that token
only after the viewer agrees on a confirmation sheet listing what the feed
reads; the answer is kept per feed on the device and can be withdrawn in My
feeds (ADR-0014). The follow button on a reel writes or deletes an `app.bsky.graph.follow`
record in the viewer's repository, and the profile shows follow counts from
the AppView.

## Profiles

Tapping a reel author's handle opens their profile over the feed, which
pauses underneath and keeps its place. Tapping your own handle goes to the
Profile tab. A profile shows the handle (there are no display names or
avatars yet: the AppView does not index `app.bsky.actor.profile`), follower
and following counts from `social.openreel.actor.getProfile`, a Follow /
Following button (not on your own profile), and a grid of the account's
videos from `social.openreel.feed.getAuthorFeed`, paged as you scroll.
Videos your content filters hide are left out, and ones they cover show no
poster. Tapping a video opens the account's videos in a vertical player with
its own players, so the feed's preloaded reels are kept. An account the
AppView does not know shows "Account not found".

Your own profile (the Profile tab) is the same view with the account and
settings entry points and the Liked tab, and reloads each time you open the
tab. Profiles cannot yet be opened from comments.

The feed is empty until something is posted. `make seed-videos` posts
generated clips and waits until they are playable — against AWS with the
variables above, or against `make up` with no variables. `make e2e-upload`
posts one clip and times each stage to playback.

Playback follows the directional preloading in the project plan (§5.7.5):
`FeedPlaybackController` keeps an `AVPlayer` with an item attached for the
visible reel, the next two, and the previous one, caps preloaded items at a
few seconds of buffer, releases everything further away, and reuses released
players. Only the visible player plays. It is a pool of `AVPlayer`s rather
than one `AVQueuePlayer` because the feed scrolls in both directions and
items need to be preloaded out of order.

## Posting a video

The Create tab posts a video to the signed-in account, either recorded in
the app or chosen from the photo library. The app checks it against the `social.openreel.video.post` Lexicon
(a video type, at most 100 MB), reads its duration and aspect ratio with
AVFoundation, uploads it with `com.atproto.repo.uploadBlob`, and writes the
record with `com.atproto.repo.createRecord`. It then polls the default
(Latest) feed until the AppView serves the post, which happens once the media
pipeline has transcoded it to HLS: about 20 s for a short clip on the AWS
backend. **Watch in Latest** opens the feed at the new post.

**Record** opens a full-screen camera (`Create/Capture/`): front or back
camera, a take of up to 60 seconds (HEVC `.mov`, portrait), then the take
plays back with **Retake** and **Use video**. A used take goes through the
same checks, upload, and processing as a video from Photos. The first use
asks for the camera and microphone; with the microphone off the app records
without sound, and with the camera off it links to Settings. While the
camera is open it switches the app's audio session to recording, and on
closing puts back the category the feed uses. Recording needs a physical
device: the Simulator has no camera, so the record screen says so and the
library is the way to post there.

In the Simulator, drag a video file onto the Simulator window (or run
`xcrun simctl addmedia booted clip.mp4`) to add it to Photos.

## Tests

The package tests run without a server or Xcode project:

```bash
cd apps/ios/Packages/OpenReelATProto
swift test
```

They cover identifier syntax, DID-document parsing, handle/DID resolution,
PKCE and DPoP proof construction, authorization-server metadata validation,
the session manager's sign-in, restore, refresh, expiry, outage, and
sign-out paths, record writes, video upload and `video.post` record building
with the Lexicon's limits, `getFeed` and `getAuthorFeed` request building and response decoding,
follow records, profile and relationship reads, service-auth tokens, and the
account-migration sequence (ordering, scope checks, the copy check, resuming,
cancelling, and destination token refresh), deleting a post and all of the
account's OpenReel records and requesting account deletion, against a stubbed
HTTP transport, and parsing the bundled policies.
They also cover the decisions the feed and player make, which live in the
package for that reason: when to request the next page and how many empty
pages to follow, dropping repeated posts, which reels to preload, how long a
watch lasted across loops and seeks, and when a watch is shared. The app
target has no test target, so the feed UI and AVFoundation playback itself
(players, buffering, audio) have no automated tests yet.
