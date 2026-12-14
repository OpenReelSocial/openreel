import { describe, expect, it } from 'vitest'

import { readConfig } from '../src/config.ts'

describe('appview readConfig validation', () => {
  it.each([undefined, '', '   '])('requires DATABASE_URL (%j)', (value) => {
    expect(() => readConfig({ DATABASE_URL: value })).toThrow('DATABASE_URL is not set')
  })

  it('starts with only DATABASE_URL, using local defaults for the rest', () => {
    const config = readConfig({ DATABASE_URL: 'postgres://openreel:test@localhost/openreel' })

    expect(config).toMatchObject({
      databaseUrl: 'postgres://openreel:test@localhost/openreel',
      jetstreamUrl: 'ws://localhost:6008/subscribe',
      feedgenUrl: 'http://localhost:3002',
      adminPassword: undefined,
      modServiceDids: [],
      labelers: [],
    })
  })

  it('treats a blank ADMIN_PASSWORD as unset rather than as an empty password', () => {
    expect(
      readConfig({ DATABASE_URL: 'postgres://localhost/openreel', ADMIN_PASSWORD: '  ' })
        .adminPassword,
    ).toBeUndefined()
  })
})
