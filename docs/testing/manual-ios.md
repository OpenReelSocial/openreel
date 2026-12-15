# Manual iOS test runbook

Executable steps for the testing-plan rows that need an iPhone, the iOS
Simulator, or a human observer. Automated coverage lives elsewhere (see
[README.md](README.md)); this document covers what those checks cannot see:
gestures, playback on a real device, system permission prompts, and whether
people understand the app.

The app's behavior is described in [`apps/ios/README.md`](../../apps/ios/README.md);
this runbook links to it rather than repeating it. Button labels and messages
quoted below are the ones in `apps/ios/Sources/OpenReel/` at the time of
writing. If a label has changed, test against the code and update this file in
the same pull request.

## Statuses used here

| Status          | Meaning                                                                                    |
| --------------- | ------------------------------------------------------------------------------------------ |
| Manual only     | Every scenario can be run by following the steps.                                          |
| Partly blocked  | Some scenarios cannot pass yet because the app does not have the behavior; they are named. |
| Blocked         | The feature the row tests is not built.                                                    |
| Not implemented | Marks a single scenario whose expected behavior the app does not have today.               |

Rows at a glance:

| Row | Area                                      | Status                                      |
| --- | ----------------------------------------- | ------------------------------------------- |
| 3   | Bluesky account and external videos       | Partly blocked (video import not built)     |
| 4   | Sign-in: complete or cancel               | Manual only                                 |
| 5   | Account switching                         | Manual only                                 |
| 6   | In-app recording                          | Manual only (physical iPhone)               |
| 7   | Posting                                   | Manual only                                 |
| 22  | Feed load and refresh                     | Manual only                                 |
| 23  | Switching feeds                           | Manual only                                 |
| 25  | Only the visible video plays              | Manual only                                 |
| 26  | Pause and scrub                           | Manual only                                 |
| 27  | Double speed                              | Manual only (iOS 17 has a simpler gesture)  |
| 28  | Likes                                     | Manual only                                 |
| 29  | Watch events                              | Manual only (exact 2,000 ms boundary is not hand-testable) |
| 40  | Device compatibility                      | Manual only                                 |
| 41  | Sign-in usability                         | Manual only (observer)                      |
| 42  | Feed usability                            | Manual only (observer)                      |
| 43  | Posting usability                         | Manual only (observer)                      |
| 44  | Accessibility                             | Manual only                                 |
| 71  | Posting failures and slow processing      | Manual only                                 |

## Common setup

### Backends

Pick the backend per run and record it. See `apps/ios/README.md` § Signing in
for how the build chooses one.

- **Local stack (Simulator only).** `make bootstrap` once, then `make up`. In
  Xcode set `OPENREEL_BACKEND=local` under Product > Scheme > Edit Scheme >
  Run > Arguments > Environment Variables. The PDS is `localhost:3000`, needs
  no invite, and handles end in `.pds.example.com`. Only one PDS runs, so
  account migration cannot be tested here. The local stack is the only place
  you can stop services to inject failures (see below).
- **AWS dev (device or Simulator).** The default for Debug builds and the only
  backend for Release builds: `https://dev.openreel.social`. Sign-up needs an
  invite; `infra/README.md` § "To create an account" shows how an operator
  mints one. Handles end in `.dev.openreel.social`. Do not stop or modify
  anything on the shared host for these tests; failure injection on AWS is
  done on the phone's network only.

Build the app per `apps/ios/README.md` § Setup (`xcodegen generate`, then run
from Xcode). Record the commit (`git rev-parse --short HEAD`).

### Accounts

Create two test accounts per run, **A** and **B**, with passwords you know:

- Local: the `curl ... com.atproto.server.createAccount` command in
  `apps/ios/README.md` § Debug builds, once with `alice` and once with `bob`.
- AWS: tap **Create account** in the app with an invite code from an
  operator, or ask an operator to run the seed script, which prints the handle
  and password it creates.

Never paste a real admin password or invite code into a test record, issue,
or pull request.

### Seed data

Run against the backend you test (add `PUBLIC_URL=https://dev.openreel.social`
and an operator-provided `PDS_ADMIN_PASSWORD` for AWS):

| Command            | Gives you                                                   |
| ------------------ | ----------------------------------------------------------- |
| `make seed-videos` | Six playable clips in Latest, from a new demo account       |
| `make seed-likes`  | Likes from demo accounts so Popular has an order            |
| `make seed-views`  | Watch events and likes so Trending has an order             |
| `make e2e-upload`  | One more clip, with each stage timed (useful as a sanity check) |

Rows that need "a populated feed" mean at least `make seed-videos`; rows about
ranked feeds also need `make seed-likes` and `make seed-views`.

### Failure injection

| Method                                                    | Use for                                                       |
| --------------------------------------------------------- | ------------------------------------------------------------- |
| Airplane mode, or Wi-Fi off, at a named step              | Offline errors, failed likes, failed refresh                  |
| Network Link Conditioner (Settings > Developer on device; Additional Tools for Xcode on a Mac for the Simulator), profile "100% Loss" or "Very Bad Network" | Slow or failing requests without losing the session          |
| Local stack: `docker compose -p openreel stop pds` (then `start pds`) | Server outage during sign-in, upload, or like                 |
| Local stack: `docker compose -p openreel stop media`      | Posts that never finish processing (slow-processing path)     |
| Local stack: `docker compose -p openreel stop appview`    | Feed load failure                                             |
| Proxyman or Charles (optional), with a breakpoint or map-local rule | Failing one specific request, such as `createRecord` but not `uploadBlob`, or returning HTTP 413 |

Restart anything you stopped (`docker compose -p openreel start <service>`)
before the next scenario. The project name is `openreel` unless you started the
stack with another `-p` / `COMPOSE_PROJECT_NAME`.

### Inspecting records

Likes and watch events are records in the viewer's own repository, readable
without signing in:

```sh
# PDS = http://localhost:3000 locally, https://dev.openreel.social on AWS
curl -s "$PDS/xrpc/com.atproto.repo.listRecords?repo=<handle-or-did>&collection=social.openreel.engagement.watchEvent&limit=10"
curl -s "$PDS/xrpc/com.atproto.repo.listRecords?repo=<handle-or-did>&collection=social.openreel.engagement.like&limit=10"
curl -s "$PDS/xrpc/com.atproto.repo.listRecords?repo=<handle-or-did>&collection=social.openreel.video.post&limit=10"
```

