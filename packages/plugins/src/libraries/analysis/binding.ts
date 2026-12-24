import type { PluginComponentBinding, SessionPluginSelection } from '@keeco/contracts';
import type { BoundTool } from '@keeco/agent-runtime';
import type { StandardActor } from '@keeco/plugin-platform';
import type { DataApplicationPermission as DataChatTool } from './application.js';
export type DataPluginBinding = PluginComponentBinding;
export interface DataPluginPort {
  resolve(actor: StandardActor, installationId?: string): Promise<DataPluginBinding | null>;
  /** Recover a retained new-system receipt of the same release; never authorizes execution of an old generation. */
  resolveHistorical(actor: StandardActor, binding: DataPluginBinding): Promise<DataPluginBinding>;
  resolveInvocation(
    actor: StandardActor,
    tool: BoundTool
  ): Promise<{ plugin: DataPluginBinding; operation: DataChatTool } | null>;
  assert(actor: StandardActor, binding: DataPluginBinding): Promise<void>;
  withCommit<T>(
    actor: StandardActor,
    binding: DataPluginBinding,
    task: () => Promise<T>
  ): Promise<T>;
}
/** Retained selections must still be recognized after their provider is removed. */
export const isRecordedDataSelection = (s: SessionPluginSelection) =>
  'cordis' in s &&
  s.cordis.sourceNamespace === 'keeco-data' &&
  s.cordis.packageKey === 'keeco-data';
