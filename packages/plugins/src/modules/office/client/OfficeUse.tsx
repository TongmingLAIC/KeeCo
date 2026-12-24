import {
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore
} from 'react';
import { ArrowDownToLine, LockKeyhole, Pause, PenLine } from 'lucide-react';
import { useSlotSignal } from '@keeco/client-ui';
import type { ReadOfficeSnapshot } from '@keeco/client-ui/office';
import { Button } from '@keeco/components/basic';
import { ContentState } from '@keeco/components/basic/ContentState';
import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { apiRequest } from '@keeco/shared/api/client';
import { ApiError } from '@keeco/shared/api/errors';
import type { OfficeDocument } from '@keeco/shared/api/types/office';
import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import {
  useSessionContribution,
  type SessionExtensionOwner
} from '@keeco/shared/pluginUI/sessionExtensions';
import { WorkspaceFileReady, type PluginWorkspaceTab } from '@keeco/shared/pluginUI/workspace';
import { invokeOffice } from './api/office';
import { useOfficePreview } from './OfficePreview';
import { OfficeSnapshotContent } from './OfficeSnapshotContent';
import { usePublishOfficeWriters } from './OfficeWritingFeedback';
import { officeWriteActivity } from './writeActivity';
import './OfficeSnapshotPreview.css';
import './OfficeUse.css';

interface OfficeWrite {
  format?: string;
  documentId: string;
  runId: string;
  name: string;
  version: number;
  startedAt: number;
  status: 'writing' | 'finished' | 'stopped';
}

const pluginKey = 'keeco.office';

const viewOf = (write: OfficeWrite) => `write:${write.runId}:${write.documentId}`;

const WRITING_INTERVAL_MS = 200;
const RETRY_DELAYS = [850, 2000, 5000] as const;

function createWriteFeed() {
  let current = new Map<string, OfficeWrite>();
  const listeners = new Set<() => void>();
  return {
    replace(writes: OfficeWrite[]) {
      current = new Map(
        writes.map((write) => {
          const view = viewOf(write);
          const previous = current.get(view);
          const unchanged =
            previous?.version === write.version &&
            previous.status === write.status &&
            previous.format === write.format &&
            previous.name === write.name;
          return [view, unchanged ? previous : write];
        })
      );
      listeners.forEach((notify) => notify());
    },
    read: (view: string) => current.get(view),
    writing: () => [...current.values()].some((write) => write.status === 'writing'),
    subscribe(notify: () => void) {
      listeners.add(notify);
      return () => {
        listeners.delete(notify);
      };
    }
  };
}

function useWrites(sessionId: string, activity: string, lifetime: AbortSignal | undefined) {
  const publish = usePublishOfficeWriters();
  const [views, setViews] = useState<string[]>([]);
  const [feed] = useState(createWriteFeed);
  const published = useRef(new Map<string, number>());
  useEffect(() => () => publish?.([]), [publish]);
  useEffect(() => {
    if (!sessionId || lifetime?.aborted) return;
    let stopped = false;
    let timer: ReturnType<typeof setTimeout>;
    let current: AbortController | undefined;
    let fingerprint = '';
    let knownViews = '';
    let failures = 0;
    let interval = WRITING_INTERVAL_MS;
    const poll = async () => {
      if (stopped || document.hidden || current) return;
      const pending = new AbortController();
      current = pending;
      let delay: number | undefined;
      try {
        const { writes: next } = await apiRequest<{ writes: OfficeWrite[] }>(
          `/api/v1/office/writes/${encodeURIComponent(sessionId)}`,
          { method: 'GET', signal: pending.signal }
        );
        if (pending.signal.aborted) return;
        failures = 0;
        const received = JSON.stringify(next);
        if (received !== fingerprint) {
          interval = WRITING_INTERVAL_MS;
          fingerprint = received;
          feed.replace(next);
          const live = next.filter((write) => write.status === 'writing');
          publish?.(live);
          for (const write of next) {
            const key = viewOf(write);
            const previous = published.current.get(key);
            if (
              (write.status !== 'writing' && previous === undefined) ||
              previous === write.version
            )
              continue;
            published.current.set(key, write.version);
            const { documentId, version } = write;
            window.dispatchEvent(
              new CustomEvent('office-document-updated', { detail: { documentId, version } })
            );
          }
          const ids = next.map(viewOf);
          const keys = JSON.stringify(ids);
          if (keys !== knownViews) {
            knownViews = keys;
            setViews(ids);
          }
        }
        if (feed.writing()) {
          delay = interval;
          interval = Math.min(interval * 2, 1_600);
        }
      } catch (error) {
        if (
          !pending.signal.aborted &&
          error instanceof ApiError &&
          [401, 403, 404].includes(error.status)
        ) {
          feed.replace([]);
          publish?.([]);
          setViews([]);
          stopped = true;
        } else if (!pending.signal.aborted) {
          delay = RETRY_DELAYS[failures++] ?? (feed.writing() ? 30_000 : undefined);
        }
      } finally {
        if (current === pending) {
          current = undefined;
          if (!stopped && !document.hidden) {
            if (delay !== undefined) timer = setTimeout(poll, delay);
            else if (!failures) stopped = true;
          }
        }
      }
    };
    const visibility = () => {
      clearTimeout(timer);
      if (document.hidden) {
        current?.abort();
        current = undefined;
      } else {
        failures = 0;
        void poll();
      }
    };
    const stop = () => {
      stopped = true;
      clearTimeout(timer);
      current?.abort();
      document.removeEventListener('visibilitychange', visibility);
      window.removeEventListener('online', visibility);
    };
    lifetime?.addEventListener('abort', stop, { once: true });
    document.addEventListener('visibilitychange', visibility);
    window.addEventListener('online', visibility);
    void poll();
    return () => {
      stop();
      lifetime?.removeEventListener('abort', stop);
    };
  }, [sessionId, activity, lifetime, feed, publish]);
  return { views, feed };
}

