import type { MemoryContext } from '../../../composition/slots/memory.context.js';
import type {
  CoreMemoryPort,
  ResourceMemoryProvider,
  MemoryWritePolicySource
} from '@keeco/memory';
import { memoryRegistration } from '../capabilities/memory.registration.js';
import {
  createMemoryContextPlugin,
  memoryPreferenceInstructions,
  type MemorySelectionOptions
} from '../selection.js';
import { memoryWriteContributor } from '../write-context.js';
import { memoryProjection } from '../public.js';

type Source = ResourceMemoryProvider &
  MemoryWritePolicySource & {
    reopen(): CoreMemoryPort<unknown> | Promise<CoreMemoryPort<unknown>>;
    close(): void;
    drain(): Promise<void>;
  };
const provider: MemoryContext<Source, NonNullable<MemorySelectionOptions['queryFor']>> = {
  instructions: memoryPreferenceInstructions,
  async mountWorker({ context, composer, source, contexts, queryFor }) {
    await context.plugin(
      createMemoryContextPlugin({ memory: source, composer, contexts, queryFor })
    );
    context.effect(
      () => composer.addContributor(memoryWriteContributor(source)),
      'worker-memory-write-context'
    );
  },
  async mount({ context, composer, composition, controls, queryFor, source }) {
    await context.plugin(
      createMemoryContextPlugin({
        memory: () => (context.get('memory')?.available ? source : null),
        composer,
        queryFor
      })
    );
    const fiber = await composition.mount(
      controls.registration(
        memoryProjection.key,
        memoryRegistration({
          core: async () => source.reopen(),
          async start(ctx) {
            ctx.effect(
              () => composer.addContributor(memoryWriteContributor(source)),
              'memory-write-context'
            );
          }
        })
      )
    );
    if (!context.get('memory')) {
      source.close();
      await source.drain();
    }
    return fiber;
  }
};
export default { order: 10, value: provider };
