import { ContentState } from '@keeco/components/basic/ContentState';
import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { interfaceCopy } from '@keeco/shared/interfaceCopy';
import { useMobileForm } from '@keeco/shared/hooks/useMobileForm';
import { filePreviewByteLimit } from '@keeco/shared/domain/artifactPayload';
import {
  Fragment,
  useCallback,
  useContext,
  useEffect,
  useRef,
  useState,
  type CSSProperties,
  type ReactNode
} from 'react';
import { Button, Select } from '@keeco/components/basic';
import {
  FilePager,
  FileModeSwitch,
  type FileViewMode
} from '@keeco/components/advanced/FileControls';
import { MobileSlides } from './MobileSlides';
import { MobileWorkbook } from './MobileWorkbook';
import { fileReadFailure, type FileAccessFailure } from '@keeco/shared/domain/fileAccess';
import { invokeOffice } from '@keeco/plugins/documents/client/api/office';
import { isSourceDocumentFormat } from '@keeco/shared/domain/documentFormat';
import { type OfficeDocument } from '@keeco/shared/api/types/office';
import { createClientCorrelationToken } from '@keeco/shared/api/idempotency';
import {
  FileTextPreview,
  FileVisualPreview
} from '@keeco/components/advanced/resourceDocument/FileVisualPreview';
import { OfficeWordContent } from './OfficeWordContent';
import { OfficeWordImage } from './OfficeWordImage';
import { wordTextStyle } from './OfficeWordText';
import { wordParagraphStyle, wordRuleBorder } from './OfficeWordStyle';
import type { DocxBlock, XlsxCellFormat, XlsxSheet } from '@keeco/shared/api/types/office';
import './OfficeReadOnlyPreview.css';
import { z } from 'zod';
import { useOfficeSheetWindow } from './useOfficeSheetWindow';
import { OfficeSheetCellText } from './OfficeSheetCellText';
import {
  officeSheetTabs,
  sheetCellTextAlign,
  sheetColumnName,
  sheetCellBorder,
  sheetDiagonalBorderImage,
  sheetFillPatternImage,
  sheetFormulaTitle,
  sheetReferenceRange,
  sheetShrinkStyle
} from './officeSheetEditing';
import { sheetTableCellFormat } from './officeSheetTableStyle';
import { FileDownloadButton } from './FileDownloadButton';
import {
  OfficeViewActive,
  useOfficeViewState,
  useOfficeScrollRestore,
  officeScrollSchema,
  emptyOfficeScroll
} from './officeViewState';
const readerStateSchema = z.object({
  target: z.string(),
  offsets: z.array(z.number().int().nonnegative()).min(1).max(10000),
  scroll: officeScrollSchema
});

interface Props {
  name: string;
  documentId?: string;
  attachmentId?: string;
  onLoadFailure?: (message: string, access?: FileAccessFailure) => void;
  /** Enabled by the document delivery/workspace flow, never by file type alone. */
  allowDelivery?: boolean;
}

/** Uses the existing document owner and render API, without mounting editing,
 * draft recovery, proposals or mutation callbacks. Opening an attachment may
 * create its preview document, but never changes the original file content. */
export function OfficeReadOnlyPreview(props: Props) {
  return <Reader key={props.documentId ?? props.attachmentId} {...props} />;
}

export function SlidePager({
  index,
  count,
  onChange,
  busy
}: {
  index: number;
  count: number;
  onChange: (index: number) => void;
  busy?: boolean;
}) {
  return (
    <FilePager
      previousLabel={interfaceCopy('上一张幻灯片')}
      nextLabel={interfaceCopy('下一张幻灯片')}
      onPrevious={index > 0 ? () => onChange(index - 1) : undefined}
      onNext={index + 1 < count ? () => onChange(index + 1) : undefined}
      disabled={busy}
    >
      {index + 1} / {count}
    </FilePager>
  );
}

