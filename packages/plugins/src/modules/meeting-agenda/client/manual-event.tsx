import { BottomSheet } from '@keeco/components/mobile/BottomSheet';
import { todoWallTime } from '@keeco/contracts';
import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { i18n } from '@keeco/shared/i18n';
import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { useRef, useState } from 'react';
import { Button, Modal } from '@keeco/components/basic';
import {
  ApiError,
  apiProblemCode,
  apiCommand,
  createClientIdempotencyKey
} from '@keeco/shared/api';
import { addDays, agendaDraftInstant, agendaZone, viewerZone } from './schedule-format';
import {
  ScheduleFields,
  scheduleParticipants,
  invalidRepeatEnd,
  type ScheduleDraft
} from './schedule-fields';

export function ManualEventDialog({
  open,
  day,
  nativeRemindersUnavailable = false,
  calendar,
  onClose,
  onSaved,
  assertActive,
  canRepeat = false
}: {
  open: boolean;
  day?: string | undefined;
  nativeRemindersUnavailable?: boolean;
  calendar: string;
  onClose: () => void;
  onSaved: (eventId?: string, startsAt?: string) => void;
  assertActive: () => void;
  canRepeat?: boolean;
}) {
  useInterfaceLanguage();
  const [viewer] = useState(() => viewerZone());
  function initialTimes() {
    if (!day) return { start: '', end: '' };
    const now = todoWallTime(new Date().toISOString(), viewer.zone);
    const hour = day === now.slice(0, 10) ? Number(now.slice(11, 13)) + 1 : 9;
    const at = (value: number) =>
      addDays(day, Math.floor(value / 24)) + 'T' + String(value % 24).padStart(2, '0') + ':00';
    return { start: at(hour), end: at(hour + 1) };
  }
  const [draft, setDraft] = useState<ScheduleDraft>({
    title: '',
    calendar,
    ...initialTimes(),
    zone: i18n.language?.startsWith('en') ? viewer.zone : viewer.label,
    location: '',
    participants: '',
    description: '',
    reminderMinutesBefore: 15
  });
  const startInLocalZone =
    draft.zone === viewer.label && draft.start
      ? agendaDraftInstant(draft.start, draft.zone, viewer)
      : null;
  const displayedZone =
    startInLocalZone && draft.zone === viewer.label
      ? agendaZone(viewer.zone, new Date(startInLocalZone)).label
      : draft.zone;
  const [error, setError] = useState<string | { copy: string }>('');
  const [conflict, setConflict] = useState(false);
  const [invalidTimes, setInvalidTimes] = useState<
    Partial<Record<'start' | 'end' | 'repeat', boolean>>
  >({});
  const [busy, setBusy] = useState(false);
  const pending = useRef(false);
  const key = useRef(createClientIdempotencyKey('agenda-manual'));
  async function save() {
    if (pending.current || conflict) return;
    setError('');
    if (invalidTimes.start || invalidTimes.end) {
      setError({ copy: '请先修正标记的日期或时间。' });
      return;
    }
    const startsAt = agendaDraftInstant(draft.start, draft.zone, viewer);
    const endsAt = agendaDraftInstant(draft.end, draft.zone, viewer);
    if (!startsAt || !endsAt || !draft.title.trim() || endsAt <= startsAt) {
      setError({ copy: '请填写标题和有效时区，结束时间须晚于开始时间。' });
      return;
    }
    if (invalidRepeatEnd(draft, invalidTimes.repeat)) {
      setError({ copy: '请选择有效的重复结束日期，且不能早于开始日期。' });
      return;
    }
    const participants = scheduleParticipants(draft.participants);
    if (participants.length > 100 || participants.some((name) => name.length > 200)) {
      setError({ copy: '最多填写 100 位参与人，每个姓名不超过 200 个字符。' });
      return;
    }
    const location = draft.location.trim();
    pending.current = true;
    setBusy(true);
    try {
      assertActive();
      const result = await apiCommand<{ event?: { id?: string } }>('/api/v1/meeting-agenda', {
        action: 'create-personal-event',
        commandKey: key.current,
        event: {
          title: draft.title.trim(),
          text: draft.description,
          participants,
          reminderMinutesBefore: draft.reminderMinutesBefore,
          startsAt,
          endsAt,
          timeZone:
            draft.zone === viewer.label || draft.zone === viewer.zone
              ? viewer.zone
              : draft.zone.trim().replace(/^UTC/, ''),
          ...(location ? { location: { name: location } } : {}),
          ...(canRepeat && draft.repeat ? { repeat: draft.repeat } : {})
        }
      });
      if (day && !result?.event?.id) {
        setError({ copy: '未确认日程是否保存，请重试。已填写内容已保留。' });
        return;
      }
      setDraft({
        title: '',
        calendar,
        ...initialTimes(),
        zone: i18n.language?.startsWith('en') ? viewer.zone : viewer.label,
        location: '',
        participants: '',
        description: '',
        reminderMinutesBefore: 15
      });
      key.current = createClientIdempotencyKey('agenda-manual');
      onSaved(result.event?.id, startsAt);
    } catch (cause) {
      setConflict(cause instanceof ApiError && apiProblemCode(cause) === 'agenda_command_conflict');
      setError(
        cause instanceof ApiError && (cause.status === 0 || cause.status >= 500)
          ? { copy: '服务暂时不可用，请重试。已填写内容已保留。' }
          : cause instanceof Error
            ? cause.message
            : { copy: '创建失败，请重试。' }
      );
    } finally {
      pending.current = false;
      setBusy(false);
    }
  }
  const actions = (
    <>
      <Button
        type="text"
        mobileAction={day ? 'secondary' : undefined}
        disabled={busy}
        onClick={onClose}
      >
        {interfaceCopy('取消')}
      </Button>
      <Button
        type="primary"
        mobileAction={day ? 'primary' : undefined}
        loading={busy}
        disabled={conflict}
        onClick={() => void save()}
      >
        {interfaceCopy(day ? '保存' : '创建日程')}
      </Button>
    </>
  );
  const content = (
    <form
      className="keeco-agenda-form"
      onSubmit={(event) => {
        event.preventDefault();
        void save();
      }}
    >
      <ScheduleFields
        compact={!!day}
        canRepeat={canRepeat}
        onTimeValidityChange={(field, valid) =>
          setInvalidTimes((current) => ({ ...current, [field]: !valid }))
        }
        draft={{ ...draft, calendar, zone: displayedZone }}
        disabled={busy}
        onChange={(patch) => {
          if (patch.repeat === null || patch.repeat?.until === null)
            setInvalidTimes((current) => ({ ...current, repeat: false }));
          setDraft((current) => ({ ...current, ...patch, calendar }));
        }}
      />
      {nativeRemindersUnavailable && draft.reminderMinutesBefore !== null && (
        <StatusNotice as="p" tone="info" role="status">
          {interfaceCopy('日程会保存在 KeeCo，当前设备不支持系统提醒。')}
        </StatusNotice>
      )}
      {error && (
        <StatusNotice as="p" tone="error" role="alert">
          {typeof error === 'string' ? error : interfaceCopy(error.copy)}
        </StatusNotice>
      )}
      {conflict && (
        <Button
          onClick={() => {
            key.current = createClientIdempotencyKey('agenda-manual');
            setConflict(false);
            setError({ copy: '已保留当前内容；点击创建日程将另外新增一条日程。' });
          }}
        >
          {interfaceCopy('保留当前内容，另建日程')}
        </Button>
      )}
    </form>
  );
  if (day)
    return (
      <BottomSheet
        open={open}
        title={interfaceCopy('新增日程')}
        className="mobile-agenda-create keeco-sheet-fields"
        onClose={() => {
          if (!busy) onClose();
        }}
        footer={<div className="mobile-agenda-actions">{actions}</div>}
      >
        {content}
      </BottomSheet>
    );
  return (
    <Modal
      open={open}
      title={interfaceCopy('新建日程')}
      overlaySize="form"
      bodyLayout="long-form"
      onCancel={() => {
        if (!busy) onClose();
      }}
      closable={!busy}
      mask={{ closable: !busy }}
      footer={actions}
    >
      {content}
    </Modal>
  );
}
