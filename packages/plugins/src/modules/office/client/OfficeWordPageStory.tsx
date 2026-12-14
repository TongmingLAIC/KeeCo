import type { WordPageStoryParagraph } from '@keeco/client-ui/office';

type PageNumberFormat = 'decimal' | 'upperRoman' | 'lowerRoman' | 'upperLetter' | 'lowerLetter';

const ROMAN: Array<[number, string]> = [
  [1000, 'M'],
  [900, 'CM'],
  [500, 'D'],
  [400, 'CD'],
  [100, 'C'],
  [90, 'XC'],
  [50, 'L'],
  [40, 'XL'],
  [10, 'X'],
  [9, 'IX'],
  [5, 'V'],
  [4, 'IV'],
  [1, 'I']
];

/** The section's PAGE field shows the page number in its chosen format,
 *  numbered from `pageNumberStart` (1 by default). Mirrors the read-only
 *  paper so the editor's header and footer stories agree with presentation. */
function formatPageNumber(
  value: number,
  format: PageNumberFormat | undefined,
  start: number | undefined
): string {
  const number = value + ((start ?? 1) - 1);
  if (number < 1) return String(number);
  switch (format) {
    case 'upperRoman': {
      let remaining = number;
      return ROMAN.reduce((text, [size, glyph]) => {
        while (remaining >= size) {
          text += glyph;
          remaining -= size;
        }
        return text;
      }, '');
    }
    case 'lowerRoman':
      return formatPageNumber(value, 'upperRoman', start).toLowerCase();
    case 'upperLetter':
      return String.fromCharCode(65 + ((number - 1) % 26)).repeat(Math.ceil(number / 26));
    case 'lowerLetter':
      return formatPageNumber(value, 'upperLetter', start).toLowerCase();
    default:
      return String(number);
  }
}

export function OfficeWordPageStory({
  kind,
  paragraphs,
  pageNumber,
  pageNumberFormat,
  pageNumberStart,
  offsetPt,
  label
}: {
  kind: 'header' | 'footer';
  paragraphs?: WordPageStoryParagraph[];
  pageNumber: number;
  pageNumberFormat?: PageNumberFormat;
  pageNumberStart?: number;
  /** Distance from the page edge to the story, expressed as the negative
   *  margin that pulls it out of the page's top/bottom margin. */
  offsetPt?: number;
  label: string;
}) {
  if (!paragraphs?.length) return null;
  const Tag = kind === 'header' ? 'header' : 'footer';
  // A story starts at its header/footer distance from the page edge, so a
  // negative margin pulls it up (header) or down (footer) to that distance,
  // matching the presentation paper.
  const storyStyle =
    offsetPt && offsetPt > 0
      ? kind === 'header'
        ? { marginTop: `-${offsetPt}pt` }
        : { marginBottom: `-${offsetPt}pt` }
      : undefined;
  return (
    <Tag className={`office-word-story is-${kind}`} aria-label={label} style={storyStyle}>
      {paragraphs.map((paragraph, index) => {
        const pageNumberOnly =
          paragraph.runs.some((run) => 'field' in run) &&
          paragraph.runs.every((run) => 'field' in run || run.text.trim() === '');
        return (
          <p
            key={index}
            className={pageNumberOnly ? 'is-page-number' : undefined}
            style={{
              textAlign: pageNumberOnly ? 'center' : paragraph.align,
              borderBottom: paragraph.rule ? '1px solid currentColor' : undefined
            }}
          >
            {paragraph.runs.map((run, runIndex) =>
              'field' in run ? (
                <span key={runIndex} data-word-page-field>
                  {formatPageNumber(pageNumber, pageNumberFormat, pageNumberStart)}
                </span>
              ) : (
                run.text
              )
            )}
          </p>
        );
      })}
    </Tag>
  );
}