function Reader({ name, documentId, attachmentId, onLoadFailure, allowDelivery = false }: Props) {
  const [requestKey] = useState(createClientCorrelationToken);
  const [attempt, setAttempt] = useState(0);
  const [document, setDocument] = useState<OfficeDocument>();
  const [reading, setReading] = useOfficeViewState(
    documentId ?? attachmentId,
    'reader',
    { target: '', offsets: [0], scroll: emptyOfficeScroll },
    readerStateSchema
  );
  const { target, offsets } = reading;
  const setTarget = (value: string) =>
    setReading((previous) => ({ ...previous, target: value, scroll: emptyOfficeScroll }));
  const setOffsets = (update: number[] | ((value: number[]) => number[])) =>
    setReading((previous) => ({
      ...previous,
      offsets: typeof update === 'function' ? update(previous.offsets) : update,
      scroll: emptyOfficeScroll
    }));
  const container = useRef<HTMLElement>(null);
  const [visible, setVisible] = useState(() => !globalThis.document.hidden);
  const viewActive = useContext(OfficeViewActive);
  const foreground = viewActive && visible;
  useEffect(() => {
    const changed = () => setVisible(!globalThis.document.hidden);
    globalThis.document.addEventListener('visibilitychange', changed);
    return () => globalThis.document.removeEventListener('visibilitychange', changed);
  }, []);
  const [error, setError] = useState('');
  const baseline = useRef<{ version: number; digest: string } | undefined>(undefined);
  const mobile = useMobileForm();
  const offset = mobile ? 0 : offsets.at(-1)!;
  useEffect(() => {
    if (!foreground) {
      if (!viewActive) setDocument(undefined);
      return;
    }
    const controller = new AbortController();
    let active = true;
    setDocument(undefined);
    setError('');
    void (async () => {
      const opened = documentId
        ? { documentId }
        : await invokeOffice('open', { attachmentId }, requestKey, controller.signal);
      const view = await invokeOffice(
        'inspect',
        {
          documentId: opened.documentId,
          ...(offset ? { sourceOffset: offset } : {})
        },
        undefined,
        controller.signal
      );
      if (!active) return;
      if (isSourceDocumentFormat(view.format)) {
        const content = view.result?.inspect;
        if (typeof content?.text !== 'string' || (content.startCharacter ?? 0) !== offset)
          throw new Error(interfaceCopy('文档内容未完整载入，请刷新'));
        if (
          offset &&
          baseline.current &&
          (view.version !== baseline.current.version || view.digest !== baseline.current.digest)
        )
          throw new Error(interfaceCopy('文档已更新，请刷新后重新阅读'));
      }
      if (mobile && isSourceDocumentFormat(view.format) && view.result?.inspect?.partial) {
        let window = view.result.inspect;
        const chunks = [window.text!];
        let cursor = 0;
        while (window.partial) {
          const next = window.nextCharacter;
          if (
            typeof next !== 'number' ||
            next !== cursor + Array.from(chunks.at(-1)!).length ||
            next <= cursor
          )
            throw new Error(interfaceCopy('文档内容未完整载入，请刷新'));
          if (next > filePreviewByteLimit('text')) throw new Error(interfaceCopy('请在电脑端查看'));
          const part = await invokeOffice(
            'inspect',
            { documentId: opened.documentId, sourceOffset: next },
            undefined,
            controller.signal
          );
          if (!active) return;
          if (part.version !== view.version || part.digest !== view.digest)
            throw new Error(interfaceCopy('文档已更新，请刷新后重新阅读'));
          if (
            part.result?.inspect?.startCharacter !== next ||
            typeof part.result.inspect.text !== 'string'
          )
            throw new Error(interfaceCopy('文档内容未完整载入，请刷新'));
          window = part.result.inspect;
          chunks.push(window.text!);
          cursor = next;
        }
        setDocument({
          ...view,
          result: {
            ...view.result,
            inspect: { ...view.result.inspect, partial: false, text: chunks.join('') }
          }
        });
        baseline.current = { version: view.version, digest: view.digest };
        return;
      }
      baseline.current = { version: view.version, digest: view.digest };
      if (active) setDocument(view);
    })().catch((cause: unknown) => {
      if (!active) return;
      const { message, access } = fileReadFailure(cause);
      setError(message);
      onLoadFailure?.(message, access);
    });
    return () => {
      active = false;
      controller.abort();
    };
  }, [
    documentId,
    attachmentId,
    requestKey,
    attempt,
    offset,
    foreground,
    viewActive,
    mobile,
    onLoadFailure
  ]);
  const restored = useOfficeScrollRestore(
    container,
    reading.scroll,
    [document?.documentId, document?.version, target, offset].join(':'),
    Boolean(document)
  );
  const inspect = document?.result?.inspect;
  const source = isSourceDocumentFormat(document?.format);
  const [mode, setMode] = useState<FileViewMode>('preview');
  const markdown = document?.format === 'markdown';
  const sheets = officeSheetTabs(inspect?.sheets ?? []).visible;
  const slides = inspect?.slides;
  const targets = mobile
    ? []
    : (slides?.map((slide, index) => ({ value: slide.slideId, label: String(index + 1) })) ??
      sheets.map((sheet) => ({
        value: sheet.name,
        label: sheet.name,
        // sheetPr/tabColor paints the worksheet tab; the picker shows the same
        // dot the snapshot and editor tabs do instead of dropping the color.
        tabColor: sheet.tabColor
      })));
  const activeTarget = targets.some((item) => item.value === target) ? target : targets[0]?.value;
  const loadBlob = useCallback(
    async (signal?: AbortSignal, slideId = activeTarget) => {
      if (!document) throw new Error(interfaceCopy('文档尚未打开'));
      const rendered = await invokeOffice(
        'render',
        {
          documentId: document.documentId,
          targetVersion: document.version,
          ...(slideId ? { slideId } : {})
        },
        undefined,
        signal
      );
      if (
        rendered.documentId !== document.documentId ||
        rendered.version !== document.version ||
        rendered.digest !== document.digest ||
        (slideId &&
          rendered.result &&
          'slideId' in rendered.result &&
          rendered.result.slideId !== slideId)
      )
        throw new Error(interfaceCopy('文档已更新，请重新载入'));
      const result = rendered.result;
      if (result?.svg) return new Blob([result.svg], { type: 'image/svg+xml' });
      if (result?.pdfBytes)
        return new Blob([new Uint8Array(result.pdfBytes)], { type: 'application/pdf' });
      if (result?.pdfBase64)
        return new Blob([Uint8Array.from(atob(result.pdfBase64), (c) => c.charCodeAt(0))], {
          type: 'application/pdf'
        });
      if (result?.imageBytes)
        return new Blob([new Uint8Array(result.imageBytes)], { type: result.imageMediaType });
      throw new Error(interfaceCopy('此文件暂不支持预览'));
    },
    [document, activeTarget]
  );
  const readSlide = useCallback(
    (index: number, signal: AbortSignal) => loadBlob(signal, slides![index]!.slideId),
    [loadBlob, slides]
  );
  const [previewError, setPreviewError] = useState('');
  useEffect(() => setPreviewError(''), [document, activeTarget]);
  const failed = useCallback(
    (message: string, access?: FileAccessFailure) => {
      if (access) {
        setDocument(undefined);
        setError(message);
      } else setPreviewError(message);
      onLoadFailure?.(message, access);
    },
    [onLoadFailure]
  );
  const readWindow = useCallback(
    async (sheet: XlsxSheet, row: number, column: number, signal: AbortSignal) => {
      if (!document) throw new Error(interfaceCopy('文档尚未打开'));
      try {
        const view = await invokeOffice(
          'inspect',
          {
            documentId: document.documentId,
            target: {
              sheetId: sheet.sheetId,
              rowStart: row,
              columnStart: column,
              rowCount: Math.min(40, 1048577 - row),
              columnCount: Math.min(10, 16385 - column)
            }
          },
          undefined,
          signal
        );
        if (
          view.documentId !== document.documentId ||
          view.version !== document.version ||
          view.digest !== document.digest
        )
          throw new Error(interfaceCopy('文档已更新，请重新载入'));
        const next = officeSheetTabs(view.result?.inspect?.sheets ?? []).visible.find(
          (item) => item.sheetId === sheet.sheetId
        );
        if (!next) throw new Error(interfaceCopy('文档内容未完整载入，请刷新'));
        return next;
      } catch (cause) {
        const { message, access } = fileReadFailure(cause);
        if (!signal.aborted && access) failed(message, access);
        throw cause;
      }
    },
    [document, failed]
  );
  const refresh = () => {
    setOffsets([0]);
    setAttempt((value) => value + 1);
  };
  if (!viewActive) return null;
  const download =
    allowDelivery && document && !previewError ? (
      <FileDownloadButton
        share
        entry={{
          id: document.documentId,
          name,
          kind: 'document',
          mediaType: '',
          sizeBytes: 0,
          version: document.version,
          updatedAt: ''
        }}
      />
    ) : null;
  const slideIndex = slides?.findIndex((slide) => slide.slideId === activeTarget) ?? -1;
  return (
    <section
      ref={container}
      onScroll={(event) => {
        const scroll = { top: event.currentTarget.scrollTop, left: event.currentTarget.scrollLeft };
        if (restored()) setReading((previous) => ({ ...previous, scroll }));
      }}
      className="office-readonly-preview"
      data-mobile-document={mobile || undefined}
      aria-label={interfaceCopy('文档预览：{{v0}}', { v0: name })}
    >
      {!mobile && !slides && (
        <div className="office-readonly-actions">
          <span>{interfaceCopy('只读')}</span>
          {download}
          {markdown && <FileModeSwitch mode={mode} onChange={setMode} />}
          {targets.length > 1 && (
            <Select
              aria-label={interfaceCopy('选择页面或工作表')}
              value={activeTarget}
              options={targets}
              optionRender={({ data }) =>
                (data as { tabColor?: string }).tabColor ? (
                  <span>
                    <span
                      aria-hidden="true"
                      style={{
                        display: 'inline-block',
                        width: 8,
                        height: 8,
                        marginInlineEnd: 4,
                        borderRadius: '50%',
                        backgroundColor: (data as { tabColor?: string }).tabColor
                      }}
                    />
                    {data.label}
                  </span>
                ) : (
                  data.label
                )
              }
              onChange={setTarget}
            />
          )}
        </div>
      )}
      {error || previewError ? (
        <StatusNotice
          as="p"
          tone="error"
          role="alert"
          actions={
            <Button type="text" onClick={refresh}>
              {interfaceCopy('重新读取文件')}
            </Button>
          }
        >
          {error || previewError}
        </StatusNotice>
      ) : null}
      {foreground && !document && !error ? (
        <ContentState layout="fill" busy loadingSize={40} title={interfaceCopy('正在读取文件…')} />
      ) : null}
      {document && source && typeof inspect?.text === 'string' ? (
        <>
          <FileTextPreview
            name={name}
            kind={markdown ? 'markdown' : 'text'}
            mode={markdown && !mobile ? mode : 'preview'}
            text={inspect.text}
          />
          {!mobile && (offset > 0 || inspect.partial) && (
            <div className="office-readonly-actions">
              <Button
                type="text"
                disabled={offsets.length === 1}
                onClick={() => setOffsets((value) => value.slice(0, -1))}
              >
                {interfaceCopy('上一页')}
              </Button>
              <Button
                type="text"
                disabled={
                  !inspect.partial || !inspect.nextCharacter || inspect.nextCharacter <= offset
                }
                onClick={() => setOffsets((value) => [...value, inspect.nextCharacter!])}
              >
                {interfaceCopy('下一页')}
              </Button>
            </div>
          )}
        </>
      ) : document?.format === 'docx' ? (
        <WordReader
          document={document}
          blocks={inspect?.blocks ?? []}
          background={inspect?.documentBackground}
          notes={inspect?.notes}
        />
      ) : document?.format === 'xlsx' && foreground ? (
        mobile ? (
          <MobileWorkbook
            key={document.digest}
            sheets={sheets}
            partial={!!inspect?.partial}
            readWindow={readWindow}
          />
        ) : (
          <SheetWindowReader
            key={activeTarget}
            document={document}
            sheet={sheets.find((sheet) => sheet.name === activeTarget)}
          />
        )
      ) : mobile && document?.format === 'pptx' && slides && foreground ? (
        !previewError && (
          <MobileSlides
            key={document.digest}
            count={slides.length}
            width={inspect?.pageWidthEmu}
            height={inspect?.pageHeightEmu}
            readSlide={readSlide}
            onFailure={failed}
          />
        )
      ) : document && !source && foreground ? (
        <RenderedPreview
          loadBlob={loadBlob}
          onFailure={failed}
          actions={
            !mobile &&
            slides && (
              <>
                {slideIndex >= 0 && slides.length > 1 && (
                  <SlidePager
                    index={slideIndex}
                    count={slides.length}
                    onChange={(next) => setTarget(slides[next]!.slideId)}
                  />
                )}
                {download}
              </>
            )
          }
        />
      ) : null}
      {inspect?.partial && !source && !(mobile && document?.format === 'xlsx') ? (
        <StatusNotice as="p" tone="info" role="status">
          {mobile ? interfaceCopy('请在电脑端查看') : interfaceCopy('部分内容未载入')}
        </StatusNotice>
      ) : null}
    </section>
  );
}

