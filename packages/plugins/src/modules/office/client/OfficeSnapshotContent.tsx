import { ContentLoadingIsolation } from '@keeco/components/basic/ContentLoadingBoundary';
import { ContentState } from '@keeco/components/basic/ContentState';
import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type CSSProperties,
  type ReactNode,
  type Ref
} from 'react';
import { Button as TextButton } from '@keeco/components/basic';
import { TextInput } from '@keeco/components/basic/TextFields';
import { wordFontFamily, wordTextStyle } from './OfficeWordText';
import { wordParagraphStyle, wordRuleBorder } from './OfficeWordStyle';
import { OfficeWordTable } from './OfficeWordTable';
import { OfficeWordContent, type WordImage } from './OfficeWordContent';
import { OfficeWordPageStory } from './OfficeWordPageStory';
import { OfficeWordImage } from '@keeco/plugins/documents/client/OfficeWordImage';
import type {
  DocxBlock,
  OfficeDocument,
  XlsxCellFormat,
  XlsxSheet
} from '@keeco/shared/api/types/office';
import {
  officeWordPages,
  sectionFirstPages
} from '@keeco/plugins/documents/client/OfficeWordTools';
import { sheetCellPosition } from '@keeco/plugins/documents/client/officeSheetWindow';
import {
  officeSheetTabs,
  sheetCellTextAlign,
  sheetColumnName,
  sheetDiagonalBorderImage,
  sheetFillPatternImage,
  sheetFormulaTitle,
  sheetReferenceRange,
  sheetShrinkStyle
} from '@keeco/plugins/documents/client/officeSheetEditing';
import { sheetTableCellFormat } from './officeSheetTableStyle';
import { OfficeSheetCellText } from './OfficeSheetCellText';
import { useOfficeWordWriting } from './useOfficeWordWriting';
import './OfficeSnapshotPreview.css';

import type { ReadOfficeSnapshot as ReadSnapshot } from '@keeco/shared/api/office-snapshot';
export interface OfficeLiveSnapshot {
  following: boolean;
  onFollowingChange: (following: boolean) => void;
}

const NO_WORD_BLOCKS: DocxBlock[] = [];

function WordParagraph({
  block,
  caret,
  caretRef,
  noteNumber,
  renderImage,
  followsBlock = false
}: {
  block: DocxBlock;
  caret?: boolean;
  caretRef?: Ref<HTMLSpanElement>;
  noteNumber?: Record<string, number>;
  renderImage?: (image: WordImage) => ReactNode;
  /** True when a block precedes this paragraph, so contextual spacing can drop
   *  its top margin without touching a page's first paragraph. */
  followsBlock?: boolean;
}) {
  const interfaceLanguage = useInterfaceLanguage();
  void interfaceLanguage;
  const format = block.format ?? {};
  return (
    <p
      style={{
        ...wordTextStyle(format),
        ...wordParagraphStyle(format),
        // Contextual spacing drops the space before a same-style paragraph so a
        // run reads as one block, matching the editing grid.
        ...(format.contextualSpacing && followsBlock ? { marginTop: 0 } : {}),
        borderBottom: wordRuleBorder(format),
        // A column break flows the following content into the next column of a
        // multi-column section; a single-column body ignores it.
        ...(block.columnBreak ? { breakAfter: 'column' as const } : {}),
        // A nested list item steps in by its level, matching the grid and paper.
        ...(block.list?.level ? { paddingInlineStart: `${block.list.level * 1.5}em` } : {})
      }}
    >
      {block.list?.label ? (
        <span className="office-snapshot-list-label">{block.list.label}</span>
      ) : null}
      <OfficeWordContent block={block} renderImage={renderImage} />
      {block.runs?.some((run) => run.note) ? (
        <span className="office-word-note-refs">
          {block.runs.map((run, runIndex) =>
            run.note ? (
              <sup key={runIndex} className="office-word-note-ref">
                {noteNumber?.[`${run.note.kind}:${run.note.id}`] ?? ''}
              </sup>
            ) : null
          )}
        </span>
      ) : null}
      {caret && <span ref={caretRef} className="office-use-caret" aria-hidden="true" />}
      {block.truncated ? (
        <small>{interfaceCopy('（此段显示不完整，请下载查看原件）')}</small>
      ) : null}
    </p>
  );
}

