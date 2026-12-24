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

const loaders = {
  authoring: () => import('./authoring/index.js'),
  files: () => import('@keeco/files'),
  knowledge: () => import('./knowledge/index.js'),
  directory: () => import('@keeco/plugins/directory'),
  sessions: () => import('@keeco/plugins/sessions'),
  meeting: () => import('@keeco/plugins/meeting'),
  'model-routing': () => import('@keeco/plugins/model-routing'),
  interactions: () => import('./interactions/index.js'),
  'session-management': () => import('./session-management/index.js'),
  projects: () => import('@keeco/plugins/projects'),
  office: () => import('@keeco/plugins/documents'),
  'workspace-files': () => import('./workspace-files/index.js'),
  'desktop-files': () => import('./system-shared/desktop-files.js'),
  'project-files': () => import('./project-files/index.js'),
  git: () => import('./git/index.js'),
  shell: () => import('./shell/index.js'),
  workflows: () => import('./workflows/index.js'),
  skills: () => import('./skills/index.js'),
  agents: () => import('./agents/index.js'),
  browser: () => import('./browser/index.js'),
  computer: () => import('./computer/index.js'),
  research: () => import('./research/index.js'),
  websearch: () => import('./websearch/index.js'),
  memory: () => import('./memory/index.js'),
  automation: () => import('./automation/index.js')
} satisfies Record<
  (typeof builtinModuleDeclarations)[number]['module'],
  BuiltinModuleEntry['load']
>;

export const builtinModules: readonly BuiltinModuleEntry[] = builtinModuleDeclarations.map(
  (entry) => ({ ...entry, load: lazy(loaders[entry.module]) })
);

export function builtinModule(module: string): BuiltinModuleEntry | undefined {
  return builtinModules.find((entry) => entry.module === module);
}

/** The baseline this catalogue accounts for; it must never drift silently. */
export const BUILTIN_OPERATION_BASELINE = 244;

export function builtinOperationTotal(): number {
  return builtinModules.reduce((total, entry) => total + entry.operationCount, 0);
}

export function migratedBuiltinModules(): readonly BuiltinModuleEntry[] {
  return builtinModules.filter((entry) => entry.status === 'migrated');
}

export function pendingBuiltinModules(): readonly BuiltinModuleEntry[] {
  return builtinModules.filter((entry) => entry.status === 'pending');
}
