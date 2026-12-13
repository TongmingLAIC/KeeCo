/** Node async context adapter; all declaration and persistence rules live in the shared core. */
import { AsyncLocalStorage } from 'node:async_hooks';
import { SqliteApplicationPermissionDeclarations as Opener } from './application-permission-declarations-sqlite.js';
export * from './application-permission-declarations-core.js';
export type SqliteApplicationPermissionDeclarations = Opener;
export const SqliteApplicationPermissionDeclarations = {
  open(...args: Parameters<typeof Opener.open>): ReturnType<typeof Opener.open> {
    const [db, runs, currentScope, policy, dependencies, maintenanceScope] = args;
    return Opener.open(
      db,
      runs,
      currentScope,
      policy,
      dependencies,
      maintenanceScope,
      <T>() => new AsyncLocalStorage<T>()
    );
  }
};
