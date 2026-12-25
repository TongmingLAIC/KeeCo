import { ContentState } from '@keeco/components/basic/ContentState';
import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { ChoiceInput } from '@keeco/components/basic/SpecialFields';
import { useEffect, useRef, useState } from 'react';
import { Button } from '@keeco/components/basic/Controls';
import { TextInput } from '@keeco/components/basic/TextFields';
import { apiCommand, apiGet } from '@keeco/shared/api';
import type { AgendaSnapshot, SessionGoalCalendarWatch } from '@keeco/contracts';
import { formatDateTime } from '@keeco/shared/dateTime';

export function GoalCalendarDecision({
  sessionId,
  goalId,
  revision,
  bindings,
  refresh
}: {
  sessionId: string;
  goalId: string;
  revision: number;
  bindings: SessionGoalCalendarWatch;
  refresh(): Promise<void>;
}) {
  const [open, setOpen] = useState(false);
  const [agenda, setAgenda] = useState<AgendaSnapshot>();
  const [eventId, setEventId] = useState('');
  const [start, setStart] = useState('');
  const [end, setEnd] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const lock = useRef(false);
  const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  useEffect(() => {
    if (!open) return;
    const controller = new AbortController();
    setAgenda(undefined);
    setError('');
    void apiGet<AgendaSnapshot>('/api/v1/meeting-agenda', { signal: controller.signal }).then(
      (result) => {
        if (!controller.signal.aborted) setAgenda(result);
      },
      () => {
        if (!controller.signal.aborted) setError('无法读取日程，请返回后重试。');
      }
    );
    return () => controller.abort();
  }, [open]);
  async function confirm() {
    if (lock.current || !bindings.some((binding) => binding.eventId === eventId)) return;
    const from = new Date(start),
      until = new Date(end);
    if (!Number.isFinite(+from) || !Number.isFinite(+until) || +until <= +from) {
      setError('结束时间须晚于开始时间。');
      return;
    }
    lock.current = true;
    setBusy(true);
    setError('');
    try {
      await apiCommand(
        `/api/v1/sessions/${encodeURIComponent(sessionId)}/goals/${encodeURIComponent(goalId)}/calendar-decision`,
        {
          expectedRevision: revision,
          eventId,
          time: {
            kind: 'timed',
            startsAt: from.toISOString(),
            endsAt: until.toISOString(),
            timeZone: zone
          }
        }
      );
      await refresh();
      setOpen(false);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '无法确认改期，请刷新目标后重试。');
    } finally {
      lock.current = false;
      setBusy(false);
    }
  }
  if (!open)
    return (
      <Button htmlType="button" onClick={() => setOpen(true)}>
        选择改期
      </Button>
    );
  return (
    <fieldset disabled={busy}>
      <legend>调整一项日程</legend>
      {agenda
        ? bindings.map((binding) => {
            const event = agenda.events.find((row) => row.id === binding.eventId);
            return (
              event && (
                <ChoiceInput
                  key={event.id}
                  type="radio"
                  name={'goal-event-' + goalId}
                  checked={eventId === event.id}
                  onChange={() => setEventId(event.id)}
                >
                  {event.title} · {event.startsAt && formatDateTime(event.startsAt)} –{' '}
                  {event.endsAt && formatDateTime(event.endsAt)}
                </ChoiceInput>
              )
            );
          })
        : !error && <ContentState busy title={'正在读取日程'} />}
      <label>
        新开始时间（{zone}）
        <TextInput type="datetime-local" value={start} onChange={(e) => setStart(e.target.value)} />
      </label>
      <label>
        新结束时间（{zone}）
        <TextInput type="datetime-local" value={end} onChange={(e) => setEnd(e.target.value)} />
      </label>
      {error && (
        <StatusNotice as="p" tone="error" role="alert">
          {error}
        </StatusNotice>
      )}
      <Button
        type="primary"
        htmlType="button"
        disabled={!eventId || !start || !end}
        onClick={() => void confirm()}
      >
        提交改期，等待执行审批
      </Button>
      <Button htmlType="button" onClick={() => setOpen(false)}>
        返回
      </Button>
    </fieldset>
  );
}
