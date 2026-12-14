import { mkdtemp, readdir, readFile, rm, stat, truncate, writeFile } from 'node:fs/promises'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { probe, transcode, TranscodeError, type TranscodeResult } from '../src/transcode.ts'
import {
  decodeAll,
  ffmpeg,
  hasFfmpeg,
  makeClip,
  probeStreams,
  type StreamInfo,
} from './support/media.ts'

/** Real ffmpeg on synthetic clips; skipped where ffmpeg is not installed. */
let dir: string

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), 'openreel-transcode-'))
})

afterAll(async () => {
  await rm(dir, { recursive: true, force: true })
})

const video = (streams: StreamInfo[]): StreamInfo => {
  const found = streams.find((s) => s.codec_type === 'video')
  if (found === undefined) throw new Error('no video stream')
  return found
}

/** Variant names and RESOLUTION attributes from a multivariant playlist. */
function variants(playlist: string): { uri: string; resolution: string; codecs: string }[] {
  const lines = playlist.split('\n').map((l) => l.trim())
  return lines.flatMap((line, i) => {
    if (!line.startsWith('#EXT-X-STREAM-INF')) return []
    return [
      {
        uri: lines[i + 1] ?? '',
        resolution: /RESOLUTION=(\d+x\d+)/.exec(line)?.[1] ?? '',
        codecs: /CODECS="([^"]+)"/.exec(line)?.[1] ?? '',
      },
    ]
  })
}

describe.skipIf(!hasFfmpeg)('transcode orientation and proportions (row 8)', () => {
  const cases = [
    { name: 'portrait 1080x1920', clip: { width: 1080, height: 1920 }, out: [720, 1280] },
    { name: 'landscape 1920x1080', clip: { width: 1920, height: 1080 }, out: [1280, 720] },
    {
      name: '1920x1080 marked for 90 degree rotation',
      clip: { width: 1920, height: 1080, rotation: 90 },
      out: [720, 1280],
    },
  ] as const

  describe.each(cases)('$name', ({ name, clip, out }) => {
    const [width, height] = out
    let outDir: string
    let result: TranscodeResult

    beforeAll(async () => {
      const slug = name.replace(/\W+/g, '-')
      const input = join(dir, `${slug}.mp4`)
      outDir = join(dir, `${slug}-out`)
      await makeClip(input, { ...clip, seconds: 1 })
      result = await transcode(input, outDir)
    }, 120_000)

    it('reports the largest rendition in the source orientation', () => {
      expect(result).toMatchObject({ width, height })
      expect(result.durationMs).toBeGreaterThan(900)
      expect(result.durationMs).toBeLessThan(1_200)
    })

    it('writes 720p and 360p variants with even dimensions and source proportions', async () => {
      const listed = variants(await readFile(join(outDir, 'playlist.m3u8'), 'utf8'))
      expect(listed.map((v) => v.uri)).toEqual(['avc_720/index.m3u8', 'avc_360/index.m3u8'])

      const portrait = height > width
      for (const variant of listed) {
        const stream = video(await probeStreams(join(outDir, variant.uri)))
        const [w = 0, h = 0] = [stream.width, stream.height]
        expect(`${w}x${h}`).toBe(variant.resolution)
        expect(w % 2).toBe(0)
        expect(h % 2).toBe(0)
        expect(h > w).toBe(portrait)
        expect(Math.max(w, h) / Math.min(w, h)).toBeCloseTo(16 / 9, 1)
        // Pixels are upright: no rotation left for the player to apply.
        expect(Math.abs(stream.side_data_list?.[0]?.rotation ?? 0) % 360).toBe(0)
      }
      const top = video(await probeStreams(join(outDir, 'avc_720/index.m3u8')))
      expect([top.width, top.height]).toEqual([width, height])
    })

    it('produces HLS that decodes end to end', async () => {
      await expect(decodeAll(join(outDir, 'playlist.m3u8'))).resolves.toBeUndefined()
      const segments = (await readdir(join(outDir, 'avc_720'))).filter((f) => f.endsWith('.m4s'))
      expect(segments.length).toBeGreaterThan(0)
    })

    it('writes a thumbnail in the same orientation', async () => {
      const poster = video(await probeStreams(join(outDir, 'poster.jpg')))
      expect(poster.codec_name).toBe('mjpeg')
      expect([poster.width, poster.height]).toEqual([width, height])
    })
  })
})

