/**
 * Host-owned FFmpeg video renderer for knowledge-subscription briefs.
 *
 * Replaces the pinned Python VideoAgent with an in-house Node pipeline:
 * Ken Burns zoompan per image, xfade transitions, burned-in SRT captions and
 * the host-synthesized narration track. The caller (plugin host capability)
 * hands over already-authorized image bytes; this module never fetches and
 * never sees credentials.
 */
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, isAbsolute, join } from 'node:path';

const exec = promisify(execFile);

/** Output canvas; 1080p landscape fits both desktop players and feeds. */
const WIDTH = 1920;
const HEIGHT = 1080;
const FPS = 30;
/** Cross-fade between consecutive images, seconds. */
const XFADE = 0.6;
/** Hard ceilings mirroring the previous VideoAgent contract. */
const MAX_IMAGES = 20;
const MAX_OUTPUT_BYTES = 64_000_000;
const RENDER_TIMEOUT_MS = 480_000;

export interface HostVideoRenderInput {
  images: Array<{ body: string; mime: string }>;
  audio: string;
  subtitles: string;
}

export interface HostVideoRenderResult {
  video: string;
  duration: number;
  streams: Array<{ type: string; codec: string; width?: number; height?: number }>;
}

function imageExtension(mime: string): string {
  const suffix = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp' }[mime];
  if (!suffix) throw new Error('host_video_image_invalid');
  return suffix;
}

function runFfmpeg(
  ffmpeg: string,
  args: string[],
  cwd: string,
  signal: AbortSignal
): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    // cwd must be the render workspace: the subtitles filter resolves its
    // filename relative to the process working directory, not the input path.
    const child = spawn(ffmpeg, args, { cwd, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '',
      errors = '';
    const stop = () => {
      try {
        child.kill('SIGKILL');
      } catch {
        /* already exited */
      }
    };
    const abort = () => stop();
    signal.addEventListener('abort', abort, { once: true });
    if (signal.aborted) stop();
    child.stdout.on('data', (data: Buffer) => {
      out += data;
    });
    child.stderr.on('data', (data: Buffer) => {
      errors = (errors + data).slice(-4000);
    });
    child.once('error', (error) => {
      signal.removeEventListener('abort', abort);
      reject(error);
    });
    child.once('close', (code) => {
      signal.removeEventListener('abort', abort);
      if (signal.aborted) reject(new Error('host_video_cancelled'));
      else if (code !== 0) reject(new Error('host_video_render_failed: ' + errors.slice(-800)));
      else resolve({ stdout: out, stderr: errors });
    });
  });
}

/** Evenly spreads the narration across images; every image gets ≥1s. */
function planSegments(count: number, audioSeconds: number): number[] {
  const usable = Math.max(audioSeconds - XFADE * (count - 1), count);
  const even = usable / count;
  return Array.from({ length: count }, () => even);
}

/**
 * Renders the final MP4. `images` are base64 bytes (already authorized by the
 * host port), `audio` the base64 MP3 narration, `subtitles` the UTF-8 SRT.
 * Returns base64 MP4 and stream facts from ffprobe.
 */
