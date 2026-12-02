import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import type { DocxBlock, OfficeInspectResult } from '@keeco/shared/api/types/office';
import { officeWordPages } from './OfficeWordTools';
import { wordFontFamily, wordTextStyle } from './OfficeWordText';
import { wordParagraphStyle } from './OfficeWordStyle';
import { OfficeWordContent, type WordImage } from './OfficeWordContent';
import { OfficeWordTable } from './OfficeWordTable';
import './OfficeWordPresentation.css';

type PageLayout = NonNullable<OfficeInspectResult['pageLayout']>;
type PageStory = NonNullable<OfficeInspectResult['pageStories']>[number];

const NO_BLOCKS: DocxBlock[] = [];

/**
 * A read-only, full-screen reading of the paginated document. It reuses the same
 * block split as the editor but never mounts an editable text box, so it works
 * while the document is locked. Navigation is keyboard- and pointer-driven.
 */
export function OfficeWordPresentation({
  blocks,
  layout,
  pageStories,
  noteNumber,
  noteText,
  renderImage,
  onClose
}: {
  blocks?: DocxBlock[];
  layout?: PageLayout;
  pageStories?: PageStory[];
  /** Note number by `kind:id`, matching the superscript reference order. */
  noteNumber: Record<string, number>;
  noteText: Record<string, string>;
  renderImage?: (blockId: string, image: WordImage) => ReactNode;
  onClose: () => void;
}) {
  useInterfaceLanguage();
  const pages = officeWordPages(blocks ?? NO_BLOCKS);
  const [index, setIndex] = useState(0);
  const root = useRef<HTMLDivElement>(null);
  const last = Math.max(0, pages.length - 1);
  const shown = Math.min(index, last);

  useEffect(() => {
    const before = globalThis.document.activeElement as HTMLElement | null;
    root.current?.focus();
    return () => before?.focus();
  }, []);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        onClose();
      } else if (['ArrowRight', 'ArrowDown', 'PageDown', ' '].includes(event.key)) {
        event.preventDefault();
        setIndex((value) => Math.min(last, value + 1));
      } else if (['ArrowLeft', 'ArrowUp', 'PageUp'].includes(event.key)) {
        event.preventDefault();
        setIndex((value) => Math.max(0, value - 1));
      } else if (event.key === 'Home') {
        event.preventDefault();
        setIndex(0);
      } else if (event.key === 'End') {
        event.preventDefault();
        setIndex(last);
      }
    };
    globalThis.document.addEventListener('keydown', onKeyDown);
    return () => globalThis.document.removeEventListener('keydown', onKeyDown);
  }, [last, onClose]);

  const pageBlocks = pages[shown] ?? [];
  const tables = new Set<string>();
  const pageNumber = shown + 1;

  const paragraph = (block: DocxBlock) => {
    const format = block.format ?? {};
    return (
      <p
        key={block.blockId}
        style={{
          ...wordTextStyle(format),
          ...wordParagraphStyle(format),
          fontSize: format.fontSizePt ? `${format.fontSizePt}pt` : undefined,
          borderBottom: format.border === 'horizontal' ? '1px solid currentColor' : undefined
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

  const pageNoteEntries = () => {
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
  const notesOnPage = pageNoteEntries();
  const story = (kind: 'header' | 'footer') => {
    const section = pageStories?.[pageBlocks[0]?.sectionIndex ?? 0]?.[kind];
    if (!section?.length) return null;
    return (
      <div className={`office-word-present-story is-${kind}`}>
        {section.map((entry, entryIndex) => (
          <p key={entryIndex} style={{ textAlign: entry.align }}>
            {entry.runs.map((run, runIndex) =>
              'field' in run ? (
                <span key={runIndex}>{pageNumber}</span>
              ) : (
                <span key={runIndex}>{run.text}</span>
              )
            )}
          </p>
        ))}
      </div>
    );
  };

  return (
    <div
      ref={root}
      className="office-word-present"
      role="dialog"
      aria-modal="true"
      aria-label={interfaceCopy('文档演示')}
      tabIndex={-1}
      onClick={(event) => {
        if ((event.target as HTMLElement).closest('button')) return;
        const { left, width } = event.currentTarget.getBoundingClientRect();
        setIndex((value) =>
          event.clientX - left < width / 2 ? Math.max(0, value - 1) : Math.min(last, value + 1)
        );
      }}
    >
      <article
        className="office-word-present-paper"
        style={{
          width: layout ? `${layout.widthPt}pt` : '595.3pt',
          minHeight: layout ? `${layout.heightPt}pt` : '841.9pt',
          paddingTop: `${layout?.marginTopPt ?? 72}pt`,
          paddingBottom: `${layout?.marginBottomPt ?? 72}pt`,
          paddingLeft: `${layout?.marginLeftPt ?? 90}pt`,
          paddingRight: `${layout?.marginRightPt ?? 90}pt`,
          fontFamily: wordFontFamily({})
        }}
      >
        {story('header')}
        {pageBlocks.map((block) => {
          if (block.type === 'paragraph') return paragraph(block);
          const tableId = block.type === 'table' ? block.blockId : block.table;
          if (!tableId || tables.has(tableId)) return null;
          const table = (blocks ?? NO_BLOCKS).find(
            (item) => item.blockId === tableId && item.type === 'table'
          );
          if (table?.parentTable) return null;
          tables.add(tableId);
          return (
            <OfficeWordTable
              key={tableId}
              table={table ?? { blockId: tableId, type: 'table' }}
              blocks={blocks ?? NO_BLOCKS}
              renderParagraph={paragraph}
            />
          );
        })}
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
      <nav className="office-word-present-nav" aria-label={interfaceCopy('演示翻页')}>
        <button type="button" disabled={shown <= 0} onClick={() => setIndex(shown - 1)}>
          {interfaceCopy('上一页')}
        </button>
        <span>
          {pageNumber} / {pages.length}
        </span>
        <button type="button" disabled={shown >= last} onClick={() => setIndex(shown + 1)}>
          {interfaceCopy('下一页')}
        </button>
        <button type="button" onClick={onClose}>
          {interfaceCopy('退出演示')}
        </button>
      </nav>
    </div>
  );
}
