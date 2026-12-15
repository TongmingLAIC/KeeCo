import { postgresEngine } from '@keeco/storage';
import type { StorageTransaction } from '@keeco/storage/driver';
import type { Pool } from 'pg';
import { PgRunStore } from '@keeco/agent-runtime';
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
    const runs = new PgRunStore(pool);
    super(postgresEngine(pool), {
      sessionLog: agentSessionLog('mapping-lease'),
      // Runs on the caller's transaction, so its verdict commits with the dispatch.
      authorize: (tx: StorageTransaction, runId) => runs.revalidateSessionRunIn(tx, runId),
      expiredLeaseRefuses: true,
      resourceCommits: true,
      ...(options.leaseMs !== undefined ? { leaseMs: options.leaseMs } : {})
    });
  }
}