describe.skipIf(!hasFfmpeg)('transcode with and without sound (row 9)', () => {
  it('keeps the audio track in every variant of a clip with sound', async () => {
    const input = join(dir, 'with-sound.mp4')
    const outDir = join(dir, 'with-sound-out')
    await makeClip(input, { width: 720, height: 1280, audio: true })
    expect((await probe(input)).hasAudio).toBe(true)

    await transcode(input, outDir)

    const listed = variants(await readFile(join(outDir, 'playlist.m3u8'), 'utf8'))
    expect(listed).toHaveLength(2)
    for (const variant of listed) {
      expect(variant.codecs).toMatch(/mp4a\.40/)
      const streams = await probeStreams(join(outDir, variant.uri))
      expect(streams.map((s) => s.codec_type).sort()).toEqual(['audio', 'video'])
      expect(streams.find((s) => s.codec_type === 'audio')?.codec_name).toBe('aac')
    }
    await expect(decodeAll(join(outDir, 'playlist.m3u8'))).resolves.toBeUndefined()
  }, 120_000)

  it('produces silent, playable video for a clip without sound', async () => {
    const input = join(dir, 'silent.mp4')
    const outDir = join(dir, 'silent-out')
    await makeClip(input, { width: 720, height: 1280, audio: false })
    expect((await probe(input)).hasAudio).toBe(false)

    await expect(transcode(input, outDir)).resolves.toMatchObject({ width: 720, height: 1280 })

    const listed = variants(await readFile(join(outDir, 'playlist.m3u8'), 'utf8'))
    expect(listed).toHaveLength(2)
    for (const variant of listed) {
      expect(variant.codecs).not.toMatch(/mp4a/)
      const streams = await probeStreams(join(outDir, variant.uri))
      expect(streams.map((s) => s.codec_type)).toEqual(['video'])
    }
    await expect(decodeAll(join(outDir, 'playlist.m3u8'))).resolves.toBeUndefined()
  }, 120_000)
})

describe.skipIf(!hasFfmpeg)("transcode drops the upload's metadata", () => {
  // What a phone writes into a recording: where, on what, and when.
  const LOCATION = '+40.7128-074.0060/'
  const MAKE = 'OpenReelTestMake'
  const MODEL = 'OpenReelTestPhone 99'
  const CREATED = '2026-01-02T03:04:05.000000Z'
  // Free-text tags editing apps write; ffmpeg copies these into fMP4 init
  // segments unless told not to.
  const TITLE = 'Private title at 12 Example Street'
  const COMMENT = 'Private comment for my family'

  it('keeps no location, device, or date metadata in any rendition or the poster', async () => {
    const plain = join(dir, 'tagged-plain.mp4')
    const input = join(dir, 'tagged.mov')
    const outDir = join(dir, 'tagged-out')
    await makeClip(plain, { width: 720, height: 1280, audio: true })
    await ffmpeg([
      '-i',
      plain,
      '-c',
      'copy',
      '-movflags',
      'use_metadata_tags',
      '-metadata',
      `location=${LOCATION}`,
      '-metadata',
      `com.apple.quicktime.location.ISO6709=${LOCATION}`,
      '-metadata',
      `com.apple.quicktime.make=${MAKE}`,
      '-metadata',
      `com.apple.quicktime.model=${MODEL}`,
      '-metadata',
      `creation_time=${CREATED}`,
      '-metadata',
      `title=${TITLE}`,
      '-metadata',
      `comment=${COMMENT}`,
      input,
    ])
    // The source really carries the tags, so the check below means something.
    const source = await readFile(input)
    for (const value of [LOCATION, MAKE, MODEL, TITLE, COMMENT]) {
      expect(source.includes(value), value).toBe(true)
    }

    await transcode(input, outDir)

    const files = (await readdir(outDir, { recursive: true, withFileTypes: true }))
      .filter((entry) => entry.isFile())
      .map((entry) => join(entry.parentPath, entry.name))
    expect(files.some((f) => f.endsWith('poster.jpg'))).toBe(true)
    expect(files.length).toBeGreaterThan(3)
    for (const file of files) {
      const bytes = await readFile(file)
      for (const value of [LOCATION, MAKE, MODEL, TITLE, COMMENT, '2026-01-02T03:04:05']) {
        expect(bytes.includes(value), `${value} in ${file}`).toBe(false)
      }
    }
    await expect(decodeAll(join(outDir, 'playlist.m3u8'))).resolves.toBeUndefined()
  }, 120_000)
})

