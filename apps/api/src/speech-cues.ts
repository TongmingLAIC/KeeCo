/**
 * The two caption timings a narration can use. Which one applies is declared
 * by the synthesis protocol (see `speechCues` on the protocol descriptor); it is
 * never inferred from what one response happened to contain.
 */

export interface SpeechCue {
  startSeconds: number;
  endSeconds: number;
  text: string;
}

/** One timed word as the synthesis protocol reports it, in narration order. */
export interface TimedWord {
  text: string;
  startTime: number;
  endTime: number;
}

/** A caption line shows at most this many punctuation-free characters. */
export const WORD_TIMELINE_CUE_CHARS = 13;

export const speechTimestamp = (seconds: number): string => {
  const ms = Math.round(seconds * 1000);
  return `${String(Math.floor(ms / 3600000)).padStart(2, '0')}:${String(Math.floor(ms / 60000) % 60).padStart(2, '0')}:${String(Math.floor(ms / 1000) % 60).padStart(2, '0')},${String(ms % 1000).padStart(3, '0')}`;
};

export const formatSpeechCues = (cues: readonly SpeechCue[]): string =>
  cues
    .map(
      (cue, index) =>
        `${index + 1}\n${speechTimestamp(cue.startSeconds)} --> ${speechTimestamp(cue.endSeconds)}\n${cue.text}\n`
    )
    .join('\n');

const isDigit = (character: string | undefined): boolean => /\d/.test(character ?? '');

/**
 * A number kept whole inside one caption: digits with a decimal point,
 * thousands separators and a trailing percent sign (3.5%, 1,000, 2019).
 */
const NUMBER_PATTERN = /\d+(?:[.,]\d+)*%?/g;

/**
 * The characters a caption is cut at and which never enter a caption: sentence
 * punctuation, symbols and whitespace. A period, comma or percent sign that is
 * part of a number (3.5, 1,000, 20%) is not a boundary and is kept.
 */
function isBoundary(character: string, text: string[], index: number): boolean {
  if (/[.,%]/.test(character)) {
    const before = text[index - 1];
    const after = text[index + 1];
    if (character === '%') return !isDigit(before);
    return !(isDigit(before) && isDigit(after));
  }
  return /[\p{P}\p{S}\s]/u.test(character);
}

const stripPunctuation = (text: string): string => {
  const characters = Array.from(text);
  return characters
    .filter((_, index) => !isBoundary(characters[index]!, characters, index))
    .join('');
};

/**
 * The pieces of one caption-sized run: each character on its own, a number as
 * one piece that is never split across two captions.
 */
function atomicPieces(run: readonly string[]): string[] {
  const text = run.join('');
  const pieces: string[] = [];
  let cursor = 0;
  for (const match of text.matchAll(NUMBER_PATTERN)) {
    for (const character of Array.from(text.slice(cursor, match.index))) pieces.push(character);
    pieces.push(match[0]);
    cursor = match.index + match[0].length;
  }
  for (const character of Array.from(text.slice(cursor))) pieces.push(character);
  return pieces;
}

/**
 * Caption texts for one segment: cut at punctuation, then at the character
 * limit on a piece boundary, so a number never spans two captions.
 */
function captionTexts(segment: string): string[] {
  const characters = Array.from(segment);
  const runs: string[][] = [];
  let current: string[] = [];
  for (const [index, character] of characters.entries()) {
    if (isBoundary(character, characters, index)) {
      if (current.length) runs.push(current);
      current = [];
    } else current.push(character);
  }
  if (current.length) runs.push(current);
  const captions: string[] = [];
  for (const run of runs) {
    let piece = '';
    for (const atom of atomicPieces(run)) {
      // A number longer than the whole limit is cut by character; nothing else fits it.
      const units = atom.length > WORD_TIMELINE_CUE_CHARS ? Array.from(atom) : [atom];
      for (const unit of units) {
        if (piece.length + unit.length > WORD_TIMELINE_CUE_CHARS && piece) {
          captions.push(piece);
          piece = '';
        }
        piece += unit;
      }
    }
    if (piece) captions.push(piece);
  }
  return captions;
}