Pipe through `jq` to read `watchDurationMs`, `subject.uri`, and `createdAt`.

### What to record

Every row ends with a results table. Fill one line per device/backend run:

| Field         | Example                       |
| ------------- | ----------------------------- |
| Date          | 2026-12-14                    |
| Tester        | initials                      |
| Device        | iPhone 15 / iPhone SE (3rd gen) Simulator |
| iOS version   | 18.2                          |
| Build         | commit `abc1234`, Debug or Release |
| Backend       | local / AWS                   |
| Scenario      | number from the row           |
| Result        | Pass / Fail / Blocked / Not implemented |
| Notes         | what you saw, screenshots or screen recording path, issue link |

File a GitHub issue for each failure and link it in Notes.

---

## Row 3: Bluesky account and external videos

**Status:** Partly blocked. Signing in with an existing Bluesky account is
built; importing external videos is not.

**Preconditions**

- A team-owned test account on `bsky.social` (not a personal account).
- **A Release build.** Debug builds resolve DIDs at the deployment's private
  PLC directory (`Backend.current.plcURL`, from
  `Auth/AppAuthConfiguration.swift`), which does not know `bsky.social`
  accounts, so sign-in from a Debug build fails at "Could not look up this
  account's server." Release builds resolve at `https://plc.directory`. Release
  builds use client ID `https://openreel.social/oauth/ios-client-metadata.json`,
  which must be hosted (`apps/ios/README.md` § Release builds); if it is not,
  sign-in fails with `invalid_client_metadata`, which is an environment
  blocker, not an app failure.
- Note: the feed comes from the AWS AppView, which reads only the OpenReel
  PDSs' relay, so the Bluesky account will see OpenReel's videos, and its own
  posts (if any) will not appear in OpenReel feeds.

**Steps and expected results**

1. Sign in. On the first screen tap **Sign in**, type the Bluesky handle (for
   example `openreel-test.bsky.social`), and tap **Continue**.
   Approve OpenReel on the `bsky.social` page.
   - Expected: the app opens the Home tab. Profile tab shows `@<handle>` and
     "Identity hosted on" a `*.bsky.network` host.
2. Check identity: compare the DID shown in Profile > Account settings >
   **Technical details** (or the handle) with `curl -s "https://bsky.social/xrpc/com.atproto.identity.resolveHandle?handle=<handle>"`.
   - Expected: same DID.
3. Import a supported external video and check author, description, playback.
   - **Blocked:** there is no import feature in the app (nothing under
     `Sources/OpenReel/Create/` reads external posts, and no Lexicon or service
     handles imports). Record as Blocked.
4. Deleted, unavailable, or unsupported external videos show an error.
   - **Blocked:** same reason.

| Date | Tester | Device | iOS | Build | Backend | Scenario | Result | Notes |
| ---- | ------ | ------ | --- | ----- | ------- | -------- | ------ | ----- |
|      |        |        |     |       |         |          |        |       |

## Row 4: Sign-in flow: complete or cancel

**Status:** Manual only. Run on a device (AWS) and in the Simulator (local).

**Preconditions:** account A exists; app freshly installed or signed out
(Profile > Account settings > **Sign out**).

**Scenario 1: approve sign-in opens the correct account**

1. Tap **Sign in**, type A's handle, and tap **Continue**.
2. The screen shows "Connecting to your server…" with a **Cancel** button, and
   the browser sheet opens. Sign in with A's password and approve.
   - Expected: the sheet closes, Home shows the feed, Profile shows `@<A>`.
3. Force-quit and relaunch.
   - Expected: "Signing in…" briefly, then Home as A without a browser sheet.

**Scenario 1b: account creation (`prompt=create`)**

1. Sign out. On the first screen tap **Create account** (VoiceOver's hint
   names the server, for example `dev.openreel.social`).
2. On the server's page, choose a new handle and password, enter an invite
   code (AWS only), and approve.
   - Expected: the app opens Home signed in as the new handle; no password
     field ever appears inside the app itself.
3. Sign out; tap **Sign up on another server**, enter
   `example.com`, tap **Continue**.
   - Expected: a red message, either "example.com does not offer sign-up here.
     Create an account on its website, then sign in." or "That server does not
     support signing in with OpenReel."; the screen stays usable.

**Scenario 2: cancel returns signed out without an error**

1. Tap **Continue** on the **Sign in** screen with A's handle. When the
   browser sheet appears, close it with its ✕.
   - Expected: the **Sign in** screen again with no message; the field keeps
     the typed handle. Any red text here is a Fail; record it.
2. Repeat, but tap the in-app **Cancel** next to "Connecting to your server…".
   - Expected: the **Sign in** screen, no message.

**Scenario 3: server outage shows an error and allows retry**

1. Local: `docker compose -p openreel stop pds`. Device/AWS: airplane mode on.
2. Tap **Continue** on the **Sign in** screen with A's handle.
   - Expected: a red message such as "Could not reach localhost.", "You appear
     to be offline.", or "<host> is having trouble right now (HTTP 5xx)."; the
     field keeps the typed handle.
3. Restore the server or network and tap **Continue** again.
   - Expected: sign-in proceeds normally.

**Scenario 4: a second tap while pending does nothing**

1. Tap **Continue** on the **Sign in** screen, and while "Waiting for your
   server…" shows, tap **Continue** again (it is disabled) and press Go on
   the keyboard if it is visible.
   - Expected: one browser sheet only; no second sheet or error.

| Date | Tester | Device | iOS | Build | Backend | Scenario | Result | Notes |
| ---- | ------ | ------ | --- | ----- | ------- | -------- | ------ | ----- |
|      |        |        |     |       |         |          |        |       |

## Row 5: Keep accounts separate after switching

**Status:** Manual only. The app holds one session at a time: "switching"
means **Sign out** as A, then sign in as B. There is no multi-account switcher.

