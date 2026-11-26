/**
 * `@keeco/plugins/catalog` — the builtin module catalogue and the neutral
 * contracts modules share with the host.
 *
 * Individual modules are reached through their own subpath
 * (`@keeco/plugins/knowledge`); this entry never eagerly imports a
 * business module or an optional driver.
 */
export {
  BUILTIN_OPERATION_BASELINE,
  builtinCapabilityOwner,
  builtinModule,
  builtinModules,
  builtinOperationTotal,
  migratedBuiltinModules,
  pendingBuiltinModules,
  type BuiltinMigrationStatus,
  type BuiltinModuleEntry
} from './catalog.js';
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