function WordSnapshot({
  view,
  read,
  live
}: {
  view: OfficeDocument;
  read: ReadSnapshot;
  live?: OfficeLiveSnapshot;
}) {
  const interfaceLanguage = useInterfaceLanguage();
  void interfaceLanguage;
  const inspect = view.result?.inspect ?? {};
  const blocks = inspect.blocks ?? NO_WORD_BLOCKS;
  const tables = new Set<string>();
  const layout = inspect.pageLayout;
  const reader = useRef<HTMLDivElement>(null);
  const caret = useRef<HTMLSpanElement>(null);
  const following = live?.following ?? false;
  const writing = useOfficeWordWriting(blocks, view.version, Boolean(live), following);
  const written = writing?.blocks ?? blocks;
  const pages = officeWordPages(written);
  const sectionFirst = sectionFirstPages(pages);
  const programmaticTop = useRef<number | undefined>(undefined);
  useLayoutEffect(() => {
    const node = reader.current;
    const target = caret.current?.getBoundingClientRect();
    if (!node || !target || !following || !writing) return;
    const viewport = node.getBoundingClientRect();
    const inset = 52;
    if (target.bottom > viewport.bottom - inset)
      node.scrollTop += target.bottom - viewport.bottom + inset;
    else if (target.top < viewport.top + inset) node.scrollTop += target.top - viewport.top - inset;
    else return;
    programmaticTop.current = node.scrollTop;
  }, [following, writing]);
  const readImage = useCallback(
    (target: { blockId: string; imageId: string }, signal?: AbortSignal) =>
      read('render', { target }, signal),
    [read]
  );
  // Number note references in document order per kind and index their text, so
  // the superscript marker and the page footnote list share one numbering.
  const noteText: Record<string, string> = {};
  for (const note of inspect.notes ?? []) noteText[`${note.kind}:${note.id}`] = note.text;
  const noteNumber: Record<string, number> = {};
  const noteCount: Record<'footnote' | 'endnote', number> = { footnote: 0, endnote: 0 };
  for (const block of written)
    for (const run of block.runs ?? [])
      if (run.note) {
        const key = `${run.note.kind}:${run.note.id}`;
        if (!(key in noteNumber)) noteNumber[key] = ++noteCount[run.note.kind]!;
      }
  const notesOnPage = (pageBlocks: DocxBlock[]) => {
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
  };
  const paragraph = (block: DocxBlock, followsBlock = false) => (
    <WordParagraph
      key={block.blockId}
      block={block}
      followsBlock={followsBlock}
      caret={block.blockId === writing?.caretId}
      caretRef={block.blockId === writing?.caretId ? caret : undefined}
      noteNumber={noteNumber}
      renderImage={(image) => (
        <OfficeWordImage document={view} blockId={block.blockId} image={image} read={readImage} />
      )}
    />
  );
  return (
    <div
      className="office-snapshot-word"
      ref={reader}
      onScroll={(event) => {
        if (!live) return;
        const node = event.currentTarget;
        if (
          programmaticTop.current !== undefined &&
          Math.abs(node.scrollTop - programmaticTop.current) < 1
        ) {
          programmaticTop.current = undefined;
          return;
        }
        programmaticTop.current = undefined;
        const tail = caret.current?.getBoundingClientRect();
        const viewport = node.getBoundingClientRect();
        if (!tail) return;
        const nearWriting = tail.top >= viewport.top && tail.bottom <= viewport.bottom + 56;
        if (!nearWriting && following) live.onFollowingChange(false);
      }}
    >
      {pages.map((page, index) => {
        // The binding gutter widens the inside margin; mirror margins put the
        // binding edge on the right for even pages, matching the paper.
        const gutter = layout?.gutterPt ?? 0;
        const mirrored = Boolean(layout?.mirrorMargins) && (index + 1) % 2 === 0;
        const paddingLeft = mirrored
          ? (layout?.marginRightPt ?? 90)
          : (layout?.marginLeftPt ?? 90) + gutter;
        const paddingRight = mirrored
          ? (layout?.marginLeftPt ?? 90) + gutter
          : (layout?.marginRightPt ?? 90);
        // w:vAlign distributes the body between the header and footer; `top`
        // (the default) leaves the normal flow, matching the paper.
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
        return (
          <article
            key={index}
            aria-label={interfaceCopy('快照第 {{v0}} 页', { v0: index + 1 })}
            style={{
              maxWidth: layout ? `${layout.widthPt}pt` : undefined,
              // The section's page margins frame the body; absent keeps the
              // stylesheet's default reading inset.
              ...(layout
                ? {
                    paddingTop: `${layout.marginTopPt}pt`,
                    paddingBottom: `${layout.marginBottomPt}pt`,
                    paddingLeft: `${paddingLeft}pt`,
                    paddingRight: `${paddingRight}pt`
                  }
                : {}),
              // A page border frames every edge just inside the page edge; an
              // inset outline keeps it out of the text margin, matching the paper.
              ...(layout?.pageBorder === 'box'
                ? { outline: '1px solid currentColor', outlineOffset: '-8px' }
                : {}),
              // w:background fills every page; the snapshot paints it directly.
              background: inspect.documentBackground,
              fontFamily: wordFontFamily({}),
              // A vAlign page stacks its header, body and footer in a column so
              // the body can be pushed toward the center or bottom.
              ...(verticalAlign ? { display: 'flex', flexDirection: 'column' } : {})
            }}
          >
            <OfficeWordPageStory
              kind="header"
              label={interfaceCopy('页眉')}
              paragraphs={
                (sectionFirst[index]
                  ? inspect.pageStories?.[page[0]?.sectionIndex ?? 0]?.firstHeader
                  : undefined) ??
                ((index + 1) % 2 === 0
                  ? inspect.pageStories?.[page[0]?.sectionIndex ?? 0]?.evenHeader
                  : undefined) ??
                inspect.pageStories?.[page[0]?.sectionIndex ?? 0]?.header
              }
              pageNumber={index + 1}
              pageNumberFormat={layout?.pageNumberFormat}
              pageNumberStart={layout?.pageNumberStart}
              offsetPt={
                layout
                  ? Math.max(
                      0,
                      layout.marginTopPt - (layout.headerDistancePt ?? layout.marginTopPt)
                    )
                  : undefined
              }
            />
            <div
              style={
                verticalAlign || (layout?.columns && layout.columns > 1)
                  ? {
                      ...(verticalAlign
                        ? {
                            flex: 1,
                            display: 'flex',
                            flexDirection: 'column',
                            justifyContent: bodyJustify
                          }
                        : {}),
                      ...(layout?.columns && layout.columns > 1
                        ? {
                            columnCount: layout.columns,
                            columnGap: `${layout.columnSpacePt ?? 36}pt`
                          }
                        : {})
                    }
                  : undefined
              }
            >
              {page.map((block, index) => {
                if (block.type === 'paragraph') return paragraph(block, index > 0);
                const id = block.type === 'table' ? block.blockId : block.table;
                if (!id || tables.has(id)) return null;
                const table = written.find((item) => item.type === 'table' && item.blockId === id);
                if (table?.parentTable) return null;
                tables.add(id);
                return (
                  <OfficeWordTable
                    key={id}
                    table={table ?? { blockId: id, type: 'table' }}
                    blocks={written}
                    renderParagraph={paragraph}
                  />
                );
              })}
            </div>
            {(() => {
              const notes = notesOnPage(page);
              return notes.length ? (
                <ol className="office-word-present-footnotes" aria-label={interfaceCopy('脚注')}>
                  {notes.map((entry) => (
                    <li key={entry.key}>
                      <sup>{entry.number}</sup> {entry.text}
                    </li>
                  ))}
                </ol>
              ) : null;
            })()}
            <OfficeWordPageStory
              kind="footer"
              label={interfaceCopy('页脚')}
              paragraphs={
                (sectionFirst[index]
                  ? inspect.pageStories?.[page[0]?.sectionIndex ?? 0]?.firstFooter
                  : undefined) ??
                ((index + 1) % 2 === 0
                  ? inspect.pageStories?.[page[0]?.sectionIndex ?? 0]?.evenFooter
                  : undefined) ??
                inspect.pageStories?.[page[0]?.sectionIndex ?? 0]?.footer
              }
              pageNumber={index + 1}
              pageNumberFormat={layout?.pageNumberFormat}
              pageNumberStart={layout?.pageNumberStart}
              offsetPt={
                layout
                  ? Math.max(
                      0,
                      layout.marginBottomPt - (layout.footerDistancePt ?? layout.marginBottomPt)
                    )
                  : undefined
              }
            />
          </article>
        );
      })}
      {inspect.partial ? (
        <p>{interfaceCopy('这里只显示部分内容，可下载这份快照查看完整原件。')}</p>
      ) : null}
    </div>
  );
}

