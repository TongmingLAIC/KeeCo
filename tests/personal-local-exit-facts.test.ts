import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { beforeEach, afterEach, describe, expect, it } from 'vitest';
import { SqliteDatabase } from '@keeco/storage';
// Pending A01 export requests (same note as the T08/T09/T11/EC-06a suites):
// the SQLite stores below ship from their packages' src until the index
// exports land; tests then resolve them through dist like every other
// backend suite.
import { SqliteRunStore } from '../packages/agent-runtime/src/store/sqlite.js';
import { openSqliteSessionStore } from '../packages/plugins/src/modules/sessions/service/src/sqlite.js';
import { createRunExitFactsPort } from '../packages/execution-plane/src/session-exit-facts.js';
import type { RunExitFactsPort } from '../packages/execution-plane/src/session-exit-facts.js';
import { localSessionDelegations } from './helpers/local-stores.js';
import { applySessionDelegationSchema } from '@keeco/local-schema';

const T0 = new Date();

/**
 * EC-05/S14 exit facts (A04 half of CloudExitFactsPort):
 *  - session resources count LIVE runs (pending/running/canceling) — settled
 *    shapes never count, other tenants never leak in;
 *  - an unreadable ledger is `null` (blocks the exit), never zero;
 *  - non-session resources count unreleased delegation claims ONLY through
 *    an EXPLICIT key join — the mint-side keys are free-form, so without the
 *    composition's asserted vocabulary the answer is null (unreadable,
 *    blocks the exit), never a guessed key reading a false zero.
 */
describe('run exit facts (execution plane)', () => {
  let directory: string;
  let database: SqliteDatabase;
  let runs: SqliteRunStore;

  /** Direct agent_runs seeding — the counting query's contract is the row
   * tuple (tenant, session, status), which does not need the admission path. */
  const seedRun = (id: string, sessionId: string, status: string, tenantId = 'tenant-a') =>
    database.query(
      `INSERT INTO agent_runs
         (id, tenant_id, workspace_id, authority, idempotency_key, idempotency_digest,
          status, input, budget, usage, lease_generation, barrier, driver_state,
          created_at, updated_at, session_id)
       VALUES (?, ?, 'ws-1', 'session', ?, ?, ?, '{}', '{}', '{}', 0, '{}', 'legacy', ?, ?, ?)`,
      [id, tenantId, `key-${id}`, `digest-${id}`, status, T0.getTime(), T0.getTime(), sessionId]
    );

  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), 'keeco-exit-facts-'));
    database = await SqliteDatabase.open(join(directory, 'owner.db'));
    runs = await SqliteRunStore.open(database);
  });

  afterEach(async () => {
    await database.close();
    await rm(directory, { recursive: true, force: true });
  });

  it('counts live runs per session and never leaks across tenants', async () => {
    await seedRun('r_pending', 'sess_1', 'pending');
    await seedRun('r_running', 'sess_1', 'running');
    await seedRun('r_canceling', 'sess_1', 'canceling');
    await seedRun('r_succeeded', 'sess_1', 'succeeded');
    await seedRun('r_failed', 'sess_1', 'failed');
    await seedRun('r_canceled', 'sess_1', 'canceled');
    await seedRun('r_other_session', 'sess_2', 'running');
    await seedRun('r_other_tenant', 'sess_1', 'running', 'tenant-b');
    expect(await runs.countActiveRunsBySession('tenant-a', 'sess_1')).toBe(3);
    expect(await runs.countActiveRunsBySession('tenant-a', 'sess_2')).toBe(1);
    expect(await runs.countActiveRunsBySession('tenant-b', 'sess_1')).toBe(1);
    expect(await runs.countActiveRunsBySession('tenant-a', 'sess_absent')).toBe(0);
  });

  it('reports session running work through the adapter, null when unreadable', async () => {
    await seedRun('r_live', 'sess_1', 'running');
    await seedRun('r_done', 'sess_1', 'succeeded');
    const facts: RunExitFactsPort = createRunExitFactsPort({ runs });
    expect(await facts.runningWork('tenant-a', 'session', 'sess_1')).toBe(1);
    expect(await facts.runningWork('tenant-a', 'session', 'sess_settled')).toBe(0);
    // A store without the optional counter cannot answer — that fact is
    // unreadable and must block the exit, not read as zero.
    const bare = createRunExitFactsPort({ runs: {} as never });
    expect(await bare.runningWork('tenant-a', 'session', 'sess_1')).toBeNull();
    const throwing = createRunExitFactsPort({
      runs: {
        countActiveRunsBySession: async () => {
          throw new Error('ledger unreadable');
        }
      }
    });
    expect(await throwing.runningWork('tenant-a', 'session', 'sess_1')).toBeNull();
  });

  it('counts unreleased delegation claims through an explicit key join', async () => {
    const sessions = await openSqliteSessionStore(database);
    const delegations = localSessionDelegations(database);
    await applySessionDelegationSchema(database);
    await sessions.createSession({
      sessionId: 'sess_1',
      tenantId: 'tenant-a',
      workspaceId: 'ws-1',
      ownerType: 'human',
      ownerId: 'user-owner',
      title: 'exit facts suite',
      now: T0
    });
    await delegations.createDelegation({ tenantId: 'tenant-a' }, 'sess_1', {
      delegationId: 'del_doc',
      parentRunId: 'run_parent_1',
      kind: 'task',
      taskPrompt: 'edit the document',
      resultSchema: {
        type: 'object',
        required: ['done'],
        properties: { done: { type: 'boolean' } }
      },
      context: { taskPrompt: 'edit the document', inputs: { doc: 'a.txt' } },
      recoveryCapability: null,
      depth: 1,
      resourceKeys: ['doc:a.txt'],
      waitFor: [],
      createdByType: 'human',
      createdById: 'user-owner',
      authorityCeiling: null,
      now: T0
    });

    // Store-level fact: an unreleased claim counts across every session of
    // the tenant; settling releases it.
    expect(await delegations.countActiveResourceClaims({ tenantId: 'tenant-a' }, 'doc:a.txt')).toBe(
      1
    );
    expect(await delegations.countActiveResourceClaims({ tenantId: 'tenant-b' }, 'doc:a.txt')).toBe(
      0
    );

    // No asserted vocabulary ⇒ unreadable (2026-10-18 ruling): mint-side keys
    // are free-form z.array(z.string()), so a default `${kind}:${id}` guess
    // could fold the live 'doc:a.txt' claim into a false zero — the port
    // refuses to guess and blocks the exit instead.
    const facts = createRunExitFactsPort({ runs, delegations });
    expect(await facts.runningWork('tenant-a', 'document', 'a.txt')).toBeNull();
    const joined = createRunExitFactsPort({
      runs,
      delegations,
      resourceKeyOf: (kind, id) => (kind === 'document' ? `doc:${id}` : `${kind}:${id}`)
    });
    expect(await joined.runningWork('tenant-a', 'document', 'a.txt')).toBe(1);

    await delegations.settleDelegation(
      { tenantId: 'tenant-a' },
      'sess_1',
      'del_doc',
      {
        status: 'settled',
        result: { done: true },
        resultDigest: 'sha256:x',
        resultValid: true,
        outputLength: 13
      },
      new Date(T0.getTime() + 1000)
    );
    expect(await joined.runningWork('tenant-a', 'document', 'a.txt')).toBe(0);
    // No delegation substrate wired ⇒ no claim-shaped work can exist.
    const bare = createRunExitFactsPort({ runs });
    expect(await bare.runningWork('tenant-a', 'document', 'a.txt')).toBe(0);
  });
});
