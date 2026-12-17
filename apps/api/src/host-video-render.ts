/**
 * Host-owned FFmpeg video renderer for knowledge-subscription briefs.
 *
 * Replaces the pinned Python VideoAgent with an in-house Node pipeline:
 * Ken Burns zoompan per image, xfade transitions, burned-in SRT captions and
 * the host-synthesized narration track. A story gets its own title card and
 * its own pictures, framed by an opening card and a closing source list. The
 * caller (plugin host capability) hands over already-authorized image bytes;
 * this module never fetches and never sees credentials.
 */
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, isAbsolute, join } from 'node:path';
import { currentHostPlatform } from '@keeco/connections';

const exec = promisify(execFile);

const FPS = 30;
/** Cross-fade between consecutive frames, seconds. */
const XFADE = 0.6;
/** The opening card, before the narration starts. */
const INTRO_SECONDS = 2.5;
/** The closing card, after the narration ends. */
const OUTRO_SECONDS = 3;
/** A story's title card holds about this long, so it can be read; a story
 * spoken more briefly gives its card a share of that instead. */
const TITLE_SECONDS = 8;
const TITLE_SHARE = 0.4;
const TITLE_MIN_SECONDS = 1;
/** A picture is never shown for less than this; one that would be is left out. */
const MIN_PICTURE_SECONDS = 3;
/** How far a picture is pushed in or pulled back over its time: a light move,
 * so the picture is read as a whole rather than cropped by the camera. */
const ZOOM_REACH = 1.04;
const ZOOM_STEP = 0.0002;
/** Hard ceilings mirroring the previous VideoAgent contract. */
const MAX_IMAGES = 20;
const MAX_OUTPUT_BYTES = 64_000_000;
const RENDER_TIMEOUT_MS = 480_000;
const CARD_COLOR = '0x10151C';

export type VideoOrientation = 'landscape' | 'portrait';

/** One story's narration window on the audio track, in seconds. */
export interface HostVideoStory {
  /** Shown on the title card. */
  title: string;
  /** Indexes into `images`, in the order they play. */
  imageIndexes: number[];
  /** Where this story's narration starts and ends on the audio. */
  start: number;
  end: number;
}

export interface HostVideoRenderInput {
  orientation: VideoOrientation;
  images: Array<{ body: string; mime: string }>;
  audio: string;
  subtitles: string;
  /** The edition's title on the opening card; "YYYY-MM-DD Name：deck" splits into date and name. */
  title?: string;
  /** The outlets the brief cites, on the closing card. */
  sources?: string[];
  /** One entry per story, in narration order. Absent: one story over every picture. */
  stories?: HostVideoStory[];
}

export interface HostVideoRenderResult {
  video: string;
  duration: number;
  streams: Array<{ type: string; codec: string; width?: number; height?: number }>;
}

/** One frame on the final timeline: a card, or a picture from `images`. */
export interface PlannedFrame {
  kind: 'intro' | 'title' | 'image' | 'outro';
  /** How long this input runs, including the part the next cross-fade covers. */
  seconds: number;
  /** Which picture of its story an image frame shows, counting from the story's first. */
  picture?: number;
  storyIndex?: number;
}

/** A frame is seen for its own time less what the next cross-fade covers. */
export const visibleSeconds = (frame: PlannedFrame, isLast: boolean): number =>
  isLast ? frame.seconds : Math.max(0, frame.seconds - XFADE);

/** "2026-11-25 科技趣闻简报：AI 手搓 MV、…" is a date, a name and a deck. */
export function editionTitle(title: string): { date?: string; name: string } {
  const trimmed = title.trim();
  const dated = /^(\d{4}-\d{2}-\d{2})\s*(?:(.+?)\s*[：:]\s*.+|(.+))$/.exec(trimmed);
  if (dated)
    return {
      date: dated[1]!,
      name: (dated[2] ?? dated[3] ?? '').trim()
    };
  const named = /^(.+?)\s*[：:]\s*.+$/.exec(trimmed);
  return { name: (named?.[1] ?? trimmed).trim() };
}

/**
 * How long a story's title card holds before its pictures: `TITLE_SECONDS`
 * when the narration is long enough to spare it, else a share of the
 * narration so the pictures keep most of the story. A story too short for a
 * beat has no card; its title is already in the narration.
 */
export function titleCardSeconds(storySeconds: number): number {
  const seconds = Math.min(TITLE_SECONDS, storySeconds * TITLE_SHARE);
  return seconds >= TITLE_MIN_SECONDS ? seconds : 0;
}