/** Bounds of one narration segment on the audio, in seconds. */
export interface SegmentBounds {
  start: number;
  end: number;
}

/** `segment-duration`: each segment bounds the audio measured for it, in sequence. */
export function boundsFromSegmentDurations(durations: readonly number[]): SegmentBounds[] {
  const bounds: SegmentBounds[] = [];
  let start = 0;
  for (const duration of durations) {
    bounds.push({ start, end: start + duration });
    start += duration;
  }
  return bounds;
}

/**
 * `segment-duration`: one caption per narration segment, timed by the measured
 * duration of that segment's own audio. The text keeps its punctuation and is
 * wrapped by `wrap` (the caller's caption formatter for its renderer).
 */
export function cuesFromSegmentDurations(
  segments: readonly string[],
  durations: readonly number[],
  wrap: (text: string) => string = (text) => text
): SpeechCue[] {
  const cues: SpeechCue[] = [];
  let start = 0;
  for (const [index, text] of segments.entries()) {
    const duration = durations[index] ?? 0;
    cues.push({ startSeconds: start, endSeconds: start + duration, text: wrap(text) });
    start += duration;
  }
  return cues;
}

/**
 * How well a narration segment has to match the words reported for it before
 * those word timings are trusted for that segment.
 */
const MIN_SEGMENT_MATCH_RATIO = 0.6;
/**
 * With fewer than this share of segments located, the reported timeline does
 * not describe this narration and every caption is spread over the duration.
 */
const MIN_LOCATED_SEGMENT_RATIO = 0.5;

/** Normalized edit distance: 0 when identical, 1 when nothing matches. */
function editDistanceRatio(left: string, right: string): number {
  const a = Array.from(left);
  const b = Array.from(right);
  let previous = Array.from({ length: b.length + 1 }, (_, index) => index);
  for (let i = 1; i <= a.length; i++) {
    const current = [i];
    for (let j = 1; j <= b.length; j++)
      current[j] = Math.min(
        previous[j]! + 1,
        current[j - 1]! + 1,
        previous[j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1)
      );
    previous = current;
  }
  return (previous[b.length] ?? 0) / Math.max(a.length, b.length, 1);
}

/**
 * Locates one narration segment among the reported words. The reported text
 * may differ from the narration where the upstream normalized the reading (a
 * number comes back as the words spoken for it), so a window is accepted when
 * it is close enough rather than identical. Returns the word range it covers.
 */
function locateSegment(
  words: readonly TimedWord[],
  segment: string,
  from: number
): { first: number; last: number } | null {
  const target = stripPunctuation(segment);
  if (!target) return null;
  const spelled = words.map((word) => stripPunctuation(word.text));
  const lengths = spelled.map((text) => Array.from(text).length);
  const expected = Array.from(target).length;
  // The window may be shorter or longer than the target: a number read aloud
  // expands into more characters than it was written with.
  const slack = Math.max(2, Math.ceil(expected * (1 - MIN_SEGMENT_MATCH_RATIO)));
  const [shortest, longest] = [Math.max(1, expected - slack), expected + slack];
  const accept = 1 - MIN_SEGMENT_MATCH_RATIO;
  let best: { ratio: number; first: number; last: number } | null = null;
  for (let first = from; first < words.length; first++) {
    let length = 0;
    for (let last = first; last < words.length && length < longest; last++) {
      length += lengths[last]!;
      if (length < shortest) continue;
      const ratio = editDistanceRatio(spelled.slice(first, last + 1).join(''), target);
      if (!best || ratio < best.ratio) best = { ratio, first, last };
      if (ratio === 0) return { first, last };
    }
    // Segments come in narration order: once windows start well past the best
    // one and are no closer, there is no better match further on.
    if (best && best.ratio <= accept && first > best.last + longest) break;
  }
  return best && best.ratio <= accept ? { first: best.first, last: best.last } : null;
}

/** Start and end on the audio for one located segment, from its reported words. */
function segmentBounds(
  words: readonly TimedWord[],
  range: { first: number; last: number }
): { start: number; end: number } {
  const covered = words.slice(range.first, range.last + 1);
  return { start: covered[0]!.startTime, end: covered[covered.length - 1]!.endTime };
}

