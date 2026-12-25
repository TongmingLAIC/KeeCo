import type { Pool, PoolClient } from 'pg';
import { pgExecutor, postgresEngine, postgresTransactionEngine } from '@keeco/storage';
import type { StorageEngine } from '@keeco/storage/driver';
import { SqlRunStore, type RunCompositionAdmission, type SqlRunStoreOptions } from './sql-store.js';
import { SessionLedger, type SessionVerdict } from './session-ledger.js';
import type { ResourceUses } from './call-resources.js';
import type { RunStore } from './port.js';

/** The Session tables and peer authorizations of the Web host's database. */
function pgSessionHost(engine: StorageEngine): SqlRunStoreOptions {
  return {
    sessions: new SessionLedger(engine, {
      meetingSubjects: 'account',
      discussionDialect: 'pg',
      enterpriseDirectory: true
    }),
    peerSession: async (on, evidence) =>
      Number(
        (
          await on.query('SELECT keeco_peer_session_allowed(?) AS permitted', [
            JSON.stringify(evidence)
          ])
        ).rows[0]?.['permitted']
      ) === 1
  };
}

/** The run ledger on the Web host and worker's PostgreSQL database. */
export class PgRunStore extends SqlRunStore implements RunStore {
  constructor(
    pool: Pool,
    compositionAdmission?: RunCompositionAdmission,
    resourceUses?: ResourceUses
  ) {
    const engine = postgresEngine(pool);
    super(engine, {
      composition: compositionAdmission,
      resourceUses,
      hostTransaction: () => pgExecutor(pool) !== pool,
      ...pgSessionHost(engine)
    });
  }
}

/** `PgRunStore.revalidateSessionRun` on a pool, or on a client's open transaction. */
export function revalidateSessionRun(
  database: Pool | PoolClient,
  runId: string,
  expectedSessionId?: string
): Promise<SessionVerdict> {
  const engine =
    'totalCount' in database
      ? postgresEngine(database)
      : postgresTransactionEngine(database as PoolClient);
  return new SqlRunStore(engine, pgSessionHost(engine)).revalidateSessionRun(
    runId,
    expectedSessionId
  );
}
