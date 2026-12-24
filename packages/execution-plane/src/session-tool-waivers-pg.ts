import type { Pool } from 'pg';
import { PgRunStore, type ToolApprovalPolicy } from '@keeco/agent-runtime';
import { postgresEngine } from '@keeco/storage';
import { sessionOwnershipPolicy } from './session-tool-waivers.js';

/** Use the same host for the run and its sealed selection. */
export function pgSessionOwnershipPolicy(
  pool: Pool,
  sessionOwnedTools?: () => readonly string[]
): ToolApprovalPolicy {
  return sessionOwnershipPolicy({
    runs: new PgRunStore(pool),
    engine: postgresEngine(pool, { detached: true }),
    ...(sessionOwnedTools ? { sessionOwnedTools } : {})
  });
}
