# OpenReel Privacy Notice

**DRAFT for team and legal review. Not in effect.** This draft describes what
the OpenReel app and the services OpenReel runs actually collect and where it
goes, as built today. It is not legal advice, and it has not been reviewed by
a lawyer. Text in [square brackets] is a placeholder that must be filled in
before publication.

<!--
Reviewer notes (not shown in the app):
- Sources: docs/architecture/*.md, ADR-0004, 0009, 0011, 0013, 0014, 0015,
  0016, infra/README.md, and the code. If the system changes, update this
  file in the same pull request.
- Open legal questions are marked [legal review: ...].
- The app bundles this file (apps/ios/project.yml) and renders headings,
  paragraphs, and bullet lists. Keep to those: no tables or images.
-->

Last updated: [date of publication]

## Who runs OpenReel

OpenReel is an open-source video app built on the AT Protocol, the open
network Bluesky also uses. [Operator name] ("we") runs the OpenReel app and
the OpenReel services described below. Contact: [operator contact].

[legal review: identity of the data controller for each jurisdiction, a
postal address, a data protection officer or EU/UK representative if
required, and the lawful basis for each use below.]

OpenReel is in development. The only deployment today is a shared
development and demo environment hosted on Amazon Web Services (AWS) at
dev.openreel.social. There is no production service yet.

## The short version

- **Most of what you do on OpenReel is public.** Your videos, captions,
  comments, likes, and follows, and your watch history if you choose to
  share it, are public records in your account's repository. Any AT
  Protocol app, relay, or service anywhere can read, copy, and keep them,
  not just OpenReel.
- **Your identity belongs to you.** Your account is identified by a DID
  (decentralized identifier) that you control. We cannot revoke or reassign
  it, and you can move your account to another server.
- **Some things stay private.** Your email address, password, and sign-in
  sessions stay with your account's server. Your content filter settings,
  feed choices, and feed consents stay on your device.
- **We do not sell your data or show ads,** and the app contains no
  advertising, analytics, or tracking code.
- **You can delete your content,** individual posts and comments, all of
  your OpenReel records at once, or your whole account (see "Deleting your
  data").

## What is public

The AT Protocol stores each account's posts and activity as records in a
public repository on the account's server (its PDS, personal data server).
Repositories are designed to be read by anyone: that is how other apps,
feeds, and moderation services see the same content. On OpenReel, these are
public by default:

- **Video posts:** the video file you upload, exactly as uploaded, its
  caption, tags, alt text, content warnings, length, and the time you posted.
- **Comments** on videos.
- **Likes** of videos.
- **Follows** of other accounts. These are Bluesky follow records, so other
  Bluesky-compatible apps show them too.
- **Watch events,** only if you turn on Account > Share Watch History (off
  by default). Each one records which video you watched, for how long, the
  video's length, whether sound was on, how many times you rewatched, where
  in the app you watched it, and when. Turning the setting off stops new
  watch events; it does not delete ones already published.
- **Your handle and DID,** and your DID document (your handle, your
  server's address, and your public keys), in a public PLC directory.

Important details:

- **"Unlisted" posts are still public records.** Unlisted only keeps a post
  out of OpenReel's discovery feeds; anyone with the link, and any other
  app, can still see it.
- **The original file is public.** The video you upload is stored on your
  server and anyone can download it. Before uploading, the app rewrites the
  file without the metadata your phone or editing app embedded, such as the
  place and date it was recorded and the device, using Apple's filter for
  sharing; the picture and sound are not changed. The copies OpenReel makes
  for streaming carry no metadata from your file. Videos posted with app
  versions before December 2026 were uploaded unchanged and may still
  contain this metadata; delete and repost them to remove it. [Engineering:
  name the first app version with this change.]
- **Deleting is not recalling.** When you delete a post, OpenReel and
  well-behaved AT Protocol services remove their copies, but anyone who
  already copied a public record may keep it.

## What we collect and where it goes

### Your account, on your server

Your account lives on its PDS. If you created it with **Create Account** in
the app, the PDS is one we run (dev.openreel.social, or
pds2.dev.openreel.social). We run the unmodified open-source PDS published
by Bluesky. It holds:

- your handle, DID, email address, and password (stored as a hash), and the
  invite code you signed up with;
- your repository (all of the public records above) and the files you
  uploaded;
- your sign-in sessions and the apps you approved, which can include the
  IP address and browser or app details of the devices you sign in from;
- any app passwords you create.

Our PDSs do not send email today. Your email address is not used for
marketing.

If you signed in with an account hosted elsewhere, for example a Bluesky
account, that server holds this information instead and its own privacy
policy applies to it. OpenReel never sees your password: you sign in on your
server's own page, and the app receives a limited access token.

### The app, on your device

The app keeps, on your device only:

- your sign-in tokens and their signing key, in the iOS Keychain;
- your content filter settings, your chosen feeds, which personalized feeds
  you agreed to, whether you share watch history, and whether you have seen
  the public-data notices, in the app's settings storage.

The app uses the camera, microphone, and photo library only when you record
or choose a video to post. It contains no advertising, analytics, crash
reporting, or tracking code.

### Indexing: the relay and the AppView

Our relay collects new records from the PDSs we run and passes them to our
AppView, which keeps a searchable copy (an index) of the public records
OpenReel shows: video posts, comments, likes, follows, published watch
events, and handles. The index is how OpenReel builds feeds, profiles, and
counts. It keeps a record until the record is deleted from your repository
or your account is deleted or removed by moderation. The relay keeps a
short buffer of recent events so services can catch up after an outage.

### Feeds

Feeds are built from the index. Some feeds (Following, Friends of friends)
need to know who you are, so the app sends them a short-lived token from
your server that names your account. Personalized feeds (For you, Your
interests, Similar viewers) get that token only after you agree on the
feed's confirmation sheet, which lists the records it reads (your likes and
your published watch events). You can withdraw that agreement in My Feeds.
Our feed service stores nothing about you; it reads the index each time.
Agreeing lets a feed use your public records for you; it does not make them
any more or less public.

### Videos: storage and delivery

When you post a video, our media service downloads the file from your PDS,
converts it into streaming versions and a poster image, and stores them on
AWS (Amazon S3), delivered through Amazon CloudFront. When the post is
deleted, or your account is deleted or removed by moderation, the streaming
versions are deleted and removed from CloudFront's caches, usually within
minutes.

### Automated safety checks

Our automated checks are built but not yet running in our deployment. Once
they are, every video posted through our servers is checked automatically:
our classifier takes a few still frames from the smallest streaming version,
compares them against a list of known illegal images (when we have one),
and scores them with an image model for adult content. The result is
recorded in our moderation service: a label that the video looks safe, a
report for a human moderator to review, or an immediate takedown for a
match against known illegal material. The frames are used only for the
check and are not kept [engineering to confirm]. Sound is not analyzed at
the time of writing. See the Moderation Policy.

### Reports and moderation

When you report a video or an account, the report goes from your PDS to our
moderation service (Ozone, Bluesky's open-source moderation tool, which we
run). It records your account, what you reported, the reason you chose, and
any details you wrote, and moderators can see them. Moderation decisions
(labels, takedowns, notes) are kept with the history of the content or
account they concern. Labels our moderation service publishes about content
or accounts are public, like labels from any AT Protocol labeler.

A request to delete your account from the app is sent the same way, as a
report on your own account (see "Deleting your data").

### Bluesky videos (off by default)

OpenReel can show videos from Bluesky accounts that OpenReel users follow.
This is turned off on our deployment today. When it is on:

- our AppView receives those accounts' public posts from Bluesky's servers,
  and to do so tells Bluesky which Bluesky accounts are followed from
  OpenReel (as a list of accounts, not who follows them);
- the app plays those videos directly from Bluesky's video service, so
  Bluesky receives your device's IP address and learns which of its videos
  you watch, as it would in the Bluesky app.

### Logs and backups

- **Service logs.** Our services write diagnostic logs, which can include
  account identifiers (DIDs, handles), IP addresses, and request details.
  Container logs are kept in AWS CloudWatch for 14 days. The web server in
  front of our services keeps standard access logs (IP address, time,
  address requested, app or browser) on the server [engineering to confirm
  retention].
- **Debugging page.** Our development environment has a debugging page
  that shows recent requests and database queries live, which can include
  account identifiers and the content of requests. It is publicly reachable
  without a password, a deliberate choice for the development and demo
  environment, so anyone can see this activity while it is shown. [Must be
  restricted or turned off before the service is offered to the public.]
- **Backups.** We back up our PDS (accounts, repositories, uploaded files),
  PLC directory, and AppView database to a private, encrypted Amazon S3
  bucket. Each backup is deleted automatically after 30 days, so deleted
  data can remain in backups for up to 30 days.

### Who else receives data

- **Amazon Web Services** hosts all of the services above, stores videos
  and backups, delivers videos, and stores logs, as our service provider.
- **Cloudflare** provides DNS for openreel.social. It sees the lookups of
  our addresses, not your content.
- **Bluesky,** only as described in "Bluesky videos".
- **Anyone on the AT Protocol network** can read the public records
  described in "What is public".

We do not sell or rent personal information, and we do not share it for
advertising. [legal review: CCPA "sale"/"sharing" statement, and any
disclosure to authorities, for example reports of child sexual abuse
material to NCMEC where required.]

## How long we keep it

- **Public records and the index:** until you delete them, or your account
  is deleted or removed.
- **Streaming versions of videos:** until the post or account is deleted or
  removed.
- **Account data on our PDSs:** until the account is deleted.
- **Reports and moderation history:** kept, including after the account
  concerned is deleted [legal review: retention period].
- **Logs:** 14 days in CloudWatch; access logs as above.
- **Backups:** 30 days.
- **Identity history:** your DID's history in the PLC directory (handles
  and server addresses it has used) is permanent by design; see below.

## Deleting your data

From Account > Your Data in the app:

- **Delete a video** you posted from your profile: hold its thumbnail and
  choose Delete Video. Comments can be deleted the same way from the
  comment sheet, and likes are removed by unliking.
- **Delete Watch History** deletes every watch event you published.
- **Delete All OpenReel Data** deletes every OpenReel record in your
  repository: your videos, comments, likes, and watch events. It works on
  any server. It does not delete your follows, which are shared with other
  Bluesky-compatible apps, or your account.
- **Request Account Deletion** (accounts on our PDSs) sends us a request,
  from your signed-in account, to delete the account. An operator deletes it
  by hand: the account, its repository and files, and everything our
  services indexed from it. Until then the account keeps working.
  [Operator to commit to a response time, for example 30 days.]

AT Protocol servers normally confirm account deletion with a code sent by
email. Our PDSs do not send email yet, and the app's sign-in cannot delete
an account directly, so the request goes to an operator instead. You can
also ask at [operator contact].

If your account is on another server, delete it in that server's own
settings. When a server announces that an account was deleted, our AppView
removes everything it indexed from that account.

What deletion cannot remove: copies other services or people already made
of your public records; reports and moderation history about your account;
backups until they expire (30 days); and your DID's history in the PLC
directory.

## Your identity

Your DID is yours. It is registered in a public PLC directory, not owned by
OpenReel, and it stays the same if you move your account to another server
(Account > Move to Another Server). We cannot revoke your DID or give it to
anyone else. What we can do, as the operator of a server or a moderation
service, is stop hosting your account on our server or stop showing your
content in OpenReel. Your DID document's history, including past handles
and servers, stays in the PLC directory permanently. Deleting your account
from our PDS does not delete that history.

## Your rights

Depending on where you live, you may have rights to access, correct,
delete, or export your personal information, to object to or restrict some
uses, and to complain to a data protection authority. Much of this you can
do yourself: your repository can be exported by any AT Protocol tool, your
account can be moved, and your records can be deleted as described above.
For anything else, contact [operator contact].

[legal review: GDPR/UK GDPR rights and lawful bases, CCPA/CPRA notice at
collection and categories, response timelines, verification, appeals, and
international transfers to the United States.]

## Children

[legal review: minimum age, for example "OpenReel is not intended for
children under 13" (or 16 where required), and what happens if we learn a
child's account exists.]

## Changes

We will update this notice when the app or our services change what they
collect. [How users are told about material changes.]
