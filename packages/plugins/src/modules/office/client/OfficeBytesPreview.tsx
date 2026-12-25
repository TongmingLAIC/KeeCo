import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { Button, ContentState, Select } from '@keeco/components/basic';
import type { XlsxSheet } from '@keeco/shared/api/types/office';
import { useMobileForm } from '@keeco/shared/hooks/useMobileForm';
import { interfaceCopy } from '@keeco/shared/interfaceCopy';
import { MobileSlides } from './MobileSlides';
import { MobileWorkbook } from './MobileWorkbook';
import { FileControls } from '@keeco/components/advanced/FileControls';
import { WordReader, SheetReader, SlidePager } from './OfficeReadOnlyPreview';
import type { BytesFormat, BytesPage, PageRequest } from './officeBytesReader';
import './OfficeReadOnlyPreview.css';

const first: PageRequest = { page: 0, row: 1, column: 1 };
type Reply = { result?: BytesPage; error?: string };

function pageReader(send: (request: PageRequest) => void) {
  let pending: ((reply: Reply) => void) | undefined;
  let queue = Promise.resolve();
  let closed = false;

  // A synchronous worker render cannot be interrupted. Drain its reply before sending another page.
  function read(request: PageRequest, signal: AbortSignal) {
    return new Promise<BytesPage>((resolve, reject) => {
      signal.throwIfAborted();
      const abort = () => reject(signal.reason);
      signal.addEventListener('abort', abort, { once: true });
      queue = queue.then(() => {
        if (signal.aborted) return;
        return new Promise<void>((next) => {
          pending = ({ result, error }) => {
            pending = undefined;
            signal.removeEventListener('abort', abort);
            if (closed) reject(new DOMException('Aborted', 'AbortError'));
            else if (result) resolve(result);
            else reject(new Error(interfaceCopy(error || '文件预览失败')));
            next();
          };
          if (closed) pending({});
          else send(request);
        });
      });
    });
  }

  return {
    send,
    consume(reply: Reply) {
      if (!pending) return false;
      pending(reply);
      return true;
    },
    close() {
      closed = true;
      pending?.({});
    },
    async readSlide(index: number, signal: AbortSignal) {
      const { svg } = await read({ ...first, page: index }, signal);
      if (!svg) throw new Error(interfaceCopy('文件预览失败'));
      return new Blob([svg], { type: 'image/svg+xml' });
    },
    async readWindow(sheet: XlsxSheet, row: number, column: number, signal: AbortSignal) {
      const result = await read({ page: 0, sheetId: sheet.sheetId, row, column }, signal);
      if (!result.sheet) throw new Error(interfaceCopy('未找到工作表'));
      return result.sheet;
    }
  };
}

