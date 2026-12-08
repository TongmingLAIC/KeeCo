import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { beforeEach, afterEach, describe, expect, it } from 'vitest';
import type { RunBudget } from '@keeco/contracts';
import { SqliteDatabase, sqliteEngine } from '@keeco/storage';
import type { SubmitRunInput } from '@keeco/agent-runtime';
// Pending A01 export requests (same note as the T08/T09 suites): the SQLite
// stores/ports below ship from their packages' src until the index exports
// land; tests then resolve them through dist like every other backend suite.
import { SqliteRunStore } from '../packages/agent-runtime/src/store/sqlite.js';
import { SqliteRunLedgerPort } from '../packages/plugin-platform/src/run-ledger-sqlite.js';
import { SqlRunToolApprovalPort } from '../packages/plugin-platform/src/run-tool-approvals.js';
import { createLedgerRunFactsPort } from '../packages/execution-plane/dist/session-run-facts.js';
import {
  describeSessionSkills,
  type RunFactsPort,
  type SkillMetadataPort
} from '../packages/execution-plane/dist/session-advance.js';

const BUDGET: RunBudget = { maxCalls: 10, maxAttemptsPerCall: 3, runDeadlineMs: 3_600_000 };
// Seeded relative to the real current time: this suite asserts no deadlines,
// but keeping the convention protects any later budget-sensitive addition.
const T0 = new Date();

/**
 * T11: the personal-local SQLite owner serves the SAME scheduler run-facts
 * read the cloud composition performs (its runFactsPort over a PG pool) —
 * one execution lane, two owners, no second authority.
 */
