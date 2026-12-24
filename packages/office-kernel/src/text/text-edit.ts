/** A text edit plan carries source run references, never reconstructed styles.
 * Both native XML editing and browser drafts apply this same provenance map. */
export interface TextRunSlice {
  paragraphIndex: number;
  runIndex: number;
  text: string;
}
export interface TextParagraphSlice {
  paragraphIndex: number;
  runs: TextRunSlice[];
}

export function planTextBodyEdit(
  paragraphs: ReadonlyArray<{ runs: ReadonlyArray<{ text: string }> }>,
  text: string
): TextParagraphSlice[] {
  const units: TextRunSlice[] = [];
  paragraphs.forEach((paragraph, paragraphIndex) => {
    if (paragraphIndex) units.push({ paragraphIndex, runIndex: 0, text: '\n' });
    paragraph.runs.forEach((run, runIndex) => {
      for (const char of run.text) units.push({ paragraphIndex, runIndex, text: char });
    });
  });
  const before = units.map((unit) => unit.text).join('');
  const segmenter = new Intl.Segmenter(undefined, { granularity: 'grapheme' });
  const left = [...segmenter.segment(before)].map((part) => part.segment);
  const right = [...segmenter.segment(text)].map((part) => part.segment);
  let prefix = 0,
    suffix = 0;
  while (prefix < left.length && prefix < right.length && left[prefix] === right[prefix]) prefix++;
  while (
    suffix < left.length - prefix &&
    suffix < right.length - prefix &&
    left[left.length - suffix - 1] === right[right.length - suffix - 1]
  )
    suffix++;
  const start = [...left.slice(0, prefix).join('')].length;
  const end = units.length - [...left.slice(left.length - suffix).join('')].length;
  const inserted = right.slice(prefix, right.length - suffix).join('');
  // At a run boundary, insertion inherits the preceding run. At a paragraph
  // boundary it inherits the new paragraph, including an empty paragraph.
  const inherited = units[start - 1] ?? { paragraphIndex: 0, runIndex: 0, text: '' };
  const removed = units.slice(start, end);
  const unchangedCharacters = removed.filter((unit) => unit.text !== '\n');
  const onlyBreaksChanged =
    unchangedCharacters.map((unit) => unit.text).join('') === inserted.replaceAll('\n', '');
  let characterIndex = 0;
  let source = inherited;
  const replacement = [...inserted].map((char): TextRunSlice => {
    if (char !== '\n' && onlyBreaksChanged) {
      source = unchangedCharacters[characterIndex++]!;
      return source;
    }
    return { ...source, text: char };
  });
  const edited = [...units.slice(0, start), ...replacement, ...units.slice(end)];
  const result: TextParagraphSlice[] = [];
  let current: TextParagraphSlice = { paragraphIndex: 0, runs: [] };
  let emptyStyle = { paragraphIndex: 0, runIndex: 0, text: '' };
  for (const unit of edited) {
    if (unit.text === '\n') {
      if (!current.runs.length) current.runs.push(emptyStyle);
      result.push(current);
      current = { paragraphIndex: unit.paragraphIndex, runs: [] };
      emptyStyle = { ...unit, text: '' };
      continue;
    }
    if (!current.runs.length) current.paragraphIndex = unit.paragraphIndex;
    const previous = current.runs.at(-1);
    if (
      previous &&
      previous.paragraphIndex === unit.paragraphIndex &&
      previous.runIndex === unit.runIndex
    )
      previous.text += unit.text;
    else current.runs.push({ ...unit });
    emptyStyle = { ...unit, text: '' };
  }
  if (!current.runs.length) current.runs.push(emptyStyle);
  result.push(current);
  return result;
}
