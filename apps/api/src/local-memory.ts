import { enableMemoryHighlightRetention } from '@keeco/highlights';
import type { FastifyInstance } from 'fastify';
import type { Context } from '@keeco/cordis';
import type { SqliteDatabase } from '@keeco/storage';
import { openSqliteCoreMemory } from '@keeco/plugins/memory';
import { openLocalMemoryOwner } from '@keeco/execution-plane/memory-portable';
import { registerCoreMemoryRoutes } from './core-memory.js';

/** Node composition retains its ALS admission adapter and existing HTTP surface. */
export async function openLocalMemory(
  options: Omit<Parameters<typeof openLocalMemoryOwner>[0], 'openStore'> & {
    app: FastifyInstance;
    context: Context;
    db: SqliteDatabase;
  }
) {
  const owner = await openLocalMemoryOwner({
    ...options,
    openStore: async (authority) => {
      const store = await openSqliteCoreMemory(options.db, authority);
      await enableMemoryHighlightRetention(options.db);
      return store;
    }
  });
  await registerCoreMemoryRoutes(
    options.app,
    () => owner.core,
    options.context,
    (request) => {
      const actor = request.localActor;
      return actor ? { user: { id: actor.userId, tenantId: actor.tenantId } } : null;
    }
  );
  options.app.addHook('onClose', () => owner.dispose());
  return owner;
}
