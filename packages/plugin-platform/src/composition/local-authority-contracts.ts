import type { PluginComponentBinding } from '@keeco/contracts';
import type { StandardActor } from '../standard-types.js';

export interface LocalActor {
  readonly tenantId: string;
  readonly userId: string;
  readonly ownerId: string;
}
export interface LocalPluginAdmission {
  resolve(actor: StandardActor, id?: string): Promise<PluginComponentBinding | null>;
  assert(actor: StandardActor, binding: PluginComponentBinding): Promise<void>;
  withCommit<T>(
    actor: StandardActor,
    binding: PluginComponentBinding,
    task: () => Promise<T>
  ): Promise<T>;
}
