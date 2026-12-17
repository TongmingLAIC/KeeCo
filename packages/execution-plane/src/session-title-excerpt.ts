import { graphemeSegments } from 'unicode-segmenter/grapheme';

/** Keep title prompt excerpts on grapheme boundaries. */
export function titlePromptExcerpt(text: string, maxRunes: number): string {
  const trimmed = text.trim();
  let count = 0;
  for (const { index } of graphemeSegments(trimmed)) {
    if (count++ === maxRunes) return `${trimmed.slice(0, index)}…`;
  }
  return trimmed;
}
