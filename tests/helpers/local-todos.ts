import type { ApplicationInvocation } from '@keeco/contracts';
import type { KernelAdmission, KernelNotificationTarget } from '@keeco/plugin-platform/kernel';
import { createTodosPlugin, todosRelease } from '@keeco/plugins/todos';
import type { SqliteDatabase } from '@keeco/storage';
import { openKernelHost, ownerPrincipal, type TestOwner } from './kernel-host.js';

/** The to-do plugin over a real SQLite file. `todos` acts for the owner in person. */
export async function openLocalTodos(
  db: SqliteDatabase,
  owner: TestOwner,
  options: {
    notifications?: KernelNotificationTarget;
    admission?: Partial<KernelAdmission>;
    around?<T>(work: () => Promise<T>): Promise<T>;
  } = {}
) {
  const { around = (work) => work(), ...rest } = options;
  const host = await openKernelHost(db, {
    owner,
    shipped: todosRelease,
    notifications: { create: async () => {} },
    ...rest
  });
  const { plugin, service } = createTodosPlugin((invocation, permission, work) =>
    around(() =>
      host.kernel.run(
        todosRelease.packageKey,
        { principal: invocation.principal, origin: 'user', permission },
        work
      )
    )
  );
  await host.composition.mount({ name: todosRelease.packageKey, plugin });
  const invocation = {
    kind: 'human',
    principal: ownerPrincipal(owner)
  } satisfies ApplicationInvocation;
  return { ...host, service, invocation, todos: service.forInvocation(invocation) };
}
