import type { PluginRegistration } from '../../../composition/mount.js';
import { createDirectoryPlugin } from '@keeco/plugins/directory';
import type { Pool } from 'pg';
import type { CapabilityPermissionPort } from '@keeco/plugin-permissions';

export function directoryRegistration(
  pool: Pool,
  permissions: CapabilityPermissionPort
): PluginRegistration {
  return {
    name: '@keeco/plugins/directory',
    plugin: createDirectoryPlugin(pool, permissions)
  };
}
