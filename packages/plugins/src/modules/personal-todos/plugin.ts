import {
  personalTodoCreateSchema,
  type ApplicationInvocation,
  type MeetingActionPosition,
  type MeetingActionSelection,
  type MeetingDigest,
  type PersonalTodo,
  type Principal
} from '@keeco/contracts';
import type { HostRoute } from '@keeco/contracts/host-route';
import {
  definePlugin,
  type Call,
  type Jobs,
  type PluginSql,
  type Storage
} from '@keeco/kernel-api';
import { applyPersonalTodosSchema } from '@keeco/local-schema';
import type { ShippedPlugin } from '@keeco/plugin-platform/kernel';
import type { PersonalTodoRouteContext } from '../../libraries/tasks.js';
import {
  TodoError,
  TodoRepository,
  todoDetailsMigration,
  todoInitialMigration,
  todoPendingRemindersIndexMigration,
  type TodoRow
} from './repository.js';
import { todoReminderContent, todoReminders } from './reminders.js';
import { personalTodoRefusal, personalTodoRoutes } from './routes.js';
import { PersonalTodos, writeTodos } from './service.js';
import { localTodos, personalTodoToolsFor, runPersonalTodoTool } from './tools.js';

const REMIND = 'todos.remind';
const PLAN = 'todos.plan-reminders';
const planKey = (id: string) => `reminder:${id}`;
type Tail<Method> = Method extends (owner: string, ...rest: infer Rest) => unknown ? Rest : never;

/** What a person's own device offers for them. */
const capabilities: HostRoute<PersonalTodoRouteContext> = {
  method: 'GET',
  path: '/api/v1/personal-todos/capabilities',
  operation: 'todo.capabilities',
  capability: 'todos.read',
  handler: (ctx) =>
    ctx.admitted('list', undefined, async (todos) => {
      await todos.list();
      return {
        reminders: 'in-app',
        systemReminders: false,
        assignment: false,
        externalTasks: false
      };
    })
};
const localRoutes = [capabilities, ...personalTodoRoutes];

export const todosRelease: ShippedPlugin = {
  packageKey: '@keeco/plugins/todos',
  tables: ['personal_todos'],
  notificationKeys: 'todo',
  migrate: (database) =>
    applyPersonalTodosSchema(database, todoInitialMigration, todoDetailsMigration, [
      todoPendingRemindersIndexMigration
    ]),
  tools: personalTodoToolsFor(localTodos),
  routes: localRoutes.map(({ method, path, operation, capability }) => ({
    method,
    path,
    operation,
    ...(capability ? { capability } : {})
  }))
};

export interface TodoHost {
  /** Enters the plugin for another plugin that reads or changes the owner's to-dos. */
  enter<T>(
    invocation: Exclude<ApplicationInvocation, { kind: 'agent' }>,
    permission: string,
    work: (call: Call) => Promise<T>
  ): Promise<T>;
  /** Reads an action point of a meeting as this person, and holds it until `consume` settles. */
  meetingAction<T>(
    principal: Principal,
    selection: MeetingActionSelection,
    consume: (point: MeetingDigest['actions'][number], origin: MeetingActionPosition) => Promise<T>
  ): Promise<T>;
}

