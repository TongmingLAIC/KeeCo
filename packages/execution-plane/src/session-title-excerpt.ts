const ZWJ = '\u200d';

/** Code-point excerpt for a title prompt. Do not end on a zero-width joiner. */
export function titlePromptExcerpt(text: string, maxRunes: number): string {
  const runes = [...text.trim()];
  if (runes.length <= maxRunes) return runes.join('');
  let end = maxRunes;
  while (end > 0 && runes[end - 1] === ZWJ) end -= 1;
  return `${runes.slice(0, end).join('')}…`;
}