**Preconditions:** accounts A and B; `make seed-videos`; A has liked nothing,
B has liked nothing. Know which reel you will like (note its caption).

**Scenario 1: B sees B's likes and details, not A's**

1. Sign in as A. On Home, tap the heart on reel X.
   - Expected: heart fills, count +1.
2. Profile tab: note handle `@<A>`, follower counts, Liked tab shows X.
3. Profile > Account settings > **Sign out**. Sign in as B.
   - Expected: Home shows reel X with an empty heart and the AppView count
     (which includes A's like). Profile shows `@<B>`, B's counts, and B's
     Liked tab is empty. Nothing of A's profile shows.
4. Sign out, sign in as A again.
   - Expected: X's heart is filled again (read from A's repository).

**Scenario 2: an unfinished action from A is not submitted as B**

1. Local stack only. As A, pick a video in Create, write caption "from A",
   then stop the PDS (`docker compose -p openreel stop pds`) and tap **Post**.
   While it shows "Uploading…" or retries, start the PDS and immediately sign
   out and sign in as B.
2. As A, tap a heart with Network Link Conditioner on "Very Bad Network", then
   sign out and sign in as B before the heart settles.
   - Expected: no `social.openreel.video.post` with caption "from A" and no
     like from step 2 exists in B's repository (check with the
     `listRecords` commands under Inspecting records, `repo=<B>`). The Create
     tab is empty for B (no caption, no video), and B's hearts do not show
     A's like.
   - How the app ensures it: signing out or in resets the Create draft, and
     likes, follows, posts, comments and watch events are each tied to the
     account that started them (`ATProtoSessionManager.withAccount`), so a
     write still in flight when that account signs out is not sent. A record
     from A in B's repository, or A's draft visible to B, is a Fail.

**Scenario 3: checking B again does not reload unchanged data**

1. As B, switch between Home and Profile three times.
   - Expected: hearts do not flicker empty and back (likes load once per
     account, `LikeStore.sync`). The Profile tab does refresh its counts and
     videos each time it opens; that is intended.

**Scenario 4: if loading fails, another attempt is possible**

1. As B, turn on airplane mode, sign out, turn it off, and sign in as A with
   Network Link Conditioner at "100% Loss" right after the sheet closes.
   - Expected: hearts may start empty. Turn the conditioner off, sign out and
     back in (the next sign-in retries the like list); hearts show A's likes.
     Profile shows a **Try again** or **Retry** control when its load fails;
     tapping it after the network returns loads the profile.

| Date | Tester | Device | iOS | Build | Backend | Scenario | Result | Notes |
| ---- | ------ | ------ | --- | ----- | ------- | -------- | ------ | ----- |
|      |        |        |     |       |         |          |        |       |

## Row 6: Record and preview a video before posting

**Status:** Manual only, **physical iPhone** (the Simulator has no camera and
the record screen says so). AWS backend.

**Preconditions:** signed in as A; to retest first-use prompts, delete and
reinstall the app (or Settings > General > Transfer or Reset iPhone > Reset >
Reset Location & Privacy).

**Scenario 1: record, preview, post**

1. Create tab > **Record**. Allow camera and microphone when asked.
2. Tap the record button (VoiceOver label "Record"). The timer shows
   `0:0x / 1:00`. Record about 5 seconds; tap again ("Stop recording").
3. The take plays back with **Retake** and **Use video**. Tap **Use video**.
   - Expected: the Create form shows the preview and a line like
     `0:05 · 3.1 MB · 9:16` (portrait).
4. Caption "recorded test", tap **Post**.
   - Expected: "Uploading… n%", then "Processing…", then "Your video is live"
     and **Watch in Latest**, which opens the post on Home with sound.
5. Record a take and let it run to 60 seconds without stopping.
   - Expected: recording stops by itself at `1:00` and shows the review.

**Scenario 2: cancel or re-record without posting the discarded take**

1. Record a take, tap **Retake**, record a second take, tap **Use video**, post.
2. Record a take and close the camera (the X, "Close camera"); during
   recording the same control is "Stop and discard".
   - Expected: only the second take is posted (check A's profile grid and
     `listRecords` for `social.openreel.video.post`); closing posts nothing.

**Scenario 3: denied camera permission**

1. Settings > Privacy & Security > Camera > OpenReel off. Create > **Record**.
   - Expected: "Camera access is off" with "Allow OpenReel to use the camera in
     Settings to record videos. You can still choose a video from your
     library." and **Open Settings** / **Close**.
2. **Open Settings**, allow the camera, return to the app, tap **Record**.
   - Expected: the camera opens.

**Scenario 4: no microphone access still records silent video**

1. Settings > OpenReel > Microphone off. Record and post a take.
   - Expected: the camera shows "Microphone off: recording without sound"
     (tapping it opens Settings); the post plays without sound.

Also note whether the feed's audio works normally after closing the camera
(the app switches the audio session back).

| Date | Tester | Device | iOS | Build | Backend | Scenario | Result | Notes |
| ---- | ------ | ------ | --- | ----- | ------- | -------- | ------ | ----- |
|      |        |        |     |       |         |          |        |       |

## Row 7: Upload a video and create its post

**Status:** Manual only. Simulator (local or AWS) or device (AWS).

**Preconditions:** signed in as A; a short clip in Photos (Simulator: drag a
file onto the window, or `xcrun simctl addmedia booted clip.mp4`; generate one
with `ffmpeg -f lavfi -i testsrc2=size=1080x1920:rate=30 -t 5 -pix_fmt yuv420p clip.mp4`).
For progress to be visible, use a clip of 30 MB or more, or Network Link
Conditioner "3G".

**Scenario 1: clip, caption, tags saved under the signed-in account**

1. Create > **Choose from library**, pick the clip.
   - Expected: "Loading video…", then the preview and summary line.
2. Caption "row 7 test", tags `testing, row7`, Visibility **Public**, no
   content warning. Tap **Post**.
3. After "Your video is live", run the `listRecords` command for
   `social.openreel.video.post` with `repo=<A>`.
   - Expected: newest record has `caption: "row 7 test"`, `tags` with both
     tags, and the repo is A's DID.

**Scenario 2: upload progress, then processing**

