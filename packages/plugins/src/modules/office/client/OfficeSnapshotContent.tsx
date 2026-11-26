import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { useCallback, useEffect, useState, type CSSProperties, type ReactNode } from 'react';
import { Button as TextButton } from '@keeco/components/basic';
import { TextInput } from '@keeco/components/basic/TextFields';
import { wordFontFamily, wordTextStyle } from './OfficeWordText';
import { wordParagraphStyle } from './OfficeWordStyle';
import { OfficeWordTable } from './OfficeWordTable';
import { OfficeWordContent, type WordImage } from './OfficeWordContent';
import { OfficeWordImage } from '@keeco/plugins/documents/client/OfficeWordImage';
import type { DocxBlock, OfficeDocument, XlsxSheet } from '@keeco/shared/api/types/office';
import { officeWordPages } from '@keeco/plugins/documents/client/OfficeWordTools';
import { sheetCellPosition } from '@keeco/plugins/documents/client/officeSheetWindow';
import { sheetColumnName } from '@keeco/plugins/documents/client/officeSheetEditing';
import './OfficeSnapshotPreview.css';

import type { ReadOfficeSnapshot as ReadSnapshot } from '@keeco/shared/api/office-snapshot';
function WordParagraph({
  block,
  renderImage
}: {
  block: DocxBlock;
  renderImage?: (image: WordImage) => ReactNode;
}) {
  const interfaceLanguage = useInterfaceLanguage();
  void interfaceLanguage;
  const format = block.format ?? {};
  return (
    <p
      style={{
        ...wordTextStyle(format),
        ...wordParagraphStyle(format)
      }}
    >
      {block.list?.label ? (
        <span className="office-snapshot-list-label">{block.list.label}</span>
      ) : null}
      <OfficeWordContent block={block} renderImage={renderImage} />
      {block.truncated ? (
        <small>{interfaceCopy('（此段显示不完整，请下载查看原件）')}</small>
      ) : null}
    </p>
  );
}

function WordSnapshot({ view, read }: { view: OfficeDocument; read: ReadSnapshot }) {
  const interfaceLanguage = useInterfaceLanguage();
  void interfaceLanguage;
  const inspect = view.result?.inspect ?? {};
  const blocks = inspect.blocks ?? [];
  const tables = new Set<string>();
  const layout = inspect.pageLayout;
  const readImage = useCallback(
    (target: { blockId: string; imageId: string }, signal?: AbortSignal) =>
      read('render', { target }, signal),
    [read]
  );
  const paragraph = (block: DocxBlock) => (
    <WordParagraph
      key={block.blockId}
      block={block}
      renderImage={(image) => (
        <OfficeWordImage document={view} blockId={block.blockId} image={image} read={readImage} />
      )}
    />
  );
  return (
    <div className="office-snapshot-word">
      {officeWordPages(blocks).map((page, index) => (
        <article
          key={index}
          aria-label={interfaceCopy('快照第 {{v0}} 页', { v0: index + 1 })}
          style={{
            maxWidth: layout ? `${layout.widthPt}pt` : undefined,
            fontFamily: wordFontFamily({})
          }}
        >
          {page.map((block) => {
            if (block.type === 'paragraph') return paragraph(block);
            const id = block.type === 'table' ? block.blockId : block.table;
            if (!id || tables.has(id)) return null;
            const table = blocks.find((item) => item.type === 'table' && item.blockId === id);
            if (table?.parentTable) return null;
            tables.add(id);
            return (
              <OfficeWordTable
                key={id}
                table={table ?? { blockId: id, type: 'table' }}
                blocks={blocks}
                renderParagraph={paragraph}
              />
            );
          })}
        </article>
      ))}
      {inspect.partial ? (
        <p>{interfaceCopy('这里只显示部分内容，可下载这份快照查看完整原件。')}</p>
      ) : null}
    </div>
  );
}

