import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { Button, ContentState, Select } from '@keeco/components/basic';
import { interfaceCopy } from '@keeco/shared/interfaceCopy';
import { WordReader, SheetReader } from './OfficeReadOnlyPreview';
import type { BytesFormat, BytesPage, PageRequest } from './officeBytesReader';
import './OfficeReadOnlyPreview.css';

const first: PageRequest = { page: 0, row: 1, column: 1 };
export function OfficeBytesPreview({
  bytes,
  format,
  onFailure
}: {
  bytes: Uint8Array;
  format: BytesFormat;
  onFailure: (message: string) => void;
}) {
  const [position, setPosition] = useState(first);
  const [page, setPage] = useState<BytesPage>();
  const [busy, setBusy] = useState(true);
  const [svgUrl, setSvgUrl] = useState('');
  const client = useRef<Worker | null>(null);
  const failure = useRef(onFailure);
  failure.current = onFailure;
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  function deadline(worker: Worker) {
    clearTimeout(timer.current);
    timer.current = setTimeout(() => {
      worker.terminate();
      failure.current(interfaceCopy('文件预览超时'));
    }, 30000);
  }
  useEffect(() => {
    let worker: Worker;
    try {
      worker = new Worker(new URL('./officeBytes.worker.ts', import.meta.url), { type: 'module' });
    } catch {
      failure.current(interfaceCopy('文件预览无法启动'));
      return;
    }
    client.current = worker;
    worker.onmessage = ({ data }: MessageEvent<{ result?: BytesPage; error?: string }>) => {
      clearTimeout(timer.current);
      if (data.result) {
        setPage(data.result);
        setBusy(false);
      } else failure.current(interfaceCopy(data.error || '文件预览失败'));
    };
    worker.onerror = () => {
      clearTimeout(timer.current);
      failure.current(interfaceCopy('文件预览无法启动'));
    };
    const copy = bytes.slice();
    setPosition(first);
    setPage(undefined);
    setBusy(true);
    worker.postMessage({ ...first, bytes: copy, format }, [copy.buffer]);
    deadline(worker);
    return () => {
      clearTimeout(timer.current);
      worker.terminate();
      client.current = null;
    };
  }, [bytes, format]);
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
    const worker = client.current;
    if (busy || !worker) return;
    setPosition(next);
    setBusy(true);
    deadline(worker);
    worker.postMessage(next);
  }
  const sheet = page?.sheet;
  return (
    <section
      className="office-readonly-preview"
      aria-label={interfaceCopy('文件预览')}
      aria-busy={busy}
    >
      {page && page.targets.length > 1 && (
        <Select
          aria-label={interfaceCopy('选择页面或工作表')}
          disabled={busy}
          value={position.page}
          options={page.targets.map((label, value) => ({ label, value }))}
          onChange={(value) => navigate({ ...first, page: value })}
        />
      )}
      {busy && (
        <ContentState
          layout="fill"
          busy
          loadingSize={page ? 32 : 40}
          title={interfaceCopy('正在读取文件…')}
        />
      )}
      {!busy && format === 'pptx' && page?.targets.length === 0 && (
        <p>{interfaceCopy('没有幻灯片')}</p>
      )}
      {!busy && page?.blocks && <WordReader blocks={page.blocks} />}
      {!busy && svgUrl && (
        <img
          className="office-bytes-slide"
          alt={interfaceCopy('幻灯片 {{v0}}', { v0: position.page + 1 })}
          src={svgUrl}
        />
      )}
      {sheet && (
        <>
          {!busy && <SheetReader sheet={sheet} />}
          <div className="office-readonly-actions">
            <Button
              disabled={busy || position.row === 1}
              onClick={() => navigate({ ...position, row: Math.max(1, position.row - 40) })}
            >
              {interfaceCopy('上一页')}
            </Button>
            <span>
              {position.row}–{Math.max(position.row, Math.min(position.row + 39, sheet.rowCount))}
            </span>
            <Button
              disabled={busy || position.row + 40 > sheet.rowCount}
              onClick={() => navigate({ ...position, row: position.row + 40 })}
            >
              {interfaceCopy('下一页')}
            </Button>
            <Button
              disabled={busy || position.column === 1}
              onClick={() => navigate({ ...position, column: Math.max(1, position.column - 10) })}
            >
              {interfaceCopy('向左')}
            </Button>
            <Button
              disabled={busy || position.column + 10 > (sheet.columnCount ?? 1)}
              onClick={() => navigate({ ...position, column: position.column + 10 })}
            >
              {interfaceCopy('向右')}
            </Button>
          </div>
        </>
      )}
    </section>
  );
}
