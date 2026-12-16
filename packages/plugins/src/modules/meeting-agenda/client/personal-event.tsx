import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { i18n } from '@keeco/shared/i18n';
import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { useRef, useState } from 'react';
import { Button, Modal } from '@keeco/components/basic';
import { apiCommand, createClientIdempotencyKey, ApiError } from '@keeco/shared/api';
import {
  todoWallTime,
  todoWallToInstant,
  type AgendaEvent,
  type AgendaSeriesScope
} from '@keeco/contracts';
import { agendaZone, eventZone, viewerZone } from './schedule-format';
import {
  ScheduleFields,
  scheduleParticipants,
  invalidRepeatEnd,
  type ScheduleDraft
} from './schedule-fields';

import { SeriesScopeDialog } from './series-scope';

function draftFrom(event: AgendaEvent, calendar: string): ScheduleDraft {
  const zone = eventZone(event);
  return {
    title: event.title,
    repeat: event.recurrence?.rule ?? null,
    calendar,
    start: event.allDay
      ? (event.calendarDates?.start ?? '')
      : event.startsAt
        ? todoWallTime(event.startsAt, zone.zone).slice(0, 19)
        : '',
    end: event.allDay
      ? (event.calendarDates?.end ?? '')
      : event.endsAt
        ? todoWallTime(event.endsAt, zone.zone).slice(0, 19)
        : '',
    zone: i18n.language?.startsWith('en') ? zone.zone : zone.label,
    location: event.location?.name ?? '',
    participants: event.participants?.join('、') ?? '',
    description: event.description ?? '',
    reminderMinutesBefore:
      event.reminderMinutesBefore === undefined ? 5 : event.reminderMinutesBefore
  };
}

