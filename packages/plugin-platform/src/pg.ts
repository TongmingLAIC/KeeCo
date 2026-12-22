import type { Pool } from 'pg';
import type { PluginOwner } from '@keeco/contracts';
import { postgresEngine, postgresIsolatedEngine } from '@keeco/storage';
import { SqlStandardPluginStore } from './standard-store.js';
import { StandardPluginError } from './standard-types.js';

/**
 * The Web host's plugin state, partitioned by tenant. Its transactions never join
 * the caller's, and a transition is held on its own connection across owner IO.
 */
export function pgPluginPlatformStore(
  pool: Pool,
  resolveOwner?: (tenantId: string) => Promise<PluginOwner>,
  coordinator = postgresIsolatedEngine(pool)
): SqlStandardPluginStore {
  return new SqlStandardPluginStore({
    engine: postgresEngine(pool, { detached: true }),
    coordinator: twoConnections(pool, coordinator),
    ownerOf: async (tenantId) =>
      resolveOwner ? resolveOwner(tenantId) : { kind: 'enterprise', id: tenantId },
    partition: 'tenant',
    transitions: 'try'
  });
}

/** Owner IO runs on a second connection while the transition lock holds the first. */
function twoConnections(pool: Pool, engine: ReturnType<typeof postgresIsolatedEngine>) {
  const refuse = () => {
    if ((pool.options.max ?? 10) < 2)
      throw new StandardPluginError(
        'owner_unavailable',
        'Standard lifecycle transitions require two database connections'
      );
  };
  return {
    ...engine,
    coordinate: <T>(key: string, run: () => Promise<T>) => {
      refuse();
      return engine.coordinate(key, run);
    },
    tryCoordinate: <T>(key: string, run: () => Promise<T>) => {
      refuse();
      return engine.tryCoordinate(key, run);
    }
  };
}
