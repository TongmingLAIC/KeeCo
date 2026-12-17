const graphemeSegmenter = new Intl.Segmenter(undefined, { granularity: 'grapheme' });

/** Keep title prompt excerpts on grapheme boundaries. */
export function titlePromptExcerpt(text: string, maxRunes: number): string {
  const graphemes = [...graphemeSegmenter.segment(text.trim())].map(({ segment }) => segment);
  if (graphemes.length <= maxRunes) return graphemes.join('');
  return `${graphemes.slice(0, maxRunes).join('')}…`;
}