function SlideSnapshot({
  view,
  read,
  live
}: {
  view: OfficeDocument;
  read: ReadSnapshot;
  live?: OfficeLiveSnapshot;
}) {
  const interfaceLanguage = useInterfaceLanguage();
  void interfaceLanguage;
  const slides = view.result?.inspect?.slides ?? [];
  const [selection, setSelection] = useState<{ id: string; at: number }>();
  const following = live?.following;
  const located = slides.findIndex((slide) => slide.slideId === selection?.id);
  const index = selection
    ? located < 0
      ? Math.max(0, Math.min(selection.at, slides.length - 1))
      : located
    : 0;
  const select = (at: number) => {
    const id = slides[at]?.slideId;
    if (!id) return;
    setSelection({ id, at });
    live?.onFollowingChange(false);
  };
  const shownIndex = following ? Math.max(0, slides.length - 1) : index;
  const slide = slides[shownIndex];
  const slideId = slide?.slideId;
  useLayoutEffect(() => {
    if (following && slideId) setSelection({ id: slideId, at: shownIndex });
  }, [following, slideId, shownIndex]);
  const [rendered, setRendered] = useState<{ id: string; svg?: string; error?: string }>();
  const [retry, setRetry] = useState(0);
  useEffect(() => {
    if (!slideId) return;
    const controller = new AbortController();
    void read('render', { slideId }, controller.signal)
      .then((result) => {
        if (!result.result?.svg) throw new Error('missing_svg');
        if (!controller.signal.aborted) setRendered({ id: slideId, svg: result.result.svg });
      })
      .catch(() => {
        if (!controller.signal.aborted)
          setRendered({ id: slideId, error: '此页暂无法预览，请重试或下载原件。' });
      });
    return () => controller.abort();
  }, [slideId, read, retry]);
  const current = rendered?.id === slideId ? rendered : undefined;
  const visible = current?.svg ?? (live && slide ? rendered?.svg : undefined);
  return (
    <div className="office-snapshot-slides">
      <nav aria-label={interfaceCopy('快照幻灯片')}>
        <TextButton type="text" disabled={shownIndex <= 0} onClick={() => select(shownIndex - 1)}>
          {interfaceCopy('上一页')}
        </TextButton>
        <span>
          {slides.length ? shownIndex + 1 : 0} / {slides.length}
        </span>
        <TextButton
          type="text"
          disabled={shownIndex >= slides.length - 1}
          onClick={() => select(shownIndex + 1)}
        >
          {interfaceCopy('下一页')}
        </TextButton>
      </nav>
      {current?.error ? (
        <StatusNotice as="div" tone="error" role="alert">
          <p>{current.error}</p>
          <TextButton
            type="text"
            onClick={() => {
              setRendered(undefined);
              setRetry((value) => value + 1);
            }}
          >
            {interfaceCopy('重试此页')}
          </TextButton>
        </StatusNotice>
      ) : visible ? (
        <img
          alt={
            current?.svg
              ? interfaceCopy('快照第 {{v0}} 页', { v0: shownIndex + 1 })
              : interfaceCopy('正在读取这一页…')
          }
          aria-busy={current?.svg ? undefined : true}
          src={`data:image/svg+xml;charset=utf-8,${encodeURIComponent(visible)}`}
        />
      ) : (
        <ContentLoadingIsolation>
          <ContentState busy title={interfaceCopy('正在读取这一页…')} />
        </ContentLoadingIsolation>
      )}
    </div>
  );
}

