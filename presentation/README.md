# OpenReel demo deck

A slideshow for the capstone demo video, built as one static page. A phone
sits on the right of every slide and shows that slide's screen; moving to the
next slide is a finger swiping that phone's feed. The look follows the app's
Mono theme. Type is [Paper Mono](https://github.com/paper-design/paper-mono)
(SIL OFL, `assets/fonts/OFL.txt`).

## Run it

```sh
cd presentation
python3 -m http.server 8137
```

Open http://localhost:8137/. `#12` opens slide 12, and `#12.3` opens it at
step 3.

## Controls

| Key                         | Does                                           |
| --------------------------- | ---------------------------------------------- |
| → ↓ Space PgDn (or clicker) | Next step, then next slide                     |
| ← ↑ PgUp                    | Back                                           |
| F                           | Full screen                                    |
| C                           | Clean mode: hides the controls and the finger  |
| G                           | Jump to a slide                                |
| M                           | Unmute the demo recordings                     |
| R                           | Replay the current slide                       |

The mouse wheel and touch swipes also move between slides. Slide 10 (how a
feed ranks) is interactive: click the feeds and drag the sliders.

## Screen recordings

Demo chapters show a placeholder on the phone until a recording exists. Drop
these files into `media/` (portrait for the phone, 16:9 for the browser) and
they play automatically, muted and looping:

| File                       | Slide | What to record                                                  |
| -------------------------- | ----- | --------------------------------------------------------------- |
| `01-create-account.mp4`    | 7     | Fresh install, Create account, pick a server, OAuth, first feed |
| `02-watch.mp4`             | 8     | Fast swipes, hold for 2×, scrubbing                             |
| `03-choose-feed.mp4`       | 9     | Feed tabs, My feeds, add a feed by domain, For you consent      |
| `04-post.mp4`              | 11    | Record, caption, post, "being checked", then in Latest          |
| `05-social.mp4`            | 12    | Like, comment, open a profile, follow, Following feed           |
| `06-moderation.mp4`        | 13    | Moderation filters, a blurred video, report, takedown           |
| `07-move-account.mp4`      | 15    | Move to Another Server, email code, sign back in                |
| `08-bluesky.mp4`           | 17    | Sign in with Bluesky; Bluesky videos in Following               |
| `09-phone.mp4`             | 18    | The phone while liking and posting                              |
| `09-system-map.mp4`        | 18    | dev.openreel.social/debug at the same moment (16:9)             |

iPhone screen recordings work as they are. Placeholder text on each slide
says what to capture.

## Recording the video

Use a 1920×1080 browser window (or full screen on a 16:9 display), press C
for clean mode, and screen-record the browser while you step through. The
stage scales to fit any window, so the output looks the same everywhere.

`?still` turns off every animation, which is handy for screenshots.
`?freeze=400` swipes once and holds every animation 400 ms in, for checking
the transition frame by frame.