describe('personal-local session run facts (SQLite owner)', () => {
  let directory: string;
  let database: SqliteDatabase;
  let store: SqliteRunStore;

  const seed = async (overrides: Partial<SubmitRunInput> = {}) => {
    const submitted = await store.submitRun({
      runId: 'run_facts1',
      taskId: 'task_facts1',
      tenantId: 'tenant-a',
      workspaceId: 'ws-1',
      authority: 'local',
      idempotencyKey: 'op-facts-1',
      idempotencyDigest: 'digest-facts-1',
      prompt: 'summarize',
      tools: [],
      budget: BUDGET,
      binding: null,
      principal: null,
      history: null,
      now: T0,
      ...overrides
    });
    if (submitted.outcome !== 'created') throw new Error(`submit rejected: ${submitted.outcome}`);
    return submitted.run;
  };

  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), 'keeco-session-facts-'));
    database = await SqliteDatabase.open(join(directory, 'authority.db'));
    store = await SqliteRunStore.open(database);
  });

  afterEach(async () => {
    await database.close();
    await rm(directory, { recursive: true, force: true });
  });

  it('scopes facts to the owning tenant and mirrors the ledger row', async () => {
    const run = await seed();
    const facts = await createLedgerRunFactsPort({
      runs: store,
      ledger: new SqliteRunLedgerPort(database)
    }).getRun('tenant-a', run.id);
    expect(facts).toMatchObject({
      runId: run.id,
      status: 'pending',
      executionKind: 'legacy',
      runRole: 'unbound',
      tools: [],
      skills: [],
      calls: [],
      nativeCalls: [],
      approvalMode: 'on_demand',
      output: null,
      failure: null
    });
    // No approvals owner wired ⇒ the key is absent, never an invented [].
    expect(facts && 'nativeApprovals' in facts).toBe(false);
    // Cross-tenant reads see nothing — facts never leak across tenants.
    expect(
      await createLedgerRunFactsPort({
        runs: store,
        ledger: new SqliteRunLedgerPort(database)
      }).getRun('tenant-b', run.id)
    ).toBeNull();
  });

  it('derives adopted steer ids for harness runs from inputs with a session event seq', async () => {
    const run = await seed();
    await database.query("UPDATE agent_runs SET execution_kind = 'harness' WHERE id = ?", [run.id]);
    const now = new Date().toISOString();
    await database.query(
      `INSERT INTO agent_run_inputs
         (run_id, input_id, input_seq, role, content, session_event_seq, accepted_at, created_at)
       VALUES (?, 'in_kept', 1, 'user', 'supplement', 3, ?, ?),
              (?, 'in_plain', 2, 'user', 'supplement', NULL, ?, ?)`,
      [run.id, now, now, run.id, now, now]
    );
    const facts = await createLedgerRunFactsPort({
      runs: store,
      ledger: new SqliteRunLedgerPort(database)
    }).getRun('tenant-a', run.id);
    expect(facts?.executionKind).toBe('harness');
    expect(facts?.adoptedSteerInputIds).toEqual(['in_kept']);
  });

  it('surfaces correlations and durable approvals through the same facts read', async () => {
    const run = await seed();
    const approvals = new SqlRunToolApprovalPort(sqliteEngine(database));
    const recorded = await approvals.recordPendingApproval({
      runId: run.id,
      runtimeSessionId: 'sess-facts',
      callId: 'call_appr1',
      toolName: 'files.write',
      argumentsDigest: 'digest-appr-1',
      argumentsJson: '{"path":"a.txt"}',
      reason: 'side-effectful write',
      writerFence: 'f-facts-1',
      expiresAt: new Date(Date.now() + 60_000)
    });
    if (recorded.outcome === 'refused') throw new Error(recorded.reason);
    const now = new Date().toISOString();
    await database.query(
      `INSERT INTO agent_call_correlations
         (run_id, call_id, attempt_id, provider_or_tool, kind, dispatch_state,
          writer_fence, intent, intent_recorded_at)
       VALUES (?, 'call_corr1', 'att_corr1', 'files.write', 'tool', 'in-flight',
               'f-facts-1', ?, ?)`,
      [run.id, JSON.stringify({ arguments: { path: 'a.txt' } }), now]
    );
    const facts = await createLedgerRunFactsPort({
      runs: store,
      ledger: new SqliteRunLedgerPort(database),
      approvals
    }).getRun('tenant-a', run.id);
    expect(facts?.nativeCalls?.map((call) => call.callId)).toEqual(['call_corr1']);
    expect(facts?.nativeApprovals).toEqual([
      {
        callId: 'call_appr1',
        toolName: 'files.write',
        argumentsJson: '{"path":"a.txt"}',
        argumentsDigest: 'digest-appr-1',
        status: 'pending',
        requestedAt: expect.any(String) as string,
        decidedAt: null,
        decidedBy: null
      }
    ]);
  });
});

/** Ports enrich pins; unknown pins pass through unnamed, never with an invented name. */
describe('describeSessionSkills neutral seam (T11)', () => {
  const stub: SkillMetadataPort = {
    async describe(_tenantId, skillIds) {
      const rows = new Map([['skill-known', { name: 'Known Skill', description: 'does a thing' }]]);
      return new Map(skillIds.filter((id) => rows.has(id)).map((id) => [id, rows.get(id)!]));
    }
  };

  it('enriches pins the port knows and passes unknown pins through unnamed', async () => {
    const described = await describeSessionSkills(stub, 'tenant-a', [
      { skillId: 'skill-known', revisionId: 'rev-1' },
      { skillId: 'skill-unknown', revisionId: 'rev-2' }
    ]);
    expect(described).toEqual([
      {
        skillId: 'skill-known',
        revisionId: 'rev-1',
        name: 'Known Skill',
        description: 'does a thing'
      },
      { skillId: 'skill-unknown', revisionId: 'rev-2' }
    ]);
  });
});

// Compile-time contract reminders.
export type SqliteFactsIsRunFactsPort =
  ReturnType<typeof createLedgerRunFactsPort> extends RunFactsPort ? true : never;
export const satisfiesRunFactsPort: SqliteFactsIsRunFactsPort = true;
