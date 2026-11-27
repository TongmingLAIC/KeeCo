import type { OfficeCommand, OfficeElement } from '@keeco/shared/api/types/office';

/** Unicode-grapheme-safe, minimal edits retain unmodified native run styles. */
export function officeTextPatch(before: string, after: string) {
  const segmenter = new Intl.Segmenter(undefined, { granularity: 'grapheme' });
  const left = [...segmenter.segment(before)].map((item) => item.segment);
  const right = [...segmenter.segment(after)].map((item) => item.segment);
  let prefix = 0,
    suffix = 0;
  while (prefix < left.length && prefix < right.length && left[prefix] === right[prefix]) prefix++;
  while (
    suffix < left.length - prefix &&
    suffix < right.length - prefix &&
    left[left.length - suffix - 1] === right[right.length - suffix - 1]
  )
    suffix++;
  const startScalar = [...left.slice(0, prefix).join('')].length;
  const expectedText = left.slice(prefix, left.length - suffix).join('');
  return {
    range: { startScalar, endScalar: startScalar + [...expectedText].length },
    expectedText,
    text: right.slice(prefix, right.length - suffix).join('')
  };
}

export function pptTextCommands(element: OfficeElement, text: string): OfficeCommand[] {
  if (element.text === text) return [];
  const lines = text.split('\n');
  const patch = officeTextPatch(element.text, text);
  // PowerPoint displays overflowing text, so a direct user edit never fails
  // on layout grounds; the kernel's overflow guard stays on for agent edits.
  //
  // The line-by-line path only holds when each paragraph is one line of the same
  // text: a paragraph holding a soft break (`a:br`, exposed as '\n' inside
  // `paragraph.text`) spans several lines, so zipping lines onto paragraph
  // indices shifts every later paragraph and rewrites the wrong one.
  const aligned = element.paragraphs.map((paragraph) => paragraph.text).join('\n');
  const singleLine =
    !patch.expectedText.includes('\n') &&
    !patch.text.includes('\n') &&
    element.paragraphs.length > 0 &&
    aligned === element.text &&
    element.paragraphs.every((paragraph) => !paragraph.text.includes('\n'));
  if (singleLine)
    return element.paragraphs.flatMap((paragraph, index) =>
      paragraph.text === lines[index]
        ? []
        : [
            {
              type: 'replaceTextRange',
              elementId: element.elementId,
              paragraphId: paragraph.paragraphId,
              ...officeTextPatch(paragraph.text, lines[index]!),
              stylePolicy: 'inheritRangeStart',
              allowOverflow: true
            }
          ]
    );
  // Structural changes retain native run XML and exact source-text preconditions.
  // An empty text body has no runs to preserve and nothing to match, so those
  // preconditions would make the kernel reject an otherwise valid edit.
  const structured = element.paragraphs.length > 0;
  return [
    {
      type: 'setTextBody',
      elementId: element.elementId,
      ...(structured ? { stylePolicy: 'preserveRuns' as const, expectedText: element.text } : {}),
      paragraphs: lines.map((line) => ({ runs: [{ text: line }] })),
      allowOverflow: true
    }
  ];
}