export function PersonalEventDialog({
  event,
  calendar,
  local = false,
  canRepeat = false,
  onClose,
  onSaved
}: {
  event: AgendaEvent;
  calendar: string;
  local?: boolean;
  canRepeat?: boolean;
  onClose: () => void;
  onSaved: (day?: string) => void;
}) {
  useInterfaceLanguage();
  const [original] = useState(() => draftFrom(event, calendar));
  const [draft, setDraft] = useState(original);
  const [invalidTimes, setInvalidTimes] = useState<
    Partial<Record<'start' | 'end' | 'repeat', boolean>>
  >({});
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | { copy: string }>('');
  const [conflict, setConflict] = useState(false);
  const [commandKey, setCommandKey] = useState(() => createClientIdempotencyKey('agenda-change'));
  const saving = useRef(false);
  const [syncRequired, setSyncRequired] = useState(false);
  const [choosingScope, setChoosingScope] = useState(false);
  const [impact, setImpact] = useState('');
  const [scopeError, setScopeError] = useState('');
  const ruleChanged =
    canRepeat && JSON.stringify(draft.repeat ?? null) !== JSON.stringify(original.repeat ?? null);
  async function save(scope?: AgendaSeriesScope, confirmExceptionLoss = false) {
    if (saving.current || conflict || event.status === 'cancelled') return;
    setError('');
    setScopeError('');
    if (invalidTimes.start || invalidTimes.end) {
      setError({ copy: '请先修正标记的日期或时间。' });
      return;
    }
    if (ruleChanged && invalidRepeatEnd(draft, invalidTimes.repeat)) {
      setError({ copy: '请选择有效的重复结束日期，且不能早于开始日期。' });
      return;
    }
    const stored = eventZone(event);
    let zone = stored;
    if (draft.zone !== stored.label && draft.zone !== stored.zone) {
      const reference = event.startsAt ? new Date(event.startsAt) : new Date();
      const viewer = viewerZone(reference);
      const offset = draft.zone.trim().replace(/^UTC/, '');
      try {
        zone =
          [viewer, stored].find((item) => item.offset === 'UTC' + offset) ??
          agendaZone(offset, reference);
      } catch {
        setError({ copy: '请输入有效时区。' });
        return;
      }
    }
    const participants = scheduleParticipants(draft.participants);
    if (local && (participants.length > 100 || participants.some((name) => name.length > 200))) {
      setError({ copy: '最多填写 100 位参与人，每个姓名不超过 200 个字符。' });
      return;
    }
    const location = draft.location.trim();
    if (!local && event.location?.name && !location) {
      setError({ copy: '地点不能清空。' });
      return;
    }
    const timeChanged =
      draft.start !== original.start || draft.end !== original.end || draft.zone !== original.zone;
    const from = event.allDay
      ? draft.start
      : draft.start === original.start && zone.zone === stored.zone
        ? event.startsAt
        : todoWallToInstant(draft.start, zone.zone);
    const until = event.allDay
      ? draft.end
      : draft.end === original.end && zone.zone === stored.zone
        ? event.endsAt
        : todoWallToInstant(draft.end, zone.zone);
    if (!draft.title.trim() || (timeChanged && (!from || !until || until <= from))) {
      setError({ copy: '请填写标题；结束时间须晚于开始时间。' });
      return;
    }
    const mutation = {
      kind: 'update',
      commandKey: scope ? commandKey + ':' + scope : commandKey,
      expectedRevisionAt: event.revisionAt,
      ...(scope ? { scope } : {}),
      ...(confirmExceptionLoss ? { confirmExceptionLoss: true } : {}),
      changes: {
        ...(!local || draft.title.trim() !== original.title ? { title: draft.title.trim() } : {}),
        ...(ruleChanged ? { repeat: draft.repeat ?? null } : {}),
        ...(local
          ? {
              ...(draft.description !== original.description
                ? { description: draft.description }
                : {}),
              ...(draft.participants !== original.participants ? { participants } : {}),
              ...(draft.reminderMinutesBefore !== original.reminderMinutesBefore
                ? { reminderMinutesBefore: draft.reminderMinutesBefore }
                : {}),
              ...(!location && original.location ? { location: null } : {})
            }
          : {}),
        ...(location && location !== original.location
          ? {
              location: {
                name: location,
                ...(event.location?.address ? { address: event.location.address } : {})
              }
            }
          : {}),
        ...(timeChanged && draft.start && draft.end
          ? {
              time: event.allDay
                ? { kind: 'all-day', startDate: draft.start, endDate: draft.end }
                : { kind: 'timed', startsAt: from, endsAt: until, timeZone: zone.zone }
            }
          : {})
      }
    };
    if (!Object.keys(mutation.changes).length && !syncRequired) {
      onClose();
      return;
    }
    if (event.recurrence && !scope) {
      setChoosingScope(true);
      return;
    }
    saving.current = true;
    setBusy(true);
    try {
      let needsSync = syncRequired;
      if (!needsSync) {
        const result = await apiCommand<{ synchronization?: string; affectedOccurrences?: number }>(
          '/api/v1/meeting-agenda',
          {
            action: 'mutate-event',
            sourceId: event.sourceId,
            eventId: event.id,
            mutation
          }
        );
        if (result.synchronization === 'confirmation-required') {
          setImpact(
            interfaceCopy('新规则将使 {{count}} 个单次调整或取消无法保留。确认后才会保存。', {
              count: result.affectedOccurrences ?? 0
            })
          );
          return;
        }
        needsSync = result.synchronization === 'required';
        if (needsSync) setSyncRequired(true);
      }
      if (needsSync) {
        await apiCommand('/api/v1/meeting-agenda', {
          action: 'sync-calendar',
          sourceId: event.sourceId
        });
      }
      onSaved(
        timeChanged && from
          ? event.allDay
            ? from
            : todoWallTime(from, viewerZone().zone).slice(0, 10)
          : undefined
      );
      onClose();
    } catch (cause) {
      if (scope && !(cause instanceof ApiError && cause.status === 409)) {
        setScopeError(
          cause instanceof Error ? cause.message : interfaceCopy('保存失败。已保留本次输入。')
        );
      } else {
        setChoosingScope(false);
        setImpact('');
        setError(cause instanceof Error ? cause.message : { copy: '保存失败。已保留本次输入。' });
        setConflict(cause instanceof ApiError && cause.status === 409);
      }
    } finally {
      saving.current = false;
      setBusy(false);
    }
  }
  return (
    <>
      <Modal
        open
        title={interfaceCopy('编辑日程')}
        overlaySize="form"
        bodyLayout="long-form"
        onCancel={() => !busy && onClose()}
        closable={!busy}
        mask={{ closable: !busy }}
        footer={
          <>
            <Button type="text" disabled={busy} onClick={onClose}>
              {interfaceCopy('取消')}
            </Button>
            <Button
              type="primary"
              disabled={conflict || event.status === 'cancelled'}
              loading={busy}
              onClick={() => void save()}
            >
              {syncRequired ? interfaceCopy('重试同步') : interfaceCopy('保存')}
            </Button>
          </>
        }
      >
        <form
          className="keeco-agenda-form"
          onSubmit={(formEvent) => {
            formEvent.preventDefault();
            void save();
          }}
        >
          <ScheduleFields
            localDetails={local}
            canRepeat={local && canRepeat}
            onTimeValidityChange={(field, valid) =>
              setInvalidTimes((current) => ({ ...current, [field]: !valid }))
            }
            draft={{ ...draft, calendar }}
            allDay={event.allDay}
            disabled={busy || syncRequired || event.status === 'cancelled'}
            onChange={(patch) => {
              if (patch.repeat === null || patch.repeat?.until === null)
                setInvalidTimes((current) => ({ ...current, repeat: false }));
              setCommandKey(createClientIdempotencyKey('agenda-change'));
              setDraft((current) => ({ ...current, ...patch }));
            }}
          />
          {error && (
            <StatusNotice as="p" tone="error" role="alert">
              {typeof error === 'string' ? error : interfaceCopy(error.copy)}
            </StatusNotice>
          )}
          {conflict && (
            <Button
              onClick={() => {
                onSaved();
                onClose();
              }}
            >
              {interfaceCopy('关闭并刷新日程')}
            </Button>
          )}
        </form>
      </Modal>
      {choosingScope && (
        <SeriesScopeDialog
          ruleChanged={ruleChanged}
          busy={busy}
          impact={impact}
          error={scopeError}
          onClose={() => {
            setChoosingScope(false);
            setImpact('');
            setScopeError('');
          }}
          onConfirm={save}
        />
      )}
    </>
  );
}