- Expected during step 2: "Uploading… n%" rising to 100%, then "Processing…"
  with "Your video is posted. Preparing it for playback usually takes under a
  minute; you can keep browsing."

**Scenario 3: ready only when it is in the feed**

1. Local: `docker compose -p openreel stop media` before tapping **Post**.
   - Expected: stays on "Processing…"; never shows "Your video is live" while
     media is stopped. Start media again; within a minute it shows "Your video
     is live". (The 180-second timeout is Row 71.)
2. Tap **Watch in Latest**.
   - Expected: Home switches to Latest and shows the new post.

**Scenario 5: the uploaded file carries no location or device metadata**

1. Make a clip tagged the way an iPhone tags a recording, and add it to Photos:
   `ffmpeg -f lavfi -i testsrc2=size=1080x1920:rate=30 -t 3 -pix_fmt yuv420p -c:v libx264 -movflags use_metadata_tags -metadata "com.apple.quicktime.location.ISO6709=+40.7128-074.0060/" -metadata "com.apple.quicktime.model=Test Phone" -metadata "creation_time=2026-01-02T03:04:05Z" tagged.mov`
   then `xcrun simctl addmedia booted tagged.mov` (on a device, AirDrop it, or
   record a clip with Location Services on for the Camera app).
2. Post it as in Scenario 1.
3. From the newest record's `video.ref.$link` (the blob CID), download the
   original: `curl -o blob.mov "<PDS URL>/xrpc/com.atproto.sync.getBlob?did=<A>&cid=<cid>"`,
   then `ffprobe -v error -show_entries format_tags:stream_tags -of json blob.mov`.
   - Expected: no `location`/`ISO6709`, `make`/`model`, or the original
     `creation_time`. The video plays as before.

**Scenario 4: switching tabs preserves progress**

1. Start a post with a large clip; during "Uploading…", swipe or tap to Home,
   watch a reel, go back to Create.
   - Expected: progress continued (higher percentage or Processing), not reset.
2. During "Processing…", background the app for 10 seconds and return.
   - Expected: still processing or live; one post only.

**Scenario 5: repeated taps do not create another post**

1. Tap **Post** three times quickly.
   - Expected: the action bar turns into the upload progress after the first
     tap (no Post button during upload). `listRecords` shows exactly one new
     record.

**Scenario 6: unlisted post (recently shipped)**

