import { formatDateTime } from '@keeco/shared/dateTime';
import {
  emptyTodoDetails,
  todoDate,
  todoDueInstant,
  todoWallTime,
  type PersonalTodo,
  type TodoDetails
} from '@keeco/contracts';
export const todoStates = {
  pending: '未开始',
  'in-progress': '进行中',
  completed: '已完成',
  cancelled: '已取消'
};
export const todoPriorities = { none: '无优先级', low: '低', medium: '中', high: '高' };
export function detailsOf(todo: PersonalTodo) {
  return (
    todo.details ?? {
      ...emptyTodoDetails(),
      status: todo.completed ? ('completed' as const) : ('pending' as const)
    }
  );
}
export function dueLabel(todo: PersonalTodo) {
  const d = detailsOf(todo);
  if (!d.due) return '';
  return d.due.kind === 'date' ? d.due.value : formatDateTime(d.due.value, d.timeZone);
}
export function completedToday(todo: PersonalTodo, now = new Date()) {
  if (!todo.completed) return false;
  const completion = todo.activity?.findLast((event) => event.kind === 'completed');
  if (!completion) return false;
  const { timeZone } = detailsOf(todo);
  return (
    todoDate({ kind: 'instant', value: completion.at }, timeZone) ===
    todoDate({ kind: 'instant', value: now.toISOString() }, timeZone)
  );
}
export function todoGroup(todo: PersonalTodo, now = new Date()) {
  const d = detailsOf(todo);
  if (d.status === 'completed') return '已完成';
  if (d.status === 'cancelled') return '已取消';
  if (!d.due) return '未设时间';
  const due = todoDueInstant(d)!;
  if (Date.parse(due) < now.getTime()) return '已逾期';
  if (
    todoDate(d.due, d.timeZone) ===
    todoDate({ kind: 'instant', value: now.toISOString() }, d.timeZone)
  )
    return '今天';
  return '即将到期';
}
export function todoGroupHeading(group: string) {
  return group === '已逾期' ? '逾期' : group;
}
function shiftDay(day: string, days: number) {
  const [year, month, date] = day.split('-').map(Number);
  return new Date(Date.UTC(year!, (month ?? 1) - 1, (date ?? 1) + days)).toISOString().slice(0, 10);
}
function monthDay(day: string) {
  const [, month, date] = day.split('-');
  return `${Number(month)}月${Number(date)}日`;
}
export function todoWhen(details: TodoDetails, now = new Date()) {
  if (!details.due) return '';
  const day = todoDate(details.due, details.timeZone);
  const today = todoDate({ kind: 'instant', value: now.toISOString() }, details.timeZone);
  const clock =
    details.due.kind === 'instant'
      ? todoWallTime(details.due.value, details.timeZone).slice(11, 16)
      : '';
  const prefix =
    day === today
      ? clock
        ? ''
        : '今天'
      : day === shiftDay(today, -1)
        ? '昨天'
        : day === shiftDay(today, 1)
          ? '明天'
          : monthDay(day);
  return [prefix, clock].filter(Boolean).join(' ');
}
const weekdays = ['日', '一', '二', '三', '四', '五', '六'];
export function todoRepeatLabel(details: Pick<TodoDetails, 'recurrence'>) {
  const rule = details.recurrence;
  if (!rule) return '';
  const weekday =
    rule.frequency === 'weekly' && rule.weekdays.length === 1
      ? weekdays[rule.weekdays[0]!]
      : undefined;
  const { interval } = rule;
  if (interval > 1) {
    const unit = { daily: '天', workdays: '个工作日', weekly: '周', monthly: '个月' }[
      rule.frequency
    ];
    return `每 ${interval} ${unit}重复${weekday ? `（周${weekday}）` : ''}`;
  }
  if (weekday) return `每周${weekday}`;
  return { daily: '每天重复', workdays: '工作日重复', weekly: '每周重复', monthly: '每月重复' }[
    rule.frequency
  ];
}
export function todoListMeta(
  todo: PersonalTodo,
  options: { now?: Date; projectName?: string; omitUndated?: boolean } = {}
) {
  const now = options.now ?? new Date();
  const details = detailsOf(todo);
  const when = todoWhen(details, now);
  const facts = [
    details.subtasks.length
      ? `子待办 ${details.subtasks.filter((item) => item.completed).length}/${details.subtasks.length}`
      : '',
    options.projectName ?? '',
    details.priority === 'high' ? '高优先级' : '',
    details.list,
    details.people.length === 1
      ? `关联人员: ${details.people[0]!.name}`
      : details.people.map((person) => person.name).join('、'),
    todoRepeatLabel(details),
    todo.sharing?.role === 'assignee'
      ? '我负责'
      : todo.sharing?.role === 'participant'
        ? '参与'
        : ''
  ].filter(Boolean);
  const undated = !when && facts.length > 0 && !options.omitUndated ? '未设时间' : '';
  return {
    text: [when, undated, ...facts].filter(Boolean).slice(0, 3).join(' · '),
    alert: todoGroup(todo, now) === '已逾期' || details.priority === 'high'
  };
}