function SlideSnapshot({ view, read }: { view: OfficeDocument; read: ReadSnapshot }) {
  const interfaceLanguage = useInterfaceLanguage();
  void interfaceLanguage;
  const slides = view.result?.inspect?.slides ?? [];
  const [index, setIndex] = useState(0);
  const slide = slides[index];
  const [rendered, setRendered] = useState<{ id: string; svg?: string; error?: string }>();
  const [retry, setRetry] = useState(0);
  useEffect(() => {
    if (!slide) return;
    const controller = new AbortController();
    void read('render', { slideId: slide.slideId }, controller.signal)
      .then((result) => {
        if (!result.result?.svg) throw new Error('missing_svg');
        if (!controller.signal.aborted) setRendered({ id: slide.slideId, svg: result.result.svg });
      })
      .catch(() => {
        if (!controller.signal.aborted)
          setRendered({ id: slide.slideId, error: '此页暂无法预览，请重试或下载原件。' });
      });
    return () => controller.abort();
  }, [slide?.slideId, read, retry]);
  const current = rendered?.id === slide?.slideId ? rendered : undefined;
  return (
    <div className="office-snapshot-slides">
      <nav aria-label={interfaceCopy('快照幻灯片')}>
        <TextButton type="text" disabled={index === 0} onClick={() => setIndex(index - 1)}>
          {interfaceCopy('上一页')}
        </TextButton>
        <span>
          {index + 1} / {slides.length}
        </span>
        <TextButton
          type="text"
          disabled={index >= slides.length - 1}
          onClick={() => setIndex(index + 1)}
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
      ) : current?.svg ? (
        <img
          alt={`快照第 ${index + 1} 页`}
          src={`data:image/svg+xml;charset=utf-8,${encodeURIComponent(current.svg)}`}
        />
      ) : (
        <StatusNotice as="p" tone="loading" role="status">
          {interfaceCopy('正在读取这一页…')}
        </StatusNotice>
      )}
    </div>
  );
}

function SheetSnapshot({ view, read }: { view: OfficeDocument; read: ReadSnapshot }) {
  const interfaceLanguage = useInterfaceLanguage();
  void interfaceLanguage;
  const sheets = view.result?.inspect?.sheets ?? [];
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
      {current?.error ? (
        <StatusNotice as="div" tone="error" role="alert">
          <p>{current.error}</p>
          <TextButton type="text" onClick={() => setRetry((value) => value + 1)}>
            {interfaceCopy('重试此区域')}
          </TextButton>
        </StatusNotice>
      ) : !current?.sheet ? (
        <StatusNotice as="p" tone="loading" role="status">
          {interfaceCopy('正在读取此区域…')}
        </StatusNotice>
      ) : (
        <div className="office-snapshot-grid">
          <table>
            <thead>
              <tr>
                <th />
                {Array.from({ length: columns }, (_, column) => (
                  <th key={column}>{sheetColumnName(position.columnStart + column)}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {Array.from({ length: rows }, (_, row) => (
                <tr key={row}>
                  <th>{position.rowStart + row}</th>
                  {Array.from({ length: columns }, (_, column) => {
                    const cell =
                      sheetColumnName(position.columnStart + column) + (position.rowStart + row);
                    const value = cells.get(cell);
                    const format = value?.format;
                    return (
                      <td
                        key={column}
                        title={value?.formula ? `=${value.formula}` : undefined}
                        style={{
                          fontWeight: format?.bold ? 700 : undefined,
                          fontStyle: format?.italic ? 'italic' : undefined,
                          color: format?.textColor,
                          backgroundColor: format?.fillColor,
                          textAlign: format?.align as CSSProperties['textAlign']
                        }}
                      >
                        {value?.calculation === 'deferred'
                          ? interfaceCopy('待重算')
                          : (value?.displayValue ?? value?.value ?? '')}
                      </td>
                    );
                  })}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}

/** Shared read-only renderers; callers supply an authorized, version-checked reader. */
export function OfficeSnapshotContent({
  view,
  read
}: {
  view: OfficeDocument;
  read: ReadSnapshot;
}) {
  const interfaceLanguage = useInterfaceLanguage();
  void interfaceLanguage;
  if (view.format === 'docx') return <WordSnapshot view={view} read={read} />;
  if (view.format === 'pptx') return <SlideSnapshot view={view} read={read} />;
  if (view.format === 'xlsx') return <SheetSnapshot view={view} read={read} />;
  return <p>{interfaceCopy('这份快照请下载查看。')}</p>;
}
