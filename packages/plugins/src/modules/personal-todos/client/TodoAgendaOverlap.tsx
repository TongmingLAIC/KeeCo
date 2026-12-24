import { ContentState } from '@keeco/components/basic/ContentState';
import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Link, useNavigate } from 'react-router-dom';
import { interfaceCopy } from '@keeco/shared/interfaceCopy';
import { Button, Modal } from '@keeco/components/basic';
import type { AgendaSnapshot } from '@keeco/contracts';
import { linkedAgendaOverlaps } from '@keeco/shared/pluginUI/agendaOverlap';
import { apiGet } from '@keeco/shared/api';
import { formatDateTime } from '@keeco/shared/dateTime';

export function TodoAgendaOverlap({
  identity,
  eventIds
}: {
  identity: string;
  eventIds: string[];
}) {
  const navigate = useNavigate();
  const [open, setOpen] = useState(false);
  const agenda = useQuery({
    queryKey: ['home-dashboard', identity, 'agenda'],
    queryFn: ({ signal }) => apiGet<AgendaSnapshot>('/api/v1/meeting-agenda', { signal }),
    enabled: open && !!linkedAgendaOverlaps,
    retry: false
  });
  if (!linkedAgendaOverlaps) return null;
  const result =
    open && agenda.data && !agenda.isError
      ? linkedAgendaOverlaps(agenda.data, eventIds)
      : undefined;
  const linked =
    result?.matchedIds.length === 1
      ? agenda.data?.events.find((event) => event.id === result.matchedIds[0])
      : undefined;
  const other = result?.overlaps.length === 1 ? result.overlaps[0] : undefined;
  const times = (from: string, to: string) => {
    const start = formatDateTime(from).slice(0, 16);
    const end = formatDateTime(to).slice(0, 16);
    return start + ' – ' + (start.slice(0, 10) === end.slice(0, 10) ? end.slice(11) : end);
  };
  return (
    <div>
      <Button aria-expanded={open} onClick={() => setOpen(!open)}>
        {open ? '收起时间核对' : '核对关联日程时间'}
      </Button>
      {open && agenda.isPending && <ContentState busy title={'正在读取日程'} />}
      {open && agenda.isError && (
        <StatusNotice as="p" tone="warning" role="alert">
          无法读取日程。<Button onClick={() => void agenda.refetch()}>重试</Button>
        </StatusNotice>
      )}
      {result && (
        <>
          {result.matchedIds.length < new Set(eventIds).size && (
            <p>部分关联日程缺少可核对的有效时段。</p>
          )}
          {result.overlaps.length ? (
            <Modal
              open
              title={interfaceCopy('日程时间重叠')}
              overlaySize="compact"
              confirmationTone="warning"
              onCancel={() => setOpen(false)}
              footer={
                <Button type="primary" onClick={() => navigate('/session/agenda')}>
                  {interfaceCopy('返回日程')}
                </Button>
              }
            >
              {linked && other && (
                <p>
                  {interfaceCopy('重叠时段')}{' '}
                  {times(
                    new Date(
                      Math.max(Date.parse(linked.startsAt!), Date.parse(other.startsAt!))
                    ).toISOString(),
                    new Date(
                      Math.min(Date.parse(linked.endsAt!), Date.parse(other.endsAt!))
                    ).toISOString()
                  )}
                </p>
              )}
              <dl className="keeco-todo-properties" aria-label="时间重叠的日程">
                {(linked ? [linked, ...result.overlaps] : result.overlaps).map((event) => (
                  <div key={event.id}>
                    <dt>
                      <Link to={'/session/agenda?agendaEvent=' + encodeURIComponent(event.id)}>
                        {event.title}
                      </Link>
                    </dt>
                    <dd>{times(event.startsAt!, event.endsAt!)}</dd>
                  </div>
                ))}
              </dl>
            </Modal>
          ) : (
            result.matchedIds.length > 0 && <p>当前可见日程中没有重叠时段。</p>
          )}
        </>
      )}
    </div>
  );
}
