import { readFileSync } from 'node:fs'
import { join } from 'node:path'

import { describe, expect, it } from 'vitest'

/**
 * What the AWS host exposes beyond the security group: containers publish
 * ports on loopback only, and nginx decides which paths reach which of them.
 * These read the files deploy.sh installs on the host (infra/aws/scripts/).
 */
const infra = join(import.meta.dirname, '..')
const read = (path: string) => readFileSync(join(infra, path), 'utf8')

/** `location` blocks and the loopback port each proxies to, if any. */
function nginxLocations(conf: string): { path: string; port: number | undefined }[] {
  const blocks = conf.matchAll(/location\s+((?:=\s+)?\S+)\s*\{((?:[^{}]|\{[^{}]*\})*)\}/g)
  return [...blocks].map(([, path = '', body = '']) => {
    const port = /proxy_pass\s+http:\/\/127\.0\.0\.1:(\d+)/.exec(body)?.[1]
    return { path: path.replace(/\s+/g, ' '), port: port === undefined ? undefined : Number(port) }
  })
}

/** Every `ports:` entry in a Compose file. */
function publishedPorts(compose: string): string[] {
  return [...compose.matchAll(/^\s+ports:\n((?:\s+- .+\n|\s+#.*\n)+)/gm)].flatMap(([, list = '']) =>
    [...list.matchAll(/^\s+- ['"]?([^'"\n]+)['"]?$/gm)].map(([, entry = '']) => entry),
  )
}

describe('AWS host nginx', () => {
  const proxied = [
    ...nginxLocations(read('aws/nginx/openreel.conf')),
    ...nginxLocations(read('aws/nginx/openreel-pds2.conf')),
  ].filter((l) => l.port !== undefined)

  it('proxies only the public services, each at its own path', () => {
    expect(proxied.map((l) => `${l.path} -> ${l.port}`).sort()).toEqual(
      [
        '/plc/ -> 4101',
        '/appview/ -> 4102',
        '/feedgen/ -> 4103',
        '/media/ -> 4106',
        '= /debug -> 4104',
        '/debug/ -> 4104',
        '/ -> 4100',
        '/ -> 4108',
      ].sort(),
    )
  })

  it('exposes only the debug map of the admin service, not its status page or status API', () => {
    // Admin listens on 4104. Its '/' and '/api/status' report on internal
    // services and stay on loopback; reach them through an SSM port forward.
    // '/debug' is public by decision (#126, dev data only), which
    // DEBUG_PASSWORD can put behind Basic auth.
    const admin = proxied.filter((l) => l.port === 4104).map((l) => l.path)
    expect(admin.sort()).toEqual(['/debug/', '= /debug'])
  })

  it('never proxies the media service API, the relay, Ozone, the event consumer, or the classifier', () => {
    // 4110 is Ozone's loopback port; mod.<host> reaches it through its own
    // site. 4111 is the classifier's unauthenticated /status.
    for (const port of [4105, 4107, 4109, 4110, 4111]) {
      expect(proxied.map((l) => l.port)).not.toContain(port)
    }
  })

  it('keeps the PLC directory read-only from outside', () => {
    expect(read('aws/nginx/openreel.conf')).toMatch(
      /location \/plc\/ \{\s*limit_except GET HEAD \{ deny all; \}/,
    )
  })
})

describe('container ports', () => {
  it('publishes every port on the AWS host on loopback only', () => {
    const ports = publishedPorts(read('dev-server/compose.yaml'))
    expect(ports.length).toBeGreaterThan(5)
    for (const entry of ports) expect(entry).toMatch(/^127\.0\.0\.1:\d+:\d+$/)
  })

  it('publishes the local admin service on loopback only', () => {
    const compose = read('../compose.yaml')
    const admin = /^ {2}admin:\n((?: {4}.*\n|\n)+)/m.exec(compose)?.[1] ?? ''
    const ports = publishedPorts(admin)
    expect(ports).toHaveLength(1)
    expect(ports[0]).toMatch(/^127\.0\.0\.1:/)
  })
})
