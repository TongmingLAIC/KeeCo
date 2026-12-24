/**
 * `@keeco/plugins/catalog` — the builtin module catalogue and the neutral
 * contracts modules share with the host.
 *
 * Individual modules are reached through their own subpath
 * (`@keeco/plugins/knowledge`); this entry never eagerly imports a
 * business module or an optional driver.
 */
import { builtinModuleDeclarations, type BuiltinModuleDeclaration } from './catalog.js';

export { builtinCapabilityOwner, type BuiltinMigrationStatus } from './catalog.js';
export {
  permissionDigest,
  permissionSource,
  type CapabilityDefinition,
  type CapabilityPermissionPort,
  type PermissionCallScope,
  type PermissionContext,
  type PermissionResourceScope,
  type PermissionScope
} from '@keeco/plugin-permissions';
export {
  authorizeContexts,
  type AuthorizedContexts,
  type AuthorizedContextsRequest
} from '@keeco/plugin-permissions/context';
export type { BuiltinToolContribution } from './types.js';
export { ownBuiltinTools } from './owned-tools.js';

export interface BuiltinModuleEntry extends BuiltinModuleDeclaration {
  readonly load: () => Promise<unknown>;
}

function lazy(importer: () => Promise<unknown>): () => Promise<unknown> {
  let cached: Promise<unknown> | null = null;
  return () =>
    (cached ??= importer().catch((error: unknown) => {
      cached = null;
      throw error;
    }));
}

export const builtinModules: readonly BuiltinModuleEntry[] = builtinModuleDeclarations.map(
  (entry) => ({ ...entry, load: lazy(() => import(entry.entrypoint)) })
);

export function builtinModule(module: string): BuiltinModuleEntry | undefined {
  return builtinModules.find((entry) => entry.module === module);
}

export const BUILTIN_OPERATION_BASELINE = builtinModuleDeclarations.flatMap(
  (entry) => entry.capabilities
).length;

export function builtinOperationTotal(): number {
  return builtinModules.reduce((total, entry) => total + entry.operationCount, 0);
}

export function migratedBuiltinModules(): readonly BuiltinModuleEntry[] {
  return builtinModules.filter((entry) => entry.status === 'migrated');
}

export function pendingBuiltinModules(): readonly BuiltinModuleEntry[] {
  return builtinModules.filter((entry) => entry.status === 'pending');
}
