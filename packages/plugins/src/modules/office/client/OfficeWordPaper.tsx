import { interfaceCopy } from '@keeco/shared/interfaceCopy';
import type { ReactNode } from 'react';
import type { DocxBlock, OfficeInspectResult } from '@keeco/shared/api/types/office';
import { wordFontFamily, wordTextStyle } from './OfficeWordText';
import { wordParagraphStyle, wordRuleBorder } from './OfficeWordStyle';
import { OfficeWordContent, type WordImage } from './OfficeWordContent';
import { OfficeWordTable } from './OfficeWordTable';

type PageLayout = NonNullable<OfficeInspectResult['pageLayout']>;
type PageStory = NonNullable<OfficeInspectResult['pageStories']>[number];

const NO_BLOCKS: DocxBlock[] = [];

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
 *  numbered from `pageNumberStart` (1 by default). */
function formatPageNumber(
  value: number,
  format: PageLayout['pageNumberFormat'],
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

/** One read-only rendered page: header/footer stories, paragraphs, tables,
 *  footnotes and the page field. Shared by the presentation view and print
 *  preview so both paint the document the same way. */
export function OfficeWordPaper({
  blocks,
  pageBlocks,
  pageNumber,
  layout,
  pageStories,
  firstPageOfSection,
  background,
  noteNumber,
  noteText,
  renderImage,
  className
}: {
  blocks?: DocxBlock[];
  pageBlocks: DocxBlock[];
  /** One-based page number for the header/footer page field. */
  pageNumber: number;
  layout?: PageLayout;
  pageStories?: PageStory[];
  /** True when this is the section's first page, where a titlePg first-page
   *  header/footer replaces the default. */
  firstPageOfSection?: boolean;
  /** Document page background fill (#RRGGBB) from w:background; absent keeps
   *  the paper white. */
  background?: string;
  /** Note number by `kind:id`, matching the superscript reference order. */
  noteNumber: Record<string, number>;
  noteText: Record<string, string>;
  renderImage?: (blockId: string, image: WordImage) => ReactNode;
  className?: string;
}) {
  const all = blocks ?? NO_BLOCKS;
  const tables = new Set<string>();

  const paragraph = (block: DocxBlock, followsBlock = false) => {
    const format = block.format ?? {};
    return (
      <p
        key={block.blockId}
        style={{
          ...wordTextStyle(format),
          ...wordParagraphStyle(format),
          // Contextual spacing drops the space before a same-style paragraph so
          // a run reads as one block. The grid applies it between adjacent
          // blocks; here it only drops the gap when a block precedes, matching
          // the grid and never touching a page's first paragraph.
          ...(format.contextualSpacing && followsBlock ? { marginTop: 0 } : {}),
          fontSize: format.fontSizePt ? `${format.fontSizePt}pt` : undefined,
          borderBottom: wordRuleBorder(format),
          // A column break flows the following content into the next column of a
          // multi-column section; a single-column body ignores it.
          ...(block.columnBreak ? { breakAfter: 'column' as const } : {}),
          // A nested list item steps in by its level, matching the grid's indent.
          ...(block.list?.level ? { paddingInlineStart: `${block.list.level * 1.5}em` } : {})
        }}
      >
        {block.list?.label ? (
          <span className="office-word-present-list">{block.list.label}</span>
        ) : null}
        <OfficeWordContent
          block={block}
          renderImage={renderImage ? (image) => renderImage(block.blockId, image) : undefined}
        />
        {block.runs?.some((run) => run.note) ? (
          <span className="office-word-note-refs">
            {block.runs.map((run, runIndex) =>
              run.note ? (
                <sup key={runIndex} className="office-word-note-ref">
                  {noteNumber[`${run.note.kind}:${run.note.id}`] ?? ''}
                </sup>
              ) : null
            )}
          </span>
        ) : null}
      </p>
    );
  };

  const notesOnPage = (() => {
    const seen = new Set<string>();
    return pageBlocks.flatMap((block) =>
      (block.runs ?? []).flatMap((run) => {
        if (!run.note) return [];
        const key = `${run.note.kind}:${run.note.id}`;
        if (seen.has(key)) return [];
        seen.add(key);
        return [{ key, number: noteNumber[key], text: noteText[key] ?? '' }];
      })
    );
  })();

  const story = (kind: 'header' | 'footer') => {
    const stories = pageStories?.[pageBlocks[0]?.sectionIndex ?? 0];
    // A titlePg section's first page uses its own header/footer when it sets
    // one; an even page uses the even-page variant when the document enables
    // evenAndOddHeaders and the section sets it. Both override the default.
    const section =
      (firstPageOfSection
        ? stories?.[kind === 'header' ? 'firstHeader' : 'firstFooter']
        : undefined) ??
      (pageNumber % 2 === 0
        ? stories?.[kind === 'header' ? 'evenHeader' : 'evenFooter']
        : undefined) ??
      stories?.[kind];
    if (!section?.length) return null;
    // The story starts at its header/footer distance from the page edge, so it
    // leads the paper by that distance minus the top margin it already sits in.
    // The article pads the body by the margin; a negative top margin pulls the
    // header up to its distance (and a positive bottom margin drops the footer
    // to its distance from the bottom edge). Clamp at zero so an oversized
    // distance never reaches outside the page.
    const distance = kind === 'header' ? layout?.headerDistancePt : layout?.footerDistancePt;
    const margin = kind === 'header' ? (layout?.marginTopPt ?? 72) : (layout?.marginBottomPt ?? 72);
    const offset = distance !== undefined ? Math.max(0, margin - distance) : 0;
    const storyStyle =
      offset > 0
        ? kind === 'header'
          ? { marginTop: `-${offset}pt` }
          : { marginBottom: `-${offset}pt` }
        : undefined;
    return (
      <div className={`office-word-present-story is-${kind}`} style={storyStyle}>
        {section.map((entry, entryIndex) => {
          // A header/footer paragraph holding only the page-number field reads
          // centered, matching the snapshot's OfficeWordPageStory.
          const pageNumberOnly =
            entry.runs.some((run) => 'field' in run) &&
            entry.runs.every((run) => 'field' in run || run.text.trim() === '');
          return (
            <p
              key={entryIndex}
              style={{
                textAlign: pageNumberOnly ? 'center' : entry.align,
                // A header/footer paragraph with a bottom border draws its rule,
                // matching the snapshot's OfficeWordPageStory.
                borderBottom: entry.rule ? '1px solid currentColor' : undefined
              }}
            >
              {entry.runs.map((run, runIndex) =>
                'field' in run ? (
                  <span key={runIndex}>
                    {formatPageNumber(
                      pageNumber,
                      layout?.pageNumberFormat,
                      layout?.pageNumberStart
                    )}
                  </span>
                ) : (
                  <span key={runIndex}>{run.text}</span>
                )
              )}
            </p>
          );
        })}
      </div>
    );
  };

  // A section's w:vAlign distributes the body between the header and footer;
  // `top` (the default) leaves the normal block flow untouched.
  const verticalAlign =
    layout?.pageVerticalAlign && layout.pageVerticalAlign !== 'top'
      ? layout.pageVerticalAlign
      : undefined;
  const bodyJustify =
    verticalAlign === 'center'
      ? 'center'
      : verticalAlign === 'bottom'
        ? 'flex-end'
        : verticalAlign === 'both'
          ? 'space-between'
          : undefined;

  // The binding gutter widens the inside margin. Mirror margins keep the
  // inside edge on the binding side: odd pages put it on the left, even pages
  // swap it to the right.
  const marginLeft = layout?.marginLeftPt ?? 90;
  const marginRight = layout?.marginRightPt ?? 90;
  const gutter = layout?.gutterPt ?? 0;
  const mirrored = Boolean(layout?.mirrorMargins) && pageNumber % 2 === 0;
  const paddingLeft = mirrored ? marginRight : marginLeft + gutter;
  const paddingRight = mirrored ? marginLeft + gutter : marginRight;

  // A multi-column section flows its body across the declared columns; the
  // header and footer stay full-width.
  const columnCount = layout?.columns && layout.columns > 1 ? layout.columns : undefined;
  return (
    <article
      className={`office-word-present-paper${className ? ` ${className}` : ''}`}
      style={{
        width: layout ? `${layout.widthPt}pt` : '595.3pt',
        minHeight: layout ? `${layout.heightPt}pt` : '841.9pt',
        paddingTop: `${layout?.marginTopPt ?? 72}pt`,
        paddingBottom: `${layout?.marginBottomPt ?? 72}pt`,
        paddingLeft: `${paddingLeft}pt`,
        paddingRight: `${paddingRight}pt`,
        background,
        fontFamily: wordFontFamily({}),
        // A page border frames every edge of the paper just inside the page
        // edge; an inset outline keeps it out of the text margin and layout.
        ...(layout?.pageBorder === 'box'
          ? { outline: '1px solid currentColor', outlineOffset: '-8px' }
          : {}),
        ...(verticalAlign ? { display: 'flex', flexDirection: 'column' } : {})
      }}
    >
      {story('header')}
      <div
        style={
          verticalAlign || columnCount
            ? {
                ...(verticalAlign
                  ? {
                      flex: 1,
                      display: 'flex',
                      flexDirection: 'column',
                      justifyContent: bodyJustify
                    }
                  : {}),
                ...(columnCount
                  ? { columnCount, columnGap: `${layout?.columnSpacePt ?? 36}pt` }
                  : {})
              }
            : undefined
        }
      >
        {pageBlocks.map((block, index) => {
          if (block.type === 'paragraph') return paragraph(block, index > 0);
          const tableId = block.type === 'table' ? block.blockId : block.table;
          if (!tableId || tables.has(tableId)) return null;
          const table = all.find((item) => item.blockId === tableId && item.type === 'table');
          if (table?.parentTable) return null;
          tables.add(tableId);
          return (
            <OfficeWordTable
              key={tableId}
              table={table ?? { blockId: tableId, type: 'table' }}
              blocks={all}
              renderParagraph={paragraph}
            />
          );
        })}
      </div>
      {/* Footnotes stay full-width below the body; a multi-column section flows
          only the body across its columns, matching the snapshot. */}
      {notesOnPage.length ? (
        <ol className="office-word-present-footnotes" aria-label={interfaceCopy('脚注')}>
          {notesOnPage.map((entry) => (
            <li key={entry.key}>
              <sup>{entry.number}</sup> {entry.text}
            </li>
          ))}
        </ol>
      ) : null}
      {story('footer')}
    </article>
  );
}
