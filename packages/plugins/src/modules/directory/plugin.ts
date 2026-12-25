import { Service, type Context } from '@keeco/cordis';
import { sessionCapabilityModule, type PluginObject } from '@keeco/plugin-metadata';
import { directoryCapabilityIds } from './capabilities.js';
import type { Pool } from 'pg';
import { DirectoryService } from './service.js';
import { directoryTools } from './tools.js';
import { ownBuiltinTools } from '../owned-tools.js';
import type { CapabilityPermissionPort } from '@keeco/plugin-permissions';
import type { BuiltinToolContribution } from '../types.js';

declare module '@keeco/cordis' {
  interface Context {
    directory: DirectoryHost;
  }
}

/** The Cordis-owned directory surface (`ctx.directory`). */
export class DirectoryHost extends Service {
  readonly service: DirectoryService;
  readonly tools: readonly BuiltinToolContribution[];

  constructor(ctx: Context, pool: Pool, permissions: CapabilityPermissionPort) {
    super(ctx, 'directory');
    this.service = new DirectoryService(pool);
    this.tools = ownBuiltinTools(
      ctx,
      directoryTools({ pool, permissions, directory: this.service })
    );
  }
}

export const DIRECTORY_PLUGIN_NAME = 'keeco-directory';

export const directorySession = sessionCapabilityModule(
  'directory-session',
  directoryCapabilityIds
);

export function createDirectoryPlugin(
  pool: Pool,
  permissions: CapabilityPermissionPort
): PluginObject {
  return {
    name: DIRECTORY_PLUGIN_NAME,
    session: directorySession,
    apply(ctx) {
      new DirectoryHost(ctx, pool, permissions);
    }
  };
}
