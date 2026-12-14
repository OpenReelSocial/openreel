# OpenReel Moderation Policy

**DRAFT for team and legal review. Not in effect.** This draft describes how
content is filtered, labeled, and removed in OpenReel as built today, and
says plainly what is not built yet. It is not legal advice. Text in [square
brackets] is a placeholder that must be filled in before publication.

<!--
Reviewer notes (not shown in the app):
- Sources: docs/architecture/moderation.md, classifier.md, feeds.md
  ("Moderation labels"), bluesky-videos.md, ADR-0009, ADR-0013, ADR-0015,
  infra/README.md (Takedowns, Reports), and the code. Update this file when
  any of them changes what is filtered or flagged.
- "Switched on" status is as of this draft: Ozone receives reports on AWS
  when its signing key is set; the app's baseline labeler DID
  (Backend.baselineLabelerDID) and the AppView's LABELERS are not set; the
  classifier runs only locally (COMPOSE_PROFILES=classifier), not on AWS.
  Re-check before publishing.
- The app bundles this file (apps/ios/project.yml) and renders headings,
  paragraphs, and bullet lists. Keep to those: no tables or images.
-->

Last updated: [date of publication]

## How moderation works on OpenReel

OpenReel is built on the AT Protocol, where your posts live in your own
account's repository on your server. Moderation in OpenReel therefore
works on **reach, not storage**: when we remove a video, OpenReel stops
showing it, and our servers stop serving it, but if your account is on
someone else's server the post may still exist there and in other apps.

There are three layers:

- **Baseline moderation** by OpenReel, which applies to everyone using the
  app and cannot be turned off.
- **Labels,** from OpenReel's moderation service and from creators' own
  content warnings, which you can choose to show, blur, or hide.
- **Automated checks** of every video posted through our servers, which
  propose labels for human moderators to confirm (built, not yet running).

Parts of this are built but not yet switched on in our deployment. Each
section below says what is live.

## What is not allowed

[Team to decide the final rules. Proposed baseline, from the project plan:]

- Child sexual abuse material, or any sexual content involving minors.
- Content that promotes or incites real-world violence.
- Other content that is illegal where we operate [legal review:
  jurisdiction].
- Spam and platform manipulation.
- Harassment and hate [team to define].

Content that is allowed but not for everyone, such as adult content and
graphic violence, must carry a content warning (see below). Our moderators
may add one if the creator did not.

## Labels and what the app does with them

A label is a short tag attached to a video or an account. Labels come from
creators (content warnings they choose when posting) and from moderation
services. The app reads them and, using your settings in Account >
Moderation, shows the video, blurs it behind a "Show video" cover, adds a
badge, or hides it:

- **Adult content** (labels `nsfw`, `porn`, `sexual`, `nudity`): blurred by
  default.
- **Graphic violence** (`graphic-violence`, `graphic-media`, `gore`):
  blurred by default.
- **Misinformation** (`misinformation`): a badge on the video by default.
- **Spam** (`spam`): a badge by default. Discovery feeds also move posts our
  moderation service labeled spam to the end.
- **Content warning** (`!warn`): always blurred, whatever your settings.
- **Removed** (`!hide`, `!takedown` from a moderation service): always left
  out of feeds and cannot be revealed. A creator cannot hide their own post
  this way.
- **Safe** (`safe`): no effect in the app. It marks a video that passed the
  automated checks (see "Safe-by-default feeds").

For each category you can choose Show, Blur (or Label), or Hide. Your
choices are kept on your device.

When you post, you can add the content warnings Adult content and Graphic
violence. These work today.

[Not built: hiding adult content from minors. The app does not know users'
ages; the project plan's "hidden from minors" behavior needs an age policy
first.]

## OpenReel's moderation service

OpenReel runs Ozone, Bluesky's open-source moderation service, as its
baseline moderation service. Moderators use it to review reports and the
automated checks' findings, and to apply labels and takedowns.

Live today: reports reach Ozone, and operators act on them. Not yet
switched on: publishing Ozone's labels to the app. Until it is, the app
shows creators' content warnings but no labels from our moderation service.

Other moderation services ("labelers") can be run by anyone on the AT
Protocol. The app does not yet let you add one; this is planned.

## Automated checks

Not yet running in our deployment: the classifier is built and tested, but
not deployed yet. Once it is, every video posted through our servers is
checked automatically after it has been processed for streaming. The
classifier samples still frames from the video and:

- **compares them against a list of known child sexual abuse images**
  (perceptual hashes supplied by vetted organizations). A match removes the
  video at once, without waiting for review. Nothing can match until an
  operator installs such a list; none is installed;
- **scores them with an image model for adult content.** A video that
  scores above the threshold is sent to human review with the proposed
  label `nsfw`, and a moderator confirms the label or marks the video safe;
- otherwise **labels the video `safe`.**

If the classifier cannot check a video, the video is sent to human review
rather than passed. While the classifier is behind or down, new videos still
play but are not labeled safe.

Not built yet: checks on sound or speech (transcripts), and automatic
detection of graphic violence. Videos from servers that use web-based
identities (`did:web`) and Bluesky videos are not checked.

## Safe-by-default feeds

OpenReel's discovery feeds can be set to show only videos labeled `safe`,
so that a new video enters discovery only after it passes the automated
checks or a moderator clears it. This setting exists but is off in our
deployment today, until the automated checks run and our moderation
service's labels are switched on.
The Following feed shows the accounts you follow regardless.

## Reporting

Hold the heart on any video and choose **Report** to report the video or
its account, with a reason (spam; illegal or against the rules; misleading;
unwanted sexual content; harassment or hate; something else) and optional
details. Reports go from your server to OpenReel's moderation service. On
servers where reporting is not set up yet, the app says so and nothing is
sent. See the Privacy Notice for what a report records.

## Takedowns

When a moderator or operator takes down a video or an account:

- OpenReel's AppView deletes it from its index at once, so it disappears
  from feeds, profiles, and comments, and it is not indexed again if it
  reappears. A video's comments go with it; an account's videos, comments,
  likes, and watch history go with the account.
- The streaming versions of the video are deleted from our storage and
  removed from the CDN.
- If the account is on one of our servers, the server also stops serving
  the record or the account, and a taken-down account cannot sign in or
  post.
- If the account is on another server, the post still exists there.

Takedowns can be reversed. Reversing one does not restore what the index
removed until the creator's server sends it again.

## Bluesky videos

When OpenReel shows videos from Bluesky (off by default), Bluesky's own
moderation applies to them: posts Bluesky's moderation service removes are
removed here, and its other labels are shown according to your settings.
Our moderators can label or take them down too. They are not
automatically checked by OpenReel, so they are kept out of discovery feeds
by default.

## Appeals

[Not built.] There is no appeal button in the app yet. If you believe your
content or account was moderated in error, contact [operator contact] with
the post or account concerned. [Team to decide: who reviews appeals, the
response time, and whether to use Ozone's built-in appeal reports.]

## Legal requests

[legal review: handling of court orders and law enforcement requests,
copyright notices (for example DMCA), and mandatory reporting of child
sexual abuse material to NCMEC or other authorities.]

## Changes

We will update this policy when what we filter or flag changes. [How users
are told about material changes.]
