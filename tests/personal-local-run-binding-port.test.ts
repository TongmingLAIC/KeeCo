import { createHash } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { beforeEach, afterEach, describe, expect, it } from 'vitest';
import { SqliteDatabase } from '@keeco/storage';
import { openSqliteSessionStore } from '../packages/plugins/src/modules/sessions/service/src/sqlite.js';
import type { SqlSessionStore } from '../packages/plugins/src/modules/sessions/service/src/session-store.js';
import { SqliteSessionDelegationStore } from '../packages/plugins/src/modules/sessions/service/src/delegation-sqlite.js';
import {
  SessionError,
  type RunBindingInput
} from '../packages/plugins/src/modules/sessions/service/src/domain.js';
import { SqliteRunStore } from '../packages/agent-runtime/src/store/sqlite.js';

const T0 = new Date();
const SCOPE = { tenantId: 'tenant-a' };

describe('session run binding over the SQLite run ledger', () => {
  let directory: string;
  let database: SqliteDatabase;
  let sessions: SqlSessionStore;
  let clock: number;

  /** Strictly increasing ISO timestamps — lexicographic == chronological. */
  const tick = (): string => new Date(++clock).toISOString();

  const seedRun = async (input: {
    id: string;
    status?: string;
    runRole?: string | null;
    parentRunId?: string | null;
    sessionId?: string | null;
    sessionStopEpoch?: number | null;
    tenantId?: string;
    inputJson?: string;
  }): Promise<void> => {
    await database.query(
      `INSERT INTO agent_runs (id, tenant_id, workspace_id, authority, idempotency_key,
         idempotency_digest, status, input, budget, usage, lease_generation, barrier,
         driver_state, driver_version, created_at, updated_at,
         session_id, run_role, parent_run_id, session_stop_epoch)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      [
        input.id,
        input.tenantId ?? 'tenant-a',
        'ws-1',
        'binding-port-test',
        `seed:${input.id}`,
        `digest:${input.id}`,
        input.status ?? 'running',
        input.inputJson ?? '{}',
        '{}',
        '{}',
        1,
        '{}',
        '{}',
        0,
        tick(),
        tick(),
        input.sessionId ?? null,
        input.runRole === undefined ? null : input.runRole,
        input.parentRunId ?? null,
        input.sessionStopEpoch ?? null
      ]
    );
  };

  const bind = async (overrides: Partial<RunBindingInput> = {}) => {
    try {
      return await sessions.bindRun(
        SCOPE,
        { sessionId: 'sess_p', runId: 'run_x', runRole: 'root', ...overrides },
        new Date(clock)
      );
    } catch (error) {
      if (error instanceof SessionError) return { error: error.code };
      throw error;
    }
  };

  const bindContext = async () => {
    const row = (
      await database.query(`SELECT policy_revision, next_input_seq FROM sessions WHERE id='sess_p'`)
    ).rows[0] as { policy_revision: number; next_input_seq: number };
    return {
      sessionId: 'sess_p',
      policyRevision: row.policy_revision,
      digest: createHash('sha256').update('[]').digest('hex'),
      sourceInputSeq: row.next_input_seq,
      sections: []
    };
  };

  const readRun = async (id: string) => {
    const row = (
      await database.query(
        `SELECT session_id, run_role, parent_run_id, sealed_strategy, session_stop_epoch,
           json_extract(input, '$.sessionContext') AS session_context FROM agent_runs
         WHERE id = ? AND tenant_id = 'tenant-a'`,
        [id]
      )
    ).rows[0] as
      | {
          session_id: string | null;
          run_role: string | null;
          parent_run_id: string | null;
          sealed_strategy: string | null;
          session_stop_epoch: number | null;
          session_context: string | null;
        }
      | undefined;
    if (!row) return null;
    return {
      sessionId: row.session_id,
      runRole: row.run_role,
      parentRunId: row.parent_run_id,
      sealedStrategy: row.sealed_strategy,
      stopEpoch: row.session_stop_epoch,
      sessionContext: row.session_context ? (JSON.parse(row.session_context) as unknown) : null
    };
  };

  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), 'keeco-binding-port-'));
    database = await SqliteDatabase.open(join(directory, 'ledger.db'));
    sessions = await openSqliteSessionStore(database);
    await sessions.createSession({
      sessionId: 'sess_p',
      tenantId: 'tenant-a',
      workspaceId: 'ws-1',
      ownerType: 'human',
      ownerId: 'user-owner',
      title: 'A2 binding suite',
      now: T0
    });
    // Sessions domain first, then the run ledger (T09 prepare-time order) —
    // the v1 DDL carries the one-live-root partial index this suite relies on.
    await new SqliteSessionDelegationStore(database).initialize();
    await SqliteRunStore.open(database);
    clock = T0.getTime();
  });

  afterEach(async () => {
    await database.close();
    await rm(directory, { recursive: true, force: true });
  });

  it('binds an unbound run and stamps the bind-time sessionContext exactly once', async () => {
    await seedRun({ id: 'run_x' });
    expect(await bind()).toEqual({ outcome: 'bound', runId: 'run_x' });
    const stamped = await bindContext();
    expect(await readRun('run_x')).toEqual({
      sessionId: 'sess_p',
      runRole: 'root',
      parentRunId: null,
      sealedStrategy: null,
      stopEpoch: null,
      sessionContext: stamped
    });
    // Re-binding the SAME session is idempotent — and never re-stamps.
    const second = await bind();
    expect(second).toEqual({ outcome: 'bound', runId: 'run_x' });
    expect(await readRun('run_x')).toMatchObject({ sessionContext: stamped });
  });

  it('stamps binding columns but never rewrites a submit-time sessionContext', async () => {
    const richContext = {
      sessionId: 'sess_p',
      policyRevision: 99,
      digest: 'ff'.repeat(32),
      sourceInputSeq: 11,
      sections: [{ kind: 'input', inputId: 'in_1' }]
    };
    await seedRun({ id: 'run_rich', inputJson: JSON.stringify({ sessionContext: richContext }) });

    expect(
      await bind({
        runId: 'run_rich',
        runRole: 'continuation',
        sealedStrategy: 'agent',
        stopEpoch: 4
      })
    ).toEqual({ outcome: 'bound', runId: 'run_rich' });
    expect(await readRun('run_rich')).toEqual({
      sessionId: 'sess_p',
      runRole: 'continuation',
      parentRunId: null,
      sealedStrategy: 'agent',
      stopEpoch: 4,
      sessionContext: richContext
    });
  });

  it('refuses to steal a run already bound to another session', async () => {
    await seedRun({ id: 'run_other', sessionId: 'sess_other', runRole: 'root' });

    expect(await bind({ runId: 'run_other' })).toEqual({ error: 'run_already_bound' });
    expect(await readRun('run_other')).toMatchObject({ sessionId: 'sess_other', runRole: 'root' });
  });

  it('refuses missing and cross-tenant runs', async () => {
    expect(await bind({ runId: 'run_missing' })).toEqual({ error: 'run_not_bound' });
    await seedRun({ id: 'run_b', tenantId: 'tenant-b' });
    expect(await bind({ runId: 'run_b' })).toEqual({ error: 'run_not_bound' });
    expect(await readRun('run_b')).toBeNull();
  });

  it('enforces the one-live-root invariant through the partial index', async () => {
    // A live mainline root already holds the slot…
    await seedRun({ id: 'run_live', sessionId: 'sess_p', runRole: 'root', status: 'running' });
    await seedRun({ id: 'run_x' });

    expect(await bind()).toEqual({ outcome: 'live_root_exists', runId: 'run_x' });
    expect(await readRun('run_x')).toMatchObject({ sessionId: null });

    // …children never compete for it.
    expect(await bind({ runRole: 'child' })).toEqual({ outcome: 'bound', runId: 'run_x' });

    // A continuation is the next root: it competes while the root is live…
    await seedRun({ id: 'run_cont' });
    expect(await bind({ runId: 'run_cont', runRole: 'continuation' })).toEqual({
      outcome: 'live_root_exists',
      runId: 'run_cont'
    });
    expect(await readRun('run_cont')).toMatchObject({ sessionId: null });

    // …and binds once the previous mainline run goes terminal.
    await database.query(
      `UPDATE agent_runs SET status='succeeded', updated_at=? WHERE id='run_live'`,
      [tick()]
    );
    expect(await bind({ runId: 'run_cont', runRole: 'continuation' })).toEqual({
      outcome: 'bound',
      runId: 'run_cont'
    });
  });

  it('touches the session and reports every refusal as a session error', async () => {
    await seedRun({ id: 'run_z' });
    const stale = '2000-01-01T00:00:00.000Z';
    await database.query(`UPDATE sessions SET updated_at=? WHERE id='sess_p'`, [stale]);
    const later = new Date(clock + 5_000);

    expect(
      await sessions.bindRun(SCOPE, { sessionId: 'sess_p', runId: 'run_z', runRole: 'root' }, later)
    ).toEqual({
      outcome: 'bound',
      runId: 'run_z'
    });
    // The session's updated_at comes from the storage clock, not the caller.
    const sessionAfter = (await database.query(`SELECT updated_at FROM sessions WHERE id='sess_p'`))
      .rows[0] as { updated_at: string };
    expect(sessionAfter.updated_at > stale).toBe(true);

    // Consumer taxonomy: missing run, foreign-bound run, missing session.
    await assertSessionError('run_not_bound', () =>
      sessions.bindRun(SCOPE, { sessionId: 'sess_p', runId: 'run_missing', runRole: 'root' }, later)
    );
    await seedRun({ id: 'run_foreign', sessionId: 'sess_other', runRole: 'root' });
    await assertSessionError('run_already_bound', () =>
      sessions.bindRun(SCOPE, { sessionId: 'sess_p', runId: 'run_foreign', runRole: 'root' }, later)
    );
    await assertSessionError('session_not_found', () =>
      sessions.bindRun(SCOPE, { sessionId: 'sess_none', runId: 'run_z', runRole: 'root' }, later)
    );

    // live_root_exists passes through as a consumer OUTCOME, not an error.
    // (run_z was seeded 'running' and bound as root above — it IS the live
    // root; a second live-root seed would violate the index on INSERT.)
    await seedRun({ id: 'run_w' });
    expect(
      await sessions.bindRun(SCOPE, { sessionId: 'sess_p', runId: 'run_w', runRole: 'root' }, later)
    ).toEqual({ outcome: 'live_root_exists', runId: 'run_w' });
  });
});

async function assertSessionError(code: string, call: () => Promise<unknown>): Promise<void> {
  try {
    await call();
    expect.unreachable(`expected SessionError ${code}`);
  } catch (error) {
    expect(error).toBeInstanceOf(SessionError);
    expect((error as SessionError).code).toBe(code);
  }
}
