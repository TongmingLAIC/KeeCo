import { graphemeSegments } from '@keeco/office-kernel/text';
import type { OfficeSlide } from '@keeco/shared/api/types/office';

export interface DeckSearch {
  matchCount: number;
  unsafe: boolean;
}

/**
 * Collect UTF-16 boundaries using the kernel's segmenter so indexOf matches
 * need no scalar conversion and match server validation across ICU versions.
 */
function graphemeBoundaries(text: string): Set<number> {
  const boundaries = new Set<number>([0, text.length]);
  for (const { index } of graphemeSegments(text)) {
    boundaries.add(index);
  }
  return boundaries;
}

/**
 * Search counts must match the kernel's searchDeckText exactly: non-overlapping
 * indexOf occurrences over each paragraph's text, restricted to shapes the
 * kernel reports as editableVerified, with both range endpoints on grapheme
 * boundaries. A mismatch makes the kernel reject the whole transact, so the UI
 * counts the same way before offering "replace all".
 */
export function countMatches(slides: readonly OfficeSlide[], find: string): DeckSearch {
  if (!find || /[\r\n]/u.test(find)) return { matchCount: 0, unsafe: false };
  let matchCount = 0;
  let unsafe = false;
  for (const slide of slides) {
    for (const element of slide.elements) {
      const editable = element.kind === 'shape' && element.capability === 'editableVerified';
      for (const paragraph of element.paragraphs) {
        let boundaries: Set<number> | undefined;
        let cursor = 0;
        while (cursor <= paragraph.text.length - find.length) {
          const index = paragraph.text.indexOf(find, cursor);
          if (index < 0) break;
          matchCount += 1;
          if (editable) {
            // A match that starts or ends inside a grapheme cluster cannot be replaced.
            boundaries ??= graphemeBoundaries(paragraph.text);
            if (!boundaries.has(index) || !boundaries.has(index + find.length)) unsafe = true;
          } else unsafe = true;
          cursor = index + find.length;
        }
      }
    }
  }
  return { matchCount, unsafe };
}