/**
 * How many of a story's pictures fit its narration once the title card has
 * had its share, each held at least `MIN_PICTURE_SECONDS`. A picture that
 * would be shown shorter is left out, from the last back, so the ones that
 * play are the story's own first choices. A story with pictures always shows
 * one, however briefly it is spoken: a title card alone is not a video.
 */
export function fittingPictures(
  storySeconds: number,
  count: number,
  minPictureSeconds = MIN_PICTURE_SECONDS
): number {
  const room = storySeconds - titleCardSeconds(storySeconds);
  let keep = Math.max(0, count);
  while (keep > 1 && room / keep < minPictureSeconds) keep--;
  return keep;
}

/**
 * The frames of the whole video, in order: opening card, then each story's
 * title card and pictures, then the closing card. Every frame but the last
 * runs `XFADE` longer than the time it is seen, because the cross-fade into
 * the next frame covers that much of it. Picture frames carry their place in
 * the story rather than an image index: the caller maps it to the picture.
 */
export function planScenes(options: {
  stories: Array<{ imageCount: number; start: number; end: number }>;
  minPictureSeconds?: number;
}): PlannedFrame[] {
  const min = options.minPictureSeconds ?? MIN_PICTURE_SECONDS;
  // The opening card too hands its last cross-fade to the first story's card.
  const frames: PlannedFrame[] = [{ kind: 'intro', seconds: INTRO_SECONDS + XFADE }];
  options.stories.forEach((story, storyIndex) => {
    const storySeconds = Math.max(0, story.end - story.start);
    // A story with no picture of its own holds its title card for the whole
    // of its narration: it is not lent another story's picture.
    if (!story.imageCount) {
      frames.push({ kind: 'title', seconds: storySeconds + XFADE, storyIndex });
      return;
    }
    const keep = fittingPictures(storySeconds, story.imageCount, min);
    const card = titleCardSeconds(storySeconds);
    const perPicture = keep ? (storySeconds - card) / keep : 0;
    if (card) frames.push({ kind: 'title', seconds: card + XFADE, storyIndex });
    for (let picture = 0; picture < keep; picture++)
      frames.push({ kind: 'image', seconds: perPicture + XFADE, picture, storyIndex });
  });
  frames.push({ kind: 'outro', seconds: OUTRO_SECONDS });
  return frames;
}

const assStamp = (seconds: number) => {
  const cs = Math.round(seconds * 100);
  return `${String(Math.floor(cs / 360000)).padStart(1, '0')}:${String(Math.floor(cs / 6000) % 60).padStart(2, '0')}:${String(Math.floor(cs / 100) % 60).padStart(2, '0')}.${String(cs % 100).padStart(2, '0')}`;
};

/**
 * Captions as an ASS script whose reference resolution is the canvas itself.
 * The subtitles filter reads an SRT against libass's own default reference
 * height and scales it to the frame, which makes one size of caption look
 * right on a landscape frame and fill a portrait one. Naming the canvas as the
 * reference makes the style's font size and margin real pixels on both.
 */
export function toAss(
  srt: string,
  options: { width: number; height: number; offset: number; fontSize: number; marginV: number }
): string {
  const parse = (value: string) => {
    const match = /^(\d{2}):(\d{2}):(\d{2}),(\d{3})$/.exec(value.trim());
    return match
      ? Number(match[1]) * 3600 + Number(match[2]) * 60 + Number(match[3]) + Number(match[4]) / 1000
      : NaN;
  };
  const events: string[] = [];
  for (const block of srt.split(/\r?\n\r?\n/)) {
    const lines = block
      .split(/\r?\n/)
      .filter((line, index) => index > 0 || !/^\d+$/.test(line.trim()));
    const timing = /^(\d{2}:\d{2}:\d{2},\d{3})\s*-->\s*(\d{2}:\d{2}:\d{2},\d{3})/.exec(
      lines[0] ?? ''
    );
    if (!timing) continue;
    const start = parse(timing[1]!) + options.offset;
    const end = parse(timing[2]!) + options.offset;
    if (!(end > start)) continue;
    // Override tags would restyle the line; the host already bounds each
    // visual line, so a newline is kept as a hard break.
    const text = lines
      .slice(1)
      .filter((line) => line.trim())
      .join('\\N')
      .replace(/\{[^}]*\}/g, '')
      .replace(/[{}]/g, '');
    if (text)
      events.push(`Dialogue: 0,${assStamp(start)},${assStamp(end)},Caption,,0,0,0,,${text}`);
  }
  return [
    '[Script Info]',
    'ScriptType: v4.00+',
    `PlayResX: ${options.width}`,
    `PlayResY: ${options.height}`,
    'WrapStyle: 2',
    'ScaledBorderAndShadow: yes',
    '',
    '[V4+ Styles]',
    'Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding',
    `Style: Caption,Microsoft YaHei,${options.fontSize},&H00FFFFFF,&H00FFFFFF,&H80000000,&H80000000,1,0,0,0,100,100,0,0,1,2,1,2,40,40,${options.marginV},1`,
    '',
    '[Events]',
    'Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text',
    ...events,
    ''
  ].join('\n');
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