export function createTodosPlugin(host: TodoHost) {
  let kernel: { storage: Storage; jobs: Jobs } | undefined;
  const repository = (sql: PluginSql, wrote?: (ids: readonly string[]) => void) => {
    const query = async (text: string, values: (string | number)[]) => [
      ...(await sql.query<TodoRow>(text.replace(/\bsubject_id\b/g, sql.ownerColumn), values))
    ];
    return new TodoRepository(query, (statements) => writeTodos(query, statements), wrote);
  };
  /** Plans the first reminder after `since`, or none. */
  const plan = async (jobs: Jobs, call: Call, todo: PersonalTodo, since = -Infinity) => {
    const next = todoReminders(todo).find(({ at }) => at > since);
    if (next)
      await jobs.schedule(call, {
        job: REMIND,
        key: planKey(todo.id),
        payload: { id: todo.id },
        when: { at: new Date(next.at).toISOString() }
      });
    else await jobs.cancel(call, planKey(todo.id));
  };

  /** One transaction on the caller's to-dos. The reminders it changes are planned with it. */
  const within = async <T>(
    call: Call,
    action: (todos: TodoRepository, owner: string) => Promise<T>
  ): Promise<T> => {
    if (!kernel) throw new Error('todos_invocation_unavailable');
    const { storage, jobs } = kernel;
    return storage.transaction(call, async (sql) => {
      const written = new Set<string>();
      const todos = repository(sql, (ids) => ids.forEach((id) => written.add(id)));
      const result = await action(todos, sql.owner);
      for (const id of written) {
        const todo = await todos.find(sql.owner, id);
        if (todo) await plan(jobs, call, todo);
        else await jobs.cancel(call, planKey(id));
      }
      return result;
    });
  };
  const service = new PersonalTodos({
    abi: 'keeco-todos-local-v1',
    admitted: async (invocation, ownerId, permission, action) => {
      if (invocation.kind === 'agent') throw new Error('todos_invocation_unavailable');
      return host.enter(invocation, permission, (call) =>
        within(call, (todos, owner) => {
          if (owner !== ownerId) throw new TodoError(403, '当前设备无权访问此待办。');
          return action(todos);
        })
      );
    },
    async probe() {
      if (!kernel) throw new Error('todos_host_unavailable');
    }
  });
  const portOf = (call: Call) => ({
    list: (cursor?: string) => within(call, (todos, owner) => todos.list(owner, cursor)),
    linked: (kind: string, target: string) =>
      within(call, (todos, owner) => todos.linked(owner, kind, target)),
    get: (id: string) => within(call, (todos, owner) => todos.get(owner, id)),
    create: (...[input, source]: Tail<TodoRepository['create']>) =>
      within(call, (todos, owner) => todos.create(owner, input, source)),
    update: (...args: Tail<TodoRepository['update']>) =>
      within(call, (todos, owner) => todos.update(owner, ...args)),
    updateMany: (...args: Tail<TodoRepository['updateMany']>) =>
      within(call, (todos, owner) => todos.updateMany(owner, ...args)),
    remove: (...args: Tail<TodoRepository['remove']>) =>
      within(call, (todos, owner) => todos.remove(owner, ...args))
  });

  const plugin = definePlugin({
    name: 'keeco-personal-todos',
    inject: ['storage', 'jobs', 'notifications', 'tools', 'routes'],
    apply({ storage, jobs, notifications, tools, routes, effect }) {
      effect(() => {
        kernel = { storage, jobs };
        return () => (kernel = undefined);
      });
      for (const { id } of todosRelease.tools!)
        tools.bind(id, (input, call) => runPersonalTodoTool(id, input, call.key, portOf(call)));
      routes.mount(
        localRoutes.map((route) => ({
          ...route,
          handler: async (call: Call, input) => {
            try {
              return await route.handler(
                {
                  createInput: personalTodoCreateSchema,
                  admitted: (_command, _body, action) => action(portOf(call)),
                  fromMeeting: (selection, consume) =>
                    host.meetingAction(call.principal, selection, consume)
                },
                input
              );
            } catch (error) {
              throw personalTodoRefusal(error) ?? error;
            }
          }
        }))
      );
      jobs.define(
        REMIND,
        async (job) => {
          const { id } = job.payload as { id: string };
          const now = Date.now();
          const sent = await storage.transaction(job, (sql) => repository(sql).find(sql.owner, id));
          if (!sent) return;
          for (const { key, at } of todoReminders(sent))
            if (at <= now) await notifications.send(job, { key, ...todoReminderContent(sent) });
          await storage.transaction(job, async (sql) => {
            // The write holds the row, so a change made meanwhile plans after this one.
            await sql.query(
              `UPDATE personal_todos SET revision = revision WHERE ${sql.ownerColumn} = ? AND id = ?`,
              [sql.owner, id]
            );
            const todo = await repository(sql).find(sql.owner, id);
            if (todo)
              await plan(jobs, job, todo, todo.revision === sent.revision ? now : undefined);
          });
        },
        { permission: 'todos.read' }
      );
      // Reminders set before the plugin kept plans, or restored from a backup, are planned here.
      jobs.define(
        PLAN,
        async (job) => {
          let cursor: string | undefined;
          do
            cursor = await storage.transaction(job, async (sql) => {
              const page = await repository(sql).listOpen(sql.owner, cursor);
              for (const todo of page.todos)
                if (todoReminders(todo).length) await plan(jobs, job, todo);
              return page.nextCursor;
            });
          while (cursor);
        },
        { permission: 'todos.read', everyMinutes: 24 * 60 }
      );
    }
  });
  return { plugin, service };
}
