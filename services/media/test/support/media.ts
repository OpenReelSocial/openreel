import { execFile, spawnSync } from 'node:child_process'
import { promisify } from 'node:util'

/**
 * Synthetic clips for the ffmpeg-backed suites. Clips are generated per run
 * (a second of test pattern), so no video fixtures are checked in. The suites
 * skip when ffmpeg/ffprobe are not installed.
 */
const run = promisify(execFile)

export const hasFfmpeg =
  spawnSync('ffmpeg', ['-version']).status === 0 && spawnSync('ffprobe', ['-version']).status === 0

/** Runs ffmpeg quietly, overwriting outputs. */
export async function ffmpeg(args: string[]): Promise<void> {
  await run('ffmpeg', ['-v', 'error', '-y', ...args])
}

export interface ClipOptions {
  width: number
  height: number
  seconds?: number
  audio?: boolean
  /** Display rotation written into the container, as phones record portrait video. */
  rotation?: number
}

/** Encodes an H.264 (+ AAC) test-pattern clip at `path` (an .mp4). */
export async function makeClip(path: string, options: ClipOptions): Promise<void> {
  const seconds = options.seconds ?? 1
  const encoded = options.rotation === undefined ? path : `${path}.unrotated.mp4`
  const args = ['-v', 'error', '-y']
  args.push('-f', 'lavfi', '-i', `testsrc2=s=${options.width}x${options.height}:r=30:d=${seconds}`)
  if (options.audio === true) {
    args.push('-f', 'lavfi', '-i', `sine=frequency=440:duration=${seconds}`)
  }
  args.push('-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p')
  if (options.audio === true) args.push('-c:a', 'aac', '-shortest')
  args.push(encoded)
  await run('ffmpeg', args)
  if (options.rotation !== undefined) {
    // Rewrites only the display matrix, as a phone's camera does.
    await run('ffmpeg', [
      '-v',
      'error',
      '-y',
      '-display_rotation',
      String(options.rotation),
      '-i',
      encoded,
      '-c',
      'copy',
      path,
    ])
  }
}

export interface StreamInfo {
  codec_type?: string
  codec_name?: string
  width?: number
  height?: number
  side_data_list?: { rotation?: number }[]
}

/** ffprobe's view of a file or playlist (local path or URL). */
export async function probeStreams(input: string): Promise<StreamInfo[]> {
  const { stdout } = await run('ffprobe', [
    '-v',
    'error',
    '-show_entries',
    'stream=codec_type,codec_name,width,height:stream_side_data=rotation',
    '-of',
    'json',
    input,
  ])
  return (JSON.parse(stdout) as { streams?: StreamInfo[] }).streams ?? []
}

/** Decodes every frame of a playlist or file, as a player would; throws on any error. */
export async function decodeAll(input: string): Promise<void> {
  await run('ffmpeg', ['-v', 'error', '-xerror', '-i', input, '-f', 'null', '-'])
}
