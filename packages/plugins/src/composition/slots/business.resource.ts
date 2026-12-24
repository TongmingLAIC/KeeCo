import type { Context, Fiber } from '@keeco/cordis';
import type { Pool } from 'pg';
import type { CapabilityPermissionPort } from '@keeco/plugin-permissions';
import type { BuiltinToolContribution } from '../../modules/types.js';
import type { PluginRegistration } from '../mount.js';

export interface BusinessOptions {
  context: Context;
  pool: Pool;
  permissions: CapabilityPermissionPort;
  mount?: (registration: PluginRegistration) => Promise<Fiber>;
  onPollError?: (error: unknown) => void;
}

// eslint-disable-next-line @typescript-eslint/no-empty-object-type -- Mounted resources declare their own exports.
export interface BusinessServices {}
export type BusinessResource = (
  options: BusinessOptions,
  mount: (registration: PluginRegistration) => Promise<Fiber>
) => Promise<
  { tools: readonly BuiltinToolContribution[]; services?: Partial<BusinessServices> } | undefined
>;
