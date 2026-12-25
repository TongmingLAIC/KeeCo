import type { BuiltinToolContribution } from '../modules/types.js';
import type { HostBundle } from './host-bundle.js';
import type { LocalActor } from '@keeco/plugin-platform/composition/portable';

export interface ProducerTool extends Pick<
  BuiltinToolContribution,
  'id' | 'description' | 'schema' | 'sideEffect' | 'parallelRead' | 'display'
> {
  resources: 'browser' | 'host';
  readOnlyBrowser(args: Record<string, unknown>): boolean;
  capabilities: string[];
  allowSameOriginPopups?: boolean;
  useUniqueBrowser?: boolean;
  networkHosts?: string[];
  /** Host-owned execution budget of one call; the runtime accepts at most one hour. */
  executionTimeoutMs?: number;
  prepare?(
    args: Record<string, unknown>,
    run: Parameters<BuiltinToolContribution['run']>[1],
    actor: LocalActor
  ): Promise<{ arguments: Record<string, unknown>; networkHosts?: string[] }>;
}

export interface ProducerToolContext {
  bundle: HostBundle;
  configuration: Record<string, string>;
  register(adapterPath: string, tools: ProducerTool[]): BuiltinToolContribution[];
}
