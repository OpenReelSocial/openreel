# Privacy notice

The [OpenReel project](https://github.com/OpenReelSocial/openreel) runs
OpenReel, an open-source video app on the AT Protocol, the network Bluesky
uses. OpenReel is in development. We run one demo service at
dev.openreel.social on Amazon Web Services.

<!--
Reviewer notes (not shown in the app):
- This is the short notice the app shows. It has not had legal review.
  Before a public launch, decide: the data controller and a privacy contact
  address, lawful bases and GDPR/UK GDPR and CCPA/CPRA wording, a minimum
  age, a response time for account deletion (ADR-0016), NCMEC reporting,
  and how material changes are announced.
- Sources: docs/architecture/*.md, ADR-0004, 0009, 0011, 0013, 0014, 0015,
  0016, infra/README.md, and the code. If the system changes, update this
  file in the same pull request. Keep it short.
- The app renders headings, paragraphs, and bullet lists only: no tables
  or images.
-->

## What's public

Your original video files, captions, comments, likes, follows, and handle
are public records on your server. Any AT Protocol app or service can
read them and keep copies.

- **Unlisted** only keeps a video out of OpenReel's discovery feeds.
  The video stays public.
- **Share watch history** is off by default. When it's on, watch events
  are public and feeds ranked by views count them.
- We remove **location and device details** from videos before upload.

## What stays private

- You sign in on your server's page. Your email and password stay there.
  OpenReel never sees your password.
- Your sign-in tokens, filters, and feed choices stay on your device.
- No ads, analytics, or tracking. We don't sell data.

## How we use your data

- We build **feeds and profiles** from copies of public records.
  Personalized feeds read your likes and shared watches only with your
  permission. You can turn this off in My feeds.
- We convert **videos** to streaming copies served through Amazon CloudFront.
- For **safety checks**, we review a few still frames per video, then
  discard them. We keep reports and moderators' decisions.
- **Logs** keep account names and IP addresses for 14 days. Backups last
  30 days. During development, a public debugging page shows live requests.

## Deleting your data

In Account > Your data, delete your watch history or all OpenReel videos,
comments, likes, and watch events. You keep your follows. To delete one
video, press and hold it on your profile.

On OpenReel servers, **Request account deletion** asks an operator to
delete your account. Our servers can't send email yet. Deletion is permanent.

Deletion can't erase copies others made or your moderation history.
Backups expire after 30 days. Your DID's history stays in the public PLC
directory.

## Your identity

Your identity (DID) belongs to you. OpenReel can't revoke it. You keep it when you
move your account to another server.

## Questions

Open an issue on [GitHub](https://github.com/OpenReelSocial/openreel/issues).
Use Account > Your data for account requests so they come from your
signed-in account.
