import type { Pool } from 'pg';
import { PgRunStore, type ToolApprovalPolicy } from '@keeco/agent-runtime';
import { authorizeOfficeUse } from '@keeco/plugins/documents';
import { postgresEngine } from '@keeco/storage';
import { sessionOwnershipPolicy } from './session-tool-waivers.js';

/** The account host's run store and Office scope reader over its pool. */
export function pgSessionOwnershipPolicy(
  pool: Pool,
  sessionOwnedTools?: () => readonly string[]
): ToolApprovalPolicy {
  return sessionOwnershipPolicy({
    runs: new PgRunStore(pool),
    officeUse: (invocation) =>
      authorizeOfficeUse(postgresEngine(pool, { detached: true }), invocation),
    ...(sessionOwnedTools ? { sessionOwnedTools } : {})
  });
}
