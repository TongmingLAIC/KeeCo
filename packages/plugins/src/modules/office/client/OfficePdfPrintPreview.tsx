import { Button, DialogSurface } from '@keeco/components/basic';
import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { Button, Modal } from '@keeco/components/basic';
import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { useEffect, useRef, useState } from 'react';
import type { PDFDocumentProxy } from 'pdfjs-dist';
import './OfficePdfPrintPreview.css';

/** Render at roughly 150 dpi so the printed page is crisp without huge canvases. */
const PRINT_SCALE = 2;

/**
 * A print-ready reading of every PDF page. Each page is rendered to a canvas at
 * a fixed print scale and laid out one per sheet; the browser's print dialog
 * paginates the flow and the surrounding chrome is hidden through the print
 * media query. It never edits the file.
 */
export function OfficePdfPrintPreview({
  pdf,
  count,
  onClose
}: {
  pdf: PDFDocumentProxy;
  count: number;
  onClose: () => void;
}) {
  useInterfaceLanguage();
  const root = useRef<HTMLDivElement>(null);
  const [rendered, setRendered] = useState(0);
  const [failed, setFailed] = useState<number[]>([]);
  const [loading, setLoading] = useState(true);
  const [retry, setRetry] = useState(0);

  useEffect(() => {
    let active = true;
    setLoading(true);
    setRendered(0);
    setFailed([]);
    const canvases = root.current?.querySelectorAll<HTMLCanvasElement>('canvas[data-print-page]');
    const draw = async () => {
      for (let page = 1; page <= count; page += 1) {
        if (!active) return;
        const canvas = canvases?.[page - 1];
        if (!canvas) continue;
        try {
          const pdfPage = await pdf.getPage(page);
          if (!active) return;
          const viewport = pdfPage.getViewport({ scale: PRINT_SCALE });
          const context = canvas.getContext('2d');
          if (!context) throw new Error('浏览器无法创建 PDF 画布。');
          canvas.width = Math.ceil(viewport.width);
          canvas.height = Math.ceil(viewport.height);
          await pdfPage.render({ canvas, canvasContext: context, viewport }).promise;
          if (active) setRendered((value) => value + 1);
        } catch {
          if (active) setFailed((value) => [...value, page]);
        }
      }
    };
    void draw().finally(() => {
      if (active) setLoading(false);
    });
    return () => {
      active = false;
    };
  }, [pdf, count, retry]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'p') {
        event.preventDefault();
        window.print();
      }
    };
    globalThis.document.addEventListener('keydown', onKeyDown);
    return () => globalThis.document.removeEventListener('keydown', onKeyDown);
  }, []);

  return (
    <DialogSurface
      ref={root}
      className="office-pdf-print"
      aria-modal={true}
      aria-label={interfaceCopy('打印预览')}
    >
      <div ref={root} className="office-pdf-print" tabIndex={-1}>
        <div className="office-pdf-print-pages">
          {Array.from({ length: count }, (_, index) => {
            const page = index + 1;
            return (
              <figure key={page} className="office-pdf-print-page">
                <canvas
                  data-print-page={page}
                  aria-label={interfaceCopy('第 {{v0}} 页', { v0: page })}
                />
                {failed.includes(page) ? (
                  <StatusNotice as="div" tone="warning" role="alert">
                    {interfaceCopy('第 {{v0}} 页暂时无法加载。', { v0: page })}
                  </StatusNotice>
                ) : null}
                <figcaption>{page}</figcaption>
              </figure>
            );
          })}
        </div>
        <nav className="office-pdf-print-nav" aria-label={interfaceCopy('打印操作')}>
          <span role="status">
            {loading
              ? interfaceCopy('正在渲染 {{v0}}/{{v1}} 页…', { v0: rendered, v1: count })
              : interfaceCopy('共 {{v0}} 页', { v0: count })}
          </span>
          <Button onClick={() => window.print()} disabled={loading}>
            {interfaceCopy('打印')}
          </Button>
          <Button onClick={() => setRetry((value) => value + 1)} disabled={loading}>
            {interfaceCopy('重新渲染')}
          </Button>
          <Button onClick={onClose}>{interfaceCopy('关闭预览')}</Button>
        </nav>
      </div>
      <nav className="office-pdf-print-nav" aria-label={interfaceCopy('打印操作')}>
        <span role="status">
          {loading
            ? interfaceCopy('正在渲染 {{v0}}/{{v1}} 页…', { v0: rendered, v1: count })
            : interfaceCopy('共 {{v0}} 页', { v0: count })}
        </span>
        <Button type="text" onClick={() => window.print()} disabled={loading}>
          {interfaceCopy('打印')}
        </Button>
        <Button type="text" onClick={() => setRetry((value) => value + 1)} disabled={loading}>
          {interfaceCopy('重新渲染')}
        </Button>
        <Button type="text" onClick={onClose}>
          {interfaceCopy('关闭预览')}
        </Button>
      </nav>
    </DialogSurface>
  );
}
