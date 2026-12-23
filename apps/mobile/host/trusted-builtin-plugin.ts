import type { SqliteDriverPort, SqliteDriverStatement } from '@keeco/storage/driver';
import type { MobileApplication } from '@keeco/plugins/composition/bindings/mobile.host';
import type { TrustedPluginRegistry } from './trusted-plugin-registry.js';

/** Resource rows remain in their original repositories. Every SQL batch checks
 * the exact live Bundle component and the active device owner. */
export async function openTrustedBuiltin(input: {
  driver: SqliteDriverPort;
  plugins: TrustedPluginRegistry;
  domain: Parameters<TrustedPluginRegistry['register']>[0];
  application: MobileApplication;
  active(): boolean;
}) {
  const db = input.driver;
  const { application } = input;
  await application.prepare(db);
  const host = await input.plugins.register(input.domain, {
    destination: application.destination,
    active: input.active,
    probe: () => application.probe(db)
  });
  return {
    async admit(capability: string) {
      const admitted = await host.current(capability);
      const guards: SqliteDriverStatement[] = [
        await host.guard(admitted.actor, admitted.binding),
        {
          sql: 'SELECT owner_id FROM host_owners WHERE singleton=1 AND owner_id=? AND device_id=?',
          params: [admitted.live.ownerId, admitted.live.deviceId],
          expectRows: 1
        },
        {
          sql: "SELECT id FROM identity_users WHERE id=? AND tenant_id=? AND status='active'",
          params: [admitted.live.scope.userId, admitted.live.scope.tenantId],
          expectRows: 1
        }
      ];
      const transaction = async (statements: SqliteDriverStatement[]) => {
        if (!input.active()) throw new Error('application_host_unavailable');
        return db.transaction([...guards, ...statements]);
      };

      const driver: SqliteDriverPort = {
        path: db.path,
        query: async (sql, params) =>
          (await transaction([{ sql, ...(params ? { params } : {}) }]))[guards.length]!,
        transaction: async (statements) =>
          (await transaction([...statements])).slice(guards.length),
        // The guards hold for the whole transaction: it owns the write lock
        // from the statement that verifies them until it commits.
        transact: (work) =>
          db.transact(async (tx) => {
            const run: typeof tx.run = async (statements) => {
              if (!input.active()) throw new Error('application_host_unavailable');
              return tx.run(statements);
            };
            await run(guards);
            return work({ run });
          }),
        coordinate: (key, action) => db.coordinate(key, action),
        tryCoordinate: (key, action) => db.tryCoordinate(key, action),
        migrate: (...args) => db.migrate(...args),
        beforeClose: (drain) => db.beforeClose(drain),
        close: () => db.close()
      };
      return { owner: admitted.live, driver };
    }
  };
}
