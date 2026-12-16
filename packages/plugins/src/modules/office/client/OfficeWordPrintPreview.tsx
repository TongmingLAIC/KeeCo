import { Button, DialogSurface } from '@keeco/components/basic';
import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { useEffect, type ReactNode } from 'react';
import type { DocxBlock, OfficeInspectResult } from '@keeco/shared/api/types/office';
import { officeWordPages, sectionFirstPages } from './OfficeWordTools';
import { OfficeWordPaper } from './OfficeWordPaper';
import type { WordImage } from './OfficeWordContent';
import './OfficeWordPrintPreview.css';

type PageLayout = NonNullable<OfficeInspectResult['pageLayout']>;
type PageStory = NonNullable<OfficeInspectResult['pageStories']>[number];

const NO_BLOCKS: DocxBlock[] = [];

/**
 * A print-ready reading of the paginated document. The same page split as the
 * editor drives one paper per page; the browser's print dialog paginates the
 * flow, and the surrounding chrome is hidden through the print media query. It
 * never edits the file.
 */
export function OfficeWordPrintPreview({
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
  noteNumber: Record<string, number>;
  noteText: Record<string, string>;
  renderImage?: (blockId: string, image: WordImage) => ReactNode;
  onClose: () => void;
}) {
  const interfaceLanguage = useInterfaceLanguage();
  void interfaceLanguage;
  const pages = officeWordPages(blocks ?? NO_BLOCKS);
  const sectionFirstPage = sectionFirstPages(pages);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        onClose();
      } else if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'p') {
        event.preventDefault();
        window.print();
      }
    };
    globalThis.document.addEventListener('keydown', onKeyDown);
    return () => globalThis.document.removeEventListener('keydown', onKeyDown);
  }, [onClose]);

  return (
    <DialogSurface
      className="office-word-print"
      aria-modal={true}
      aria-label={interfaceCopy('打印预览')}
    >
      <div className="office-word-print-pages">
        {pages.map((pageBlocks, index) => (
          <OfficeWordPaper
            key={index}
            blocks={blocks}
            pageBlocks={pageBlocks}
            pageNumber={index + 1}
            layout={layout}
            pageStories={pageStories}
            firstPageOfSection={sectionFirstPage[index]}
            background={background}
            noteNumber={noteNumber}
            noteText={noteText}
            renderImage={renderImage}
            className="office-word-print-page"
          />
        ))}
      </div>
      <nav className="office-word-print-nav" aria-label={interfaceCopy('打印操作')}>
        <span>{interfaceCopy('共 {{v0}} 页', { v0: pages.length })}</span>
        <Button type="text" onClick={() => window.print()}>
          {interfaceCopy('打印')}
        </Button>
        <Button type="text" onClick={onClose}>
          {interfaceCopy('关闭预览')}
        </Button>
      </nav>
    </DialogSurface>
  );
}