/** Text broken into lines of at most `columns` characters, at most `maxLines`. */
export function wrap(text: string, columns: number, maxLines: number): string[] {
  const lines: string[] = [];
  for (const paragraph of text.split(/\r?\n/)) {
    const characters = Array.from(paragraph.trim());
    if (!characters.length) continue;
    for (let at = 0; at < characters.length && lines.length < maxLines; at += columns)
      lines.push(characters.slice(at, at + columns).join(''));
  }
  return lines;
}

/** One line of a card: its own text file and where it sits. */
interface CardLine {
  text: string;
  size: number;
  color: string;
  gapBefore: number;
}

/**
 * The size a picture takes when shown whole on a canvas: the smaller scale of
 * the two, and even in both dimensions for yuv420p.
 */
export function fittedSize(
  picture: { width: number; height: number },
  canvas: { width: number; height: number }
): { width: number; height: number } {
  const ratio = Math.min(canvas.width / picture.width, canvas.height / picture.height);
  return {
    width: Math.max(2, 2 * Math.floor((picture.width * ratio) / 2)),
    height: Math.max(2, 2 * Math.floor((picture.height * ratio) / 2))
  };
}

function pictureSize(ffprobe: string, path: string): Promise<{ width: number; height: number }> {
  return exec(ffprobe, [
    '-v',
    'error',
    '-select_streams',
    'v:0',
    '-show_entries',
    'stream=width,height',
    '-of',
    'json',
    path
  ]).then(({ stdout }) => {
    const stream = JSON.parse(stdout)?.streams?.[0];
    const width = Number(stream?.width);
    const height = Number(stream?.height);
    if (!(width > 0) || !(height > 0)) throw new Error('host_video_image_invalid');
    return { width, height };
  });
}

/**
 * A CJK font for the cards, as a drawtext option value. Without one, drawtext
 * takes whatever its font resolver answers first, which on a host without a
 * font configuration is a Latin-only face and every Chinese character becomes
 * a hollow box. A font file is named when one exists; otherwise the family is
 * named and the host's font resolver is trusted.
 */
export async function cardFont(platform: string, exists: (path: string) => boolean) {
  const file =
    platform === 'win32'
      ? ['C:\\Windows\\Fonts\\msyh.ttc', 'C:\\Windows\\Fonts\\simhei.ttf']
      : platform === 'darwin'
        ? ['/System/Library/Fonts/PingFang.ttc', '/System/Library/Fonts/STHeiti Medium.ttc']
        : [];
  const found = file.find((candidate) => exists(candidate));
  if (found) return `:fontfile='${found.replace(/([:\\])/g, '\\$1')}'`;
  return platform === 'linux' ? ':font=Noto Sans CJK SC' : '';
}

/**
 * A card's drawtext chain. Each line is read from its own file, so no title
 * needs filter escaping; the block of lines is centred vertically as a whole.
 * Emphasis comes from size and colour alone.
 */
