import type { PersonalTodoChange, TodoTime } from '@keeco/contracts';
import { formatDateTime } from '@keeco/shared/dateTime';
import { interfaceCopy } from '@keeco/shared/interfaceCopy';
import { clip, record } from '@keeco/shared/pluginUI/callValues';
import type { ApprovalPresentation } from '@keeco/shared/pluginUI/callPresentation';
import { todoRepeatLabel, todoStates } from './model';

const SHOWN = 4;
const priorities = {
  none: '无优先级',
  low: '低优先级',
  medium: '中优先级',
  high: '高优先级'
};
const list = (values: string[]) => values.join('、') || interfaceCopy('无');
const when = (time: TodoTime | null, zone?: string) =>
  !time
    ? interfaceCopy('无')
    : time.kind === 'date'
      ? time.value
      : formatDateTime(time.value, zone);

/** Every field the call names, since the card only knows what is asked, not what was there. */
function changeFacts({ completed, details = {}, comment, repeatScope }: PersonalTodoChange) {
  const status =
    details.status ?? (completed === undefined ? undefined : completed ? 'completed' : 'pending');
  const { priority, start, due, timeZone, reminders, recurrence } = details;
  const facts: [string, string | undefined][] = [
    ['状态', status && interfaceCopy(todoStates[status])],
    ['优先级', priority && interfaceCopy(priorities[priority])],
    ['开始时间', start === undefined ? undefined : when(start, timeZone)],
    ['截止时间', due === undefined ? undefined : when(due, timeZone)],
    ['时区', timeZone],
    [
      '提醒',
      reminders &&
        list(
          reminders.map((minutes) =>
            minutes
              ? interfaceCopy('提前 {{count}} 分钟', { count: minutes })
              : interfaceCopy('到期时')
          )
        )
    ],
    [
      '重复',
      recurrence === undefined
        ? undefined
        : recurrence
          ? todoRepeatLabel({ recurrence })
          : interfaceCopy('不重复')
    ],
    ['标签', details.tags && list(details.tags)],
    ['所属清单', details.list === undefined ? undefined : details.list || interfaceCopy('无')],
    [
      '所属项目',
      details.projectId === undefined ? undefined : (details.projectId ?? interfaceCopy('无'))
    ],
    ['关联人员', details.people && list(details.people.map(({ name }) => name))],
    ['子待办', details.subtasks && list(details.subtasks.map(({ title }) => title))],
    ['关联内容', details.links && list(details.links.map(({ label }) => label))],
    [
      '描述',
      details.description === undefined ? undefined : details.description || interfaceCopy('无')
    ],
    ['评论', comment],
    ['重复待办', repeatScope && interfaceCopy(repeatScope === 'future' ? '本次及后续' : '仅本次')]
  ];
  return facts.flatMap(([label, text]) =>
    text === undefined ? [] : [`${interfaceCopy(label)}：${text}`]
  );
}

export const todoChangesApproval: ApprovalPresentation = {
  describe({ tool, view, reason }) {
    const updates = record(view.input)?.updates;
    if (tool !== 'todos.update' || !Array.isArray(updates) || !updates.length) return;
    const changes = updates as PersonalTodoChange[];
    const one = changes.length === 1 ? changes[0] : undefined;
    const full = one
      ? changeFacts(one)
      : changes.map((change) => [change.title, ...changeFacts(change)].join('；'));
    const shown = full.slice(0, one ? full.length : SHOWN).map((line) => clip(line, 120));
    const more = full.length - shown.length;
    return {
      inheritMode: true,
      action: interfaceCopy('修改待办'),
      target: one ? one.title : interfaceCopy('{{count}} 项待办', { count: changes.length }),
      category: 'edit',
      reason,
      changes: shown,
      more,
      ...(more || shown.some((line) => line.endsWith('…'))
        ? { fileContent: full.join('\n'), contentLabel: interfaceCopy('全部修改') }
        : {}),
      ...(view.truncated ? { unavailable: true } : {})
    };
  }
};
