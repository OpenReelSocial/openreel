import { describe, expect, it } from 'vitest'

import {
  hlsArgs,
  LADDER,
  planRenditions,
  STRIP_METADATA,
  type Probe,
  type Rendition,
} from '../src/transcode.ts'

const source = (width: number, height: number, hasAudio = false): Probe => ({
  width,
  height,
  durationMs: 3_000,
  hasAudio,
})

const names = (renditions: Rendition[]): string[] => renditions.map((r) => r.name)

describe('planRenditions', () => {
  it('produces 720p and 360p for a 1080x1920 source', () => {
    expect(planRenditions(source(1080, 1920))).toEqual([...LADDER])
  })

  it('produces only 360p for a 480x854 source (never upscales)', () => {
    const plan = planRenditions(source(480, 854))
    expect(names(plan)).toEqual(['avc_360'])
    expect(plan[0]?.shortSide).toBe(360)
  })

  it('shrinks the smallest H.264 rendition to an even short side for a tiny source', () => {
    const plan = planRenditions(source(241, 426))
    expect(plan).toHaveLength(1)
    expect(plan[0]).toMatchObject({ name: 'avc_360', codec: 'h264', shortSide: 240 })
  })

  it.each([
    [1920, 1080, ['avc_720', 'avc_360'], [720, 360]],
    [854, 480, ['avc_360'], [360]],
    [426, 241, ['avc_360'], [240]],
  ])(
    'applies the same rules to a %ix%i landscape source',
    (width, height, expectedNames, shortSides) => {
      const plan = planRenditions(source(width, height))
      expect(names(plan)).toEqual(expectedNames)
      expect(plan.map((r) => r.shortSide)).toEqual(shortSides)
    },
  )

  it('rejects a ladder with no H.264 rendition', () => {
    const hevcOnly: Rendition[] = [
      { name: 'hvc_720', codec: 'hevc', shortSide: 720, maxrate: '2000k' },
    ]
    expect(() => planRenditions(source(480, 854), hevcOnly)).toThrow(/no H\.264/)
    // Even when the HEVC rung fits, an H.264 fallback is required.
    expect(() => planRenditions(source(1080, 1920), hevcOnly)).toThrow(/no H\.264/)
    expect(() => planRenditions(source(1080, 1920), [])).toThrow(/no H\.264/)
  })
})

/** The values following each occurrence of `flag`. */
function valuesOf(args: string[], flag: string): string[] {
  return args.flatMap((arg, i) => (arg === flag ? [args[i + 1] ?? ''] : []))
}

describe('hlsArgs', () => {
  it('drops the source metadata and chapters right after the input', () => {
    const args = hlsArgs('/in/source', '/out', [LADDER[0] as Rendition], false)
    const at = args.indexOf('-i') + 2
    expect(args.slice(at, at + STRIP_METADATA.length)).toEqual([...STRIP_METADATA])
  })

  const both = [...LADDER]

  it('maps one audio track per rendition and encodes AAC when the source has sound', () => {
    const args = hlsArgs('/in/source', '/out', both, true)
    const maps = valuesOf(args, '-map')
    expect(maps.filter((m) => m === '0:a:0')).toHaveLength(both.length)
    expect(maps.filter((m) => /^\[v\d\]$/.test(m))).toEqual(['[v0]', '[v1]'])
    expect(valuesOf(args, '-c:a')).toEqual(['aac'])
    expect(valuesOf(args, '-b:a')).toEqual(['128k'])
    expect(valuesOf(args, '-ac')).toEqual(['2'])
  })

  it('maps and encodes no audio for a silent source', () => {
    const args = hlsArgs('/in/source', '/out', both, false)
    expect(valuesOf(args, '-map')).toEqual(['[v0]', '[v1]'])
    expect(args.some((arg) => arg.startsWith('-c:a') || arg === '0:a:0')).toBe(false)
    expect(args).not.toContain('-b:a')
  })

  it('uses the high H.264 profile for 720p and main for 360p', () => {
    const args = hlsArgs('/in/source', '/out', both, false)
    expect(valuesOf(args, '-c:v:0')).toEqual(['libx264'])
    expect(valuesOf(args, '-c:v:1')).toEqual(['libx264'])
    expect(valuesOf(args, '-profile:v:0')).toEqual(['high'])
    expect(valuesOf(args, '-profile:v:1')).toEqual(['main'])
  })

  it('pairs each video stream with its audio stream in the variant map', () => {
    expect(valuesOf(hlsArgs('/in/source', '/out', both, true), '-var_stream_map')).toEqual([
      'v:0,a:0,name:avc_720 v:1,a:1,name:avc_360',
    ])
    expect(valuesOf(hlsArgs('/in/source', '/out', both, false), '-var_stream_map')).toEqual([
      'v:0,name:avc_720 v:1,name:avc_360',
    ])
  })

  it('splits the source once per rendition and scales each to its short side', () => {
    const plan = planRenditions(source(241, 426))
    const [graph] = valuesOf(hlsArgs('/in/source', '/out', plan, true), '-filter_complex')
    expect(graph).toMatch(/^\[0:v\]split=1\[s0\];\[s0\]scale=/)
    expect(graph).toContain(',240)')
    expect(graph).toContain('format=yuv420p')
    expect(valuesOf(hlsArgs('/in/source', '/out', plan, true), '-var_stream_map')).toEqual([
      'v:0,a:0,name:avc_360',
    ])
  })

  it('refuses non-file protocols and non-video containers on input', () => {
    const args = hlsArgs('/in/source', '/out', both, false)
    expect(valuesOf(args, '-protocol_whitelist')).toEqual(['file'])
    expect(valuesOf(args, '-format_whitelist')).toEqual(['mov,mp4,matroska,webm'])
    // The guards apply to the input, so they come before -i.
    expect(args.indexOf('-format_whitelist')).toBeLessThan(args.indexOf('-i'))
  })
})
