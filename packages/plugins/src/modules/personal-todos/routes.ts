import {
  emptyTodoDetails,
  meetingActionSelectionSchema,
  personalTodoCreateSchema,
  personalTodoRemoveSchema,
  personalTodoUpdateSchema,
  todoTimeZoneSchema,
  type MeetingActionPosition,
  type MeetingActionSelection,
  type MeetingDigest,
  type TodoMeetingAction,
  type internalTodoCreateSchema
} from '@keeco/contracts';
import { RouteError, type HostRoute } from '@keeco/contracts/host-route';
import { isEntityId } from '@keeco/ids';
import { z } from 'zod';
import { TodoError } from './repository.js';

export type PersonalTodoRouteCommand = 'list' | 'get' | 'create' | 'update' | 'delete';

/** The caller's todos, already bound to the caller. */
export interface PersonalTodoRoutePort {
  list(cursor?: string): Promise<unknown>;
  linked(kind: string, target: string): Promise<unknown>;
  get(id: string): Promise<unknown>;
  create(
    input: z.infer<typeof internalTodoCreateSchema>,
    source?: TodoMeetingAction
  ): Promise<unknown>;
  update(id: string, input: z.infer<typeof personalTodoUpdateSchema>): Promise<unknown>;
  remove(id: string, expectedRevision: number): Promise<unknown>;
}

export interface PersonalTodoRouteContext {
  /** The create body this host accepts. */
  readonly createInput: typeof personalTodoCreateSchema | typeof internalTodoCreateSchema;
  /**
   * Runs the action under the host's policy for the command. Input is parsed
   * inside the action, so a refused caller never learns whether it was valid.
   */
  admitted<T>(
    command: PersonalTodoRouteCommand,
    body: unknown,
    action: (todos: PersonalTodoRoutePort) => Promise<T>
  ): Promise<T>;
  /** Resolves the selected meeting action point the caller may read. */
  fromMeeting?<T>(
    selection: MeetingActionSelection,
    consume: (point: MeetingDigest['actions'][number], origin: MeetingActionPosition) => Promise<T>
  ): Promise<T>;
}

const listQuery = z.strictObject({ cursor: z.string().refine(isEntityId).optional() });
const todoParams = z.object({ id: z.string().refine(isEntityId) });
const linkParams = z.object({
  kind: z.enum(['calendar', 'session', 'document', 'attachment']),
  target: z.string().refine(isEntityId)
});

type Route = HostRoute<PersonalTodoRouteContext>;

const meetingTodoInput = z.strictObject({
  fromMeeting: meetingActionSelectionSchema,
  title: personalTodoCreateSchema.shape.title.optional(),
  acceptance: personalTodoCreateSchema.shape.title.optional(),
  confirmedDue: z.strictObject({ date: z.iso.date(), timeZone: todoTimeZoneSchema }).optional()
});

export const listPersonalTodosRoute = {
  method: 'GET',
  path: '/api/v1/personal-todos',
  operation: 'todo.list' as const,
  capability: 'todos.read',
  handler: (ctx, { query }) =>
    ctx.admitted('list', undefined, async (todos) => todos.list(listQuery.parse(query).cursor))
} satisfies Route;

export const createPersonalTodoRoute = {
  method: 'POST',
  path: '/api/v1/personal-todos',
  operation: 'todo.create' as const,
  capability: 'todos.create',
  handler: (ctx, { body }) =>
    ctx.admitted('create', body, async (todos) => {
      if (!body || typeof body !== 'object' || !('fromMeeting' in body))
        return { todo: await todos.create(ctx.createInput.parse(body)) };
      const { fromMeeting, title, acceptance, confirmedDue } = meetingTodoInput.parse(body);
      if (!ctx.fromMeeting) throw new TodoError(503, '会议服务暂不可用。');
      const { sessionId, meetingId, revision, index } = fromMeeting;
      const todo = await ctx.fromMeeting(fromMeeting, (point, origin) =>
        todos.create(
          {
            commandKey: `meeting-action:${meetingId}:${origin.revision}:${origin.index}`,
            title:
              title ??
              point.text
                .trim()
                .slice(0, 500)
                .replace(/[\uD800-\uDBFF]$/, ''),
            details: {
              ...emptyTodoDetails(confirmedDue?.timeZone),
              due: confirmedDue ? { kind: 'date', value: confirmedDue.date } : null,
              subtasks: acceptance ? [{ title: acceptance, completed: false }] : [],
              description: [
                point.text,
                point.owner && `会议负责人：${point.owner}`,
                point.due && `会议期限：${point.due}`,
                `转写：${point.sources.join('、')}`
              ]
                .filter(Boolean)
                .join('\n'),
              links: [{ kind: 'session', target: sessionId, label: '原会议记录' }]
            }
          },
          {
            sessionId,
            meetingId,
            revision,
            index,
            originRevision: origin.revision,
            originIndex: origin.index
          }
        )
      );
      return { todo };
    })
} satisfies Route;

export const linkedPersonalTodosRoute = {
  method: 'GET',
  path: '/api/v1/personal-todos/links/:kind/:target',
  operation: 'todo.links' as const,
  capability: 'todos.read',
  handler: (ctx, { params }) =>
    ctx.admitted('get', undefined, async (todos) => {
      const { kind, target } = linkParams.parse(params);
      return todos.linked(kind, target);
    })
} satisfies Route;

export const getPersonalTodoRoute = {
  method: 'GET',
  path: '/api/v1/personal-todos/:id',
  operation: 'todo.get' as const,
  capability: 'todos.read',
  handler: (ctx, { params }) =>
    ctx.admitted('get', undefined, async (todos) => ({
      todo: await todos.get(todoParams.parse(params).id)
    }))
} satisfies Route;

export const removePersonalTodoRoute = {
  method: 'POST',
  path: '/api/v1/personal-todos/:id/delete',
  operation: 'todo.delete' as const,
  capability: 'todos.delete',
  handler: (ctx, { params, body }) =>
    ctx.admitted('delete', body, async (todos) => {
      const { id } = todoParams.parse(params);
      return todos.remove(id, personalTodoRemoveSchema.parse(body).expectedRevision);
    })
} satisfies Route;

export const updatePersonalTodoRoute = {
  method: 'POST',
  path: '/api/v1/personal-todos/:id',
  operation: 'todo.update' as const,
  capability: 'todos.update',
  handler: (ctx, { params, body }) =>
    ctx.admitted('update', body, async (todos) => {
      const { id } = todoParams.parse(params);
      return { todo: await todos.update(id, personalTodoUpdateSchema.parse(body)) };
    })
} satisfies Route;

export const personalTodoRoutes = [
  listPersonalTodosRoute,
  createPersonalTodoRoute,
  linkedPersonalTodosRoute,
  getPersonalTodoRoute,
  removePersonalTodoRoute,
  updatePersonalTodoRoute
];

export const personalTodoInvalid = () =>
  new RouteError(400, 'todo_invalid', '请输入有效的待办内容。');

/** The refusal every host answers for a failure the todo owner names, else null. */
export function personalTodoRefusal(error: unknown): RouteError | null {
  if (error instanceof z.ZodError) return personalTodoInvalid();
  if (error instanceof TodoError)
    return new RouteError(error.status, 'todo_conflict', error.message);
  if (
    error instanceof Error &&
    'statusCode' in error &&
    ('todoPublicMessage' in error || 'applicationPublicMessage' in error)
  )
    return new RouteError(
      Number(error.statusCode),
      'todos_access_denied',
      String(
        'todoPublicMessage' in error ? error.todoPublicMessage : error.applicationPublicMessage
      )
    );
  return null;
}
