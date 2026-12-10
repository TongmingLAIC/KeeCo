import type { Pool } from 'pg';
import { postgresEngine } from '@keeco/storage';
import { sessionPolicyEngine } from './commit-policy-pg.js';
import { SqlSessionDelegationStore } from './delegation-store.js';
import { pgSessionProjects } from './projects-pg.js';
import { SqlSessionStore } from './session-store.js';

/** The Web host's session store; it joins the request's open transaction, if any. */
export function pgSessionStore(pool: Pool): SqlSessionStore {
  return new SqlSessionStore(
    sessionPolicyEngine(pool, postgresEngine(pool)),
    pgSessionProjects(pool)
  );
}

/**
 * The Web host's session store together with its delegation and question
 * records, which commit on their own rather than with the request.
 */
export class PgSessionDelegationStore extends SqlSessionDelegationStore {
  constructor(pool: Pool) {
    super(
      sessionPolicyEngine(pool, postgresEngine(pool)),
      pgSessionProjects(pool),
      sessionPolicyEngine(pool, postgresEngine(pool, { detached: true }))
    );
  }
}
