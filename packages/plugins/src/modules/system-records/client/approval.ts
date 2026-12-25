import type { SystemRecordAction } from '@keeco/contracts';
import { systemRecordActions } from '@keeco/contracts/system-records';
import { formatDateTime } from '@keeco/shared/dateTime';
import { interfaceCopy as copy } from '@keeco/shared/interfaceCopy';
import { clip, record, type RecordValue } from '@keeco/shared/pluginUI/callValues';
import type { ApprovalPresentation } from '@keeco/shared/pluginUI/callPresentation';

const titles: Partial<Record<SystemRecordAction, string>> = {
  'events.create': '在系统日历中新建日程',
  'events.update': '修改系统日历中的日程',
  'events.delete': '删除系统日历中的日程',
  'events.open': '在日历应用中打开新日程',
  'reminders.create': '新建提醒事项',
  'reminders.update': '修改提醒事项',
  'reminders.delete': '删除提醒事项',
  'contacts.create': '在系统通讯录中新建联系人',
  'contacts.update': '修改系统通讯录中的联系人',
  'contacts.delete': '删除系统通讯录中的联系人',
  'contacts.open': '在通讯录应用中打开新联系人'
};
const priorities: Record<string, string> = {
  none: '无优先级',
  low: '低优先级',
  medium: '中优先级',
  high: '高优先级'
};
const periods: Record<string, string> = {
  day: '每 {{count}} 天',
  week: '每 {{count}} 周',
  month: '每 {{count}} 个月',
  year: '每 {{count}} 年'
};
const text = (value: unknown) =>
  typeof value === 'string' ? value || copy('无') : value === null ? copy('无') : undefined;
const list = (value: unknown) => (Array.isArray(value) ? value.join('、') || undefined : undefined);
const name = (value: unknown) => text(record(value)?.title);

function period({ startAt, endAt, allDay }: RecordValue) {
  if (typeof startAt !== 'string' || typeof endAt !== 'string') return;
  if (!allDay) return `${formatDateTime(startAt)} — ${formatDateTime(endAt)}`;
  // An all-day event names dates in the offset it was given in, and excludes its last date.
  const first = startAt.slice(0, 10);
  const last = new Date(Date.parse(`${endAt.slice(0, 10)}T00:00:00Z`) - 86_400_000)
    .toISOString()
    .slice(0, 10);
  return `${first === last ? first : `${first} — ${last}`} · ${copy('全天')}`;
}
function repeats(value: unknown) {
  const rule = record(value);
  if (!rule) return;
  const every = copy(periods[String(rule.every)] ?? '', { count: Number(rule.interval ?? 1) });
  return [
    every,
    rule.count === undefined ? '' : copy('共 {{count}} 次', { count: Number(rule.count) }),
    rule.until === undefined ? '' : copy('到 {{date}} 为止', { date: String(rule.until) })
  ]
    .filter(Boolean)
    .join('，');
}

/** Every field the call names, because the system application shows only the result. */
const facts = (action: SystemRecordAction, input: RecordValue): [string, string | undefined][] => [
  [action.endsWith('.update') ? '新标题' : '标题', text(input.title)],
  ['时间', period(input)],
  ['截止时间', typeof input.dueAt === 'string' ? formatDateTime(input.dueAt) : text(input.dueAt)],
  ['截止日期', text(input.dueOn)],
  ['状态', input.completed === undefined ? undefined : copy(input.completed ? '已完成' : '未完成')],
  ['重复', repeats(input.repeat)],
  [
    '提醒',
    input.alertMinutesBefore === undefined
      ? undefined
      : input.alertMinutesBefore
        ? copy('提前 {{count}} 分钟', { count: Number(input.alertMinutesBefore) })
        : copy('开始时')
  ],
  [
    '优先级',
    input.priority === undefined ? undefined : copy(priorities[String(input.priority)] ?? '')
  ],
  ['日历', name(input.calendar)],
  ['列表', name(input.list)],
  ['地点', text(input.location)],
  ['备注', text(input.notes)],
  ['单位', text(input.organization)],
  ['电话', list(input.phoneNumbers)],
  ['邮箱', list(input.emailAddresses)],
  ['新增电话', text(input.addPhoneNumber)],
  ['新增邮箱', text(input.addEmailAddress)]
];

export const systemRecordsApproval: ApprovalPresentation = {
  describe({ tool, view, reason }) {
    const action = typeof tool === 'string' && tool.startsWith('os.') ? tool.slice(3) : '';
    if (!Object.hasOwn(systemRecordActions, action)) return;
    const title = titles[action as SystemRecordAction];
    const input = record(view.input);
    if (!title || !input) return;
    const existing = name(input.event) ?? name(input.reminder) ?? name(input.contact);
    const full = facts(action as SystemRecordAction, input).flatMap(([label, value]) =>
      value === undefined ? [] : [`${copy(label)}：${value}`]
    );
    const shown = full.map((line) => clip(line, 120));
    const target = existing ?? text(input.title) ?? text(input.name);
    return {
      inheritMode: true,
      action: copy(title),
      ...(target ? { target } : {}),
      category: action.endsWith('.delete') ? 'delete' : 'edit',
      reason,
      changes: existing ? shown : shown.filter((line) => line !== `${copy('标题')}：${target}`),
      more: 0,
      ...(shown.some((line) => line.endsWith('…'))
        ? { fileContent: full.join('\n'), contentLabel: copy('全部内容') }
        : {}),
      ...(view.truncated ? { unavailable: true } : {})
    };
  }
};
