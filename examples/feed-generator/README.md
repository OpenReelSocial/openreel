# Example feed generator

A minimal third-party OpenReel feed generator: TypeScript, no dependencies, no
database. It serves one feed, **Short clips** (recent videos up to 15 seconds,
newest first), built from an AppView's public Latest feed.

```sh
FEEDGEN_HOSTNAME=feeds.example.com node --experimental-strip-types server.ts
```

How to build on it, host it, and get viewers to add it is in
[docs/guides/feed-generator.md](../../docs/guides/feed-generator.md).

This directory is not a workspace package and is not deployed. Its tests live in
`services/appview/test/example-feed-generator.test.ts`.
