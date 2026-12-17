import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { ContentState } from '@keeco/components/basic/ContentState';
import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import type { PDFDocumentProxy } from 'pdfjs-dist';
import { useEffect, useRef, useState } from 'react';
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
  const { viewport, pageReady, rendering, renderError, textError, frame, canvas, textLayer } =
    usePdfPage(pdf, page);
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
  useEffect(() => {
    if (renderError) failure.current(renderError);
  }, [renderError]);
  return (
    <div className="pdf-content" aria-label={`PDF：${name}`}>
      {error || renderError ? (
        <StatusNotice as="p" tone="error" role="alert">
          {error || renderError}
        </StatusNotice>
      ) : null}
      {textError ? (
        <StatusNotice as="p" tone="error" role="status">
          {textError}
        </StatusNotice>
      ) : null}
      <div className="pdf-content-frame" ref={frame}>
        {!pageReady && !error && !renderError ? (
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
      {pdf && pdf.numPages > 1 ? (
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
