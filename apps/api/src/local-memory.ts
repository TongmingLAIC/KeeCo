import { enableMemoryHighlightRetention } from '@keeco/highlights';
import type { FastifyInstance } from 'fastify';
import type { Context } from '@keeco/cordis';
import type { SqliteDatabase } from '@keeco/storage';
import { openSqliteCoreMemory } from '@keeco/plugins/memory';
import { openLocalMemoryOwner } from '@keeco/execution-plane/memory-portable';
import { mountMemoryOrganization } from './core-memory.js';
import type { ProductDomains } from './shared-domains.js';

/** Node composition retains its ALS admission adapter and existing HTTP surface. */
export async function openLocalMemory(
  options: Omit<Parameters<typeof openLocalMemoryOwner>[0], 'openStore'> & {
    routes: ProductDomains['coreMemory'];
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
  await mountMemoryOrganization(options.context);
  options.routes(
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
