import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    environment: 'node',
    include: ['test/**/*.test.ts'],
    // The Postgres suites create databases and walk every migration up and
    // down with schema snapshots; on a shared CI runner that also runs the
    // other packages' database and ffmpeg suites, that outgrows Vitest's 5 s
    // test and 10 s hook defaults.
    testTimeout: 60_000,
    hookTimeout: 60_000,
  },
})