export function WordReader({
  document,
  blocks,
  background,
  notes
}: {
  document?: OfficeDocument;
  blocks: DocxBlock[];
  background?: string;
  notes?: Array<{ id: number; kind: 'footnote' | 'endnote'; text: string }>;
}) {
  const [position, setPosition] = useOfficeViewState(
    document?.documentId,
    'reader-word',
    { page: 0, scroll: emptyOfficeScroll },
    z.object({ page: z.number().int().nonnegative(), scroll: officeScrollSchema })
  );
  const mobile = useMobileForm();
  const page = mobile ? 0 : position.page;
  const setPage = (page: number) => setPosition({ page, scroll: emptyOfficeScroll });
  const content = useRef<HTMLElement>(null);
  const restored = useOfficeScrollRestore(
    content,
    position.scroll,
    [document?.documentId, document?.version, page].join(':')
  );
  const children = new Set(
    blocks.flatMap(
      (block) => block.cells?.flatMap((cell) => cell.children.map((item) => item.blockId)) ?? []
    )
  );
  const byId = new Map(blocks.map((block) => [block.blockId, block]));
  // Number note references in document order per kind and index their text, so
  // the superscript marker and the page footnote list share one numbering.
  const noteText: Record<string, string> = {};
  for (const note of notes ?? []) noteText[`${note.kind}:${note.id}`] = note.text;
  const noteNumber: Record<string, number> = {};
  const noteCount: Record<'footnote' | 'endnote', number> = { footnote: 0, endnote: 0 };
  for (const block of blocks)
    for (const run of block.runs ?? [])
      if (run.note) {
        const key = `${run.note.kind}:${run.note.id}`;
        if (!(key in noteNumber)) noteNumber[key] = ++noteCount[run.note.kind]!;
      }
  const renderBlock = (
    block: DocxBlock,
    ancestors = new Set<string>(),
    followsBlock = false
  ): ReactNode => {
    if (ancestors.has(block.blockId)) return null;
    const next = new Set([...ancestors, block.blockId]);
    if (block.type === 'table' && block.cells) {
      const rows = [...new Set(block.cells.map((cell) => cell.row))].sort((a, b) => a - b);
      const rowStyleAt = (row: number) => block.rowStyles?.find((style) => style.row === row);
      // Leading tblHeader rows repeat on every page; HTML repeats a <thead>.
      let headerRowCount = 0;
      while (headerRowCount < rows.length && rowStyleAt(rows[headerRowCount]!)?.repeatHeader) {
        headerRowCount++;
      }
      const renderRow = (row: number) => (
        <tr
          key={row}
          style={{
            ...(rowStyleAt(row)?.heightPt && rowStyleAt(row)!.heightRule !== 'auto'
              ? { height: `${rowStyleAt(row)!.heightPt}pt` }
              : {}),
            // cantSplit keeps the whole row on one page across a print break.
            ...(rowStyleAt(row)?.cantSplit ? { breakInside: 'avoid' as const } : {})
          }}
        >
          {block
            .cells!.filter((cell) => cell.row === row && !cell.mergedInto)
            .sort((a, b) => a.column - b.column)
            .map((cell) => (
              <td
                key={cell.column}
                rowSpan={cell.rowSpan}
                colSpan={cell.columnSpan}
                style={{
                  background: cell.background ? `#${cell.background}` : undefined,
                  verticalAlign: cell.verticalAlign,
                  width: cell.widthPt ? `${cell.widthPt}pt` : undefined,
                  whiteSpace: cell.noWrap ? 'nowrap' : undefined,
                  // A cell's own tcMar (or the table's tblCellMar) is its
                  // inset; a boxed cell frames itself in the ink colour.
                  padding:
                    cell.cellMarginPt !== undefined
                      ? `${cell.cellMarginPt}pt`
                      : block.cellMarginsPt
                        ? `${block.cellMarginsPt.top ?? 0}pt ${block.cellMarginsPt.right ?? 0}pt ${block.cellMarginsPt.bottom ?? 0}pt ${block.cellMarginsPt.left ?? 0}pt`
                        : undefined,
                  // tcFitText shrinks the cell's text to fit its column; CSS
                  // has no shrink-to-fit, so scale the font down a step.
                  fontSize: cell.fitText ? '0.85em' : undefined,
                  // A cell's own box frames itself; a direct table border inks
                  // every cell edge (box) or clears the inside rules (outer), so
                  // the table frame stands alone — matching the paper.
                  border:
                    cell.border === 'box'
                      ? '1px solid currentColor'
                      : block.border === 'box'
                        ? '1px solid currentColor'
                        : block.border === 'outer'
                          ? 'none'
                          : undefined,
                  writingMode:
                    cell.textDirection === 'tbRl'
                      ? 'vertical-rl'
                      : cell.textDirection === 'btLr'
                        ? 'vertical-lr'
                        : undefined
                }}
              >
                {cell.children.map((item) => {
                  const child = byId.get(item.blockId);
                  return child ? renderBlock(child, next) : null;
                })}
              </td>
            ))}
        </tr>
      );
      return (
        <Fragment key={block.blockId}>
          {block.layoutWarnings?.length ? (
            <StatusNotice as="p" tone="error" role="status">
              {interfaceCopy('表格包含异常合并标记，部分单元格按独立格展示；原件会保留。')}
            </StatusNotice>
          ) : null}
          <table
            style={{
              background: block.background ? `#${block.background}` : undefined,
              // tblLayout=autofit lets the browser size columns to their content;
              // a fixed grid keeps the stored widths.
              tableLayout: block.autofit ? 'auto' : undefined,
              maxWidth: '100%',
              // A perimeter-only direct border frames the table; the cells clear
              // their inside rules above so only this outer frame shows.
              border: block.border === 'outer' ? '1px solid currentColor' : undefined,
              // tblW may be a fixed width, a percentage of the text column, or
              // full width; a percent/full table does not also state widthPt.
              width: block.widthPt
                ? `${block.widthPt}pt`
                : block.widthMode === 'full'
                  ? '100%'
                  : block.widthPercent
                    ? `${block.widthPercent}%`
                    : undefined,
              // A table narrower than the text column sits where tblPr/jc and
              // tblInd place it; a full-width table leaves these undefined.
              marginLeft:
                block.align === 'center' || block.align === 'right'
                  ? 'auto'
                  : block.indentPt !== undefined
                    ? `${block.indentPt}pt`
                    : undefined,
              marginRight:
                block.align === 'right'
                  ? `${block.indentPt ?? 0}pt`
                  : block.align === 'center'
                    ? 'auto'
                    : undefined
            }}
          >
            {(() => {
              // The table grid sizes each column; a full-width table distributes
              // the stored widths as percentages of their total.
              const grid = block.gridWidthsPt;
              const total = grid?.reduce((sum, width) => sum + width, 0);
              const columnCount = Math.max(...block.cells!.map((cell) => cell.column)) + 1;
              return grid && total && grid.length === columnCount ? (
                <colgroup>
                  {grid.map((width, index) => (
                    <col key={index} style={{ width: `${(width / total) * 100}%` }} />
                  ))}
                </colgroup>
              ) : null;
            })()}
            {headerRowCount > 0 ? (
              <thead>{rows.slice(0, headerRowCount).map((row) => renderRow(row))}</thead>
            ) : null}
            <tbody>{rows.slice(headerRowCount).map((row) => renderRow(row))}</tbody>
          </table>
        </Fragment>
      );
    }
    return (
      <p
        key={block.blockId}
        style={{
          ...wordTextStyle(block.format ?? {}),
          ...wordParagraphStyle(block.format ?? {}),
          // Contextual spacing drops the space before a same-style paragraph so
          // a run reads as one block, matching the grid and paper.
          ...(block.format?.contextualSpacing && followsBlock ? { marginTop: 0 } : {}),
          borderBottom: wordRuleBorder(block.format ?? {}),
          // A nested list item steps in by its level, matching the grid and paper.
          ...(block.list?.level ? { paddingInlineStart: `${block.list.level * 1.5}em` } : {})
        }}
      >
        {block.list?.label ? <span>{`${block.list.label} `}</span> : null}
        <OfficeWordContent
          block={block}
          renderImage={
            document
              ? (image) => (
                  <OfficeWordImage document={document} blockId={block.blockId} image={image} />
                )
              : undefined
          }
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
        {block.truncated ? (
          <StatusNotice as="span" tone="info" role="status">
            {mobile ? interfaceCopy('请在电脑端查看') : interfaceCopy('内容未完整载入')}
          </StatusNotice>
        ) : null}
      </p>
    );
  };
  const roots = blocks.filter((block) => !children.has(block.blockId) && block.type !== 'cell');
  const current = Math.min(page, Math.max(0, Math.ceil(roots.length / 40) - 1));
  const shown = mobile ? roots : roots.slice(current * 40, (current + 1) * 40);
  // A page lists each footnote/endnote it references once, after the body.
  const seen = new Set<string>();
  const notesOnPage = shown.flatMap((block) =>
    (block.runs ?? []).flatMap((run) => {
      if (!run.note) return [];
      const key = `${run.note.kind}:${run.note.id}`;
      if (seen.has(key)) return [];
      seen.add(key);
      return [{ key, number: noteNumber[key], text: noteText[key] ?? '' }];
    })
  );
  return (
    <>
      <article
        ref={content}
        className="office-readonly-content"
        // w:background fills every page; the engine already returns it as
        // #RRGGBB, so the reader paints it behind the body unchanged.
        style={background ? { background } : undefined}
        onScroll={(event) => {
          const scroll = {
            top: event.currentTarget.scrollTop,
            left: event.currentTarget.scrollLeft
          };
          if (restored()) setPosition((previous) => ({ ...previous, scroll }));
        }}
      >
        {shown.map((block, index) => renderBlock(block, undefined, index > 0))}
        {notesOnPage.length ? (
          <ol className="office-word-present-footnotes" aria-label={interfaceCopy('脚注')}>
            {notesOnPage.map((entry) => (
              <li key={entry.key}>
                <sup>{entry.number}</sup> {entry.text}
              </li>
            ))}
          </ol>
        ) : null}
      </article>
      {!mobile && roots.length > 40 ? (
        <div className="office-readonly-actions">
          <Button type="text" disabled={current === 0} onClick={() => setPage(current - 1)}>
            {interfaceCopy('上一段')}
          </Button>
          <span>
            {current + 1} / {Math.ceil(roots.length / 40)}
          </span>
          <Button
            type="text"
            disabled={(current + 1) * 40 >= roots.length}
            onClick={() => setPage(current + 1)}
          >
            {interfaceCopy('下一段')}
          </Button>
        </div>
      ) : null}
    </>
  );
}

