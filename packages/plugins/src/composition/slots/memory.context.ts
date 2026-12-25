import type { Context, Fiber } from '@keeco/cordis';
import type { AgentContextService } from '@keeco/agent-context';
import type { Composition } from '../mount.js';
import type { RuntimePluginControls } from '@keeco/plugin-platform/composition/portable';

export interface MemoryContext<Source, Query> {
  instructions: {
    readonly name: string;
    readonly source: { id: string; version: string };
    readonly choices: Readonly<Record<string, string>>;
    select(content: string): string | undefined;
  };
  mountWorker(host: {
    context: Context;
    composer: AgentContextService;
    source: Source;
    contexts: import('../../libraries/memory-source.js').AgentMemoryContexts;
    queryFor: Query;
  }): Promise<void>;
  mount(host: {
    context: Context;
    composer: AgentContextService;
    controls: RuntimePluginControls;
    composition: Pick<Composition, 'mount'>;
    source: Source;
    queryFor: Query;
  }): Promise<Fiber>;
}

declare module '@keeco/cordis' {
  interface Context {
    memory: {
      readonly core: import('@keeco/memory').CoreMemoryPort<unknown>;
      readonly closed: boolean;
      readonly available: boolean;
      release(): Promise<void>;
    };
    memoryOrganization: {
      register(
        strategy: import('@keeco/harness').RuntimeStrategy<{ text: string }, string>
      ): () => void;
      propose(
        text: string,
        signal: AbortSignal,
        pin?: import('@keeco/harness').StrategyPin
      ): Promise<{
        proposed: { text: string };
        strategy: { id: string; version: string };
        changed: boolean;
      }>;
    };
  }
}
