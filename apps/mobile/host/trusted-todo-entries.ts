import { mobileTodoPayloads } from '@keeco/contracts/mobile-native-bridge';
import { migrateLocalOwnerTables } from '@keeco/identity/portable';
import {
  TodoRepository,
  todoDetailsMigration,
  todoInitialMigration,
  type TodoRow
} from '@keeco/plugins/todos/portable';
import {
  personalTodoInvalid,
  personalTodoRefusal,
  personalTodoRoutes,
  type PersonalTodoRouteContext
} from '@keeco/plugins/todos/routes';
import { RouteError } from '@keeco/contracts/host-route';
import type { TrustedEntryHandler } from './trusted-engine-core.js';
import { refused, trustedRouteEntry } from './trusted-route-entry.js';
import { openTrustedBuiltin, type TrustedBuiltinInput } from './trusted-builtin-plugin.js';
export async function openTrustedTodos(input: TrustedBuiltinInput) {
  const db = input.driver;
  await db.migrate('personal_todos', 1, [{ script: true, sql: todoInitialMigration }]);
  await migrateLocalOwnerTables(db, 'personal_todos', [
    { table: 'personal_todos', legacyColumn: 'account_id', ownerColumn: 'owner_id' }
  ]);
  await db.migrate(
    'personal_todos_details',
    1,
    todoDetailsMigration.map((sql) => ({ sql }))
  );
  const application = await openTrustedBuiltin({
    ...input,
    domain: 'todos',
    destination: '本机待办'
  });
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
