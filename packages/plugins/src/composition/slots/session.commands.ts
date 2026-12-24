import type { Plugin } from '@keeco/cordis';
import type { SessionCommandDefinition } from '@keeco/contracts';
export interface SessionCommand {
  plugin: Plugin.Object;
  definition: SessionCommandDefinition;
  installation?: 'bundle-host';
}
