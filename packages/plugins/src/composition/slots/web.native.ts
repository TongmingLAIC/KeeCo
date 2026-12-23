import type { PluginOperationExecutor } from '@keeco/agent-runtime';
import type { ToolDefinition } from '@keeco/harness/runtime/tools';
import type { Pool } from 'pg';
import type { BuiltinToolContribution } from '../../modules/types.js';
import type { PluginRegistration } from '../mount.js';

export interface WebNativeToolSpec {
  id: string;
  description: string;
  display?: ToolDefinition['display'];
  schema: Record<string, unknown>;
  sideEffect: 'none' | 'idempotent' | 'external-unknown';
  isIsolatedRead?: (args: unknown) => boolean;
  activity?: NonNullable<ToolDefinition['activity']>;
}

/** Shipped modules declare the live host services they consume. */
export type WebNativeLookup<Ports extends object> = <K extends keyof Ports>(key: K) => Ports[K];
export interface WebNativeContribution<Ports extends object = object> {
  packageKey: string;
  separateAdmission?: true;
  unavailable?: { specs(): readonly WebNativeToolSpec[]; reason: string };
  executor?(lookup: WebNativeLookup<Ports>):
    | {
        namePrefix: string;
        name: string;
        executor: PluginOperationExecutor;
      }
    | undefined;
  startup?(lookup: WebNativeLookup<Ports>): PluginRegistration | undefined;
  resource?(pool: Pool, lookup: WebNativeLookup<Ports>): PluginRegistration | undefined;
  tools?(lookup: WebNativeLookup<Ports>): readonly BuiltinToolContribution[];
}
