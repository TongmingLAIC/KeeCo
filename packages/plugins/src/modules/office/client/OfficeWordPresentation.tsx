import { Button, DialogSurface } from '@keeco/components/basic';
import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { useEffect, useState, type ReactNode } from 'react';
import type { DocxBlock, OfficeInspectResult } from '@keeco/shared/api/types/office';
import { officeWordPages, sectionFirstPages } from './OfficeWordTools';
import { OfficeWordPaper } from './OfficeWordPaper';
import type { WordImage } from './OfficeWordContent';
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
  background,
  noteNumber,
  noteText,
  renderImage,
  onClose
}: {
  blocks?: DocxBlock[];
  layout?: PageLayout;
  pageStories?: PageStory[];
  background?: string;
  /** Note number by `kind:id`, matching the superscript reference order. */
  noteNumber: Record<string, number>;
  noteText: Record<string, string>;
  renderImage?: (blockId: string, image: WordImage) => ReactNode;
  onClose: () => void;
}) {
  useInterfaceLanguage();
  const pages = officeWordPages(blocks ?? NO_BLOCKS);
  const sectionFirstPage = sectionFirstPages(pages);
  const [index, setIndex] = useState(0);
  const last = Math.max(0, pages.length - 1);
  const shown = Math.min(index, last);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === ' ' && event.target instanceof HTMLButtonElement) return;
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
  const pageNumber = shown + 1;

  return (
    <DialogSurface
      className="office-word-present"
      aria-modal={true}
      aria-label={interfaceCopy('文档演示')}
      onClick={(event) => {
        if ((event.target as HTMLElement).closest('button')) return;
        const { left, width } = event.currentTarget.getBoundingClientRect();
        setIndex((value) =>
          event.clientX - left < width / 2 ? Math.max(0, value - 1) : Math.min(last, value + 1)
        );
      }}
    >
      <OfficeWordPaper
        blocks={blocks}
        pageBlocks={pageBlocks}
        pageNumber={pageNumber}
        layout={layout}
        pageStories={pageStories}
        firstPageOfSection={sectionFirstPage[shown]}
        background={background}
        noteNumber={noteNumber}
        noteText={noteText}
        renderImage={renderImage}
      />
      <nav className="office-word-present-nav" aria-label={interfaceCopy('演示翻页')}>
        <Button htmlType="button" disabled={shown <= 0} onClick={() => setIndex(shown - 1)}>
          {interfaceCopy('上一页')}
        </Button>
        <span>
          {pageNumber} / {pages.length}
        </span>
        <Button htmlType="button" disabled={shown >= last} onClick={() => setIndex(shown + 1)}>
          {interfaceCopy('下一页')}
        </Button>
        <Button htmlType="button" onClick={onClose}>
          {interfaceCopy('退出演示')}
        </Button>
      </nav>
    </DialogSurface>
  );
}