describe.skipIf(!hasFfmpeg)('transcode rejects unprocessable or unsafe input (row 72)', () => {
  /** Transcodes `input` expecting a TranscodeError and no playlist left behind. */
  async function expectRejected(input: string, message: RegExp): Promise<void> {
    const outDir = `${input}-out`
    await expect(transcode(input, outDir)).rejects.toThrow(TranscodeError)
    await expect(transcode(input, outDir)).rejects.toThrow(message)
    await expect(stat(join(outDir, 'playlist.m3u8'))).rejects.toMatchObject({ code: 'ENOENT' })
    await expect(stat(join(outDir, 'poster.jpg'))).rejects.toMatchObject({ code: 'ENOENT' })
  }

  it('rejects a corrupt (truncated) clip', async () => {
    const input = join(dir, 'corrupt.mp4')
    await makeClip(input, { width: 320, height: 568 })
    // Without faststart the moov atom is at the end; a cut-off upload loses it.
    await truncate(input, Math.floor((await stat(input)).size / 2))
    await expectRejected(input, /ffprobe exited/)
  })

  it('rejects an audio-only file', async () => {
    const input = join(dir, 'audio-only.mp4')
    const audio = join(dir, 'audio-only.m4a')
    await ffmpeg(['-f', 'lavfi', '-i', 'sine=duration=1', '-c:a', 'aac', audio])
    await writeFile(input, await readFile(audio))
    await expectRejected(input, /no video stream/)
  })

  it('rejects a zero-duration file', async () => {
    const input = join(dir, 'zero.mp4')
    // A video track with no samples: what an aborted recording can leave.
    await ffmpeg([
      '-f',
      'lavfi',
      '-i',
      'testsrc2=s=320x240:r=30',
      '-frames:v',
      '0',
      '-c:v',
      'libx264',
      '-movflags',
      '+frag_keyframe+empty_moov',
      input,
    ])
    const streams = await probeStreams(input)
    expect(streams.map((s) => s.codec_type)).toEqual(['video'])
    await expectRejected(input, /unknown duration/)
  })

  it('rejects text renamed to .mp4', async () => {
    const input = join(dir, 'notes.mp4')
    await writeFile(input, 'this is not a video, just some text\n'.repeat(50))
    await expectRejected(input, /ffprobe exited/)
  })

  describe('an uploaded HLS playlist', () => {
    let server: Server
    let base: string
    const requests: string[] = []

    beforeAll(async () => {
      server = createServer((req, res) => {
        requests.push(req.url ?? '')
        res.writeHead(404).end()
      })
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
      base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
    })

    afterAll(async () => {
      await new Promise((resolve) => server.close(resolve))
    })

    // The worker stores the blob as `source`, with no extension; a name ending
    // in .m3u8 is the case where only the format whitelist stops ffmpeg.
    it.each([
      ['source', /ffprobe exited/],
      ['upload.m3u8', /not on whitelist/],
    ])('named %s is refused without fetching anything it references', async (name, message) => {
      const input = join(dir, name)
      await writeFile(
        input,
        [
          '#EXTM3U',
          '#EXT-X-VERSION:3',
          '#EXT-X-TARGETDURATION:4',
          '#EXTINF:4.0,',
          `${base}/remote-segment.ts`,
          '#EXTINF:4.0,',
          'file:///etc/passwd',
          '#EXT-X-ENDLIST',
          '',
        ].join('\n'),
      )
      await expectRejected(input, message)
      expect(requests).toEqual([])
    })
  })
})
