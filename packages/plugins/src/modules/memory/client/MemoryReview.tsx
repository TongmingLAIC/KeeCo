import { ContentState } from '@keeco/components/basic/ContentState';
import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import './MemoryReview.css';
import { useCallback, useEffect, useRef, useState } from 'react';
import { History, ListFilter } from 'lucide-react';
import { Button, Modal, Select } from '@keeco/components/basic';
import type {
  MemoryScopeRef,
  MemoryDocumentView,
  MemoryDocumentHistory,
  MemoryDocumentHistoryIndexItem
} from '@keeco/contracts';
import { useMemoryTransport } from './transport';
import { interfaceCopy } from '@keeco/shared/interfaceCopy';
import { interfaceLocale } from '@keeco/shared/interfaceLocale';
import { projectMessage } from './errors';

/** Shared by the memory directory and project workspace; writes stay with MemoryDocument. */
export function MemoryReview({
  scope,
  document,
  label,
  active,
  review
}: {
  scope: MemoryScopeRef;
  label?: string;
  document: MemoryDocumentView;
  active: boolean;
  review(base: MemoryDocumentView, text: string): void;
}) {
  const { scopedMemoryApi } = useMemoryTransport();
  const [mode, setMode] = useState<'history' | 'organize'>();
  const [history, setHistory] = useState<MemoryDocumentHistoryIndexItem[]>([]);
  const [nextBeforeRevision, setNextBeforeRevision] = useState<number | null>(null);
  const [revision, setRevision] = useState<number>();
  const [selected, setSelected] = useState<MemoryDocumentHistory>();
  const [versionLoading, setVersionLoading] = useState(false);
  const [versionError, setVersionError] = useState('');
  const [proposal, setProposal] = useState<Awaited<ReturnType<typeof scopedMemoryApi.organize>>>();
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const generation = useRef(0);
  const versionRequest = useRef(0);
  const request = useRef<AbortController | undefined>(undefined);
  const versionController = useRef<AbortController | undefined>(undefined);
  const busyRef = useRef(false);
  const close = useCallback(() => {
    generation.current++;
    request.current?.abort();
    versionController.current?.abort();
    setMode(undefined);
    setHistory([]);
    setSelected(undefined);
    setProposal(undefined);
    setRevision(undefined);
    setNextBeforeRevision(null);
    setBusy(false);
    busyRef.current = false;
    setVersionLoading(false);
    setError('');
    setVersionError('');
  }, []);
  useEffect(() => {
    close();
    return () => {
      generation.current++;
      request.current?.abort();
      versionController.current?.abort();
    };
  }, [scope.kind, scope.id, document.revision, active, close]);

  async function selectVersion(row: MemoryDocumentHistoryIndexItem, current = generation.current) {
    versionController.current?.abort();
    const controller = new AbortController();
    versionController.current = controller;
    const token = ++versionRequest.current;
    setRevision(row.revision);
    setSelected(undefined);
    setVersionError('');
    setVersionLoading(!row.erased);
    if (row.erased) return;
    try {
      const version = await scopedMemoryApi.historyVersion(scope, row.revision, controller.signal);
      if (
        generation.current !== current ||
        versionRequest.current !== token ||
        controller.signal.aborted
      )
        return;
      if (version.revision !== row.revision)
        throw new Error(interfaceCopy('版本内容已变化，请重新读取版本历史。'));
      setSelected(version);
    } catch (cause) {
      if (
        generation.current === current &&
        versionRequest.current === token &&
        !controller.signal.aborted
      )
        setVersionError(projectMessage(cause));
    } finally {
      if (
        generation.current === current &&
        versionRequest.current === token &&
        !controller.signal.aborted
      )
        setVersionLoading(false);
    }
  }
  async function load(next: 'history' | 'organize') {
    if (busyRef.current || (next === 'organize' && !active)) return;
    close();
    const current = generation.current;
    const controller = new AbortController();
    request.current = controller;
    setMode(next);
    setBusy(true);
    busyRef.current = true;
    try {
      if (next === 'history') {
        const page = await scopedMemoryApi.historyIndex(scope, { limit: 25 }, controller.signal);
        if (generation.current !== current || controller.signal.aborted) return;
        setHistory(page.items);
        setNextBeforeRevision(page.nextBeforeRevision);
        if (page.items[0]) void selectVersion(page.items[0], current);
      } else {
        const nextProposal = await scopedMemoryApi.organize(scope, controller.signal);
        if (generation.current === current && !controller.signal.aborted) setProposal(nextProposal);
      }
    } catch (cause) {
      if (generation.current === current && !controller.signal.aborted)
        setError(projectMessage(cause));
    } finally {
      if (generation.current === current && !controller.signal.aborted) {
        setBusy(false);
        busyRef.current = false;
      }
    }
  }
  async function loadOlder() {
    if (busyRef.current || nextBeforeRevision === null) return;
    const current = generation.current;
    const controller = new AbortController();
    request.current = controller;
    setBusy(true);
    busyRef.current = true;
    setError('');
    try {
      const page = await scopedMemoryApi.historyIndex(
        scope,
        { limit: 25, beforeRevision: nextBeforeRevision },
        controller.signal
      );
      if (generation.current !== current || controller.signal.aborted) return;
      setHistory((rows) => [
        ...new Map([...rows, ...page.items].map((row) => [row.revision, row])).values()
      ]);
      setNextBeforeRevision(page.nextBeforeRevision);
    } catch (cause) {
      if (generation.current === current && !controller.signal.aborted)
        setError(projectMessage(cause));
    } finally {
      if (generation.current === current && !controller.signal.aborted) {
        setBusy(false);
        busyRef.current = false;
      }
    }
  }
  const selectedIndex = history.find((row) => row.revision === revision);
  return (
    <>
      <Button
        type="link"
        icon={<History size={16} />}
        disabled={busy}
        onClick={() => void load('history')}
      >
        {interfaceCopy('版本历史')}
      </Button>
      {active && Boolean(document.memory.text.trim()) && (
        <Button
          type="link"
          icon={<ListFilter size={16} />}
          disabled={busy}
          onClick={() => void load('organize')}
        >
          {interfaceCopy('整理记忆')}
        </Button>
      )}
      <Modal
        open={Boolean(mode)}
        title={interfaceCopy(mode === 'history' ? '版本历史' : '整理记忆')}
        overlaySize="wide"
        onCancel={close}
        footer={null}
      >
        <div className="memory-review-body">
          {label && <p className="memory-muted">{label}</p>}
          {busy && (mode !== 'history' || !history.length) ? (
            <ContentState busy title={interfaceCopy('正在读取记忆')} />
          ) : error && (mode !== 'history' || !history.length) ? (
            <StatusNotice as="p" tone="error" role="alert">
              {error}
              <Button type="text" onClick={() => void load(mode!)}>
                {interfaceCopy('重试')}
              </Button>
            </StatusNotice>
          ) : mode === 'history' ? (
            <>
              {history.length ? (
                <>
                  <Select
                    aria-label={interfaceCopy('版本')}
                    value={revision}
                    onChange={(value) => {
                      const row = history.find((item) => item.revision === value);
                      if (row) void selectVersion(row);
                    }}
                    options={history.map((r) => ({
                      value: r.revision,
                      label: `${new Date(r.updatedAt).toLocaleString(interfaceLocale())} · ${interfaceCopy('版本')} ${r.revision}${r.erased ? ` · ${interfaceCopy('已遗忘')}` : ''}${r.enabled ? '' : ` · ${interfaceCopy('已停用')}`}`
                    }))}
                  />
                  {nextBeforeRevision !== null ? (
                    <Button type="text" disabled={busy} onClick={() => void loadOlder()}>
                      {interfaceCopy(busy ? '正在读取…' : '更早版本')}
                    </Button>
                  ) : null}
                  {error ? (
                    <StatusNotice as="p" tone="error" role="alert">
                      {error}
                      <Button type="text" onClick={() => void loadOlder()}>
                        {interfaceCopy('重试')}
                      </Button>
                    </StatusNotice>
                  ) : null}
                  {versionLoading ? (
                    <ContentState busy title={interfaceCopy('正在读取版本内容')} />
                  ) : versionError ? (
                    <StatusNotice as="p" tone="error" role="alert">
                      {versionError}
                      <Button
                        type="text"
                        onClick={() => selectedIndex && void selectVersion(selectedIndex)}
                      >
                        {interfaceCopy('重试')}
                      </Button>
                    </StatusNotice>
                  ) : selectedIndex?.erased || selected?.erased ? (
                    <p>{interfaceCopy('此版本内容已遗忘')}</p>
                  ) : (
                    <pre className="memory-review-text">{selected?.memory.text}</pre>
                  )}
                  {active && (
                    <p className="memory-muted">
                      {interfaceCopy('恢复后会打开编辑器，保存后才会更新记忆。')}
                    </p>
                  )}
                  {active && (
                    <Button
                      type="primary"
                      disabled={
                        !active ||
                        versionLoading ||
                        !selected ||
                        selected.erased ||
                        selected.revision === document.revision
                      }
                      onClick={() => {
                        if (
                          !active ||
                          versionLoading ||
                          !selected ||
                          selected.erased ||
                          selected.revision !== revision
                        )
                          return;
                        review(document, selected.memory.text);
                        close();
                      }}
                    >
                      {interfaceCopy('恢复到编辑器')}
                    </Button>
                  )}
                </>
              ) : (
                <StatusNotice as="p" tone="neutral">
                  {interfaceCopy('暂无版本记录')}
                </StatusNotice>
              )}
            </>
          ) : proposal ? (
            <>
              {!proposal.changed ? (
                <StatusNotice as="p" tone="info" role="status">
                  {interfaceCopy('没有需要整理的重复段落')}
                </StatusNotice>
              ) : (
                <>
                  <div className="memory-review-comparison">
                    <section>
                      <h2>{interfaceCopy('整理前')}</h2>
                      <pre className="memory-review-text">{proposal.base.memory.text}</pre>
                    </section>
                    <section>
                      <h2>{interfaceCopy('整理后')}</h2>
                      <pre className="memory-review-text">{proposal.proposed.text}</pre>
                    </section>
                  </div>
                  <p className="memory-muted">
                    {interfaceCopy('确认内容后可在编辑器中继续修改。')}
                  </p>
                  <Button
                    type="primary"
                    onClick={() => {
                      review(proposal.base, proposal.proposed.text);
                      close();
                    }}
                  >
                    {interfaceCopy('继续编辑')}
                  </Button>
                </>
              )}
            </>
          ) : null}
        </div>
      </Modal>
    </>
  );
}