function SheetSnapshot({ view, read }: { view: OfficeDocument; read: ReadSnapshot }) {
  const interfaceLanguage = useInterfaceLanguage();
  void interfaceLanguage;
  // Hidden worksheets have no tab in the grid, so the snapshot's tab strip
  // shows only the visible ones too.
  const sheets = officeSheetTabs(view.result?.inspect?.sheets ?? []).visible;
  const [position, setPosition] = useState({
    sheetId: sheets[0]?.sheetId ?? '',
    rowStart: 1,
    columnStart: 1
  });
  const [address, setAddress] = useState('A1');
  const [addressError, setAddressError] = useState('');
  const sheet = sheets.find((item) => item.sheetId === position.sheetId) ?? sheets[0];
  const [retry, setRetry] = useState(0);
  const key = JSON.stringify([position, retry]);
  const [loaded, setLoaded] = useState<{ key: string; sheet?: XlsxSheet; error?: string }>();
  const rows = Math.min(50, 1048577 - position.rowStart),
    columns = Math.min(20, 16385 - position.columnStart);
  useEffect(() => {
    if (!sheet) return;
    const controller = new AbortController();
    void read(
      'inspect',
      {
        target: {
          sheetId: sheet.sheetId,
          rowStart: position.rowStart,
          columnStart: position.columnStart,
          rowCount: rows,
          columnCount: columns
        }
      },
      controller.signal
    )
      .then((result) => {
        const received = result.result?.inspect?.sheets?.find(
          (item) => item.sheetId === sheet.sheetId
        );
        if (!received) throw new Error('missing_sheet');
        if (!controller.signal.aborted) setLoaded({ key, sheet: received });
      })
      .catch(() => {
        if (!controller.signal.aborted)
          setLoaded({ key, error: '此区域暂无法读取，请重试或下载原件。' });
      });
    return () => controller.abort();
  }, [key, read, sheet?.sheetId]);
  const current = loaded?.key === key ? loaded : undefined;
  const cells = new Map(current?.sheet?.cells.map((cell) => [cell.cell, cell]));
  // Merged areas collapse into one spanning cell; the covered cells are skipped
  // so the snapshot keeps the same spans as the sheet.
  const merges = (current?.sheet?.mergedCells ?? [])
    .map((ref) => sheetReferenceRange(ref))
    .filter((area): area is NonNullable<typeof area> => Boolean(area));
  const mergeAt = (column: number, row: number) =>
    merges.find(
      (area) => column >= area.left && column <= area.right && row >= area.top && row <= area.bottom
    );
  // sheetView@showRowColHeaders=false drops the row/column headers from the grid.
  const hideHeaders = current?.sheet?.showRowColHeaders === false;
  // Hidden rows and columns are collapsed in the grid; the engine also folds
  // auto-filter-hidden rows into hiddenRows, so the snapshot omits them too.
  const hiddenRows = new Set(current?.sheet?.hiddenRows ?? []);
  const hiddenColumns = new Set(current?.sheet?.hiddenColumns ?? []);
  const shownRows = Array.from({ length: rows }, (_, row) => row).filter(
    (row) => !hiddenRows.has(position.rowStart + row)
  );
  const shownColumns = Array.from({ length: columns }, (_, column) => column).filter(
    (column) => !hiddenColumns.has(sheetColumnName(position.columnStart + column))
  );
  // A merge spans only the columns that actually show: a hidden column never
  // renders, so the anchor's colSpan must skip it or the row misaligns.
  const shownColumnSet = new Set(shownColumns.map((column) => position.columnStart + column));
  const mergeColumnSpan = (area: NonNullable<ReturnType<typeof mergeAt>>) => {
    let count = 0;
    for (let column = area.left; column <= area.right; column++)
      if (shownColumnSet.has(column)) count++;
    return Math.max(1, count);
  };
  // A merge likewise spans only the rows that actually show: a hidden row never
  // renders, so the anchor's rowSpan must skip it or the rows below misalign.
  const shownRowSet = new Set(shownRows.map((row) => position.rowStart + row));
  const mergeRowSpan = (area: NonNullable<ReturnType<typeof mergeAt>>) => {
    let count = 0;
    for (let row = area.top; row <= area.bottom; row++) if (shownRowSet.has(row)) count++;
    return Math.max(1, count);
  };
  // A merge's value lives at its stored top-left; when that cell is hidden or
  // outside the window the visible part would vanish, so anchor it on the first
  // shown column/row instead.
  const mergeAnchor = (area: NonNullable<ReturnType<typeof mergeAt>>) => {
    let column = area.left;
    while (column <= area.right && !shownColumnSet.has(column)) column++;
    let row = area.top;
    while (row <= area.bottom && !shownRowSet.has(row)) row++;
    return { column, row };
  };
  return (
    <div className="office-snapshot-sheet">
      <nav className="tm-option-switch" aria-label={interfaceCopy('快照工作表')}>
        {sheets.map((item) => (
          <TextButton
            type="text"
            key={item.sheetId}
            aria-pressed={item.sheetId === sheet?.sheetId}
            onClick={() => {
              setPosition({ sheetId: item.sheetId, rowStart: 1, columnStart: 1 });
              setAddress('A1');
            }}
          >
            {item.tabColor ? (
              <span
                aria-hidden="true"
                style={{
                  display: 'inline-block',
                  width: 8,
                  height: 8,
                  marginInlineEnd: 4,
                  borderRadius: '50%',
                  backgroundColor: item.tabColor
                }}
              />
            ) : null}
            {item.name}
          </TextButton>
        ))}
      </nav>
      <form
        onSubmit={(event) => {
          event.preventDefault();
          const cell = sheetCellPosition(address);
          if (!cell) {
            setAddressError('请输入有效单元格地址。');
            return;
          }
          setAddressError('');
          setPosition({
            ...position,
            rowStart: Math.floor((cell.row - 1) / 50) * 50 + 1,
            columnStart: Math.floor((cell.column - 1) / 20) * 20 + 1
          });
        }}
      >
        <TextInput
          aria-label={interfaceCopy('快照单元格地址')}
          value={address}
          onChange={(event) => setAddress(event.target.value)}
        />
        <TextButton type="text" htmlType="submit">
          {interfaceCopy('定位')}
        </TextButton>
        <span>
          {position.rowStart}–{position.rowStart + rows - 1}
          {interfaceCopy(' 行')}
        </span>
      </form>
      {addressError ? (
        <StatusNotice as="p" tone="error" role="alert">
          {addressError}
        </StatusNotice>
      ) : null}
      {/* The snapshot loads a fixed 50×20 window; when the sheet holds more,
          the engine marks it truncated so the reader knows to jump elsewhere. */}
      {current?.sheet?.truncated ? (
        <StatusNotice as="p" tone="info" role="status">
          {interfaceCopy('此处只显示已载入的区域，可用上方地址定位到其他位置。')}
        </StatusNotice>
      ) : null}
      {current?.error ? (
        <StatusNotice as="div" tone="error" role="alert">
          <p>{current.error}</p>
          <TextButton type="text" onClick={() => setRetry((value) => value + 1)}>
            {interfaceCopy('重试此区域')}
          </TextButton>
        </StatusNotice>
      ) : !current?.sheet ? (
        <ContentLoadingIsolation>
          <ContentState busy title={interfaceCopy('正在读取此区域…')} />
        </ContentLoadingIsolation>
      ) : (
        <div className="office-snapshot-grid">
          <table
            // sheetView@showGridLines=false hides the on-screen grid; a cell
            // with its own border still draws it, matching the grid.
            className={current?.sheet?.showGridLines === false ? 'is-gridlines-hidden' : undefined}
            // sheetView@rightToLeft lays the sheet out right-to-left, so column
            // A sits at the right and the row-number column at the edge.
            style={current?.sheet?.rightToLeft ? { direction: 'rtl' } : undefined}
          >
            <colgroup>
              {hideHeaders ? null : <col />}
              {shownColumns.map((column) => {
                // A custom column width renders at its native size; absent falls
                // back to sheetFormatPr@defaultColWidth before the CSS min-width.
                const width =
                  current?.sheet?.columnWidths?.[sheetColumnName(position.columnStart + column)] ??
                  current?.sheet?.defaultColumnWidth;
                return (
                  <col key={column} style={width ? { width: `${width * 7 + 5}px` } : undefined} />
                );
              })}
            </colgroup>
            {hideHeaders ? null : (
              <thead>
                <tr>
                  <th />
                  {shownColumns.map((column) => (
                    <th key={column}>{sheetColumnName(position.columnStart + column)}</th>
                  ))}
                </tr>
              </thead>
            )}
            <tbody>
              {shownRows.map((row) => (
                <tr
                  key={row}
                  style={
                    // A 0 height is sheetFormatPr@zeroHeight collapsing a
                    // default-height row, so test for presence, not truthiness.
                    current?.sheet?.rowHeights?.[position.rowStart + row] !== undefined
                      ? { height: `${current.sheet.rowHeights[position.rowStart + row]}pt` }
                      : undefined
                  }
                >
                  {hideHeaders ? null : <th>{position.rowStart + row}</th>}
                  {shownColumns.map((column) => {
                    const address =
                      sheetColumnName(position.columnStart + column) + (position.rowStart + row);
                    const merge = mergeAt(position.columnStart + column, position.rowStart + row);
                    const anchor = merge ? mergeAnchor(merge) : undefined;
                    if (
                      merge &&
                      (position.columnStart + column !== anchor!.column ||
                        position.rowStart + row !== anchor!.row)
                    )
                      return null;
                    // The merge keeps the stored top-left's value and format even
                    // when that cell is the one hidden.
                    const cell = merge ? sheetColumnName(merge.left) + merge.top : address;
                    const value = cells.get(cell);
                    // A table style paints banding, header and first/last column
                    // emphasis as inherited display; the cell's own format
                    // overrides it, matching the grid.
                    const format: XlsxCellFormat = {
                      ...sheetTableCellFormat(current?.sheet?.tables, cell),
                      ...value?.format
                    };
                    const text =
                      value?.calculation === 'deferred'
                        ? interfaceCopy('待重算')
                        : current?.sheet?.showFormulas && value?.formula
                          ? `=${value.formula}`
                          : current?.sheet?.showZeros === false &&
                              value?.rawValue !== undefined &&
                              value.rawValue.trim() !== '' &&
                              Number(value.rawValue) === 0
                            ? ''
                            : (value?.displayValue ?? value?.value ?? '');
                    const fillPattern = sheetFillPatternImage(format?.fillPattern);
                    // The cell text keeps its font, colour and inline layout; a
                    // rotated cell hands this to the shared rotated reading view.
                    const textStyle: CSSProperties = {
                      fontWeight: format?.bold ? 700 : undefined,
                      fontStyle: format?.italic ? 'italic' : undefined,
                      fontFamily: format?.fontName,
                      fontSize: format?.fontSizePt ? `${format.fontSizePt}pt` : undefined,
                      textDecorationLine:
                        [
                          format?.underline || format?.doubleUnderline ? 'underline' : '',
                          format?.strike ? 'line-through' : ''
                        ]
                          .filter(Boolean)
                          .join(' ') || undefined,
                      textDecorationStyle: format?.doubleUnderline ? 'double' : undefined,
                      color: format?.textColor,
                      whiteSpace: format?.wrapText ? 'pre-wrap' : undefined,
                      // shrinkToFit scales the text down and keeps it on one line.
                      ...sheetShrinkStyle(format),
                      paddingInlineStart:
                        format?.indent && format.indent > 0 ? `${format.indent * 3}ch` : undefined,
                      direction:
                        format?.readingOrder === 2
                          ? 'rtl'
                          : format?.readingOrder === 1
                            ? 'ltr'
                            : undefined,
                      // A superscript/subscript raises or lowers the run itself; on
                      // the cell it would align the whole box, so it rides the span.
                      verticalAlign:
                        format?.vertAlign === 'superscript'
                          ? 'super'
                          : format?.vertAlign === 'subscript'
                            ? 'sub'
                            : undefined
                    };
                    return (
                      <td
                        key={column}
                        rowSpan={merge ? mergeRowSpan(merge) : undefined}
                        colSpan={merge ? mergeColumnSpan(merge) : undefined}
                        title={sheetFormulaTitle(value)}
                        style={{
                          backgroundColor: format?.fillColor,
                          backgroundImage:
                            [
                              sheetDiagonalBorderImage(format?.diagonalBorder),
                              fillPattern?.image ?? ''
                            ]
                              .filter(Boolean)
                              .join(', ') || undefined,
                          backgroundSize: fillPattern?.size,
                          textAlign: sheetCellTextAlign(format?.align),
                          // The cell's vertical alignment (top/middle/bottom); the
                          // run's super/subscript rides the text span instead.
                          verticalAlign:
                            format?.vertical === 'center'
                              ? 'middle'
                              : format?.vertical === 'top'
                                ? 'top'
                                : 'bottom',
                          // An explicit cell border overrides the generic grid
                          // line with its weight and style, matching the grid
                          // and print preview.
                          border:
                            format?.border === 'thin'
                              ? '1px solid currentColor'
                              : format?.border === 'medium'
                                ? '2px solid currentColor'
                                : format?.border === 'thick'
                                  ? '3px solid currentColor'
                                  : format?.border === 'double'
                                    ? '3px double currentColor'
                                    : format?.border === 'dashed'
                                      ? '1px dashed currentColor'
                                      : format?.border === 'dotted'
                                        ? '1px dotted currentColor'
                                        : undefined
                        }}
                      >
                        {format?.textRotation ? (
                          <OfficeSheetCellText
                            text={text}
                            rotation={format.textRotation}
                            style={
                              value?.hyperlink
                                ? { ...textStyle, color: 'var(--color-primary)' }
                                : textStyle
                            }
                          />
                        ) : (
                          <span
                            style={
                              value?.hyperlink
                                ? {
                                    ...textStyle,
                                    color: 'var(--color-primary)',
                                    textDecorationLine: 'underline'
                                  }
                                : textStyle
                            }
                            title={value?.hyperlink}
                          >
                            {text}
                          </span>
                        )}
                        {value?.truncated ? (
                          <StatusNotice as="span" tone="info" role="status">
                            {interfaceCopy('内容未完整载入')}
                          </StatusNotice>
                        ) : null}
                      </td>
                    );
                  })}
                </tr>
              ))}
            </tbody>
          </table>
          {current?.sheet?.charts?.length ? (
            <div className="office-snapshot-charts" aria-label={interfaceCopy('图表')}>
              {current.sheet.charts.map((chart) =>
                chart.svg ? (
                  <figure key={chart.chartId} className="office-snapshot-chart">
                    <img
                      alt={
                        chart.dataSourceDeleted?.length || chart.titleSourceDeleted
                          ? `${chart.title || chart.name}（${interfaceCopy('数据源已删除')}：${[...(chart.titleSourceDeleted ? [interfaceCopy('标题')] : []), ...(chart.dataSourceDeleted ?? [])].join('、')}）`
                          : chart.title || chart.name
                      }
                      src={`data:image/svg+xml;charset=utf-8,${encodeURIComponent(chart.svg)}`}
                    />
                    {chart.title || chart.name ? (
                      <figcaption>{chart.title || chart.name}</figcaption>
                    ) : null}
                  </figure>
                ) : null
              )}
            </div>
          ) : null}
        </div>
      )}
    </div>
  );
}

/** Shared read-only renderers; callers supply an authorized, version-checked reader. */
export function OfficeSnapshotContent({
  view,
  read,
  live
}: {
  view: OfficeDocument;
  read: ReadSnapshot;
  live?: OfficeLiveSnapshot;
}) {
  const interfaceLanguage = useInterfaceLanguage();
  void interfaceLanguage;
  if (view.format === 'docx') return <WordSnapshot view={view} read={read} live={live} />;
  if (view.format === 'pptx') return <SlideSnapshot view={view} read={read} live={live} />;
  if (view.format === 'xlsx') return <SheetSnapshot view={view} read={read} />;
  return <p>{interfaceCopy('这份快照请下载查看。')}</p>;
}
