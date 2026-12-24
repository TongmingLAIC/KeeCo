import type { ApplicationInvocation, PersonalTodo } from '@keeco/contracts';
import {
  definePlugin,
  type Call,
  type Jobs,
  type PluginSql,
  type Storage
} from '@keeco/kernel-api';
import { applyPersonalTodosSchema } from '@keeco/local-schema';
import type { ShippedPlugin } from '@keeco/plugin-platform/kernel';
import {
  TodoError,
  TodoRepository,
  todoDetailsMigration,
  todoInitialMigration,
  todoPendingRemindersIndexMigration,
  type TodoRow
} from './repository.js';
import { todoReminderContent, todoReminders } from './reminders.js';
import { PersonalTodos, writeTodos } from './service.js';

const REMIND = 'todos.remind';
const PLAN = 'todos.plan-reminders';
const planKey = (id: string) => `reminder:${id}`;

export const todosRelease: ShippedPlugin = {
  packageKey: '@keeco/plugins/todos',
  tables: ['personal_todos'],
  notificationKeys: 'todo',
  migrate: (database) =>
    applyPersonalTodosSchema(database, todoInitialMigration, todoDetailsMigration, [
      todoPendingRemindersIndexMigration
    ])
};

/** Lets the host enter the plugin for an operation it still serves itself. */
export type TodoEntry = <T>(
  invocation: ApplicationInvocation,
  permission: string,
  work: (call: Call) => Promise<T>
) => Promise<T>;

export function createTodosPlugin(enter: TodoEntry) {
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

  const service = new PersonalTodos({
    abi: 'keeco-todos-local-v1',
    admitted: (invocation, ownerId, permission, action) =>
      enter(invocation, permission, (call) => {
        if (!kernel) throw new Error('todos_invocation_unavailable');
        const { storage, jobs } = kernel;
        return storage.transaction(call, async (sql) => {
          if (sql.owner !== ownerId) throw new TodoError(403, '当前设备无权访问此待办。');
          const written = new Set<string>();
          const todos = repository(sql, (ids) => ids.forEach((id) => written.add(id)));
          const result = await action(todos);
          for (const id of written) {
            const todo = await todos.find(ownerId, id);
            if (todo) await plan(jobs, call, todo);
            else await jobs.cancel(call, planKey(id));
          }
          return result;
        });
      }),
    async probe() {
      if (!kernel) throw new Error('todos_host_unavailable');
    }
  });

  const plugin = definePlugin({
    name: 'keeco-personal-todos',
    inject: ['storage', 'jobs', 'notifications'],
    apply({ storage, jobs, notifications, effect }) {
      effect(() => {
        kernel = { storage, jobs };
        return () => (kernel = undefined);
      });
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
