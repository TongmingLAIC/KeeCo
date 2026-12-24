import type { FastifyInstance, FastifyRequest } from 'fastify';
import { isEntityId } from '@keeco/ids';
import { accountTodoCommandSchema, internalTodoCreateSchema } from '@keeco/contracts';
import { RouteError, type HostRoute } from '@keeco/contracts/host-route';
import type {
  PersonalTodoRouteContext,
  PersonalTodoRoutePort,
  SharedTasks
} from '@keeco/plugins/composition/libraries/tasks';
import taskProviders, {
  type TaskProvider
} from '@keeco/plugins/composition/bindings/personal.tasks';
import { optionalProvider } from '@keeco/plugins/composition/libraries/provider';
import { z } from 'zod';
import { mountHostRoutes, type HostRouteMount } from './host-routes.js';
export const taskProvider = () => optionalProvider<TaskProvider>(taskProviders, 'personal.tasks');

type TodoOperation = z.infer<typeof accountTodoCommandSchema>['action'];

export function todoCommandPermissions(
  operation: TodoOperation,
  body?: unknown
): readonly string[] {
  switch (operation) {
    case 'create':
      return body &&
        typeof body === 'object' &&
        'members' in body &&
        Array.isArray(body.members) &&
        body.members.length
        ? ['todos.create', 'todos.update']
        : ['todos.create'];
    case 'update':
    case 'share':
      return ['todos.update'];
    case 'delete':
      return ['todos.delete'];
    case 'notifications':
      return ['todos.read', 'notifications.read'];
    case 'notification-read':
      return ['todos.read', 'notifications.markRead'];
    case 'list':
    case 'get':
    case 'people':
    case 'capabilities':
      return ['todos.read'];
  }
}

interface TodoRouteContext extends PersonalTodoRouteContext {
  readonly subjectId: string;
  admitted<T>(
    command: TodoOperation,
    body: unknown,
    action: (todos: PersonalTodoRoutePort) => Promise<T>
  ): Promise<T>;
}

const todoAccess = Symbol('personalTodoAccess');

/** Internal adapters enter the very same human policy and invocation as the HTTP routes. */
export async function personalTodoAccess(request: FastifyRequest, subjectId: string) {
  const context =
    request.server.getDecorator<HostRouteMount<TodoRouteContext>['context']>(todoAccess);
  const caller = await context(request);
  if (caller.subjectId !== subjectId)
    throw new RouteError(403, 'todo_owner_changed', '请重新登录。');
  return {
    list: (cursor?: string) =>
      caller.admitted('list', undefined, (port) => port.list(cursor)) as Promise<
        import('@keeco/contracts').PersonalTodoPage
      >,
    get: (id: string) =>
      caller.admitted('get', undefined, (port) => port.get(id)) as Promise<
        import('@keeco/contracts').PersonalTodo
      >,
    linked: (url: string) =>
      caller.admitted('get', undefined, (port) => port.linked('url', url)) as Promise<
        import('@keeco/contracts').PersonalTodoPage
      >,
    update: (id: string, input: Parameters<PersonalTodoRoutePort['update']>[1]) =>
      caller.admitted('update', input, (port) => port.update(id, input))
  };
}

/** The to-dos of accounts that share them. A device serves its own through the plugin. */
export function registerPersonalTodoRoutes(
  app: FastifyInstance,
  options: {
    shared: SharedTasks;
    reminders: boolean;
    withMeetingAction: import('./session-meetings.js').SessionMeetings['withAction'];
    withPolicy: <T>(
      request: FastifyRequest,
      capabilities: readonly string[],
      action: () => Promise<T>
    ) => Promise<T>;
    subjectId: (request: FastifyRequest) => string | undefined;
  }
) {
  const tasks = taskProvider();
  if (!tasks) return;
  const { routes: personalTodoRoutes, invalid, refusal } = tasks;
  function failure(error: unknown): RouteError {
    const response = refusal(error);
    if (!response) throw error;
    return response;
  }
  const { shared, withPolicy, withMeetingAction } = options;
  const capabilitiesRoute: HostRoute<TodoRouteContext> = {
    method: 'GET',
    path: '/api/v1/personal-todos/capabilities',
    operation: 'todo.capabilities',
    handler: (ctx) =>
      ctx.admitted('capabilities', undefined, async (todos) => {
        await todos.list();
        return {
          reminders: options.reminders ? 'in-app' : 'unavailable',
          systemReminders: false,
          assignment: true,
          externalTasks: false
        };
      })
  };
  const mount: HostRouteMount<TodoRouteContext> = {
    context(request) {
      const subjectId = options.subjectId(request);
      if (!subjectId) throw new RouteError(401, 'authentication_required', '请先登录。');
      const port: PersonalTodoRoutePort = {
        list: async (cursor) => shared.list(subjectId, cursor),
        linked: async (kind, target) => shared.linked(subjectId, kind, target),
        get: async (id) => shared.get(subjectId, id),
        create: async (input, source) => shared.create(subjectId, input, source),
        update: async (id, input) => shared.update(subjectId, id, input),
        remove: async (id, expectedRevision) => shared.remove(subjectId, id, expectedRevision)
      };
      return {
        subjectId,
        createInput: internalTodoCreateSchema,
        admitted: async (command, body, action) =>
          withPolicy(request, todoCommandPermissions(command, body), () => action(port)),
        fromMeeting: (selection, consume) =>
          withMeetingAction(request, subjectId, selection, consume)
      };
    },
    invalid,
    failure,
    refusal: (error) => ({ error: { code: error.code, message: error.message } })
  };
  app.decorate(todoAccess, mount.context);
  mountHostRoutes(app, [capabilitiesRoute], mount);
  mountHostRoutes(app, personalTodoRoutes, mount);
  mountHostRoutes(
    app,
    [
      {
        method: 'GET',
        path: '/api/v1/personal-todos/people',
        operation: 'todo.people',
        handler: (ctx, { query }) =>
          ctx.admitted('people', undefined, async () => {
            const p = z
              .strictObject({
                query: z.string().max(200).default(''),
                accountId: z.string().refine(isEntityId).optional()
              })
              .parse(query);
            return shared.people(ctx.subjectId, p.query, p.accountId);
          })
      },
      {
        method: 'POST',
        path: '/api/v1/personal-todos/:id/share',
        operation: 'todo.share',
        handler: (ctx, { params, body }) =>
          ctx.admitted('share', body, async () => {
            const { id } = z.object({ id: z.string().refine(isEntityId) }).parse(params);
            return { todo: await shared.share(ctx.subjectId, id, body) };
          })
      }
    ],
    mount
  );
}
