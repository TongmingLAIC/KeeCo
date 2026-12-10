import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { beforeEach, afterEach, describe, expect, it } from 'vitest';
import { SqliteDatabase } from '@keeco/storage';
// Pending A01 export requests (same note as the other personal-local
// suites): deep-src imports until the sessions service index exports land.
import { openSqliteSessionStore } from '../packages/plugins/src/modules/sessions/service/src/sqlite.js';
import { SqliteSessionDelegationStore } from '../packages/plugins/src/modules/sessions/service/src/delegation-sqlite.js';
import { SqliteAdmissionRunPort } from '../packages/plugins/src/modules/sessions/service/src/delegation-admission-run-port-sqlite.js';
import type { CreateDelegationInput } from '../packages/plugins/src/modules/sessions/service/src/delegation.js';
import { SqliteRunStore } from '../packages/agent-runtime/src/store/sqlite.js';

const T0 = new Date();
const SCOPE = { tenantId: 'tenant-a' };

/**
 * A2: the REAL SessionAdmissionRunPort over the single-owner SQLite ledger —
 * every query back-checked against the PG twin it mirrors
 * (admission-pg.ts LIVE_ROOT_SQL / recursive tree CTE / stop-epoch fence,
 * pg.ts 'session-input:' key and open-delegation scan). Seeded rows are
 * written directly: this suite tests the port's READS, not submit, which
 * has its own suites.
 */