export function OfficeUse(owner: SessionExtensionOwner) {
  const activity = officeWriteActivity(owner);
  return owner.sessionId && activity ? (
    <SessionOfficeUse
      key={owner.scopeKey}
      {...owner}
      sessionId={owner.sessionId}
      activity={activity}
    />
  ) : null;
}

function SessionOfficeUse(owner: SessionExtensionOwner & { sessionId: string; activity: string }) {
  const lifetime = useSlotSignal();
  const { views, feed } = useWrites(owner.sessionId, owner.activity, lifetime);
  const opened = useRef(new Set<string>());
  const [visitedAt] = useState(() => owner.openedAt ?? Date.now());
  const contribution = useMemo(
    () => ({
      key: 'keeco.office-use',
      workspace: views.map((view) => ({
        pluginKey,
        view,
        render: () => <OfficeWritePane view={view} feed={feed} />
      }))
    }),
    [views, feed]
  );
  useSessionContribution(owner, contribution);

  const workspace = owner.workspace;
  useEffect(() => {
    if (!workspace || lifetime?.aborted) return;
    let foreground = workspace.active === null;
    for (const view of views) {
      const write = feed.read(view);
      if (
        !write ||
        opened.current.has(view) ||
        (write.status !== 'writing' && write.startedAt < visitedAt)
      )
        continue;
      opened.current.add(view);
      const tab: PluginWorkspaceTab = {
        key: `office-use:${view}`,
        kind: 'plugin',
        pluginKey,
        view,
        version: 1,
        title: write.name || 'OfficeUse'
      };
      if (workspace.attach) workspace.attach(tab, foreground ? 'foreground' : 'background');
      else if (foreground) workspace.open(tab);
      foreground = false;
    }
  }, [workspace, lifetime, views, feed, visitedAt]);
  return null;
}

function OfficeWritePane({
  view,
  feed
}: {
  view: string;
  feed: ReturnType<typeof createWriteFeed>;
}) {
  const write = useSyncExternalStore(feed.subscribe, () => feed.read(view));
  const onFileReady = useContext(WorkspaceFileReady);
  const lifetime = useSlotSignal();
  const canCollaborate = usePublishOfficeWriters();
  const openDocument =
    write?.status === 'finished' || Boolean(canCollaborate && write && write.status === 'writing');
  const attempted = useRef<OfficeWrite | undefined>(undefined);
  const [failed, setFailed] = useState(false);
  const open = useCallback(async () => {
    if (!onFileReady || !write || !openDocument || lifetime?.aborted) return;
    attempted.current = write;
    const { documentId, name, version } = write;
    if (write.status === 'finished')
      window.dispatchEvent(
        new CustomEvent('office-document-updated', { detail: { documentId, version } })
      );
    setFailed(false);
    const opened = await onFileReady({ documentId, name }).catch(() => false);
    if (!opened && !lifetime?.aborted && attempted.current === write) setFailed(true);
  }, [onFileReady, write, lifetime, openDocument]);
  useEffect(() => {
    if (openDocument && attempted.current !== write) void open();
  }, [write, open, openDocument]);
  if (openDocument && onFileReady)
    return failed ? (
      <StatusNotice as="div" tone="error" role="alert">
        {interfaceCopy('文件暂时无法读取')}{' '}
        <Button type="text" onClick={() => void open()}>
          {interfaceCopy('重试')}
        </Button>
      </StatusNotice>
    ) : null;
  return write ? <OfficeWriteView write={write} /> : null;
}

