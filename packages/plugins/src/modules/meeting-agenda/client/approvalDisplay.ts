import type { AgendaEventChanges, PreparedAgenda } from '@keeco/contracts';
import { interfaceCopy } from '@keeco/shared/interfaceCopy';
import { record, textOf } from '@keeco/shared/pluginUI/callValues';
import type { ApprovalDisplay } from '@keeco/shared/pluginUI/approvalDisplay';
import type { ApprovalPresentation } from '@keeco/shared/pluginUI/callPresentation';
import { detailWhen, reminderLabel, viewerZone } from './schedule-format';

const span = (startsAt: string | null, endsAt: string | null, allDay = false) =>
  detailWhen(
    {
      startsAt,
      endsAt,
      ...(allDay && startsAt && endsAt
        ? { allDay, calendarDates: { start: startsAt.slice(0, 10), end: endsAt.slice(0, 10) } }
        : {})
    },
    viewerZone().zone
  );
const requestedSpan = (time: NonNullable<AgendaEventChanges['time']>) =>
  time.kind === 'timed'
    ? span(time.startsAt, time.endsAt)
    : span(`${time.startDate}T00:00:00.000Z`, `${time.endDate}T00:00:00.000Z`, true);

/** The host prepared this call, so what the owner reads here is what will be written. */
function changeFacts(
  prepared: PreparedAgenda,
  changes: AgendaEventChanges | undefined,
  one: boolean
) {
  const none = interfaceCopy('无');
  const before = span(prepared.startsAt, prepared.endsAt, prepared.allDay);
  const change = (from: string | undefined, to: string) => `${from || none} → ${to || none}`;
  const { title, time, location, description, participants, reminderMinutesBefore } = changes ?? {};
  const place = location && [location.name, location.address].filter(Boolean).join(' · ');
  return [
    { label: '时间', text: time ? change(before, requestedSpan(time)) : before },
    ...(title === undefined ? [] : [{ label: '标题', text: change(prepared.title, title) }]),
    ...(location === undefined
      ? []
      : [{ label: '地点', text: change(prepared.location, place ?? '') }]),
    ...(description === undefined ? [] : [{ label: '描述', text: description || none }]),
    ...(reminderMinutesBefore === undefined
      ? []
      : [{ label: '提醒', text: reminderLabel(reminderMinutesBefore) }]),
    ...(participants !== undefined
      ? [
          {
            label: '参与人',
            text: change(prepared.participants?.join('、'), participants.join('、'))
          }
        ]
      : prepared.participants?.length
        ? [{ label: '参与人', text: prepared.participants.join('、') }]
        : []),
    { label: '日历', text: prepared.calendar },
    ...(one ? [{ label: '重复日程', text: interfaceCopy('只改这一场') }] : []),
    ...(prepared.conflicts?.length
      ? [
          {
            label: '时间重叠',
            text: prepared.conflicts
              .map((item) => `${item.title} ${span(item.startsAt, item.endsAt)}`)
              .join('；')
          }
        ]
      : []),
    ...(prepared.unchecked?.length
      ? [{ label: '未能检查冲突', text: prepared.unchecked.join('、') }]
      : [])
  ];
}

function preparedChange(tool: unknown, value: unknown) {
  const input = record(value);
  const prepared = record(input?.prepared);
  if ((tool !== 'agenda.events.update' && tool !== 'agenda.events.delete') || !prepared) return;
  const title = textOf(prepared.title);
  return {
    deleting: tool === 'agenda.events.delete',
    title,
    external: prepared.external === true,
    facts: changeFacts(
      prepared as PreparedAgenda,
      input?.changes as AgendaEventChanges | undefined,
      input?.scope === 'one'
    )
  };
}

export function agendaApprovalDisplay(tool: unknown, value: unknown): ApprovalDisplay | undefined {
  const change = preparedChange(tool, value);
  if (change)
    return {
      label: change.deleting ? '删除日程' : '修改日程',
      title: change.title,
      icon: 'calendar',
      facts: change.facts
    };
  const input = record(value);
  if (
    tool !== 'agenda.events.create' ||
    typeof input?.title !== 'string' ||
    typeof input.startsAt !== 'string' ||
    typeof input.endsAt !== 'string'
  )
    return;
  return {
    label: '日程确认',
    title: input.title,
    icon: 'calendar',
    facts: [
      { label: '建议时间', from: input.startsAt, to: input.endsAt },
      { label: '将写入', text: interfaceCopy('KeeCo 日程') }
    ],
    ...(typeof input.text === 'string' && { sourceQuote: input.text })
  };
}

export const agendaApproval: ApprovalPresentation = {
  describe({ tool, view, reason }) {
    const change = preparedChange(tool, view.input);
    if (!change) return;
    return {
      inheritMode: true,
      action: interfaceCopy(change.deleting ? '删除日程' : '修改日程'),
      target: change.title,
      category: 'edit',
      reason: change.external
        ? interfaceCopy('会写入外部日历，参与人能看到变更。') + reason
        : reason,
      changes: change.facts.map(({ label, text }) => `${interfaceCopy(label)}：${text}`),
      more: 0,
      ...(view.truncated ? { unavailable: true } : {})
    };
  }
};
