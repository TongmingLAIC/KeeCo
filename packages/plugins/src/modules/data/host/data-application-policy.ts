import { AsyncLocalStorage } from 'node:async_hooks';
import type { CapabilityPermissions } from '../../../libraries/evidence/source-scopes.js';
import type { SqliteDatabase } from '@keeco/storage';
import {
  DATA_APPLICATION_PERMISSIONS,
  type DataApplicationPermission
} from '../../../libraries/analysis/application.js';

// The native bridge prefixes ledger keys. Approval records use the original
// tool-call ID, while dependency checks and source receipts need the full key.
export function dataApprovalCallId(
  command: { callId: string; attemptId: string },
  invocation: { runId: string; callId: string; attemptId: string }
): string {
  const prefix = 'tool:';
  const id = command.callId.slice(prefix.length);
  if (
    !command.callId.startsWith(prefix) ||
    !id ||
    command.callId !== invocation.callId ||
    command.attemptId !== invocation.attemptId ||
    command.attemptId !== `tool:${invocation.runId}:${id}`
  )
    throw new Error('data_command_mismatch');
  return id;
}

export function withDataApplicationPolicy<T>(
  permissions: Pick<CapabilityPermissions, 'withApplicationPolicy'>,
  db: Pick<SqliteDatabase, 'withReadConsumerGuard'>,
  userId: string,
  capability: DataApplicationPermission,
  task: () => Promise<T>
): Promise<T> {
  // Retain the original authority's predicates until disclosure, including a
  // cached result that performs no further storage call after the policy check.
  return db.withReadConsumerGuard(() =>
    permissions.withApplicationPolicy(userId, capability, task)
  );
}

export function dataApplicationDatabase(
  permissions: Pick<CapabilityPermissions, 'withApplicationPolicy'>,
  db: SqliteDatabase,
  userId: string,
  capability: DataApplicationPermission,
  withCommit: <T>(task: () => Promise<T>) => Promise<T> = (task) => task()
): SqliteDatabase {
  return dataApplicationAccess(permissions, db, userId, capability, withCommit).database;
}

export function dataApplicationAccess(
  permissions: Pick<CapabilityPermissions, 'withApplicationPolicy'>,
  db: SqliteDatabase,
  userId: string,
  capability: DataApplicationPermission,
  withCommit: <T>(task: () => Promise<T>) => Promise<T> = (task) => task(),
  assertCurrent: () => Promise<void> = async () => {}
) {
  // This context belongs to one invocation and one exact owner/capability/database.
  // It records an installed fence, never an authorization result.
  type Scope = { active: boolean; parent: Scope | undefined };
  const scopes = new AsyncLocalStorage<Scope>();
  const assertOpen = () => {
    const scope = scopes.getStore();
    for (let current = scope; current; current = current.parent)
      if (!current.active) throw new Error('data_application_access_expired');
    return scope;
  };
  const withAccess = async <T>(task: () => Promise<T>): Promise<T> => {
    const parent = assertOpen();
    const enter = () =>
      withDataApplicationPolicy(permissions, db, userId, capability, async () => {
        assertOpen();
        const scope: Scope = { active: true, parent };
        try {
          // Original resource owners use this same DB without the proxy. Fence
          // their detached work at the worker commit, including nested scopes.
          return await db.withLifecycleCommitGuard(
            {
              get active() {
                return scope.active;
              },
              onDispose: () => () => {}
            },
            () =>
              scopes.run(scope, async () => {
                const result = await task();
                assertOpen();
                return result;
              })
          );
        } finally {
          scope.active = false;
        }
      });
    if (!parent) return withCommit(enter);
    // The exact original invocation already installed its commit predicates.
    // Reuse that fence, while checking current admission and policy again.
    await assertCurrent();
    assertOpen();
    const result = await enter();
    await assertCurrent();
    assertOpen();
    return result;
  };
  const withDatabase = async <T>(task: () => Promise<T>): Promise<T> => {
    if (!assertOpen()) return withAccess(task);
    // Preserve live host/owner admission and the current policy on each operation;
    // only the already-installed application use predicates are inherited.
    await assertCurrent();
    const result = await withDataApplicationPolicy(permissions, db, userId, capability, () => {
      assertOpen();
      return task();
    });
    await assertCurrent();
    assertOpen();
    return result;
  };
  // SQL still executes every original predicate in the same worker transaction.
  // Only redundant admission setup is omitted inside the live access interval.
  // The gateway retains its original database for usage settlement outside it.
  const database = new Proxy(db, {
    get(target, property) {
      if (property === 'query')
        return (...args: Parameters<SqliteDatabase['query']>) =>
          withDatabase(() => target.query(...args));
      if (property === 'transaction')
        return (...args: Parameters<SqliteDatabase['transaction']>) =>
          withDatabase(() => target.transaction(...args));
      const value: unknown = Reflect.get(target, property, target);
      return typeof value === 'function' ? value.bind(target) : value;
    }
  });
  return { database, withAccess };
}

/** Availability for declaration/discovery is separate from permission to execute. */
export function dataSessionOperations(
  capabilities: ReadonlyMap<string, { mode?: string; contexts: readonly unknown[] }>
): DataApplicationPermission[] {
  return DATA_APPLICATION_PERMISSIONS.filter((id) => {
    const permission = capabilities.get(id);
    return !!permission && permission.mode !== 'deny' && permission.contexts.length > 0;
  });
}
