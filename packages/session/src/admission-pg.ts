import type { Pool } from 'pg';
import { postgresEngine } from '@keeco/storage';
import { SqlSessionAdmission } from './admission-store.js';
import { sessionPolicyEngine } from './commit-policy-pg.js';
import { SqlAdmissionRunPort } from './delegation-admission-run-port.js';
import { pgProjects } from './projects-pg.js';

/**
 * The Web host's admission: run facts from its own `agent_runs`, account-owned
 * projects, and a human submission may move an idle session onto this
 * execution scope. Peer-device inputs are fenced by the schema's trigger.
 */
export class PgSessionAdmission extends SqlSessionAdmission {
  constructor(pool: Pool) {
    const engine = sessionPolicyEngine(pool, postgresEngine(pool));
    super(engine, {
      runs: new SqlAdmissionRunPort(engine),
      project: pgProjects(pool),
      discussionDialect: 'pg',
      adopt: true
    });
  }
}
