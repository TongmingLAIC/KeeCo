import type { PDFDocumentProxy, PDFPageProxy } from 'pdfjs-dist';
import workerUrl from 'pdfjs-dist/build/pdf.worker.min.mjs?url';
import { useEffect, useRef, useState } from 'react';
import './PdfTextLayer.css';
import { indexPdfText, type PdfTextIndex } from './pdfTextSelection';

export async function loadPdf(bytes: Uint8Array) {
  const engine = await import('pdfjs-dist');
  engine.GlobalWorkerOptions.workerSrc = workerUrl;
  return engine.getDocument({
    data: bytes,
    enableXfa: false,
    useSystemFonts: true,
    cMapUrl: '/office-pdf-assets/cmaps/',
    cMapPacked: true,
    standardFontDataUrl: '/office-pdf-assets/standard_fonts/',
    wasmUrl: '/office-pdf-assets/wasm/',
    stopAtErrors: true,
    maxImageSize: 32_000_000
  });
}

/** Shared canvas renderer. File owners supply bytes; this module never creates or saves files.
 * `zoom` multiplies the page-fit scale; the frame is expected to scroll past the viewport. */
export function usePdfPage(
  pdf: PDFDocumentProxy | undefined,
  currentPage: number,
  zoom = 1,
  fitWidth = false
) {
  const [renderedPage, setRenderedPage] = useState<{
    pdf: PDFDocumentProxy;
    page: number;
    viewport: ReturnType<PDFPageProxy['getViewport']>;
  }>();
  const [rendering, setRendering] = useState(true);
  const [renderError, setRenderError] = useState('');
  const [textError, setTextError] = useState('');
  const [indexedPage, setIndexedPage] = useState<{
    pdf: PDFDocumentProxy;
    page: number;
    index: PdfTextIndex | undefined;
  }>();
  const [bounds, setBounds] = useState({ width: 0, height: 0 });
  const frame = useRef<HTMLDivElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
  const textLayer = useRef<HTMLDivElement>(null);
  useEffect(() => {
    setRenderedPage(undefined);
    setRenderError('');
    setRendering(true);
  }, [pdf]);
  useEffect(() => {
    const element = frame.current;
    if (!element) return;
    const observer = new ResizeObserver((entries) => {
      const rect = entries[0]?.contentRect;
      if (rect) {
        // Continuous pages determine their own height from the rendered width.
        const height = fitWidth ? Infinity : rect.height;
        setBounds((current) =>
          current.width === rect.width && current.height === height
            ? current
            : { width: rect.width, height }
        );
      }
    });
    observer.observe(element);
    return () => observer.disconnect();
  }, [fitWidth]);

  useEffect(() => {
    if (!pdf || !canvas.current || !bounds.width || !bounds.height) return;
    let active = true;
    let cancel: (() => void) | undefined;
    let cancelText: (() => void) | undefined;
    const textContainer = textLayer.current;
    textContainer?.replaceChildren();
    setIndexedPage(undefined);
    setRendering(true);
    setRenderError('');
    setTextError('');
    void (async () => {
      const pdfPage = await pdf.getPage(currentPage);
      if (!active || !canvas.current) return;
      const original = pdfPage.getViewport({ scale: 1 });
      const fit = Math.min(bounds.width / original.width, bounds.height / original.height);
      const next = pdfPage.getViewport({ scale: fitWidth ? fit : Math.max(0.05, fit * zoom) });
      const ratio = Math.min(
        window.devicePixelRatio || 1,
        2,
        Math.sqrt(16_000_000 / (next.width * next.height)),
        8192 / next.width,
        8192 / next.height
      );
      const target = canvas.current;
      const context = target.getContext('2d');
      if (!context) throw new Error('浏览器无法创建 PDF 画布。');
      target.width = Math.ceil(next.width * ratio);
      target.height = Math.ceil(next.height * ratio);
      const task = pdfPage.render({
        canvas: target,
        canvasContext: context,
        viewport: next,
        transform: ratio === 1 ? undefined : [ratio, 0, 0, ratio, 0, 0]
      });
      cancel = () => {
        task.cancel();
        if (fitWidth) {
          // Release offscreen backing stores without waiting for WebKit's next GC.
          target.width = target.height = 0;
          pdfPage.cleanup();
        }
      };
      await task.promise;
      if (active) {
        setRenderedPage({ pdf, page: currentPage, viewport: next });
        setRendering(false);
      }
      if (!active || !textContainer) return;
      try {
        const { TextLayer } = await import('pdfjs-dist');
        if (!active) return;
        textContainer.style.setProperty('--total-scale-factor', String(next.scale));
        const layer = new TextLayer({
          textContentSource: pdfPage.streamTextContent(),
          container: textContainer,
          viewport: next
        });
        cancelText = () => layer.cancel();
        await layer.render();
        if (active)
          setIndexedPage({
            pdf,
            page: currentPage,
            index: indexPdfText(textContainer, layer.textDivs, layer.textContentItemsStr)
          });
      } catch {
        if (active) setTextError('此页文字层无法载入，仍可阅读原件。');
      }
    })().catch((reason) => {
      if (active) {
        setRenderError(reason instanceof Error ? reason.message : '页面渲染失败。');
        setRendering(false);
      }
    });
    return () => {
      active = false;
      cancelText?.();
      cancel?.();
      textContainer?.replaceChildren();
    };
  }, [pdf, currentPage, bounds, zoom, fitWidth]);

  const displayedPage = renderedPage?.pdf === pdf ? renderedPage : undefined;
  return {
    viewport: displayedPage?.viewport,
    pageReady: displayedPage?.page === currentPage && !rendering && !renderError,
    rendering,
    renderError,
    textError,
    frame,
    canvas,
    textLayer,
    textIndex:
      indexedPage?.pdf === pdf && indexedPage?.page === currentPage ? indexedPage.index : undefined
  };
}
