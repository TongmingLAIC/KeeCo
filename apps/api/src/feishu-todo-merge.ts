import { isDeepStrictEqual as equal } from 'node:util';
import { z } from 'zod';
import {
  personalTodoUpdateSchema,
  todoTimeSchema,
  type PersonalTodo,
  type TodoTime
} from '@keeco/contracts';

const taskLink =
  /^https:\/\/applink\.feishu\.cn\/client\/todo\/detail\?guid=([A-Za-z0-9_-]{1,100})&mode=app$/;
const timestamp = z.string().regex(/^(0|\d{13})$/);
const taskTime = z.object({ timestamp, is_all_day: z.boolean() });
const user = z.object({ id: z.string().min(1), type: z.literal('user') });
const task = z.object({
  guid: z.string(),
  summary: z
    .string()
    .min(1)
    .max(500)
    .refine((value) => value === value.trim()),
  creator: user,
  members: z.array(user),
  tasklists: z.array(z.unknown()).optional(),
  parent_task_guid: z.string().optional(),
  repeat_rule: z.string().optional(),
  reminders: z.array(z.unknown()).optional(),
  completed_at: timestamp,
  updated_at: timestamp,
  due: taskTime.optional(),
  start: taskTime.optional()
});

export const snapshot = z.strictObject({
  title: z.string().min(1).max(500),
  completed: z.boolean(),
  due: todoTimeSchema.nullable()
});
export type Snapshot = z.infer<typeof snapshot>;
export const fields = ['title', 'completed', 'due'] as const;
type Field = (typeof fields)[number];
export type Choice = Partial<Record<Field, 'local' | 'feishu'>>;

export const taskUrl = (guid: string) =>
  'https://applink.feishu.cn/client/todo/detail?guid=' + guid + '&mode=app';

export function linkedTasks(todo: PersonalTodo) {
  return (
    todo.details?.links.flatMap((link) => {
      const guid = link.kind === 'url' && taskLink.exec(link.target)?.[1];
      return guid ? [guid] : [];
    }) ?? []
  );
}

export function eligible(todo: PersonalTodo, owner: string) {
  return (
    todo.details &&
    !todo.series &&
    !todo.details.recurrence &&
    todo.details.status !== 'cancelled' &&
    !todo.details.people.length &&
    !todo.details.projectId &&
    (!todo.sharing ||
      (todo.sharing.role === 'owner' &&
        todo.sharing.ownerAccountId === owner &&
        !todo.sharing.members.length)) &&
    linkedTasks(todo).length === 1
  );
}

export function restoreLinkPatch(todo: PersonalTodo, owner: string, guid: string) {
  const details = todo.details;
  if (
    !details ||
    details.links.some((link) => {
      if (link.kind !== 'url') return false;
      const url = URL.parse(link.target);
      // A noncanonical Feishu task link is ambiguous, not a missing link.
      return url?.hostname === 'applink.feishu.cn' && url.pathname.startsWith('/client/todo/');
    })
  )
    return;
  const restored = {
    ...details,
    links: [...details.links, { kind: 'url' as const, target: taskUrl(guid), label: '飞书任务' }]
  };
  if (!eligible({ ...todo, details: restored }, owner)) return;
  const update = personalTodoUpdateSchema.safeParse({
    title: todo.title,
    completed: todo.completed,
    expectedRevision: todo.revision,
    details: restored
  });
  if (update.success) return update.data;
}

export function localValues(todo: PersonalTodo): Snapshot {
  const due = todo.details!.due;
  return snapshot.parse({
    title: todo.title,
    completed: todo.completed,
    due:
      due?.kind === 'instant' ? { kind: 'instant', value: new Date(due.value).toISOString() } : due
  });
}

function readTime(time: z.infer<typeof taskTime> | undefined): TodoTime | null {
  if (!time || time.timestamp === '0') return null;
  const instant = new Date(Number(time.timestamp)).toISOString();
  if (!time.is_all_day) return { kind: 'instant', value: instant };
  if (!instant.endsWith('T00:00:00.000Z')) throw Error('invalid_day');
  return { kind: 'date', value: instant.slice(0, 10) };
}

export function readRemote(output: unknown, guid: string, subject: string) {
  const { task: t } = z.object({ task }).parse(output);
  if (
    t.guid !== guid ||
    t.creator.id !== subject ||
    t.members.some((member) => member.id !== subject) ||
    t.tasklists?.length ||
    t.parent_task_guid ||
    t.repeat_rule
  )
    throw Error('task_not_personal');
  return {
    updated: t.updated_at,
    reminders: !!t.reminders?.length,
    start: readTime(t.start),
    values: snapshot.parse({
      title: t.summary,
      completed: t.completed_at !== '0',
      due: readTime(t.due)
    })
  };
}

/** Merge independently so choosing one conflict never discards an unrelated edit. */
export function compare(local: Snapshot, remote: Snapshot, base?: Snapshot, choice: Choice = {}) {
  const conflicts: Field[] = [];
  function choose<K extends Field>(key: K): Snapshot[K] {
    if (equal(local[key], remote[key])) return local[key];
    if (base && equal(local[key], base[key])) return remote[key];
    if (base && equal(remote[key], base[key])) return local[key];
    if (!choice[key]) conflicts.push(key);
    return choice[key] === 'feishu' ? remote[key] : local[key];
  }
  const merged = { title: choose('title'), completed: choose('completed'), due: choose('due') };
  return { merged, conflicts };
}

export function localPatch(todo: PersonalTodo, target: Snapshot) {
  const local = localValues(todo);
  if (equal(local, target)) return;
  const details = todo.details!;
  return personalTodoUpdateSchema.parse({
    title: target.title,
    completed: target.completed,
    expectedRevision: todo.revision,
    details: {
      ...details,
      due: equal(local.due, target.due) ? details.due : target.due,
      status: target.completed ? 'completed' : todo.completed ? 'pending' : details.status
    }
  });
}

export function remotePatch(remote: ReturnType<typeof readRemote>, target: Snapshot) {
  const patch: Record<string, unknown> = {};
  if (remote.values.title !== target.title) patch.summary = target.title;
  if (remote.values.completed !== target.completed)
    patch.completed_at = target.completed ? String(Date.now()) : '0';
  if (!equal(remote.values.due, target.due)) {
    const due = target.due;
    if (
      (!due && remote.reminders) ||
      (due &&
        remote.start &&
        (due.kind !== remote.start.kind || Date.parse(due.value) < Date.parse(remote.start.value)))
    )
      throw Error('unsafe_deadline');
    patch.due = {
      timestamp: timestamp.parse(due ? String(Date.parse(due.value)) : '0'),
      is_all_day: due?.kind === 'date'
    };
  }
  if (Object.keys(patch).length) return { task: patch, update_fields: Object.keys(patch) };
}
