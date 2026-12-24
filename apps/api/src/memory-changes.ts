import type { Plugin } from '@keeco/cordis';
import { memoryScopeRefSchema } from '@keeco/contracts';
import type { CoreMemoryPort } from '@keeco/memory';
import type { ScopedMemoryActor } from '@keeco/execution-plane';
import '@keeco/automation';

/** Reads only versions under the memory owner's current resource authority. */
export function memoryChangeSourcePlugin(
  source:
    | Pick<CoreMemoryPort<ScopedMemoryActor>, 'document'>
    | (() => Pick<CoreMemoryPort<ScopedMemoryActor>, 'document'>)
): Plugin.Object {
  return {
    name: 'memory-change-source',
    inject: ['automation', 'memory'],
    apply(ctx) {
      ctx.automation.registerChangeSource({
        key: 'memory.document@1',
        async read(actor, resource, signal) {
          signal.throwIfAborted();
          const scope = memoryScopeRefSchema.parse(JSON.parse(resource));
          const core = typeof source === 'function' ? source() : source;
          const document = await core.document(
            { user: { id: actor.userId, tenantId: actor.tenantId } },
            scope
          );
          signal.throwIfAborted();
          return String(document.revision);
        }
      });
    }
  };
}