/**
 * Bounds spread over the narration's measured duration, weighted by
 * character count. The audio is already synthesized, so an unusable timeline
 * estimates captions rather than repeating the request.
 */
export function boundsFromNarrationDuration(
  segments: readonly string[],
  durationSeconds: number
): SegmentBounds[] {
  const weights = segments.map((segment) =>
    Math.max(1, Array.from(stripPunctuation(segment)).length)
  );
  const total = weights.reduce((sum, weight) => sum + weight, 0);
  return weights.map((_, index) => {
    const start =
      (durationSeconds * weights.slice(0, index).reduce((sum, weight) => sum + weight, 0)) / total;
    return { start, end: start + (durationSeconds * weights[index]!) / total };
  });
}

/** Captions for each segment inside its bounds, each caption sharing the segment by character count. */
function cuesWithinBounds(
  segments: readonly string[],
  bounds: readonly SegmentBounds[]
): SpeechCue[] {
  const cues: SpeechCue[] = [];
  for (const [index, segment] of segments.entries()) {
    const texts = captionTexts(segment);
    const count = texts.reduce((sum, text) => sum + Array.from(text).length, 0);
    const { start, end } = bounds[index]!;
    let offset = start;
    for (const text of texts) {
      const span = ((end - start) * Array.from(text).length) / Math.max(1, count);
      cues.push({ startSeconds: offset, endSeconds: offset + span, text });
      offset += span;
    }
  }
  return cues;
}

/**
 * `word-timeline`: where each narration segment sits on the audio, from the
 * word boundaries the synthesis reported.
 *
 * The reported words may not spell the narration exactly, because some
 * upstreams normalize the reading. Each narration segment is therefore located
 * on its own, and a segment the words do not place closely enough gets its
 * bounds interpolated from its located neighbours. When too few segments are
 * placed the timeline is ignored as a whole and the bounds are spread over
 * the measured duration instead. The synthesis is never repeated for captions.
 */
export function segmentBoundsFromWordTimeline(
  segments: readonly string[],
  words: readonly TimedWord[],
  durationSeconds: number
): SegmentBounds[] {
  const usable =
    words.length > 0 &&
    words.every(
      (word) =>
        Number.isFinite(word.startTime) &&
        Number.isFinite(word.endTime) &&
        word.endTime >= word.startTime
    );
  const ranges: Array<{ first: number; last: number } | null> = [];
  let cursor = 0;
  if (usable)
    for (const segment of segments) {
      const range = locateSegment(words, segment, cursor);
      ranges.push(range);
      if (range) cursor = range.last + 1;
    }
  const located = ranges.filter((range) => range !== null).length;
  if (!usable || located / segments.length < MIN_LOCATED_SEGMENT_RATIO)
    return boundsFromNarrationDuration(segments, durationSeconds);
  // Located segments take their bounds from the words; each gap between two
  // located neighbours is divided among the segments it contains.
  const bounds: Array<SegmentBounds | null> = ranges.map((range) =>
    range ? segmentBounds(words, range) : null
  );
  return bounds.map((bound, index) => {
    if (bound) return bound;
    let previous = index - 1;
    while (previous >= 0 && !bounds[previous]) previous--;
    let next = index + 1;
    while (next < bounds.length && !bounds[next]) next++;
    const start = previous >= 0 ? bounds[previous]!.end : 0;
    const end = next < bounds.length ? bounds[next]!.start : durationSeconds;
    // `missing` unplaced segments fill [start, end]; this one is the `place`-th.
    const missing = next - previous - 1;
    const place = index - previous;
    return {
      start: start + ((end - start) * (place - 1)) / missing,
      end: start + ((end - start) * place) / missing
    };
  });
}

/**
 * `word-timeline` captions: cut at punctuation and again at 13 characters,
 * each timed by the segment bounds above.
 */
export function cuesFromWordTimeline(
  segments: readonly string[],
  words: readonly TimedWord[],
  durationSeconds: number
): SpeechCue[] {
  return cuesWithinBounds(
    segments,
    segmentBoundsFromWordTimeline(segments, words, durationSeconds)
  );
}