export async function renderHostVideo(options: {
  ffmpeg: string;
  ffprobe: string;
  input: HostVideoRenderInput;
  signal: AbortSignal;
  assertCurrent(): Promise<void>;
}): Promise<HostVideoRenderResult> {
  const { ffmpeg, ffprobe, input, signal } = options;
  if (!isAbsolute(ffmpeg) || !isAbsolute(ffprobe)) throw new Error('host_video_paths_invalid');
  if (!Array.isArray(input.images) || input.images.length < 1 || input.images.length > MAX_IMAGES)
    throw new Error('host_video_image_count_invalid');
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(RENDER_TIMEOUT_MS)]);
  const root = await mkdtemp(join(tmpdir(), 'keeco-host-video-'));
  try {
    await options.assertCurrent();
    const paths: string[] = [];
    for (const [index, image] of input.images.entries()) {
      const suffix = imageExtension(image.mime);
      const path = join(root, `image-${index}.${suffix}`);
      const bytes = Buffer.from(image.body, 'base64');
      if (!bytes.length || bytes.length > 4_000_000) throw new Error('host_video_image_invalid');
      await writeFile(path, bytes);
      paths.push(path);
    }
    const audioPath = join(root, 'voice.mp3');
    await writeFile(audioPath, Buffer.from(input.audio, 'base64'));
    const subtitlePath = join(root, 'captions.srt');
    await writeFile(subtitlePath, Buffer.from(input.subtitles, 'base64'));

    // Narration length drives the slideshow pacing.
    const probeAudio = JSON.parse(
      (
        await exec(ffprobe, [
          '-v',
          'error',
          '-show_entries',
          'format=duration',
          '-of',
          'json',
          audioPath
        ])
      ).stdout
    );
    const audioSeconds = Number(probeAudio?.format?.duration);
    if (!Number.isFinite(audioSeconds) || audioSeconds <= 0 || audioSeconds > 240)
      throw new Error('host_video_duration_invalid');
    const durations = planSegments(paths.length, audioSeconds);

    // Build the filter graph: scale+pad each image, apply an alternating
    // zoom-in/zoom-out Ken Burns move, then chain cross-fades.
    const inputs: string[] = [];
    const chains: string[] = [];
    paths.forEach((path, index) => {
      const segment = durations[index]!;
      inputs.push('-loop', '1', '-t', String(segment + XFADE), '-i', path);
      const frames = Math.round((segment + XFADE) * FPS);
      const zoomExpression =
        index % 2 === 0
          ? `min(zoom+0.0008,1.12)` // slow push-in
          : `if(lte(zoom,1.0),1.12,max(1.001,zoom-0.0008))`; // slow pull-back
      chains.push(
        `[${index}:v]scale=${WIDTH * 1.2}:${HEIGHT * 1.2}:force_original_aspect_ratio=increase,` +
          `crop=${WIDTH * 1.2}:${HEIGHT * 1.2},` +
          `zoompan=z='${zoomExpression}':x='iw/2-(iw/zoom/2)':y='ih/2-(ih/zoom/2)':d=${frames}:s=${WIDTH}x${HEIGHT}:fps=${FPS},` +
          `setsar=1,format=yuv420p[v${index}]`
      );
    });
    let videoLabel = '[v0]';
    if (paths.length > 1) {
      let accumulated = durations[0]!;
      let previous = 'v0';
      for (let index = 1; index < paths.length; index++) {
        const label = index === paths.length - 1 ? 'vmain' : `vx${index}`;
        // xfade offset is measured on the accumulated timeline.
        chains.push(
          `[${previous}][v${index}]xfade=transition=fade:duration=${XFADE}:offset=${Number(
            (accumulated - XFADE).toFixed(3)
          )}[${label}]`
        );
        previous = label;
        accumulated += durations[index]!;
      }
      videoLabel = '[vmain]';
    }
    // The subtitles filter path is parsed inside the filtergraph string:
    // escape the filename per FFmpeg's filter-quoting rules (':' and '\' must
    // be escaped) and keep it relative because runFfmpeg sets cwd to root.
    const srtName = basename(subtitlePath).replace(/([:\\])/g, '\\$1');
    // MarginV is the gap between the lowest caption line and the bottom edge;
    // libass stacks further lines upward, so a multi-line cue keeps that gap.
    chains.push(
      `${videoLabel}subtitles=${srtName}:force_style=` +
        `'FontName=Microsoft YaHei,FontSize=32,PrimaryColour=&H00FFFFFF,OutlineColour=&H80000000,BorderStyle=1,Outline=2,Shadow=1,MarginV=16,Bold=1'[vout]`
    );

    const output = join(root, 'brief.mp4');
    await runFfmpeg(
      ffmpeg,
      [
        '-y',
        '-loglevel',
        'error',
        ...inputs,
        '-i',
        audioPath,
        '-filter_complex',
        chains.join(';'),
        '-map',
        '[vout]',
        '-map',
        `${paths.length}:a`,
        '-c:v',
        'libx264',
        '-preset',
        'medium',
        '-crf',
        '21',
        '-pix_fmt',
        'yuv420p',
        '-c:a',
        'aac',
        '-b:a',
        '128k',
        '-shortest',
        '-movflags',
        '+faststart',
        output
      ],
      root,
      deadline
    );

    const facts = JSON.parse(
      (await exec(ffprobe, ['-v', 'error', '-show_streams', '-show_format', '-of', 'json', output]))
        .stdout
    );
    if (
      !facts.streams.some(
        (s: { codec_type: string; codec_name: string }) =>
          s.codec_type === 'video' && s.codec_name === 'h264'
      ) ||
      !facts.streams.some(
        (s: { codec_type: string; codec_name: string }) =>
          s.codec_type === 'audio' && s.codec_name === 'aac'
      ) ||
      Number(facts.format.duration) < 1
    )
      throw new Error('host_video_codec_invalid');
    const video = await readFile(output);
    if (!video.length || video.length > MAX_OUTPUT_BYTES)
      throw new Error('host_video_output_invalid');
    await options.assertCurrent();
    return {
      video: video.toString('base64'),
      duration: Number(facts.format.duration),
      streams: facts.streams.map(
        (s: { codec_type: string; codec_name: string; width?: number; height?: number }) => ({
          type: s.codec_type,
          codec: s.codec_name,
          ...(s.width ? { width: s.width } : {}),
          ...(s.height ? { height: s.height } : {})
        })
      )
    };
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}
