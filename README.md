# OpenReel
Open-source short-form video on the [AT Protocol](https://atproto.com/guides/overview). Own your account, own your data, and control your algorithm.

https://github.com/user-attachments/assets/bbb6b7eb-41ea-43a1-b2c8-3fa1b04969aa

**Team Morpheus:** Zack Murry, Gabe Edwards, Andrew Hellman, Hamza Farah, Jersey Schunk, and
Hao Ouyang. Mentored by Dr. Alicia Esquivel Morel.

OpenReel is a decentralized social media platform for short-form content modeled off of Bluesky. It adopts the system architecture from the AT Protocol, which
allows interoperability with other platforms and extensive modularity. Every component of the platform can be substituted at the user's will.
User account data lives on Personal Data Servers (PDSs), and they can be moved between providers without losing one's followers, posts, likes, etc.
Additionally, through the use of custom feed generators (see [examples/feed-generator](examples/feed-generator/)), users can precisely control and audit their
algorithm. OpenReel also provides a thorough moderation service to protect users from harmful content.

Together, these features allow for a short-form video platform whose system architecture is properly aligned with the user's interests.

| Path | Contents |
| --- | --- |
| `apps/ios/` | Native SwiftUI app ([setup](apps/ios/README.md)) |
| `services/` | AppView, feed generator, media worker, classifier, event consumer, admin |
| `packages/` | Lexicons (`social.openreel.*`), database schema, shared service code |
| `infra/` | AWS CDK app and PDS config ([docs](infra/README.md)) |
| `docs/` | [ADRs](docs/adr/) and [architecture notes](docs/architecture/) |

## Local development

Requirements: Node v22, Docker (with Compose), and ffmpeg. `make check-tools` checks
for them.

```sh
make bootstrap    # install dependencies, create .env files
make up           # start the full stack
make seed-videos  # seed demo clips
make smoke        # check basic health and functionality
make check        # CI checks: format, lint, typecheck, test
make down         # stop the stack
```

`make` lists every target. http://localhost:3003/debug shows each request,
firehose event, and transcode job across the services as it happens. If
something else already uses port 5432 or 6379, set `POSTGRES_PORT` or
`REDIS_PORT` in `.env`. To point the iOS app at your local stack, set
`OPENREEL_BACKEND=local`.

## Dev environment

Once CI passes, every merge to `main` deploys to https://dev.openreel.social,
which the app uses by default. To check it:

```sh
PUBLIC_URL=https://dev.openreel.social make smoke
```

[infra/README.md](infra/README.md) covers deploying and operating it.
