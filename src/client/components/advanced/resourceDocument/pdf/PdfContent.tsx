import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { ContentState } from '@keeco/components/basic/ContentState';
import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import type { PDFDocumentProxy } from 'pdfjs-dist';
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { useMobileForm } from '@keeco/shared/hooks/useMobileForm';
import { Button } from '@keeco/components/basic';
import { ChevronLeft, ChevronRight } from 'lucide-react';
import { loadPdf, usePdfPage } from './pdfRendering';
import './PdfContent.css';

/** Read-only bytes from an existing file owner; no iframe, import, or separate document state. */
export function PdfContent({
  url,
  bytes,
  name,
  onFailure
}: {
  url?: string;
  bytes?: Uint8Array;
  name: string;
  onFailure: (message: string) => void;
}) {
  const interfaceLanguage = useInterfaceLanguage();
  void interfaceLanguage;
  const [pdf, setPdf] = useState<PDFDocumentProxy>();
  const [page, setPage] = useState(1);
  const [error, setError] = useState('');
  const failure = useRef(onFailure);
  failure.current = onFailure;
  const mobile = useMobileForm();
  useEffect(() => {
    const controller = new AbortController();
    let destroy: (() => Promise<void>) | undefined;
    setPdf(undefined);
    setPage(1);
    setError('');
    if (!url && !bytes) return;
    void (async () => {
      let data: Uint8Array;
      if (bytes) {
        // PDF.js transfers the buffer to its worker. Keep the owner's bytes usable
        // across StrictMode remounts and reading the same fixed revision again.
        data = bytes.slice();
      } else {
        const response = await fetch(url!, { signal: controller.signal });
        if (!response.ok) throw new Error('PDF 文件读取失败。');
        data = new Uint8Array(await response.arrayBuffer());
      }
      if (controller.signal.aborted) return;
      const task = await loadPdf(data);
      destroy = () => task.destroy();
      if (controller.signal.aborted) {
        await task.destroy();
        return;
      }
      const loaded = await task.promise;
      if (!controller.signal.aborted) setPdf(loaded);
    })().catch((cause) => {
      if (controller.signal.aborted) return;
      const message = cause instanceof Error ? cause.message : 'PDF 无法载入。';
      setError(message);
      failure.current(message);
    });
    return () => {
      controller.abort();
      void destroy?.().catch(() => {});
    };
  }, [url, bytes]);

  return (
    <div className="pdf-content" data-continuous={mobile || undefined} aria-label={`PDF：${name}`}>
      {error ? (
        <StatusNotice as="p" tone="error" role="alert">
          {error}
        </StatusNotice>
      ) : mobile && pdf ? (
        <ContinuousPdf pdf={pdf} failure={failure} />
      ) : (
        <PdfPage pdf={pdf} page={page} failure={failure} />
      )}
      {!mobile && pdf && pdf.numPages > 1 ? (
        <div className="pdf-content-controls" role="toolbar" aria-label={interfaceCopy('PDF 翻页')}>
          {page > 1 ? (
            <Button
              type="text"
              aria-label={interfaceCopy('PDF 上一页')}
              onClick={() => setPage(page - 1)}
            >
              <ChevronLeft size={15} />
            </Button>
          ) : null}
          <span aria-live="polite">
            {page} / {pdf.numPages}
          </span>
          {page < pdf.numPages ? (
            <Button
              type="text"
              aria-label={interfaceCopy('PDF 下一页')}
              onClick={() => setPage(page + 1)}
            >
              <ChevronRight size={15} />
            </Button>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

type ReaderProps = {
  pdf: PDFDocumentProxy;
  failure: { current: (message: string) => void };
};

type PageVisibility = WeakMap<Element, (visible: boolean) => void>;

function ContinuousPdf({ pdf, failure }: ReaderProps) {
  const list = useRef<HTMLDivElement>(null);
  const [slots] = useState<PageVisibility>(() => new WeakMap());
  useEffect(() => {
    const root = list.current!;
    const observer = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) slots.get(entry.target)?.(entry.isIntersecting);
      },
      { root, rootMargin: '100% 0px' }
    );
    for (const node of root.children) observer.observe(node);
    return () => observer.disconnect();
  }, [pdf, slots]);
  return (
    <div className="pdf-content-scroll" ref={list}>
      {Array.from({ length: pdf.numPages }, (_, index) => (
        <PageSlot key={index} page={index + 1} pdf={pdf} failure={failure} slots={slots} />
      ))}
    </div>
  );
}

// Keep the measured page shape when its canvas and text layer leave the reading window.
function PageSlot({ slots, ...props }: ReaderProps & { page: number; slots: PageVisibility }) {
  const [visible, setVisible] = useState(props.page === 1);
  const [aspectRatio, setAspectRatio] = useState(210 / 297);
  return (
    <div
      className="pdf-content-slot"
      data-page={props.page}
      style={{ aspectRatio }}
      ref={(node) => {
        if (node) slots.set(node, setVisible);
      }}
    >
      {visible && <PdfPage {...props} onAspectRatio={setAspectRatio} />}
    </div>
  );
}

function PdfPage({
  pdf,
  page,
  failure,
  onAspectRatio
}: {
  pdf: PDFDocumentProxy | undefined;
  page: number;
  failure: ReaderProps['failure'];
  onAspectRatio?: (value: number) => void;
}) {
  const { viewport, pageReady, rendering, renderError, textError, frame, canvas, textLayer } =
    usePdfPage(pdf, page, 1, !!onAspectRatio);

  useLayoutEffect(() => {
    if (viewport) onAspectRatio?.(viewport.width / viewport.height);
  }, [viewport, onAspectRatio]);
  useEffect(() => {
    if (renderError) failure.current(renderError);
  }, [renderError, failure]);

  return (
    <>
      {renderError ? (
        <StatusNotice as="p" tone="error" role="alert">
          {renderError}
        </StatusNotice>
      ) : null}
      {textError ? (
        <StatusNotice as="p" tone="error" role="status">
          {textError}
        </StatusNotice>
      ) : null}
      <div className="pdf-content-frame" ref={frame}>
        {!pageReady && !renderError ? (
          <ContentState
            busy
            layout="fill"
            loadingSize={40}
            title={interfaceCopy('正在载入 PDF 页面…')}
          />
        ) : null}
        <div
          className="pdf-content-page"
          style={{
            width: viewport?.width || 1,
            height: viewport?.height || 1,
            visibility: pageReady ? 'visible' : 'hidden'
          }}
        >
          <canvas
            ref={canvas}
            role="img"
            aria-label={interfaceCopy('PDF 第 {{v0}} 页', { v0: page })}
            aria-busy={rendering}
          />
          <div
            ref={textLayer}
            className="office-pdf-text-layer"
            role="region"
            aria-label={interfaceCopy('PDF 第 {{v0}} 页文字，可选择复制', { v0: page })}
            aria-busy={rendering}
          />
        </div>
      </div>
    </>
  );
}