function SheetWindowReader({ document, sheet }: { document: OfficeDocument; sheet?: XlsxSheet }) {
  const [position, setPosition] = useOfficeViewState(
    document.documentId,
    'reader-sheet:' + (sheet?.sheetId ?? ''),
    { row: 1, column: 1 },
    z.object({
      row: z.number().int().min(1).max(1048576),
      column: z.number().int().min(1).max(16384)
    })
  );
  const rows = Math.max(1, Math.min(40, (sheet?.rowCount ?? 1) - position.row + 1));
  const columns = Math.max(1, Math.min(10, (sheet?.columnCount ?? 10) - position.column + 1));
  const window = useOfficeSheetWindow(
    document,
    sheet,
    position.row,
    position.column,
    rows,
    columns
  );
  const shown = window.sheet
    ? {
        ...window.sheet,
        cells: window.sheet.cells.filter((cell) => {
          const match = /^([A-Z]+)([1-9]\d*)$/i.exec(cell.cell);
          if (!match) return false;
          const column = [...match[1]!.toUpperCase()].reduce(
            (n, letter) => n * 26 + letter.charCodeAt(0) - 64,
            0
          );
          return (
            Number(match[2]) >= position.row &&
            Number(match[2]) < position.row + rows &&
            column >= position.column &&
            column < position.column + columns
          );
        })
      }
    : undefined;
  return (
    <>
      {window.loading ? (
        <ContentState layout="fill" busy title={interfaceCopy('正在读取文件…')} />
      ) : null}
      {window.error ? (
        <StatusNotice as="p" tone="error" role="alert">
          {window.error}
          <Button type="text" onClick={window.retry}>
            {interfaceCopy('重试')}
          </Button>
        </StatusNotice>
      ) : null}
      <SheetReader sheet={shown} />
      {shown?.truncated ? (
        <StatusNotice as="p" tone="info" role="status">
          {interfaceCopy('此处只显示已载入的区域，可用下方翻页查看其他位置。')}
        </StatusNotice>
      ) : null}
      <div className="office-readonly-actions office-sheet-navigation">
        <Button
          type="text"
          disabled={position.row === 1}
          onClick={() => setPosition((p) => ({ ...p, row: Math.max(1, p.row - 40) }))}
        >
          {interfaceCopy('上一页')}
        </Button>
        <span>
          {position.row}–{position.row + rows - 1}
        </span>
        <Button
          type="text"
          disabled={position.row + rows > (sheet?.rowCount ?? 1)}
          onClick={() => setPosition((p) => ({ ...p, row: p.row + rows }))}
        >
          {interfaceCopy('下一页')}
        </Button>
        <Button
          type="text"
          disabled={position.column === 1}
          onClick={() => setPosition((p) => ({ ...p, column: Math.max(1, p.column - 10) }))}
        >
          {interfaceCopy('向左')}
        </Button>
        <Button
          type="text"
          disabled={position.column + columns > (sheet?.columnCount ?? 10)}
          onClick={() => setPosition((p) => ({ ...p, column: p.column + columns }))}
        >
          {interfaceCopy('向右')}
        </Button>
      </div>
    </>
  );
}

