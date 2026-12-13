import { pgExecutor, postgresEngine } from '@keeco/storage';
import type { StorageTransaction } from '@keeco/storage/driver';
import type { Pool, PoolClient } from 'pg';
import { revalidateSessionRun } from '@keeco/agent-runtime';
import { SqlRunLedger } from './run-ledger-store.js';
import { agentSessionLog } from './session-log.js';

export type { BridgeRunSettlement } from './run-ledger-store.js';

export interface PgRunLedgerOptions {
  /** Writer lease window; keep the default unless a role needs longer. */
  readonly leaseMs?: number;
}

export class PgRunLedgerPort extends SqlRunLedger {
  declare readonly resourceCommitProtocol: 'pg-atomic-v1';
  declare readonly commitResourceResult: NonNullable<SqlRunLedger['commitResourceResult']>;

  constructor(pool: Pool, options: PgRunLedgerOptions = {}) {
    super(postgresEngine(pool), {
      sessionLog: agentSessionLog('mapping-lease'),
      // Runs on the connection of the caller's transaction.
      authorize: (_tx: StorageTransaction, runId) =>
        revalidateSessionRun(pgExecutor(pool) as PoolClient, runId),
      expiredLeaseRefuses: true,
      resourceCommits: true,
      ...(options.leaseMs !== undefined ? { leaseMs: options.leaseMs } : {})
    });
  }
}
