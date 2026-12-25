import { postgresEngine } from '@keeco/storage';
import type { Pool } from 'pg';
import { PgRunStore, type ResourceUses } from '@keeco/agent-runtime';
import { SqlRunLedger } from './run-ledger-store.js';
import { agentSessionLog } from './session-log.js';

export type { BridgeRunSettlement } from './run-ledger-store.js';

export interface PgRunLedgerOptions {
  readonly canCommitResource?: (capability: string) => boolean;
  readonly resourceUses?: ResourceUses;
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
      authorize: (tx, runId) => runs.revalidateSessionRunIn(tx, runId),
      expiredLeaseRefuses: true,
      canCommitResource: options.canCommitResource ?? (() => false),
      resourceUses: options.resourceUses,
      ...(options.leaseMs !== undefined ? { leaseMs: options.leaseMs } : {})
    });
  }
}