export function SheetReader({ sheet }: { sheet?: XlsxSheet }) {
  if (!sheet) return null;
  const cells = sheet.cells.flatMap((cell) => {
    const match = /^([A-Z]+)([1-9]\d*)$/i.exec(cell.cell);
    return match ? [{ ...cell, column: match[1]!.toUpperCase(), row: Number(match[2]) }] : [];
  });
  const columnNumber = (value: string) =>
    [...value].reduce((total, letter) => total * 26 + letter.charCodeAt(0) - 64, 0);
  // Hidden rows and columns never show, matching the grid and snapshot; the
  // engine also folds auto-filter-hidden rows into hiddenRows.
  const hiddenRows = new Set(sheet.hiddenRows ?? []);
  const hiddenColumns = new Set(sheet.hiddenColumns ?? []);
  const columns = [...new Set(cells.map((cell) => cell.column))]
    .filter((column) => !hiddenColumns.has(column))
    .sort((a, b) => columnNumber(a) - columnNumber(b));
  const rows = [...new Set(cells.map((cell) => cell.row))]
    .filter((row) => !hiddenRows.has(row))
    .sort((a, b) => a - b);
  const values = new Map(cells.map((cell) => [`${cell.column}${cell.row}`, cell]));
  // Merged areas collapse into one spanning cell; the covered cells are skipped
  // so the table keeps the same spans as the sheet.
  const merges = (sheet.mergedCells ?? [])
    .map((ref) => sheetReferenceRange(ref))
    .filter((area): area is NonNullable<typeof area> => Boolean(area));
  const mergeAt = (column: string, row: number) => {
    const index = columnNumber(column);
    return merges.find(
      (area) => index >= area.left && index <= area.right && row >= area.top && row <= area.bottom
    );
  };
  // A merge spans every column inside it except a hidden one: a hidden column
  // never renders, so the anchor's colSpan must skip it or the row misaligns.
  // Columns inside the merge that carry no cell still belong to the span.
  const mergeColumnSpan = (area: NonNullable<ReturnType<typeof mergeAt>>) => {
    let count = 0;
    for (let column = area.left; column <= area.right; column++)
      if (!hiddenColumns.has(sheetColumnName(column))) count++;
    return Math.max(1, count);
  };
  // A merge likewise spans every row inside it except a hidden one; rows inside
  // the merge that carry no cell still belong to the span.
  const mergeRowSpan = (area: NonNullable<ReturnType<typeof mergeAt>>) => {
    let count = 0;
    for (let row = area.top; row <= area.bottom; row++) if (!hiddenRows.has(row)) count++;
    return Math.max(1, count);
  };
  // A merge's value lives at its stored top-left; when that cell is hidden the
  // visible part would vanish, so anchor it on the first shown column/row.
  const mergeAnchor = (area: NonNullable<ReturnType<typeof mergeAt>>) => {
    let column = area.left;
    while (column <= area.right && hiddenColumns.has(sheetColumnName(column))) column++;
    let row = area.top;
    while (row <= area.bottom && hiddenRows.has(row)) row++;
    return { column, row };
  };
  const cellStyle = (format: XlsxCellFormat | undefined): CSSProperties => {
    if (!format) return {};
    const fillPattern = sheetFillPatternImage(format.fillPattern);
    return {
      fontWeight: format.bold ? 700 : undefined,
      fontStyle: format.italic ? 'italic' : undefined,
      textDecoration:
        [
          format.underline || format.doubleUnderline ? 'underline' : '',
          format.strike ? 'line-through' : ''
        ]
          .filter(Boolean)
          .join(' ') || undefined,
      textDecorationStyle: format.doubleUnderline ? 'double' : undefined,
      fontFamily: format.fontName,
      fontSize: format.fontSizePt ? `${format.fontSizePt}pt` : undefined,
      color: format.textColor,
      backgroundColor: format.fillColor,
      // A pattern fill and a diagonal rule paint through the cell background;
      // both stack with any solid fill beneath them.
      backgroundImage:
        [sheetDiagonalBorderImage(format.diagonalBorder), fillPattern?.image ?? '']
          .filter(Boolean)
          .join(', ') || undefined,
      backgroundSize: fillPattern?.size,
      whiteSpace: format.wrapText ? 'pre-wrap' : undefined,
      // shrinkToFit scales the text down and keeps it on one line.
      ...sheetShrinkStyle(format),
      textAlign: sheetCellTextAlign(format.align),
      // Each alignment@indent level steps the text in ~3 characters.
      paddingInlineStart: format.indent && format.indent > 0 ? `${format.indent * 3}ch` : undefined,
      // readingOrder 2 lays the cell text out right-to-left; 1 is LTR.
      direction: format.readingOrder === 2 ? 'rtl' : format.readingOrder === 1 ? 'ltr' : undefined,
      // The cell's own vertical alignment (top/middle/bottom). A run's
      // super/subscript raises the text itself, so it rides the text span.
      verticalAlign:
        format.vertical === 'center' ? 'middle' : format.vertical === 'top' ? 'top' : 'bottom',
      // An explicit cell border overrides the generic grid line.
      ...sheetCellBorder(format)
    };
  };
  // sheetView@showRowColHeaders=false drops the row/column headers from the
  // grid; sheetView@rightToLeft lays the sheet out right-to-left, and
  // sheetView@showGridLines=false hides the cell grid lines.
  const hideHeaders = sheet.showRowColHeaders === false;
  const hideGridLines = sheet.showGridLines === false;
  // A custom column width sizes its column; the default width stands in for the
  // rest, matching the grid. Column width units convert to pixels like the grid.
  const columnWidth = (column: string) =>
    Math.max(40, (sheet.columnWidths?.[column] ?? sheet.defaultColumnWidth ?? 8.54) * 7 + 5);
  return (
    <div className="office-readonly-content">
      <table
        aria-label={sheet.name}
        className={hideGridLines ? 'is-gridlines-hidden' : undefined}
        style={sheet.rightToLeft ? { direction: 'rtl' } : undefined}
      >
        <colgroup>
          {hideHeaders ? null : <col />}
          {columns.map((column) => (
            <col key={column} style={{ width: columnWidth(column) }} />
          ))}
        </colgroup>
        {hideHeaders ? null : (
          <thead>
            <tr>
              <th />
              {columns.map((column) => (
                <th key={column} scope="col">
                  {column}
                </th>
              ))}
            </tr>
          </thead>
        )}
        <tbody>
          {rows.map((row) => (
            <tr
              key={row}
              // A 0 height is sheetFormatPr@zeroHeight collapsing a
              // default-height row, so test for presence, not truthiness.
              style={
                sheet.rowHeights?.[row] !== undefined
                  ? { height: `${sheet.rowHeights[row]}pt` }
                  : undefined
              }
            >
              {hideHeaders ? null : <th scope="row">{row}</th>}
              {columns.map((column) => {
                const merge = mergeAt(column, row);
                const anchor = merge ? mergeAnchor(merge) : undefined;
                // A covered (non-anchor) cell of a merged area is dropped; the
                // anchor spans the whole area.
                if (merge && (columnNumber(column) !== anchor!.column || row !== anchor!.row))
                  return null;
                // The merge keeps the stored top-left's value and format even
                // when that cell is the one hidden.
                const source = merge
                  ? `${sheetColumnName(merge.left)}${merge.top}`
                  : `${column}${row}`;
                const cell = values.get(source);
                // Match the grid and print preview: a deferred formula shows its
                // placeholder, showFormulas prints the formula, and showZeros=false
                // blanks a numeric zero.
                const text =
                  cell?.calculation === 'deferred'
                    ? interfaceCopy('待重算')
                    : sheet.showFormulas && cell?.formula
                      ? `=${cell.formula}`
                      : sheet.showZeros === false &&
                          cell?.rawValue !== undefined &&
                          cell.rawValue.trim() !== '' &&
                          Number(cell.rawValue) === 0
                        ? ''
                        : (cell?.displayValue ?? cell?.value ?? '');
                // A table style paints banding, header and first/last column
                // emphasis as inherited display; the cell's own format overrides
                // it, matching the grid.
                const format: XlsxCellFormat = {
                  ...sheetTableCellFormat(sheet.tables, source),
                  ...cell?.format
                };
                const rotation = format.textRotation;
                // A superscript/subscript raises or lowers the run itself; on the
                // cell it would align the whole box, so it rides the text span.
                const runStyle: CSSProperties | undefined =
                  format.vertAlign === 'superscript'
                    ? { verticalAlign: 'super' }
                    : format.vertAlign === 'subscript'
                      ? { verticalAlign: 'sub' }
                      : undefined;
                // A linked cell reads as a link in its resting state, matching
                // the grid; the preview does not navigate from the cell.
                const linkStyle: CSSProperties | undefined = cell?.hyperlink
                  ? { color: 'var(--color-primary)', textDecoration: 'underline', ...runStyle }
                  : runStyle;
                return (
                  <td
                    key={column}
                    rowSpan={merge ? mergeRowSpan(merge) : undefined}
                    colSpan={merge ? mergeColumnSpan(merge) : undefined}
                    title={sheetFormulaTitle(cell)}
                    style={cellStyle(format)}
                  >
                    {rotation ? (
                      <OfficeSheetCellText
                        text={text}
                        rotation={rotation}
                        style={linkStyle ?? {}}
                      />
                    ) : linkStyle ? (
                      <span style={linkStyle} title={cell?.hyperlink}>
                        {text}
                      </span>
                    ) : (
                      text
                    )}
                    {cell?.truncated ? (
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
      {sheet.charts?.length ? (
        <div className="office-readonly-charts" aria-label={interfaceCopy('图表')}>
          {sheet.charts.map((chart) =>
            chart.svg ? (
              <figure key={chart.chartId} className="office-readonly-chart">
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
  );
}

/** Rendered media chooses its renderer by the verified blob's media type. */
function RenderedPreview({
  loadBlob,
  actions,
  onFailure
}: {
  actions?: ReactNode;
  loadBlob: (signal?: AbortSignal) => Promise<Blob>;
  onFailure: (message: string, access?: FileAccessFailure) => void;
}) {
  const [blob, setBlob] = useState<Blob>();
  useEffect(() => {
    let active = true;
    const controller = new AbortController();
    setBlob(undefined);
    void loadBlob(controller.signal)
      .then((value) => {
        if (active) setBlob(value);
      })
      .catch((cause: unknown) => {
        if (!active) return;
        const { message, access } = fileReadFailure(cause);
        onFailure(message, access);
      });
    return () => {
      active = false;
      controller.abort();
    };
  }, [loadBlob, onFailure]);
  const read = useCallback(async () => blob!, [blob]);
  return blob ? (
    <FileVisualPreview
      name={blob.type === 'application/pdf' ? 'preview.pdf' : 'preview'}
      controls={false}
      actions={actions}
      mediaType={blob.type}
      sizeBytes={blob.size}
      loadBlob={read}
      onFailure={onFailure}
    />
  ) : null;
}
