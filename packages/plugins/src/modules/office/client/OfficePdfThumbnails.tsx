import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { Button, ListItemButton } from '@keeco/components/basic';
import type { PDFDocumentProxy } from 'pdfjs-dist';
import { useEffect, useRef, useState } from 'react';
import { PanelLeft } from 'lucide-react';
import { OfficeToolbarPopover } from './OfficeToolbarPopover';

/** Page thumbnails for the PDF reader. Each preview renders only when it
 *  scrolls into view, so a long document does not paint every page at once.
 *  Clicking a preview navigates; the file is never edited. */
export function OfficePdfThumbnails({
  pdf,
  count,
  page,
  onPageChange
}: {
  pdf?: PDFDocumentProxy;
  count: number;
  page: number;
  onPageChange: (page: number) => void;
}) {
  const interfaceLanguage = useInterfaceLanguage();
  void interfaceLanguage;
  const [open, setOpen] = useState(false);
  // When the strip opens on a long document, bring the current page into view so
  // the reader does not start at page one. The popover content mounts in a
  // portal after `open` flips, so reveal from the nav's mount callback.
  const revealCurrent = (list: HTMLElement | null) => {
    list?.querySelector<HTMLElement>('[aria-current="page"]')?.scrollIntoView?.({
      block: 'nearest',
      inline: 'nearest'
    });
  };
  return (
    <OfficeToolbarPopover
      open={open}
      onOpenChange={setOpen}
      placement="topLeft"
      trigger={(expanded) => (
        <Button
          type="text"
          size="small"
          aria-label={interfaceCopy('缩略图')}
          aria-haspopup="true"
          aria-expanded={expanded}
          title={interfaceCopy('页面缩略图')}
        >
          <PanelLeft size={14} />
        </Button>
      )}
    >
      <nav
        className="office-pdf-thumbnails"
        aria-label={interfaceCopy('PDF 页面缩略图')}
        ref={revealCurrent}
      >
        <ol>
          {Array.from({ length: count }, (_, index) => {
            const number = index + 1;
            return (
              <li key={number}>
                <ListItemButton
                  variant="cell"
                  className="office-pdf-thumbnail"
                  aria-current={number === page ? 'page' : undefined}
                  aria-label={interfaceCopy('第 {{v0}} 页', { v0: number })}
                  onClick={() => {
                    onPageChange(number);
                    setOpen(false);
                  }}
                >
                  <span className="office-pdf-thumbnail-content">
                    <PdfThumbnail pdf={pdf} pageNumber={number} active={open} />
                    <span className="office-pdf-thumbnail-number">{number}</span>
                  </span>
                </ListItemButton>
              </li>
            );
          })}
        </ol>
      </nav>
    </OfficeToolbarPopover>
  );
}

/** Render one page into a small canvas once it is on screen. The canvas keeps
 *  the page aspect ratio so portrait and landscape pages both fit. */
function PdfThumbnail({
  pdf,
  pageNumber,
  active
}: {
  pdf?: PDFDocumentProxy;
  pageNumber: number;
  active: boolean;
}) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const [visible, setVisible] = useState(false);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    const element = canvas.current;
    if (!element || typeof IntersectionObserver === 'undefined') {
      setVisible(true);
      return;
    }
    const observer = new IntersectionObserver((entries) => {
      if (entries.some((entry) => entry.isIntersecting)) setVisible(true);
    });
    observer.observe(element);
    return () => observer.disconnect();
  }, []);
  useEffect(() => {
    if (!active || !visible || !pdf || !canvas.current) return;
    let cancelled = false;
    let stop: (() => void) | undefined;
    setFailed(false);
    const target = canvas.current;
    void (async () => {
      const proxy = await pdf.getPage(pageNumber);
      if (cancelled) return;
      const base = proxy.getViewport({ scale: 1 });
      const scale = Math.min(0.3, 96 / base.width);
      const viewport = proxy.getViewport({ scale });
      const context = target.getContext('2d');
      if (!context) return;
      target.width = Math.max(1, Math.ceil(viewport.width));
      target.height = Math.max(1, Math.ceil(viewport.height));
      const task = proxy.render({ canvas: target, canvasContext: context, viewport });
      stop = () => task.cancel();
      await task.promise.catch(() => {
        if (!cancelled) setFailed(true);
      });
    })().catch(() => {
      if (!cancelled) setFailed(true);
    });
    return () => {
      cancelled = true;
      stop?.();
    };
  }, [active, visible, pdf, pageNumber]);
  return (
    <span className="office-pdf-thumbnail-frame">
      <canvas
        ref={canvas}
        role="img"
        aria-label={interfaceCopy('第 {{v0}} 页缩略图', { v0: pageNumber })}
      />
      {failed ? (
        <span className="office-pdf-thumbnail-fallback">{interfaceCopy('预览不可用')}</span>
      ) : null}
    </span>
  );
}