function OfficeWriteView({ write }: { write: OfficeWrite }) {
  useInterfaceLanguage();
  const lifetime = useSlotSignal();
  const office = useOfficePreview();
  const [view, setView] = useState<OfficeDocument>();
  const [error, setError] = useState('');
  const [retry, setRetry] = useState(0);
  const [following, setFollowing] = useState(true);
  const { documentId, version, status, name } = write;
  const writing = status === 'writing';
  const newest = useRef(version);
  newest.current = version;
  const refresh = useRef<(() => void) | undefined>(undefined);
  const revision = view?.version ?? version;
  const read = useCallback<ReadOfficeSnapshot>(
    (operation, target, signal) => {
      return invokeOffice(
        operation,
        { ...target, documentId, targetVersion: revision },
        undefined,
        lifetime && signal ? AbortSignal.any([lifetime, signal]) : (lifetime ?? signal)
      );
    },
    [documentId, revision, lifetime]
  );

  useEffect(() => {
    const controller = new AbortController();
    const signal = lifetime ? AbortSignal.any([controller.signal, lifetime]) : controller.signal;
    let applied = 0;
    let busy = false;
    const load = async () => {
      if (busy || signal.aborted || newest.current <= applied) return;
      busy = true;
      try {
        while (!signal.aborted && newest.current > applied) {
          const targetVersion = newest.current;
          const next = await invokeOffice(
            'inspect',
            { documentId, targetVersion },
            undefined,
            signal
          );
          if (signal.aborted) return;
          if (next.documentId !== documentId || next.version !== targetVersion)
            throw new Error('office_use_revision_changed');
          applied = targetVersion;
          setView(next);
          setError('');
        }
      } catch (cause: unknown) {
        if (signal.aborted) return;
        if (cause instanceof ApiError && [401, 403, 404].includes(cause.status)) setView(undefined);
        setError(interfaceCopy('文件暂时无法读取'));
      } finally {
        busy = false;
      }
    };
    refresh.current = () => void load();
    refresh.current();
    return () => {
      controller.abort();
      refresh.current = undefined;
    };
  }, [documentId, lifetime, retry]);
  useEffect(() => refresh.current?.(), [version]);

  return (
    <section
      className="office-snapshot office-use"
      data-writing={writing || undefined}
      aria-label={name || 'OfficeUse'}
    >
      {writing ? (
        <div className="office-use-command-bar">
          <div className="office-use-control-card">
            <div className="office-use-control-status" role="status">
              <span className="office-use-control-icon" aria-hidden="true">
                <PenLine size={16} />
              </span>
              <span className="office-use-control-copy">
                <strong>{interfaceCopy('智能体接管中')}</strong>
                <span>
                  <LockKeyhole size={12} aria-hidden="true" />
                  {interfaceCopy('正在写入 · 只读')}
                </span>
              </span>
            </div>
            {view && (view.format === 'docx' || view.format === 'pptx') ? (
              <Button
                type="text"
                size="small"
                icon={following ? <Pause size={15} /> : <ArrowDownToLine size={15} />}
                onClick={() => setFollowing((value) => !value)}
              >
                {interfaceCopy(following ? '暂停跟随' : '回到写入位置')}
              </Button>
            ) : null}
          </div>
        </div>
      ) : (
        <header>
          <span role="status">
            {interfaceCopy(status === 'finished' ? '写入完成' : '写入已停止')}
          </span>
          {office.officeWorkspaceAvailable ? (
            <Button type="text" onClick={() => void office.openOfficePreview({ documentId, name })}>
              {interfaceCopy('打开当前文档')}
            </Button>
          ) : null}
        </header>
      )}
      {error ? (
        <StatusNotice as="div" tone="error" role="alert">
          {error}{' '}
          <Button type="text" onClick={() => setRetry((value) => value + 1)}>
            {interfaceCopy('刷新')}
          </Button>
        </StatusNotice>
      ) : null}
      {view ? (
        <OfficeSnapshotContent
          view={view}
          read={read}
          live={writing ? { following, onFollowingChange: setFollowing } : undefined}
        />
      ) : !error ? (
        <ContentState busy title={interfaceCopy('正在读取文件…')} />
      ) : null}
    </section>
  );
}
