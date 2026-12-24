import type {
  MobileHost,
  MobileEntry as TrustedEntryHandler
} from '../../../composition/slots/mobile.host.js';
import { mobileTodoPayloads } from '@keeco/contracts/mobile-native-bridge';
import { applyPersonalTodosSchema } from '@keeco/local-schema';
import {
  TodoRepository,
  todoDetailsMigration,
  todoInitialMigration,
  type TodoRow
} from '../repository.js';
import {
  personalTodoInvalid,
  personalTodoRefusal,
  personalTodoRoutes,
  type PersonalTodoRouteContext
} from '../routes.js';
import { RouteError } from '@keeco/contracts/host-route';
import { refused, trustedRouteEntry } from '@keeco/plugin-platform/composition/portable';
import { mobileAccountTodoSchema } from '@keeco/contracts';
import { requestAccountTodos } from '../remote.js';
import { openTrustedTodoReminders } from '../mobile-reminders.js';
import type { MobileApplicationContext } from '../../../composition/slots/mobile.host.js';

export function openTrustedTodos(application: MobileApplicationContext) {
  async function access(capability = 'todos.read') {
    const { owner: live, driver } = await application.admit(capability);
    const repo = new TodoRepository(
      async (sql, params) =>
        (await driver.query(sql.replace(/\bsubject_id\b/g, 'owner_id'), params))
          .rows as unknown as TodoRow[],
      async (statements) => {
        await driver.transaction(
          statements.map((s) => ({ ...s, sql: s.sql.replace(/\bsubject_id\b/g, 'owner_id') }))
        );
      }
    );
    return { repo, owner: live.ownerId, live, driver };
  }
  const entries = new Map<string, TrustedEntryHandler>();
  for (const route of personalTodoRoutes)
    entries.set(
      route.operation,
      trustedRouteEntry<PersonalTodoRouteContext>(route, {
        payload: mobileTodoPayloads[route.operation],
        invalid: refused(personalTodoInvalid()),
        failure: (error) =>
          refused(
            personalTodoRefusal(error) ??
              // An unnamed failure here is the host withdrawing this application's admission.
              new RouteError(409, 'todos_access_denied', '待办状态或权限已变化，请重新打开后重试。')
          ),
        async context() {
          return {
            createInput: mobileTodoPayloads['todo.create'],
            async admitted(_command, _body, action) {
              const { repo, owner } = await access(route.capability);
              return action({
                list: (cursor) => repo.list(owner, cursor),
                linked: (kind, target) => repo.linked(owner, kind, target),
                get: (id) => repo.get(owner, id),
                create: (input) => repo.create(owner, input),
                update: (id, input) => repo.update(owner, id, input),
                remove: (id, expectedRevision) => repo.remove(owner, id, expectedRevision)
              });
            }
          };
        }
      })
    );
  return { entries, access };
}

export default {
  order: 10,
  value: {
    domain: 'todos',
    application: true,
    accountEntries(accounts) {
      return new Map<string, TrustedEntryHandler>([
        [
          'account.todos',
          async (raw) => {
            if (!accounts)
              return {
                ok: false,
                status: 503,
                code: 'account_todo_unavailable',
                message: '账号连接暂不可用。'
              };
            if (!mobileAccountTodoSchema.safeParse(raw).success)
              return { ok: false, status: 400, code: 'todo_invalid', message: '待办请求无效。' };
            return requestAccountTodos(accounts, raw);
          }
        ]
      ]);
    },
    local: {
      destination: '本机待办',
      prepare: (driver) =>
        applyPersonalTodosSchema(driver, todoInitialMigration, todoDetailsMigration),
      async probe(driver) {
        await driver.query('SELECT 1 FROM personal_todos LIMIT 1');
      },
      open(application) {
        const todos = openTrustedTodos(application);
        const entries = todos.entries;
        const reminders = openTrustedTodoReminders(
          todos,
          application.reminders,
          application.notify
        );
        entries.set('todo.capabilities', async () => reminders.capabilities());
        entries.set('todo.reminders.request', async () => reminders.request());
        entries.set('todo.reminders.open', async () => reminders.opened());
        for (const name of ['todo.create', 'todo.update', 'todo.delete']) {
          const handler = entries.get(name)!;
          entries.set(name, async (raw) => {
            const result = await handler(raw);
            await reminders.tick();
            return result;
          });
        }
        return { entries, background: reminders };
      }
    }
  } satisfies MobileHost
};
