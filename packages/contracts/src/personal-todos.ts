import type { MeetingActionSelection } from './meeting.js';
import { validPersonalTimeZone } from './personal-time-zone.js';
import { z } from 'zod';

const entityId = z.uuid({ version: 'v7' }).refine((value) => value === value.toLowerCase());
export const todoTimeZoneSchema = z.string().min(1).max(100).refine(validPersonalTimeZone);
export const todoTimeSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('date'), value: z.iso.date() }),
  z.strictObject({ kind: z.literal('instant'), value: z.iso.datetime({ offset: true }) })
]);
export const todoRecurrenceSchema = z.strictObject({
  frequency: z.enum(['daily', 'workdays', 'weekly', 'monthly']),
  interval: z.number().int().min(1).max(365),
  weekdays: z.array(z.number().int().min(0).max(6)).max(7),
  until: z.iso.date().nullable(),
  count: z.number().int().min(1).max(10000).nullable()
});
export const todoDetailsSchema = z
  .strictObject({
    description: z.string().max(20000),
    status: z.enum(['pending', 'in-progress', 'completed', 'cancelled']),
    priority: z.enum(['none', 'low', 'medium', 'high']),
    start: todoTimeSchema.nullable(),
    due: todoTimeSchema.nullable(),
    timeZone: todoTimeZoneSchema,
    reminders: z.array(z.number().int().min(0).max(525600)).max(10),
    recurrence: todoRecurrenceSchema.nullable(),
    tags: z.array(z.string().trim().min(1).max(50)).max(20),
    list: z.string().trim().max(100),
    projectId: entityId.nullable(),
    people: z
      .array(z.strictObject({ contactId: entityId, name: z.string().trim().min(1).max(200) }))
      .max(50),
    subtasks: z
      .array(
        z.strictObject({
          id: entityId.optional(),
          title: z.string().trim().min(1).max(500),
          completed: z.boolean()
        })
      )
      .max(200),
    links: z
      .array(
        z
          .strictObject({
            kind: z.enum(['calendar', 'session', 'document', 'attachment', 'url']),
            attachmentSource: z.enum(['catalog', 'upload']).optional(),
            target: z.string().min(1).max(2000),
            label: z.string().trim().min(1).max(500)
          })
          .superRefine((link, ctx) => {
            if (link.attachmentSource && link.kind !== 'attachment')
              ctx.addIssue({ code: 'custom', message: '只有附件可指定文件来源。' });
            if (link.kind === 'url') {
              try {
                if (!['http:', 'https:'].includes(new URL(link.target).protocol)) throw new Error();
              } catch {
                ctx.addIssue({ code: 'custom', message: '请输入 http 或 https 链接。' });
              }
            } else if (!entityId.safeParse(link.target).success)
              ctx.addIssue({ code: 'custom', message: '关联标识无效。' });
          })
      )
      .max(100)
  })
  .superRefine((value, ctx) => {
    if (
      value.start &&
      value.due &&
      (value.start.kind !== value.due.kind ||
        (value.start.kind === 'date'
          ? value.start.value > value.due.value
          : Date.parse(value.start.value) > Date.parse(value.due.value)))
    )
      ctx.addIssue({
        code: 'custom',
        path: ['due'],
        message: '截止时间不能早于开始时间，且时间类型须一致。'
      });
    if ((value.reminders.length || value.recurrence) && !value.due)
      ctx.addIssue({ code: 'custom', path: ['due'], message: '提醒和重复需要截止时间。' });
    if (
      new Set(value.subtasks.flatMap((item) => (item.id ? [item.id] : []))).size !==
      value.subtasks.filter((item) => item.id).length
    )
      ctx.addIssue({ code: 'custom', path: ['subtasks'], message: '子待办不能重复。' });
  });
export type TodoDetails = z.infer<typeof todoDetailsSchema>;
export type TodoTime = z.infer<typeof todoTimeSchema>;
export function emptyTodoDetails(timeZone = 'Asia/Shanghai'): TodoDetails {
  return {
    description: '',
    status: 'pending',
    priority: 'none',
    start: null,
    due: null,
    timeZone,
    reminders: [],
    recurrence: null,
    tags: [],
    list: '',
    projectId: null,
    people: [],
    subtasks: [],
    links: []
  };
}
export const personalTodoCreateSchema = z.strictObject({
  title: z.string().trim().min(1).max(500),
  commandKey: z.string().min(1).max(200),
  details: todoDetailsSchema.optional()
});
export const personalTodoUpdateSchema = z.strictObject({
  title: z.string().trim().min(1).max(500),
  completed: z.boolean(),
  expectedRevision: z.number().int().positive(),
  details: todoDetailsSchema.optional(),
  comment: z
    .strictObject({
      text: z.string().trim().min(1).max(5000),
      commandKey: z.string().min(1).max(200)
    })
    .optional(),
  repeatScope: z.enum(['this', 'future']).optional()
});
/** One entry of a batch: only what it names changes, and the rest is kept from that revision. */
export const personalTodoChangeSchema = z.strictObject({
  id: entityId,
  expectedRevision: z.number().int().positive(),
  title: personalTodoUpdateSchema.shape.title.describe(
    'The current title, or the new one to rename it.'
  ),
  completed: z.boolean().optional(),
  details: z.strictObject(todoDetailsSchema.shape).partial().optional(),
  comment: z.string().trim().min(1).max(5000).optional(),
  repeatScope: personalTodoUpdateSchema.shape.repeatScope
});
export type PersonalTodoChange = z.infer<typeof personalTodoChangeSchema>;
export const personalTodoChangesSchema = z
  .array(personalTodoChangeSchema)
  .min(1)
  .max(50)
  .refine((changes) => new Set(changes.map(({ id }) => id)).size === changes.length, {
    message: '同一条待办在一批里只能出现一次。'
  });
export const personalTodoRemoveSchema = z.strictObject({
  expectedRevision: z.number().int().positive()
});
export interface TodoActivity {
  id: string;
  kind: 'created' | 'updated' | 'completed' | 'reopened' | 'cancelled' | 'comment' | 'shared';
  actorAccountId?: string;
  actorName?: string;
  at: string;
  text: string;
}
/** Receipt issued by the source-checked human confirmation command. */
export interface TodoMeetingAction extends MeetingActionSelection {
  originRevision: number;
  originIndex: number;
}
export interface PersonalTodo {
  meetingAction?: TodoMeetingAction;
  sharing?: import('./todo-sharing.js').TodoSharing;
  id: string;
  title: string;
  completed: boolean;
  revision: number;
  createdAt: string;
  updatedAt: string;
  details?: TodoDetails;
  activity?: TodoActivity[];
  series?: { rootId: string; index: number; nextId?: string };
}
export interface PersonalTodoPage {
  todos: PersonalTodo[];
  nextCursor?: string;
  /** Everything the owner has, not only this page. */
  total?: number;
}