export function OfficeBytesPreview({
  bytes,
  format,
  actions,
  onFailure
}: {
  bytes: Uint8Array;
  format: BytesFormat;
  actions?: ReactNode;
  onFailure: (message: string) => void;
}) {
  const mobile = useMobileForm();
  const [position, setPosition] = useState(first);
  const [page, setPage] = useState<BytesPage>();
  const [busy, setBusy] = useState(true);
  const [svgUrl, setSvgUrl] = useState('');
  const [client, setClient] = useState<ReturnType<typeof pageReader>>();
  const failure = useRef(onFailure);
  failure.current = onFailure;
  useEffect(() => {
    let worker: Worker;
    try {
      worker = new Worker(new URL('./officeBytes.worker.ts', import.meta.url), { type: 'module' });
    } catch {
      failure.current(interfaceCopy('文件预览无法启动'));
      return;
    }
    let timer: ReturnType<typeof setTimeout>;
    let closed = false;
    const reader = pageReader(send);
    function close(message?: string) {
      if (closed) return;
      closed = true;
      clearTimeout(timer);
      worker.terminate();
      reader.close();
      if (message) failure.current(interfaceCopy(message));
    }
    function send(request: PageRequest, copy?: Uint8Array<ArrayBuffer>) {
      if (closed) return;
      timer = setTimeout(() => close('文件预览超时'), 30000);
      try {
        if (copy) worker.postMessage({ ...request, bytes: copy, format }, [copy.buffer]);
        else worker.postMessage(request);
      } catch {
        close('文件预览失败');
      }
    }
    worker.onmessage = ({ data }: MessageEvent<Reply>) => {
      if (closed) return;
      clearTimeout(timer);
      if (reader.consume(data)) return;
      if (!data.result) return close(data.error || '文件预览失败');
      setPage(data.result);
      setBusy(false);
    };
    worker.onerror = worker.onmessageerror = () => close('文件预览无法启动');
    setClient(reader);
    setPosition(first);
    setPage(undefined);
    setBusy(true);
    send(mobile ? { ...first, overview: true } : first, bytes.slice());
    return () => close();
  }, [bytes, format, mobile]);
  useLayoutEffect(() => {
    if (!page?.svg) {
      setSvgUrl('');
      return;
    }
    const url = URL.createObjectURL(new Blob([page.svg], { type: 'image/svg+xml' }));
    setSvgUrl(url);
    return () => URL.revokeObjectURL(url);
  }, [page?.svg]);
  function navigate(next: PageRequest) {
    if (busy || !client) return;
    setPosition(next);
    setBusy(true);
    client.send(next);
  }
  const sheet = page?.sheet;
  return (
    <section
      className="office-readonly-preview"
      data-mobile-document={mobile || undefined}
      aria-label={interfaceCopy('文件预览')}
      aria-busy={busy}
    >
      {busy && (
        <ContentState
          layout="fill"
          busy
          loadingSize={page ? 32 : 40}
          title={interfaceCopy('正在读取文件…')}
        />
      )}
      {mobile && client && page && format === 'pptx' && (
        <MobileSlides
          count={page.targets.length}
          width={page.width}
          height={page.height}
          readSlide={client.readSlide}
          onFailure={onFailure}
        />
      )}
      {mobile && client && format === 'xlsx' && page?.sheets && (
        <MobileWorkbook sheets={page.sheets} readWindow={client.readWindow} partial />
      )}
      {!mobile && !busy && format === 'pptx' && page?.targets.length === 0 && (
        <p>{interfaceCopy('没有幻灯片')}</p>
      )}
      {!busy && page?.blocks && <WordReader blocks={page.blocks} />}
      {!mobile && !busy && svgUrl && (
        <img
          className="office-bytes-slide"
          alt={interfaceCopy('幻灯片 {{v0}}', { v0: position.page + 1 })}
          src={svgUrl}
        />
      )}
      {!mobile && page && !sheet && ((format === 'pptx' && page.targets.length > 1) || actions) && (
        <FileControls
          aria-label={interfaceCopy('文件操作')}
          align={format === 'pptx' ? 'center' : 'end'}
        >
          {format === 'pptx' && page.targets.length > 1 && (
            <SlidePager
              index={position.page}
              count={page.targets.length}
              onChange={(next) => navigate({ ...first, page: next })}
              busy={busy}
            />
          )}
          {actions}
        </FileControls>
      )}
      {!mobile && sheet && (
        <>
          {!busy && <SheetReader sheet={sheet} />}
          <div className="office-readonly-actions">
            {page && page.targets.length > 1 && (
              <Select
                aria-label={interfaceCopy('选择页面或工作表')}
                disabled={busy}
                value={position.page}
                options={page.targets.map((label, value) => ({ label, value }))}
                onChange={(value) => navigate({ ...first, page: value })}
              />
            )}
            {actions}
            {(position.row > 1 || sheet.rowCount > 40) && (
              <>
                <Button
                  type="text"
                  disabled={busy || position.row === 1}
                  onClick={() => navigate({ ...position, row: Math.max(1, position.row - 40) })}
                >
                  {interfaceCopy('上一页')}
                </Button>
                <span>
                  {position.row}–
                  {Math.max(position.row, Math.min(position.row + 39, sheet.rowCount))}
                </span>
                <Button
                  type="text"
                  disabled={busy || position.row + 40 > sheet.rowCount}
                  onClick={() => navigate({ ...position, row: position.row + 40 })}
                >
                  {interfaceCopy('下一页')}
                </Button>
              </>
            )}
            {(position.column > 1 || (sheet.columnCount ?? 1) > 10) && (
              <>
                <Button
                  type="text"
                  disabled={busy || position.column === 1}
                  onClick={() =>
                    navigate({ ...position, column: Math.max(1, position.column - 10) })
                  }
                >
                  {interfaceCopy('向左')}
                </Button>
                <Button
                  type="text"
                  disabled={busy || position.column + 10 > (sheet.columnCount ?? 1)}
                  onClick={() => navigate({ ...position, column: position.column + 10 })}
                >
                  {interfaceCopy('向右')}
                </Button>
              </>
            )}
          </div>
        </>
      )}
    </section>
  );
}