async function cardDrawtext(
  root: string,
  name: string,
  lines: CardLine[],
  font: string
): Promise<string> {
  const height = lines.reduce((sum, line) => sum + line.gapBefore + line.size * 1.4, 0);
  let top = -height / 2;
  const filters: string[] = [];
  for (const [index, line] of lines.entries()) {
    top += line.gapBefore;
    const file = join(root, `card-${name}-${index}.txt`);
    await writeFile(file, line.text, 'utf8');
    const escaped = basename(file).replace(/([:\\])/g, '\\$1');
    filters.push(
      `drawtext=textfile='${escaped}'${font}:fontcolor=${line.color}:fontsize=${line.size}:` +
        `x=(w-text_w)/2:y=h/2${top >= 0 ? '+' : '-'}${Math.abs(Math.round(top))}`
    );
    top += line.size * 1.4;
  }
  return filters.join(',');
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
    const sizes: Array<{ width: number; height: number }> = [];
    for (const [index, image] of input.images.entries()) {
      const suffix = imageExtension(image.mime);
      const path = join(root, `image-${index}.${suffix}`);
      const bytes = Buffer.from(image.body, 'base64');
      if (!bytes.length || bytes.length > 4_000_000) throw new Error('host_video_image_invalid');
      await writeFile(path, bytes);
      // Read once here: a picture that is not one fails before any rendering.
      sizes.push(await pictureSize(ffprobe, path));
      paths.push(path);
    }
    const audioPath = join(root, 'voice.mp3');
    await writeFile(audioPath, Buffer.from(input.audio, 'base64'));
    const [WIDTH, HEIGHT] = input.orientation === 'portrait' ? [1080, 1920] : [1920, 1080];
    // Captions are sized in canvas pixels. A portrait frame sits its captions
    // above the controls portrait feeds overlay at the bottom.
    const portrait = input.orientation === 'portrait';
    const caption = portrait ? { fontSize: 70, marginV: 180 } : { fontSize: 72, marginV: 50 };
    const titleSize = portrait ? 84 : 96;
    const introSize = portrait ? 88 : 96;
    const titleColumns = portrait ? 10 : 18;
    const font = await cardFont(currentHostPlatform(), existsSync);
    // The narration starts after the opening card, so its captions do too.
    const subtitlePath = join(root, 'captions.ass');
    await writeFile(
      subtitlePath,
      toAss(Buffer.from(input.subtitles, 'base64').toString('utf8'), {
        width: WIDTH,
        height: HEIGHT,
        offset: INTRO_SECONDS,
        ...caption
      })
    );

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
    // A story without a window shares the narration evenly with the others;
    // with no stories at all one story holds every picture.
    const stories: HostVideoStory[] = input.stories?.length
      ? input.stories
      : [{ title: '', imageIndexes: paths.map((_, index) => index), start: 0, end: audioSeconds }];
    const windows = stories.map((story, index) => ({
      imageCount: story.imageIndexes?.length ?? 0,
      start:
        typeof story.start === 'number' ? story.start : (audioSeconds * index) / stories.length,
      end: typeof story.end === 'number' ? story.end : (audioSeconds * (index + 1)) / stories.length
    }));
    const frames = planScenes({ stories: windows });
    const { name: edition, date } = editionTitle(input.title ?? '');
    const outlets = (input.sources ?? []).slice(0, 8);
    const more = (input.sources ?? []).length - outlets.length;

    // Build the filter graph: each card is a lavfi colour source with its text
    // drawn on; each picture is scaled and panned with an alternating
    // zoom-in/zoom-out Ken Burns move. Every frame then chains into xfade.
    const inputs: string[] = [];
    const chains: string[] = [];
    const labels: string[] = [];
    let inputIndex = 0;
    let pictureSoFar = 0;
    for (const [frameIndex, frame] of frames.entries()) {
      const label = `f${frameIndex}`;
      if (frame.kind === 'image') {
        const story = stories[frame.storyIndex ?? 0]!;
        const order = story.imageIndexes?.length ? story.imageIndexes : [];
        // A story without a picture of its own shows the first picture there is.
        const imageIndex = Math.min(order[frame.picture ?? 0] ?? order[0] ?? 0, paths.length - 1);
        const segment = frame.seconds;
        inputs.push('-loop', '1', '-t', String(segment), '-i', paths[imageIndex]!);
        const framesCount = Math.round(segment * FPS);
        const zoomExpression =
          pictureSoFar++ % 2 === 0
            ? `min(zoom+${ZOOM_STEP},${ZOOM_REACH})` // slow push-in
            : `if(lte(zoom,1.0),${ZOOM_REACH},max(1.001,zoom-${ZOOM_STEP}))`; // slow pull-back
        // A picture is shown whole, never cropped to the canvas. What it does
        // not cover is filled by a blurred copy of itself, reduced and grown
        // back so the fill is even. zoompan works at the picture's own size,
        // because it stretches whatever it is given to its output size.
        const fit = fittedSize(sizes[imageIndex]!, { width: WIDTH, height: HEIGHT });
        const small = {
          width: Math.max(2, Math.round(WIDTH / 20)),
          height: Math.max(2, Math.round(HEIGHT / 20))
        };
        chains.push(
          `[${inputIndex}:v]split[back${label}][front${label}];` +
            `[back${label}]scale=${small.width}:${small.height}:force_original_aspect_ratio=increase,` +
            `scale=${WIDTH}:${HEIGHT}:flags=bicubic,crop=${WIDTH}:${HEIGHT},` +
            `boxblur=luma_radius=${Math.round(WIDTH / 50)}:luma_power=2[bg${label}];` +
            `[front${label}]scale=${fit.width}:${fit.height},` +
            `zoompan=z='${zoomExpression}':x='iw/2-(iw/zoom/2)':y='ih/2-(ih/zoom/2)':d=${framesCount}:s=${fit.width}x${fit.height}:fps=${FPS},` +
            `setsar=1[fg${label}];` +
            // A still image reads at FFmpeg's default frame rate; the cards
            // are rendered at FPS, and xfade refuses inputs that differ.
            `[bg${label}][fg${label}]overlay=(W-w)/2:(H-h)/2:shortest=1,fps=${FPS},format=yuv420p[${label}]`
        );
      } else {
        const lines: CardLine[] =
          frame.kind === 'intro'
            ? [
                ...(date ? [{ text: date, size: 44, color: '0x9AA4B2', gapBefore: 0 }] : []),
                ...wrap(edition || '知识订阅', titleColumns, 3).map((text, at) => ({
                  text,
                  size: introSize,
                  color: '0xFFFFFF',
                  gapBefore: at === 0 && !date ? 0 : 20
                }))
              ]
            : frame.kind === 'title'
              ? wrap(stories[frame.storyIndex ?? 0]?.title ?? '', titleColumns, 4).map(
                  (text, at) => ({
                    text,
                    size: titleSize,
                    color: '0xFFFFFF',
                    gapBefore: at === 0 ? 0 : 20
                  })
                )
              : [
                  { text: '来源', size: 48, color: '0x9AA4B2', gapBefore: 0 },
                  ...outlets.map((outlet) => ({
                    text: `· ${outlet}`,
                    size: 44,
                    color: '0xFFFFFF',
                    gapBefore: 14
                  })),
                  ...(more > 0
                    ? [
                        {
                          text: `等 ${input.sources!.length} 个来源`,
                          size: 40,
                          color: '0x9AA4B2',
                          gapBefore: 14
                        }
                      ]
                    : [])
                ];
        inputs.push(
          '-f',
          'lavfi',
          '-i',
          `color=c=${CARD_COLOR}:s=${WIDTH}x${HEIGHT}:d=${frame.seconds}:r=${FPS}`
        );
        chains.push(
          `[${inputIndex}:v]${await cardDrawtext(root, label, lines, font)},format=yuv420p[${label}]`
        );
      }
      labels.push(label);
      inputIndex++;
    }
    // Chain cross-fades: each offset is the end of what has been shown so far.
    let videoLabel = `[${labels[0]}]`;
    let shown = frames[0]!.seconds;
    for (let index = 1; index < frames.length; index++) {
      const previous = videoLabel;
      const next = `[${labels[index]}]`;
      const out = index === frames.length - 1 ? 'vmain' : `x${index}`;
      chains.push(
        `${previous}${next}xfade=transition=fade:duration=${XFADE}:offset=${Number(
          (shown - XFADE).toFixed(3)
        )}[${out}]`
      );
      videoLabel = `[${out}]`;
      shown += frames[index]!.seconds - XFADE;
    }
    // The ass filter path is parsed inside the filtergraph string: escape the
    // filename per FFmpeg's filter-quoting rules (':' and '\' must be escaped)
    // and keep it relative because runFfmpeg sets cwd to root.
    const assName = basename(subtitlePath).replace(/([:\\])/g, '\\$1');
    chains.push(`${videoLabel}ass=${assName}[vout]`);
    // The narration waits for the opening card, then plays to the end of the
    // closing card's silence.
    const audioIndex = inputIndex;
    chains.push(
      `[${audioIndex}:a]adelay=${INTRO_SECONDS * 1000}|${INTRO_SECONDS * 1000},apad=pad_dur=${OUTRO_SECONDS}[aout]`
    );
    // The video decides the length; the audio is padded past it and cut here.
    const totalSeconds = frames.reduce(
      (sum, frame, index) => sum + visibleSeconds(frame, index === frames.length - 1),
      0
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
        '[aout]',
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
        '-t',
        totalSeconds.toFixed(3),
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
