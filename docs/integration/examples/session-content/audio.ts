import type { PluginDeliveryAttachment } from '@keeco/contracts';

type Cue = { start: number; text: string };

/** Host-side display data for a single audio artifact. Times are in seconds. */
export type AudioTrack = Pick<PluginDeliveryAttachment, 'artifactId' | 'mediaType'> & {
  state: 'ready' | 'loading' | 'playing' | 'paused' | 'buffering' | 'ended' | 'error' | 'revoked';
  title?: string;
  artist?: string;
  kind?: 'speech' | 'music' | 'program';
  position?: number;
  duration?: number;
  seekable?: boolean;
  peaks?: readonly number[];
  hasArtwork?: boolean;
  chapters?: readonly Cue[];
  transcript?: string | readonly Cue[];
};

function timed(items: readonly Cue[], duration: number | undefined) {
  return items.every(
    ({ start, text }, i) =>
      Number.isFinite(start) &&
      start >= 0 &&
      (duration === undefined || start < duration) &&
      (i === 0 || start > items[i - 1]!.start) &&
      text.trim().length > 0
  );
}

/** The host supplies the current authorized group. Adjacency alone implies no relationship. */
export function audioPresentation(
  tracks: readonly AudioTrack[],
  activeId: string,
  role: 'standalone' | 'videoVoiceover' | 'versions' = 'standalone',
  detailsOpen = false
) {
  const available = tracks.filter((t) => t.state !== 'revoked' && t.mediaType.startsWith('audio/'));
  const current = available.find((t) => t.artifactId === activeId);
  if (!current || !activeId) return { layout: 'unavailable' } as const;

  const { state, peaks, chapters = [], transcript = '', kind } = current;
  const duration =
    Number.isFinite(current.duration) && (current.duration ?? 0) > 0 ? current.duration : undefined;
  const elapsed = Number.isFinite(current.position) ? Math.max(0, current.position ?? 0) : 0;
  const position =
    duration === undefined ? elapsed : state === 'ended' ? duration : Math.min(elapsed, duration);
  if (state === 'error') return { layout: 'retry', position } as const;

  const sections = timed(chapters, duration) ? chapters : [];
  const cues = typeof transcript !== 'string' && timed(transcript, duration) ? transcript : [];
  const text =
    typeof transcript === 'string'
      ? transcript.trim()
      : transcript
          .map((c) => c.text)
          .join('\n')
          .trim();
  const versions = role === 'versions' ? [...new Set(available.map((t) => t.artifactId))] : [];
  const waveform =
    peaks && peaks.length > 1 && peaks.every((p) => Number.isFinite(p) && p >= 0 && p <= 1);

  function layout() {
    if (role === 'videoVoiceover') return 'companion';
    if (versions.length > 1) return 'comparison';
    if (sections.length || kind === 'program') return 'program';
    if (kind === 'music') return 'music';
    if (kind === 'speech' || text) return 'voice';
    return 'basic';
  }

  const kindOfDetail = layout();
  const busy = state === 'loading' || state === 'buffering';
  const player = {
    activeId,
    state,
    title: kindOfDetail === 'companion' ? undefined : current.title?.trim() || undefined,
    showArtwork: (kindOfDetail === 'program' || kindOfDetail === 'music') && !!current.hasArtwork,
    control: busy
      ? 'loading'
      : state === 'ended'
        ? 'replay'
        : state === 'playing'
          ? 'pause'
          : 'play',
    position,
    duration,
    progress: !duration
      ? position || state === 'playing'
        ? 'elapsed'
        : 'none'
      : waveform
        ? 'waveform'
        : 'timeline'
  } as const;
  if (kindOfDetail !== 'companion' && !detailsOpen) {
    return { layout: 'card', ...player } as const;
  }
  return {
    layout: kindOfDetail,
    ...player,
    artist: kindOfDetail === 'music' ? current.artist?.trim() || undefined : undefined,
    versions: kindOfDetail === 'comparison' ? versions : [],
    canSeek: !!duration && !!current.seekable && !busy,
    chapters: sections,
    currentChapter: sections.findLast((c) => c.start <= position),
    transcript: text,
    cues,
    currentCue: cues.findLast((c) => c.start <= position)
  } as const;
}
