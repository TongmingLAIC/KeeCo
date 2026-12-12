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
/**
 * The first paragraph holding `find`, and whether replaceText can target it.
 * The kernel resolves one occurrence per call and rejects an ambiguous
 * paragraph, so a paragraph with several occurrences needs replace-all.
 */
export interface FirstReplaceTarget {
  elementId: string;
  paragraphId: string;
  /** The paragraph holds more than one occurrence of the query. */
  ambiguous: boolean;
  /** The occurrence splits a grapheme cluster or sits in a non-editable object. */
  unsafe: boolean;
}

export function firstReplaceTarget(
  slides: readonly OfficeSlide[],
  find: string
): FirstReplaceTarget | undefined {
  if (!find || /[\r\n]/u.test(find) || [...find].length > 256) return undefined;
  for (const slide of slides) {
    for (const element of slide.elements) {
      const editable = element.kind === 'shape' && element.capability === 'editableVerified';
      for (const paragraph of element.paragraphs) {
        const index = paragraph.text.indexOf(find);
        if (index < 0) continue;
        let occurrences = 0;
        for (let cursor = 0; cursor <= paragraph.text.length - find.length;) {
          const at = paragraph.text.indexOf(find, cursor);
          if (at < 0) break;
          occurrences += 1;
          cursor = at + find.length;
        }
        const boundaries = graphemeBoundaries(paragraph.text);
        return {
          elementId: element.elementId,
          paragraphId: paragraph.paragraphId,
          ambiguous: occurrences > 1,
          unsafe: !editable || !boundaries.has(index) || !boundaries.has(index + find.length)
        };
      }
    }
  }
  return undefined;
}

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