1. Post another clip with Visibility **Unlisted** (footer: "Not shown in
   feeds. It's still public on your server, so anyone can find it on your
   profile or with a link.").
   - Expected: success shows "Your unlisted video is ready" and "It won't
     appear in feeds."; no **Watch in Latest**. The post is absent from Latest
     and the other feeds but present on A's profile grid, including when B
     opens A's profile.

**Scenario 7: content warning**

1. Post with a content warning selected.
   - Expected: on Home the post shows a blurred cover first and plays after
     the viewer chooses to watch.

| Date | Tester | Device | iOS | Build | Backend | Scenario | Result | Notes |
| ---- | ------ | ------ | --- | ----- | ------- | -------- | ------ | ----- |
|      |        |        |     |       |         |          |        |       |

## Row 22: Load and refresh a feed

**Status:** Manual only.

**Preconditions:** `make seed-videos`; signed in as A.

**Scenario 1: populated feed, first page**

1. Launch. Home shows the feed wheel at the top (Latest selected by default)
   and the first reel playing.
   - Expected: the first reel is the newest post
     (compare with `curl -s "$APPVIEW/xrpc/social.openreel.feed.getFeed?limit=1"`;
     `$APPVIEW` is `http://localhost:3001` or `https://dev.openreel.social/appview`).
2. Swipe up through at least 20 reels.
   - Expected: no spinner between pages (the next page loads 5 reels before
     the end); no reel repeats.

**Scenario 2: refresh replaces, does not append duplicates**

1. Run `make e2e-upload` against the same backend. On the first reel, pull
   down to refresh.
   - Expected: the new clip is first; swiping through shows each post once.

**Scenario 3: empty feed shows an empty state**

1. Local only, on a fresh stack with no posts (`make down`, remove the
   `openreel_*` volumes you own, `make up`) or by selecting a feed that is
   empty, such as Following for an account that follows nobody.
   - Expected: "No videos yet. Pull down or try again once something has been
     posted." with **Try again**.

**Scenario 4: failed initial load shows an error; failed refresh keeps videos**

1. Local: `docker compose -p openreel stop appview`, then force-quit and
   relaunch.
   - Expected: an error message (for example "Could not reach localhost.")
     with **Try again**. Start appview, tap **Try again**: the feed loads.
2. With the feed loaded, stop appview again and pull to refresh.
   - Expected: the existing reels stay visible and keep playing, and an
     orange banner under the feed wheel shows the error (for example "Could
     not reach localhost.") with **Retry**. Tapping **Retry** while appview
     is still stopped keeps the banner.
3. Start appview and tap **Retry**.
   - Expected: the banner goes away and the feed is replaced by its first
     page, as in scenario 2. A failure while loading the next page shows the
     same banner; **Retry** then loads that page without leaving your place.

| Date | Tester | Device | iOS | Build | Backend | Scenario | Result | Notes |
| ---- | ------ | ------ | --- | ----- | ------- | -------- | ------ | ----- |
|      |        |        |     |       |         |          |        |       |

## Row 23: Switch feeds without showing old results

**Status:** Manual only.

**Preconditions:** `make seed-videos`, `make seed-likes`, `make seed-views` so
Latest, Popular, and Trending differ; signed in as A.

**Scenario 1: switching clears A's videos and position, then loads B**

1. On Latest, swipe to the 4th reel.
2. Drag the feed wheel so Popular rests in the center (or tap Popular).
   - Expected: a spinner, then Popular's first reel (the most-liked seed
     clip). No Latest reel appears first; the position is the top, not the 4th.
3. Switch back to Latest.
   - Expected: Latest's newest post first (position not restored).

**Scenario 2: a late response from the old feed is ignored**

1. Network Link Conditioner "Very Bad Network" (or a Proxyman breakpoint on
   `getFeed`). Pull to refresh on Latest and, within a second, switch to
   Popular. Release the breakpoint for the Latest request first.
   - Expected: Popular's reels only; Latest's reels never replace them.

**Scenario 3: selecting the selected feed again does not reload it**

1. On Popular, swipe to the 3rd reel, then tap Popular in the wheel.
   - Expected: no spinner, still on the 3rd reel.

**Scenario 4: personalized feed consent (ADR-0014, recently shipped)**

1. Spin the wheel to **For you** (or another personalized feed).
   - Expected: a sheet "Use For you?" with "To rank videos for you, this feed
     reads", the records it reads (for example "Your likes"), the facts
     including "You can stop at any time in My feeds.", and **Use this feed** /
     **Not now**.
2. Tap **Not now**.
   - Expected: the wheel turns back to the previous feed, which keeps playing.
3. Select it again and tap **Use this feed**.
   - Expected: the feed loads. Selecting it later does not ask again.
4. Tap **My feeds** (the icon at the wheel's right). The feed's row reads "Uses
   your ... You agreed." with **Stop**. Tap **Stop**, **Done**, select the feed.
   - Expected: the sheet appears again.
5. Signed in with Share watch history off (Profile > Account settings), the
   sheet's watch history line says "Share watch history is off, so you have
   none and this feed uses your likes alone."

| Date | Tester | Device | iOS | Build | Backend | Scenario | Result | Notes |
| ---- | ------ | ------ | --- | ----- | ------- | -------- | ------ | ----- |
|      |        |        |     |       |         |          |        |       |

## Row 25: Play only the visible video

**Status:** Manual only. Run on an iPhone with sound on, and in the Simulator.

**Preconditions:** at least 10 playable reels; signed in.

**Scenario 1: only the visible reel plays or makes sound**

1. Swipe forward three reels slowly, back two, then flick quickly across five.
   - Expected: at rest, exactly one reel plays and only its audio is heard;
     no audio from a neighbor during or after fast swipes.

**Scenario 2: switching apps or tabs stops playback**

1. Swipe to the Create tab. Expected: feed audio stops.
2. Back to Home. Expected: the same reel resumes.
3. Go to the home screen; wait 5 seconds. Expected: silence.
4. Open a reel author's handle (opens their profile over the feed).
   Expected: the feed pauses underneath; closing the profile (**Back**)
   resumes it at the same reel.

**Scenario 3: resume only once visible and other pauses are cleared**

1. Tap the reel to pause it (play icon shows). Switch to Profile and back.
   - Expected: still paused (the user pause is kept), not auto-playing.
2. With a content-warning post covered, the reel does not play until revealed.

**Scenario 4: selecting a nonexistent reel does nothing**

- Not reachable from the UI; covered by code in `FeedPlaybackController`.
  Record as "N/A (no UI path)".

**Scenario 5: a broken video does not block scrolling**

1. Local: post a clip, wait until it plays, then make its media unavailable
   (`docker compose -p openreel stop media-cdn`) and refresh.
   - Expected: reels whose media cannot load show "This video can't be played
     right now."; swiping past them still works. Start media-cdn afterwards.

| Date | Tester | Device | iOS | Build | Backend | Scenario | Result | Notes |
| ---- | ------ | ------ | --- | ----- | ------- | -------- | ------ | ----- |
|      |        |        |     |       |         |          |        |       |

## Row 26: Pause and move to another point in a video

**Status:** Manual only.

**Preconditions:** a reel of 20 seconds or more (`VIDEO_FILE=long.mp4 make
e2e-upload`, or a 30-second `ffmpeg` clip). For watch-timing checks, Share
watch history on (Profile > Account settings).

**Scenario 1: pause and resume**

1. Tap the reel: it pauses with a large play icon. Tap again: it resumes.

**Scenario 2: scrub to the start and near the end; watch timing restarts**

1. Drag sideways along the thin bar at the bottom of the reel.
   - Expected: the bar thickens, shows a thumb and "elapsed / total" time, the
     frame follows the finger, the tab pages and the feed do not move.
2. Drag to the start; release; then drag near the end; release.
   - Expected: playback continues from each point.
3. Let it play 5 seconds after the last scrub, then swipe to the next reel.
   Inspect the newest `social.openreel.engagement.watchEvent`.
   - Expected: `watchDurationMs` about 5000 (counted from where the finger
     lifted), not the time before scrubbing.
4. Start a drag vertically on the bar.
   - Expected: the feed pages instead of scrubbing.

**Scenario 3: a drag update without a started drag is ignored**

- Internal event ordering; not reachable by hand. Record "N/A (no UI path)".

**Scenario 4: selecting the same reel again keeps its paused state**

1. Pause a reel, tap the selected feed in the wheel (no reload, Row 23 s3).
   - Expected: the reel stays paused.

| Date | Tester | Device | iOS | Build | Backend | Scenario | Result | Notes |
| ---- | ------ | ------ | --- | ----- | ------- | -------- | ------ | ----- |
|      |        |        |     |       |         |          |        |       |

## Row 27: Temporary and locked double speed

**Status:** Manual only. Scenarios 1–4 need **iOS 18**: the hold-and-swipe
gesture bridges a UIKit recognizer, which SwiftUI allows only from iOS 18. On
iOS 17 run scenario 5 instead. Both also offer the VoiceOver action "Play at
double speed". Record the iOS version.

The speed zones are the outer 28% of the reel's width on the left and right.

**Scenario 1: hold for 2x, release to 1x**

1. Touch and hold an edge of the reel (about 0.3 s). Expected: 2x playback and
   a badge with the swipe-down hint.
2. Lift. Expected: back to 1x.

**Scenario 2: lock 2x**

1. Hold an edge, then without lifting swipe down about 50 points. Expected: a
   brief lock confirmation; 2x continues after lifting.

**Scenario 3: unlock while holding**

1. On a locked reel, hold an edge, then swipe up. Expected: 1x, before or
   after lifting.
2. Also: hold an edge without locking, swipe up before lifting. Expected: 1x.

**Scenario 4: only the visible reel changes speed**

1. Lock 2x, swipe to the next reel. Expected: the new reel plays at 1x. Swipe
   back and record whether the first reel is at 1x or 2x.

**Scenario 5 (iOS 17 only): hold to lock and unlock 2x**

1. Touch and hold an edge (about 0.3 s), then lift. Expected: a brief "2×
   locked" confirmation and 2x playback that continues after lifting. There
   is no temporary 2x while holding and no swipe.
2. Hold an edge again and lift. Expected: back to 1x.
3. Swipe up starting from an edge without pausing first. Expected: the feed
   pages to the next reel; the speed does not change.

Also check that a hold on an edge does not page the feed or the tabs, and that
a quick tap on an edge still pauses.

| Date | Tester | Device | iOS | Build | Backend | Scenario | Result | Notes |
| ---- | ------ | ------ | --- | ----- | ------- | -------- | ------ | ----- |
|      |        |        |     |       |         |          |        |       |

## Row 28: Keep likes and displayed counts consistent

**Status:** Manual only.

**Preconditions:** `make seed-videos` and `make seed-likes`; signed in as A; a
reel X with a known count (read it from `getFeed`).

**Scenario 1: like then unlike, saved each time**

1. Tap the heart on X. Expected: filled, count +1. `listRecords` for
   `social.openreel.engagement.like` shows one record with `subject.uri` = X.
2. Tap again. Expected: empty, count back; the record is gone.

**Scenario 2: failed save restores heart and count**

1. Airplane mode on (or local `docker compose -p openreel stop pds`). Tap the
   heart on X.
   - Expected: it fills, then within a few seconds goes back to empty with the
     original count. No record is created.
2. Repeat for unlike on a liked reel: it returns to filled.

**Scenario 3: repeated taps while saving, and taps while signed out**

1. Network Link Conditioner "Very Bad Network". Tap the heart five times
   quickly.
   - Expected: the first tap applies; further taps are ignored until it lands.
     Final state matches the repository (zero or one like record, never more).
2. Signed out is not reachable for the feed (the app shows the sign-in screen
   when signed out). Record "N/A (feed requires sign-in)".

**Scenario 4: the server's new count replaces the temporary adjustment**

1. Like X, wait 10 seconds, pull to refresh.
   - Expected: the count equals the AppView's new count exactly once (not +2).

**Scenario 5: the count never drops below 0**

1. Pick a reel with 0 likes. Like it, then (from a second device or `curl`
   `com.atproto.repo.deleteRecord`) delete that like record, pull to refresh,
   and tap unlike.
   - Expected: count shows 0, never -1.

| Date | Tester | Device | iOS | Build | Backend | Scenario | Result | Notes |
| ---- | ------ | ------ | --- | ----- | ------- | -------- | ------ | ----- |
|      |        |        |     |       |         |          |        |       |

## Row 29: Save qualifying watches without interrupting playback

**Status:** Manual only. A watch counts at 2,000 ms or more
(`WatchEventRecorder.minimumWatchMs`). A person cannot reliably stop at 1,999
versus 2,000 ms; test well under and well over the threshold here, and treat
the exact boundary as a unit-test concern.

**Preconditions:** signed in as A; Profile > Account settings >
**Share watch history** on (subtitle "Your views become public. Feeds
ranked by views count them."; a watch counts after 2 seconds). Clear expectations by noting A's
newest watch event before starting.

**Scenario 1: sharing on, signed in**

1. Land on a reel and swipe away after about 1 second.
2. Land on the next reel, watch about 4 seconds, swipe away.
3. Inspect `social.openreel.engagement.watchEvent` for A.
   - Expected: one new record, for the second reel, with `watchDurationMs`
     roughly 4000, `context: "feed"`. None for the first reel.
4. Open an author's profile, play a video from the grid for 4 seconds.
   - Expected: a record with `context: "profile"`.

**Scenario 2: sharing off, or signed out**

1. Turn **Share watch history** off; watch a reel for 5 seconds; swipe.
   - Expected: no new record.
2. Signed out, the feed is not shown (sign-in screen). Record "N/A".

**Scenario 3: a failed save does not stop playback**

1. Sharing on. Local: `docker compose -p openreel stop pds` (AWS: Network Link
   Conditioner "100% Loss" only for the moment you swipe, then off). Watch 4
   seconds and swipe.
   - Expected: the next reel plays without interruption or error. No record
     is saved for that watch (not retried).

| Date | Tester | Device | iOS | Build | Backend | Scenario | Result | Notes |
| ---- | ------ | ------ | --- | ----- | ------- | -------- | ------ | ----- |
|      |        |        |     |       |         |          |        |       |

## Row 40: Device compatibility

**Status:** Manual only. The deployment target is **iOS 17.0**
(`apps/ios/project.yml`).

**Device matrix (minimum)**

| Slot          | Example                                   | Why                                   |
| ------------- | ----------------------------------------- | ------------------------------------- |
| Oldest OS     | Any device or Simulator on iOS 17.x       | Deployment target; 2x hold toggles    |
| Small screen  | iPhone SE (3rd gen) Simulator or device   | 4.7-inch, home button, no notch       |
| Current       | A recent iPhone on the latest iOS         | Main target                           |
| Large screen  | iPhone 16 Pro Max Simulator or device     | Largest layout                        |

**Steps (per device)**

1. Sign in (Row 4 scenario 1).
2. Browse 10 reels, switch feeds, open a profile and play from its grid.
3. Like, pause, scrub, and hold an edge for 2x (on iOS 17 the hold locks 2x;
   Row 27 scenario 5).
4. Post a clip from the library (Row 7 scenario 1); on a physical device also
   record one (Row 6 scenario 1).
5. Settings > Accessibility > Display & Text Size > Larger Text: set to the
   largest standard size and then the largest accessibility size; repeat steps
   2 and 4.
6. Rotate to landscape on Home, Create, Profile, and a sign-in screen.

**Expected:** no crash; every control in steps 1–4 reachable (not under the
home indicator, tab bar, or notch; not clipped); portrait videos keep their
proportions (not stretched); text wraps rather than truncating essential
labels; an upload in progress survives rotation and text-size changes. Record
how the app behaves in landscape (whether it rotates and whether anything
breaks) rather than assuming a requirement.

| Date | Tester | Device | iOS | Build | Backend | Text size | Orientation | Result | Notes |
| ---- | ------ | ------ | --- | ----- | ------- | --------- | ----------- | ------ | ----- |
|      |        |        |     |       |         |           |             |        |       |

## Usability observation script (rows 41, 42, 43)

Use this for each usability row.

- **Participant:** a teammate or volunteer who did not build the screen under
  test and has not seen it demonstrated. Ask for prior AT Protocol or Bluesky
  knowledge and note it.
- **Roles:** one facilitator reads tasks; one note-taker. Screen-record the
  device (Control Center > Screen Recording) with consent.
- **Introduction (read verbatim):** "We're testing the app, not you. Please
  think aloud: say what you're looking for and what you expect to happen.
  I can't help you during the tasks; if you would give up in real life, say
  so and we'll move on."
- **Rules:** read each task exactly as written. Do not point, hint, or explain
  terms. If asked a question, answer "What would you try?" Stop a task after
  3 minutes or when the participant gives up.
- **Note for every task:** time on task; success (unaided / with a wrong turn
  / failed or gave up); every error and dead end; hesitations over 5 seconds
  and where; words or messages they did not understand; direct quotes.
- **After each row:** ask "What was the hardest part?" and "What did you
  expect to happen when ...?" for each problem seen. Rate confidence 1–5.
- **Repeat after changes:** when a fix ships for a problem, rerun the same
  task with a new participant and record both results.

Record per task:

| Date | Participant (id) | Device | Build | Task | Time | Outcome | Errors / hesitations | Quotes |
| ---- | ---------------- | ------ | ----- | ---- | ---- | ------- | -------------------- | ------ |
|      |                  |        |       |      |      |         |                      |        |

## Row 41: Sign-in usability

**Status:** Manual only (observer). Backend: AWS on a device, with an existing
account whose handle and password you hand the participant on paper.

Tasks (read verbatim):

1. "You already have an account. Its details are on this card. Sign in."
2. (Card has a deliberately misspelled handle, such as `alcie.dev.openreel.social`.)
   "Sign in with this card."
3. "Start signing in, then change your mind and stop."
4. "Make a brand new account." (Give an invite code on paper only when the
   server page asks for one; note whether they understood what it was.)

Success: task 1 signed in within 2 minutes unaided. Task 2: participant reads
the message (for example "No account was found for ...") and can say what to
fix. Task 3: they get back to the first screen and know they are not signed
in. Task 4: they finish, and can say which server their account is on.
Specifically note reactions to "server", "handle", "DID", and "PDS"; the
placeholder text on the sign-in field; and the browser sheet hand-off.

## Row 42: Feed usability

**Status:** Manual only (observer). Populated feed with `make seed-videos`,
`make seed-likes`, `make seed-views`; participant signed in already.

Tasks (read verbatim):

1. "Change to a different list of videos than the one you're on."
2. "Which list of videos are you watching now?"
3. "Stop this video."
4. "Go back to the start of this video." then "Skip to near the end."
5. "Watch this video faster." then "Go back to normal speed."
6. "See more videos from the person who posted this one."

Success: each done unaided within 1 minute. Note which gestures were not
discovered (wheel drag, the My feeds button, tap-to-pause, the bottom
scrubber, edge hold for 2x and swipe to lock), whether the selected feed and
paused or 2x state were clear, and any accidental feed or tab swipes.
On iOS 17 task 5 uses the simpler gesture (hold an edge to lock 2x, hold
again to return to 1x; Row 27 scenario 5); record the iOS version.

## Row 43: Posting usability

**Status:** Manual only (observer). A device signed in to AWS (or the local
Simulator) with two clips in Photos. For task 2, the facilitator interrupts the
upload by turning on airplane mode once "Uploading…" appears.

Tasks (read verbatim):

1. "Post one of your videos with a caption, then find it where the newest
   videos are."
2. "Post the other video." (facilitator interrupts as above, then turns the
   network back on after the message appears) "What happened, and what would
   you do now?"
3. "Post a video that only people who visit your profile can find." (unlisted)

Success: task 1 finds the post in Latest (via **Watch in Latest** or the feed
wheel) within 3 minutes. Task 2: participant can explain that the post
failed, that the video and caption are still there, and retries with **Post**.
Task 3: chooses **Unlisted** and can say where the video will not appear.
Ask after each: "What is the app doing right now?" while "Uploading…" and
"Processing…" show, and note whether "Still processing" (if seen) reads as
success or failure.

## Row 44: Accessibility

**Status:** Manual only. Run on a physical iPhone (VoiceOver in the Simulator
is limited; Accessibility Inspector on the Mac is a useful supplement).

**Settings to test:** VoiceOver; Larger Text at the largest accessibility
size; Increase Contrast; Differentiate Without Color; Reduce Motion (note
only).

**Scenario 1: VoiceOver through the essential tasks**

With VoiceOver on (triple-click side button if set up), using swipe to move
and double-tap to activate only:

1. Sign in: reach **Create account**, **Sign in**, the handle field,
   **Continue**, and the browser sheet's fields.
2. Feed selection: the feed wheel items and **My feeds**; select another feed.
   In My feeds, reach **Hide**, **Show**, **Add**, **Stop**, **Done**.
3. Playback: on a reel, use the rotor Actions: "Pause" / "Play" and "Play at
   double speed" / "Play at normal speed". The scrubber adjusts in 5-second
   steps with swipe up/down.
4. Likes: the heart reads "Like" with a value like "12 likes" and hint "Touch
   and hold, then slide up for more actions."; double-tap toggles it.
5. Follow: reads "Follow @handle" / "Unfollow @handle"; the author handle has
   hint "Opens their profile".
6. Posting: Create tab, **Record** / **Choose from library**, caption field,
   Visibility picker, **Post**, the upload percentage, and the result
   ("Your video is live", **Watch in Latest**). On the camera: "Record",
   "Stop recording", "Use back camera", "Close camera".
7. Tab bar: each tab is announced by name.

Expected: every control has a meaningful label, none read as "button" alone
or as an image name, and every task completes without sighted help.

**Scenario 2: Larger Text and Increase Contrast**

1. Largest accessibility text size: repeat Row 40 steps 1–4. Expected:
   essential labels readable (wrapping allowed), buttons still reachable.
2. Increase Contrast and Differentiate Without Color on: check the like state
   (filled vs outline heart, not only color), selected feed in the wheel
   (size/opacity, not only color), error messages (icon plus text), and the
   pause state (play icon).

| Date | Tester | Device | iOS | Build | Backend | Setting | Task | Result | Notes |
| ---- | ------ | ------ | --- | ----- | ------- | ------- | ---- | ------ | ----- |
|      |        |        |     |       |         |         |      |        |       |

## Row 71: Recover from posting failures and slow processing

**Status:** Manual only. Local stack in the Simulator for scenarios that stop
services; Proxyman/Charles for request-specific failures.

**Preconditions:** signed in as A; clips in Photos, including one over 100 MB
(`ffmpeg -f lavfi -i testsrc2=size=1080x1920:rate=60 -t 120 -b:v 8M big.mp4`
gives roughly 120 MB; check with `ls -l`).

**Scenario 1: failed upload and failed record write each show an error and keep the draft**

1. Upload fails: pick a clip, caption "draft kept", then stop the PDS
   (`docker compose -p openreel stop pds`) or turn on airplane mode, tap
   **Post**.
   - Expected: an orange message (for example "Could not reach localhost." or
     "You appear to be offline."); the preview, caption, tags, and visibility
     remain; **Post** is enabled. Restore and tap **Post**: it posts once.
2. Record write fails, upload succeeds: in Proxyman, add a breakpoint or a
   map-local rule that answers `POST .../xrpc/com.atproto.repo.createRecord`
   with HTTP 500 while letting `uploadBlob` through. Tap **Post**.
   - Expected: "The server rejected the post: ..." (or a server-trouble
     message); draft kept. Remove the rule and retry: exactly one record.

**Scenario 2: expired session requests sign-in**

1. Make the session look expired to the app. With Proxyman, answer the
   upload (`POST .../xrpc/com.atproto.repo.uploadBlob`) with HTTP 401
   `{"error":"ExpiredToken"}` and the token refresh (`POST` to the
   authorization server's `/oauth/token`) with HTTP 400
   `{"error":"invalid_grant"}`. Tap **Post**. (Without a proxy, an operator
   can revoke the account's sessions only by destructive means; do not do
   that on AWS.)
   - Expected: "Your session has expired. Sign in again to post." and a
     **Sign in again** button that returns to the sign-in screen.
2. A server stuck asking for a DPoP nonce is not an expired session. With
   Proxyman, answer every `uploadBlob` with HTTP 401, header
   `WWW-Authenticate: DPoP error="use_dpop_nonce"`, and a new `DPoP-Nonce`
   header each time. Tap **Post**.
   - Expected: "<host> is having trouble right now (HTTP 401)."; the draft is
     kept, no **Sign in again** button, and Profile still shows the account.
     Proxyman shows three `uploadBlob` attempts and no `/oauth/token` call.

**Scenario 3: HTTP 413 explains the size limit; other errors explain the failure**

1. Pick the over-100 MB clip.
   - Expected: rejected when picked (`PickedVideo.load` checks the size) with
     "That video is too large. Videos can be up to 100 MB."; no upload starts.
2. With Proxyman, answer `uploadBlob` with HTTP 413 for a small clip.
   - Expected: the same size message.
3. Answer `uploadBlob` with HTTP 500 `{"error":"InternalServerError","message":"boom"}`.
   - Expected: a message that names the failure (for example "The server
     rejected the post: boom." or "<host> is having trouble right now (HTTP
     500).").

**Scenario 4: no clip selected, or another upload running, does nothing**

1. Fresh Create tab: **Post** is not shown until a video is chosen.
2. During "Uploading…": the Post button is replaced by progress; record that
   no second upload can start (also try **Choose another video**: it is not
   shown during upload).

**Scenario 5: after 180 seconds, show slow processing instead of success**

1. Local: `docker compose -p openreel stop media`. Post a short clip. Start a
   stopwatch at the tap.
   - Expected: "Processing…" until about 180 s after the tap, then "Still
     processing" with "This is taking longer than usual. Your video is posted
     and will appear in Latest once it's ready." (unlisted: "...will play once
     it's ready."). Never "Your video is live" while media is stopped.
2. Start media (`docker compose -p openreel start media`). Expected: the post
   appears in Latest within a minute. The Create tab stays on "Still
   processing" (it stopped polling); **Post another video** resets the form.

| Date | Tester | Device | iOS | Build | Backend | Scenario | Result | Notes |
| ---- | ------ | ------ | --- | ----- | ------- | -------- | ------ | ----- |
|      |        |        |     |       |         |          |        |       |

## Account migration (recently shipped; supports rows 4 and 5)

Not a numbered row, but listed here because it touches sign-in and account
state. **AWS only:** the local stack has one PDS. Steps are in
`apps/ios/README.md` § Moving your account to another server and
`docs/architecture/account-migration.md`.

1. Signed in as a throwaway account on `dev.openreel.social` that has posted
   and liked something, open Profile > Account settings > **Move to another
   server**.
2. **Allow Identity Changes**, approve on the server page.
3. New server `pds2.dev.openreel.social`, **Continue**; handle, email, new
   password, invite code (from an operator); **Create Account and Copy**.
4. **Email Me a Code**. No email is sent on dev; an operator runs
   `AWS_PROFILE=openreel-dev make aws-plc-token DID=did:plc:...` and passes
   you the code privately. Enter it, tap **Switch to pds2.dev.openreel.social**.
5. **Sign In to pds2.dev.openreel.social** with the new password.

Expected: after step 5, Profile shows "Identity hosted on
pds2.dev.openreel.social", the same DID, the same posts and likes; new posts
appear in Latest. Leaving the app during step 3 and reopening resumes at that
step; **Stop Moving** before step 4 leaves the account where it was.

| Date | Tester | Device | iOS | Build | Backend | Step | Result | Notes |
| ---- | ------ | ------ | --- | ----- | ------- | ---- | ------ | ----- |
|      |        |        |     |       |         |      |        |       |
