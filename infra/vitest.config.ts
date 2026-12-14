import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    environment: 'node',
    include: ['test/**/*.test.ts'],
    // Synthesizing the CDK app takes several seconds, longer on a CI runner
    // that is also running the database and ffmpeg suites, so the defaults
    // (5 s per test, 10 s per hook) time out.
    testTimeout: 60_000,
    hookTimeout: 60_000,
  },
})
