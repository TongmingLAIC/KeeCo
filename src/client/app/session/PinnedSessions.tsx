import { sessionHistory } from '../plugins/sessionHistory';
import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { SessionActivityRow } from '../plugins/sessionActivity';
import { SessionActivityIndicator } from './SessionActivityIndicator';
import { SessionHistoryLabel } from './SessionHistoryLabel';
import { SidebarLoading } from './SidebarLoading';
import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { sessionTooltip } from '@keeco/shared/sessionTitle';
import { SidebarLink } from '@keeco/components/advanced/SidebarNavigation';
import { Button as ControlButton } from '@keeco/components/basic/Controls';
import { Fragment, useEffect, useRef, useState } from 'react';
import { LoadFailure } from '@keeco/components/basic/LoadFailure';
import { ApiError } from '@keeco/shared/api';
import { Pin } from 'lucide-react';
import { getSessionDetail } from './sessionApi';
import { useSessionPins } from '@keeco/shared/hooks/sessionOrganization';
import { sessionNavigation } from '../plugins/sessionNavigation';
import type { SessionSummary } from './types';
import { NativeAgentBadge } from '@keeco/components/advanced/NativeAgentBadge';

export function PinnedSessions({
  heading,
  activeId,
  reload,
  onOpen
}: {
  heading?: string;
  activeId: string | null;
  reload: number;
  onOpen: () => void;
}) {
  useInterfaceLanguage();
  const pins = useSessionPins();
  const [rows, setRows] = useState<Record<string, { session?: SessionSummary; failed?: boolean }>>(
    {}
  );
  const batch = useRef<AbortController | null>(null);
  const [reading, setReading] = useState(false);
  const [error, setError] = useState('');

  async function read(ids: string[], signal: AbortSignal) {
    await Promise.all(
      ids.map(async (id) => {
        try {
          const { session } = await getSessionDetail(id, signal);
          if (!signal.aborted) setRows((current) => ({ ...current, [id]: { session } }));
        } catch (cause) {
          if (signal.aborted) return;
          const transient =
            cause instanceof TypeError ||
            (cause instanceof ApiError &&
              ([0, 408, 429].includes(cause.status) || cause.status >= 500));
          setRows((current) => ({
            ...current,
            [id]: transient ? { ...current[id], failed: true } : { failed: true }
          }));
        }
      })
    );
  }

  useEffect(() => {
    const controller = new AbortController();
    batch.current = controller;
    setReading(true);
    setRows((current) =>
      Object.fromEntries(Object.entries(current).filter(([id]) => pins.ids.includes(id)))
    );
    void read(pins.ids, controller.signal).finally(() => {
      if (!controller.signal.aborted) setReading(false);
    });
    return () => controller.abort();
  }, [pins.ids, pins.identity, reload]);

  const visiblePins = pins.ids.filter((id) => !rows[id]?.session?.externalHistoryOnly);
  const failed = visiblePins.filter((id) => rows[id]?.failed);
  const retry = async (ids: string[]) => {
    const signal = batch.current?.signal;
    if (!signal || signal.aborted || reading) return;
    setReading(true);
    try {
      await read(ids, signal);
    } finally {
      if (!signal.aborted) setReading(false);
    }
  };
  const unpin = (id: string) => {
    try {
      pins.toggle(id);
      setError('');
    } catch (cause) {
      setError((cause as Error).message);
    }
  };

  if (!visiblePins.length) return null;
  return (
    <section className="sess-project-nav" aria-label={interfaceCopy('置顶会话')}>
      <div className="sess-project-heading">
        <h2>{heading ?? interfaceCopy('置顶会话')}</h2>
      </div>
      {failed.length > 0 && (
        <LoadFailure
          title={interfaceCopy('置顶会话暂不可用')}
          onRetry={() => void retry(failed)}
          isFetching={reading}
        />
      )}
      {visiblePins.some((id) => !rows[id]) && (
        <SidebarLoading label={interfaceCopy('读取置顶会话…')} />
      )}
      <div className="sess-history-list">
        {visiblePins.map((id) => {
          const session = rows[id]?.session;
          if (!session)
            // A pin whose read failed stays in place with a readable fallback;
            // a bare id would leak and dropping the row would hide the pin.
            return (
              <Fragment key={id}>
                <SidebarLink
                  draggable={false}
                  className="sess-history-entry"
                  to={`/session/${encodeURIComponent(id)}`}
                  onClick={onOpen}
                  aria-current={id === activeId ? 'page' : undefined}
                >
                  <Pin size={14} />
                  <span>{interfaceCopy('会话 {{id}}', { id: id.slice(-8) })}</span>
                </SidebarLink>
                <div style={{ display: 'flex', gap: 'var(--keeco-space-2)' }}>
                  <ControlButton
                    className="sess-text-button"
                    disabled={reading}
                    onClick={() => void retry([id])}
                  >
                    {interfaceCopy('重试')}
                  </ControlButton>
                  <ControlButton className="sess-text-button" onClick={() => unpin(id)}>
                    {interfaceCopy('取消置顶')}
                  </ControlButton>
                </div>
              </Fragment>
            );
          return (
            <sessionNavigation.Menu key={id} session={session}>
              <SessionActivityRow sessionId={id}>
                <SidebarLink
                  draggable={false}
                  className="sess-history-entry"
                  to={`/session/${encodeURIComponent(id)}`}
                  onClick={onOpen}
                  title={sessionTooltip(session)}
                  aria-current={id === activeId ? 'page' : undefined}
                >
                  <Pin size={14} />
                  <NativeAgentBadge
                    iconOnly
                    fallback={sessionHistory(session)?.badge ?? 'keeco'}
                    source={session.externalAgent}
                  />
                  <SessionHistoryLabel session={session} />
                  <SessionActivityIndicator sessionId={session.id} />
                  {session.lifecycle === 'archived' ? <small>{interfaceCopy('归档')}</small> : null}
                </SidebarLink>
              </SessionActivityRow>
            </sessionNavigation.Menu>
          );
        })}
      </div>
      {error ? (
        <StatusNotice as="p" tone="error" role="alert" className="sess-muted">
          {error}
        </StatusNotice>
      ) : null}
    </section>
  );
}