describe('sqlite admission run port (A2 real ledger)', () => {
  let directory: string;
  let database: SqliteDatabase;
  let port: SqliteAdmissionRunPort;
  let delegations: SqliteSessionDelegationStore;
  let clock: number;

  /** Strictly increasing ISO timestamps — ORDER BY created_at DESC stays
   *  deterministic even when two runs land in the same millisecond. */
  const tick = (): string => new Date(++clock).toISOString();

  const seedRun = async (input: {
    id: string;
    status?: string;
    runRole?: string | null;
    parentRunId?: string | null;
    sessionStopEpoch?: number | null;
    idempotencyKey?: string;
    sessionId?: string | null;
    tenantId?: string;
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
        'admission-port-test',
        input.idempotencyKey ?? `seed:${input.id}`,
        `digest:${input.id}`,
        input.status ?? 'running',
        '{}',
        '{}',
        '{}',
        1,
        '{}',
        '{}',
        0,
        tick(),
        tick(),
        input.sessionId ?? 'sess_p',
        input.runRole === undefined ? 'root' : input.runRole,
        input.parentRunId ?? null,
        input.sessionStopEpoch ?? null
      ]
    );
  };

  const delegationInput = (
    overrides: Partial<CreateDelegationInput> = {}
  ): CreateDelegationInput => ({
    delegationId: 'del_ap1',
    parentRunId: 'run_parent_ap',
    kind: 'task',
    taskPrompt: 'sort the inbox',
    resultSchema: { type: 'object' },
    context: { taskPrompt: 'sort the inbox', inputs: {} },
    recoveryCapability: null,
    depth: 1,
    resourceKeys: [],
    waitFor: [],
    createdByType: 'human',
    createdById: 'user-owner',
    authorityCeiling: null,
    now: new Date(clock),
    ...overrides
  });

  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), 'keeco-admission-port-'));
    database = await SqliteDatabase.open(join(directory, 'ledger.db'));
    const sessions = await openSqliteSessionStore(database);
    await sessions.createSession({
      sessionId: 'sess_p',
      tenantId: 'tenant-a',
      workspaceId: 'ws-1',
      ownerType: 'human',
      ownerId: 'user-owner',
      title: 'A2 port suite',
      now: T0
    });
    delegations = new SqliteSessionDelegationStore(database);
    await delegations.initialize();
    // Sessions domain first, then the run ledger (T09 prepare-time order).
    await SqliteRunStore.open(database);
    port = new SqliteAdmissionRunPort(database);
    clock = T0.getTime();
  });

  afterEach(async () => {
    try {
      await database.close();
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('owns every session row it can see — and never adopts', async () => {
    expect(await port.ownsExecution('tenant-a', 'sess_p')).toBe(true);
    expect(await port.ownsExecution('tenant-a', 'sess_none')).toBe(false);
    expect(await port.ownsExecution('tenant-b', 'sess_p')).toBe(false);
    // The interface blesses absence as "never adopt"; this port deliberately
    // omits it — see the file header for the no-execution_scope ruling.
    expect((port as { tryAdoptExecution?: unknown }).tryAdoptExecution).toBeUndefined();
  });

  it('answers the mainline family exactly as the PG twin does', async () => {
    // A live root with a live child; a NEWER terminal root with a live child
    // (the orphan case that separates 'session' from 'run' scope).
    await seedRun({ id: 'run_a', status: 'running', runRole: 'root' });
    await seedRun({ id: 'run_c', status: 'running', runRole: 'child', parentRunId: 'run_a' });
    await seedRun({ id: 'run_b', status: 'succeeded', runRole: 'root' });
    await seedRun({ id: 'run_d', status: 'running', runRole: 'child', parentRunId: 'run_b' });

    expect(await port.liveRootExists('tenant-a', 'sess_p')).toBe(true);
    // Newest LIVE root, not newest root.
    expect(await port.liveRootRun('tenant-a', 'sess_p')).toEqual({
      runId: 'run_a',
      status: 'running'
    });
    // Newest root regardless of liveness.
    expect(await port.mainlineRun('tenant-a', 'sess_p')).toEqual({
      runId: 'run_b',
      status: 'succeeded'
    });
    expect(await port.latestMainlineStatus('tenant-a', 'sess_p')).toBe('succeeded');
    expect(await port.sessionHasLiveRuns('tenant-a', 'sess_p')).toBe(true);
    // 'session' seeds every live run; 'run' seeds the live mainline root and
    // recurses — run_d's parent is terminal, so only the a-tree stops.
    expect(await port.liveRunIds('tenant-a', 'sess_p', 'session')).toEqual([
      'run_a',
      'run_c',
      'run_d'
    ]);
    expect(await port.liveRunIds('tenant-a', 'sess_p', 'run')).toEqual(['run_a', 'run_c']);
    expect((await port.liveRuns('tenant-a', 'sess_p')).sort()).toEqual(['run_a', 'run_c', 'run_d']);
    expect(await port.targetRun('tenant-a', 'run_b')).toEqual({
      sessionId: 'sess_p',
      status: 'succeeded'
    });
    expect(await port.targetRun('tenant-b', 'run_b')).toBeNull();
    expect(await port.targetRun('tenant-a', 'run_missing')).toBeNull();
  });

  it('fences liveRuns at the stop epoch without resurrecting NULL-epoch runs', async () => {
    await seedRun({ id: 'run_e', sessionStopEpoch: 2 });
    await seedRun({ id: 'run_f', runRole: 'child', parentRunId: 'run_e', sessionStopEpoch: 1 });
    await seedRun({ id: 'run_g', runRole: 'child', parentRunId: 'run_e' });

    const at = async (epoch?: number) => (await port.liveRuns('tenant-a', 'sess_p', epoch)).sort();
    // Sealed at 2: the stop at epoch 2 already accounts for it (2 < 2 false).
    expect(await at(2)).toEqual(['run_f', 'run_g']);
    expect(await at(3)).toEqual(['run_e', 'run_f', 'run_g']);
    expect(await at()).toEqual(['run_e', 'run_f', 'run_g']);
  });

  it('finds the run an input created — by idempotency key, never across sessions', async () => {
    await seedRun({ id: 'run_in', idempotencyKey: 'session-input:in_7', status: 'pending' });

    expect(await port.inputRun('tenant-a', 'sess_p', 'in_7')).toEqual({
      runId: 'run_in',
      status: 'pending'
    });
    expect(await port.inputRun('tenant-a', 'sess_p', 'in_missing')).toBeNull();
    expect(await port.inputRun('tenant-a', 'sess_other', 'in_7')).toBeNull();
    expect(await port.sessionHasLiveRuns('tenant-a', 'sess_other')).toBe(false);
  });

  it('blocks the scheduler on LOCAL open delegations only', async () => {
    expect(await port.hasOpenDelegations('tenant-a', 'sess_p')).toBe(false);
    await delegations.createDelegation(SCOPE, 'sess_p', delegationInput());
    expect(await port.hasOpenDelegations('tenant-a', 'sess_p')).toBe(true);
    await delegations.setDelegationState(SCOPE, 'sess_p', 'del_ap1', 'settled', new Date(clock));
    expect(await port.hasOpenDelegations('tenant-a', 'sess_p')).toBe(false);
    // A REMOTE-stamped delegation belongs to the target-side inbox — the
    // local scheduler is not blocked by another node's work.
    await delegations.createDelegation(
      SCOPE,
      'sess_p',
      delegationInput({ delegationId: 'del_ap2', executionScope: 'cloud:tenant-a' })
    );
    expect(await port.hasOpenDelegations('tenant-a', 'sess_p')).toBe(false);
  });
});
