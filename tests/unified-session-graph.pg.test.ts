/**
 * US07 (docs/plans/2026-09-29-unified-session-runtime-implementation.md):
 * graph/DSL admission + parent→child delegation + durable questions against a
 * throwaway schema with 0164/0165 applied, driven by REAL agent_runs rows.
 *
 * Scenario map (runtime/UNIFIED-SESSION-ACCEPTANCE.md):
 * - W01 invalid DSL → LOCATED diagnostics, zero dispatch, ≠ execution failure
 * - W02 deterministic digests; in-flight IR cannot silently change; plain
 *   Q&A never touches the graph lane
 * - W03/B09 child runs live in the ONE ledger, bind as 'child', settle as
 *   facts without writing main history; schema-checked settlement
 * - W04 exit 0 does not replace schema validation (result_schema_invalid)
 * - R10 exclusive resource claims: refusal + release-on-settle re-claim
 * - DC03 blocking scopes, answer binding, durable follow-up input,
 *   no timeout auto-approval by construction
 * - DC06 recovery from the ledger: resubmit / ledger_holds /
 *   awaiting_resolution / settlement_missing
 *
 * WRITTEN, NOT RUN — the unified verification phase executes these;
 * the PG describes skip silently without .local/test-database.yaml.
 */
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { randomBytes } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import { loadConfig } from '@keeco/config';
import type { Pool } from 'pg';
import { createPool } from '@keeco/storage';
import type {
  ControlEdge,
  NodeSpec,
  ValueSchema,
  WorkflowSpec
} from '@keeco/contracts/graph-definition';
import { isGraphWorkflowSpec, parseWorkflowSpec } from '@keeco/agent-platform';
import {
  compileGraphSource,
  graphPlanDigests,
  graphStructureDiagnostics,
  verifyGraphPlanMatches,
  type GraphPlan
} from '@keeco/agent-runtime/graph';
import {
  PgSessionAdmission,
  SessionDelegation,
  SessionItemProjection,
  SessionRunProjection,
  SessionService,
  validateDelegationResult,
  type SessionActorRef,
  type SessionDelegationLimits,
  type SessionExecutionPort,
  PgSessionDelegationStore
} from '@keeco/session';
import { dropTestSchema, migrateTestSchema } from './helpers/bounded-test-database.js';

// ---- Compile-lane fixtures (same frozen producer as tests/graph-plan.test.ts) ----------

const fixtures = JSON.parse(
  execFileSync(
    process.execPath,
    [
      'node_modules/tsx/dist/cli.mjs',
      '--tsconfig',
      'src/client/tsconfig.json',
      'tests/fixtures/agent-definition/from-client.mjs'
    ],
    { encoding: 'utf8' }
  )
) as Record<string, unknown>;

const scalar = (type: ValueSchema['type']): ValueSchema => ({
  type,
  enum: [],
  properties: [],
  required: []
});
const string = scalar('string');
const literal = (value: string) => ({
  kind: 'literal' as const,
  literal: { value: { kind: 'string' as const, string: value } }
});
const ref = (reference: string) => ({ kind: 'ref' as const, ref: { reference } });
const edge = (from: string, to: string, port = 'success', input = 'control'): ControlEdge => ({
  from: { nodeId: from, port },
  to: { nodeId: to, port: input }
});
const baseNode = (id: string) => ({
  id,
  kindVersion: 'v1' as const,
  inputs: [],
  outputs: [],
  failurePolicy: {}
});
const start = (): NodeSpec => ({
  ...baseNode('start'),
  kind: 'Start',
  config: {},
  outputs: [{ name: 'value', schemaRef: '#/schemas/text' }]
});
const transform = (id: string): NodeSpec => ({
  ...baseNode(id),
  kind: 'Transform',
  config: { transform: { expression: literal(id) } },
  outputs: [{ name: 'value', schemaRef: '#/schemas/text' }]
});
const end = (
  expression: ReturnType<typeof literal> | ReturnType<typeof ref> = literal('done')
): NodeSpec => ({
  ...baseNode('end'),
  kind: 'End',
  config: {},
  inputs: [{ name: 'answer', schemaRef: '#/schemas/text', expression }]
});
function definition(
  nodes: NodeSpec[],
  controlEdges: ControlEdge[],
  input = 'text',
  output = 'text'
): WorkflowSpec {
  const source = structuredClone(fixtures.workflow) as WorkflowSpec;
  source.interface = {
    inputSchemaRef: `#/schemas/${input}`,
    outputSchemaRef: `#/schemas/${output}`
  };
  source.graph.nodes = nodes as WorkflowSpec['graph']['nodes'];
  source.graph.controlEdges = controlEdges;
  source.graph.schemas = [{ name: 'text', schema: string }];
  source.stateContract.slots = [];
  source.dependencyRequirements = [];
  source.pluginBindings = [];
  return source;
}
const linear = (): WorkflowSpec =>
  definition(
    [start(), transform('left'), end(ref('left.value'))],
    [edge('start', 'left'), edge('left', 'end')]
  );
const parsed = (source: WorkflowSpec): WorkflowSpec => {
  const value = parseWorkflowSpec(source);
  if (!isGraphWorkflowSpec(value)) throw new Error('expected a full graph workflow spec');
  return value;
};
/** Reverses every object's key order: a semantically equal serialization variant. */
const reverseKeysDeep = (value: unknown): unknown =>
  Array.isArray(value)
    ? value.map(reverseKeysDeep)
    : value !== null && typeof value === 'object'
      ? Object.fromEntries(
          Object.entries(value)
            .reverse()
            .map(([key, nested]) => [key, reverseKeysDeep(nested)])
        )
      : value;

describe('US07 graph compile admission (W01/W02, pure)', () => {
  it('W01: collects LOCATED structural diagnostics, never dispatches', () => {
    const broken = definition(
      [start(), transform('left'), transform('left')],
      [edge('start', 'left'), edge('left', 'ghost')],
      'missing'
    );
    const structural = graphStructureDiagnostics(parsed(broken));
    expect(structural.map((d) => d.code).every((code) => code === 'graph_compile_structure')).toBe(
      true
    );
    expect(structural.map((d) => d.path)).toEqual(
      expect.arrayContaining([
        '/graph/nodes/left',
        '/graph/controlEdges/1',
        '/interface/inputSchemaRef'
      ])
    );
    // Compile is a DIAGNOSTIC category: a typed result, no throw, no plan.
    const result = compileGraphSource(parsed(broken));
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.diagnostics.length).toBe(3);
    expect('plan' in result).toBe(false);
  });

  it('W01: a semantic scope error lands one located diagnostic (≠ structural, ≠ execution)', () => {
    const scoped = definition(
      [start(), transform('left'), end(ref('ghost.value'))],
      [edge('start', 'left'), edge('left', 'end')]
    );
    const result = compileGraphSource(parsed(scoped));
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.diagnostics).toHaveLength(1);
    expect(result.diagnostics[0]).toMatchObject({
      code: 'graph_plan_scope',
      path: '/graph/nodes/end/inputs/0/expression'
    });
  });

  it('W02: same source compiles to identical fixed digests under key-order variance', () => {
    const first = compileGraphSource(parsed(linear()));
    const again = compileGraphSource(parsed(linear()));
    const shuffled = compileGraphSource(
      JSON.parse(JSON.stringify(reverseKeysDeep(linear()))) as WorkflowSpec
    );
    expect(first.ok && again.ok && shuffled.ok).toBe(true);
    if (!first.ok || !again.ok || !shuffled.ok) return;
    expect(again.digests).toEqual(first.digests);
    expect(shuffled.digests).toEqual(first.digests);
    expect(first.digests.irDigest).toMatch(/^sha256:[a-f0-9]{64}$/);
    expect(graphPlanDigests(first.plan)).toEqual(first.digests);
    // A different source is a different IR: modification is visible, never silent.
    const modified = compileGraphSource(
      parsed(
        definition(
          [start(), transform('other'), end(ref('other.value'))],
          [edge('start', 'other'), edge('other', 'end')]
        )
      )
    );
    expect(modified.ok).toBe(true);
    if (!modified.ok) return;
    expect(modified.digests.irDigest).not.toBe(first.digests.irDigest);
  });

  it('W02: verifyGraphPlanMatches rejects tampered in-flight IR', () => {
    const compiled = compileGraphSource(parsed(linear()));
    expect(compiled.ok).toBe(true);
    if (!compiled.ok) return;
    const clone = JSON.parse(JSON.stringify(compiled.plan)) as unknown as GraphPlan;
    expect(verifyGraphPlanMatches(clone).ok).toBe(true);
    const tampered = { ...clone, requiredNodeKinds: ['Bogus'] } as unknown as GraphPlan;
    const verdict = verifyGraphPlanMatches(tampered);
    expect(verdict.ok).toBe(false);
    if (verdict.ok) return;
    expect(verdict.diagnostics[0]?.path).toBe('/digest');
  });

  it('delegation result contract: located paths, JSON-Schema default openness', () => {
    const schema = {
      type: 'object' as const,
      properties: {
        summary: { type: 'string' as const },
        tags: { type: 'array' as const, items: { type: 'string' as const } }
      },
      required: ['summary']
    };
    expect(validateDelegationResult(schema, { summary: 'ok', extra: true })).toEqual({ ok: true });
    expect(validateDelegationResult(schema, { summary: 1 })).toEqual({
      ok: false,
      path: '$.summary',
      message: 'expected a string'
    });
    expect(validateDelegationResult(schema, {})).toEqual({
      ok: false,
      path: '$',
      message: "missing required property 'summary'"
    });
    expect(validateDelegationResult(schema, { summary: 's', tags: ['a', 2] })).toEqual({
      ok: false,
      path: '$.tags[1]',
      message: 'expected a string'
    });
  });
});

// ---- PG lane -------------------------------------------------------------------------------

const configPath = resolve('.local/test-database.yaml');
const describePg = existsSync(configPath) ? describe : describe.skip;
const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});

async function freshSchema(prefix: string): Promise<Pool> {
  const config = await loadConfig(configPath);
  if (!config.database) throw new Error('Missing test database');
  const schema = `${prefix}_${randomBytes(8).toString('hex')}`;
  const database = { ...config.database, schema };
  const pool = createPool(database, () => {});
  cleanup.push(async () => {
    try {
      await dropTestSchema(pool, schema);
    } finally {
      await pool.end();
    }
  });
  await migrateTestSchema(pool, schema);
  return pool;
}

const TENANT = 'tenant-graph';
const WORKSPACE = 'ws-graph';
const scope = { tenantId: TENANT, workspaceId: WORKSPACE };
const tenantScope = { tenantId: TENANT };
const owner: SessionActorRef = {
  type: 'human',
  id: 'u1',
  authorityCeiling: { tenantId: TENANT, workspaceId: WORKSPACE }
};

const RESULT_SCHEMA = {
  type: 'object' as const,
  properties: { summary: { type: 'string' as const } },
  required: ['summary']
};

/** Ledger-faithful port: run rows land in agent_runs with REAL idempotency
 * (UNIQUE tenant/workspace/idempotency_key), so dedup and recovery converge
 * exactly like the production adapter would. */
class LedgerPort implements SessionExecutionPort {
  private seq = 0;
  constructor(private readonly pool: Pool) {}
  async preflight() {
    return { ok: true as const };
  }
  async submitRun(input: {
    idempotencyKey: string;
    sessionId: string;
    inputId: string;
    prompt: string;
    actor: SessionActorRef;
    targetRunId?: string;
    kind: 'advance' | 'steer' | 'queue' | 'context';
  }) {
    if (input.kind === 'steer') {
      return { outcome: 'deferred' as const, reason: 'steer_run_input_adoption_pending' };
    }
    this.seq += 1;
    const runId = `run-${this.seq}-${input.idempotencyKey.replace(/[^a-z0-9]/gi, '').slice(0, 16)}`;
    const inserted = await this.pool.query<{ id: string }>(
      `INSERT INTO agent_runs (id, tenant_id, workspace_id, authority, idempotency_key,
                               idempotency_digest, status, input, budget, usage,
                               lease_generation, barrier, driver_state, created_at, updated_at)
       VALUES ($1, $2, $3, 'test', $4, $5, 'pending', '{}'::jsonb, '{}'::jsonb, '{}'::jsonb,
               1, 'null'::jsonb, 'null'::jsonb, now(), now())
       ON CONFLICT (tenant_id, workspace_id, idempotency_key) DO NOTHING
       RETURNING id`,
      [runId, TENANT, WORKSPACE, input.idempotencyKey, `digest-${input.idempotencyKey}`]
    );
    if ((inserted.rowCount ?? 0) === 1) {
      const represented = (
        input.actor.authorityCeiling as { onBehalfOf?: { userId?: string } } | null
      )?.onBehalfOf?.userId;
      await this.pool.query(`UPDATE agent_runs SET input=$2::jsonb WHERE id=$1`, [
        runId,
        JSON.stringify({
          principal: { subject: { kind: 'user', id: represented ?? input.actor.id } }
        })
      ]);
      return { outcome: 'created' as const, runId: inserted.rows[0]!.id };
    }
    const existing = await this.pool.query<{ id: string }>(
      `SELECT id FROM agent_runs WHERE tenant_id = $1 AND workspace_id = $2 AND idempotency_key = $3`,
      [TENANT, WORKSPACE, input.idempotencyKey]
    );
    return { outcome: 'duplicate' as const, runId: existing.rows[0]!.id };
  }
  async cancelRun() {
    return true;
  }
  async runStatus(tenantId: string, runId: string) {
    const result = await this.pool.query<{
      status: string;
      session_id: string;
      input: { principal?: { subject?: { id?: string } } };
    }>(`SELECT status,session_id,input FROM agent_runs WHERE id = $1 AND tenant_id = $2`, [
      runId,
      tenantId
    ]);
    return (result.rowCount ?? 0) === 1
      ? {
          status: String(result.rows[0]!.status),
          sessionId: result.rows[0]!.session_id,
          ...(result.rows[0]!.input.principal?.subject?.id === undefined
            ? {}
            : { principalId: result.rows[0]!.input.principal!.subject!.id! })
        }
      : null;
  }
}

interface Ctx {
  pool: Pool;
  store: PgSessionDelegationStore;
  admission: PgSessionAdmission;
  service: SessionService;
  delegations: SessionDelegation;
}

function ctx(pool: Pool, limits?: Partial<SessionDelegationLimits>): Ctx {
  const store = new PgSessionDelegationStore(pool);
  const admission = new PgSessionAdmission(pool);
  const execution = new LedgerPort(pool);
  const service = new SessionService({ store, admission, execution });
  const delegations = new SessionDelegation({
    store,
    delegations: store,
    sessions: service,
    execution,
    ...(limits ? { limits } : {})
  });
  return { pool, store, admission, service, delegations };
}

async function startSession(c: Ctx): Promise<string> {
  const credential = await c.service.createDraft(TENANT, owner);
  const result = await c.service.submit(scope, owner, {
    submissionToken: credential.submissionToken,
    text: 'start',
    kind: 'advance'
  });
  if (!result.ok) throw new Error(`submit failed: ${result.code}`);
  return result.sessionId;
}

async function mainlineRun(c: Ctx, sessionId: string): Promise<string> {
  const session = await c.store.getSession(tenantScope, sessionId);
  if (!session?.mainRunId) throw new Error('no mainline run');
  return session.mainRunId;
}

const delegate = (c: Ctx, sessionId: string, parentRunId: string, id: string, extra = {}) =>
  c.delegations.delegate(scope, owner, sessionId, {
    delegationId: id,
    parentRunId,
    taskPrompt: `subtask ${id}`,
    resultSchema: RESULT_SCHEMA,
    ...extra
  });

describePg('US07 delegation + questions (PG twin)', () => {
  it('W03/B09: child runs join the ONE ledger, bind as child, never write main history', async () => {
    const pool = await freshSchema('session_graph');
    const c = ctx(pool);
    const sessionId = await startSession(c);
    const parent = await mainlineRun(c, sessionId);
    const created = await delegate(c, sessionId, parent, 'd1');
    expect(created.outcome).toBe('created');
    if (created.outcome !== 'created') return;
    expect(created.childRunId).toBeTruthy();
    expect(created.delegation.state).toBe('dispatched');
    expect(created.delegation.depth).toBe(1);
    // The child lives in the shared ledger with session facts intact.
    const childRow = await pool.query<{
      session_id: string;
      run_role: string;
      parent_run_id: string;
    }>(`SELECT session_id, run_role, parent_run_id FROM agent_runs WHERE id = $1`, [
      created.childRunId
    ]);
    expect(childRow.rows[0]).toMatchObject({
      session_id: sessionId,
      run_role: 'child',
      parent_run_id: parent
    });
    // The child never competes for the live mainline slot.
    expect(await mainlineRun(c, sessionId)).toBe(parent);
    // Delegation lifecycle events are FACTS: no itemId, no main-history row.
    const events = await c.store.listEvents(tenantScope, sessionId, { afterSeq: -1 });
    const delegationEvents = events.events.filter((e) => e.type.startsWith('delegation.'));
    expect(delegationEvents.length).toBeGreaterThanOrEqual(2);
    expect(delegationEvents.every((e) => e.itemId == null)).toBe(true);
    // A child settlement folds to NO timeline item; a root one does.
    const projection = new SessionRunProjection({ store: c.store, admission: c.admission });
    await projection.projectRunSettlement(
      tenantScope,
      sessionId,
      {
        runId: parent,
        runRole: 'root',
        status: 'succeeded',
        output: 'done'
      },
      new Date()
    );
    await projection.projectRunSettlement(
      tenantScope,
      sessionId,
      {
        runId: created.childRunId!,
        runRole: 'child',
        status: 'succeeded',
        output: JSON.stringify({ summary: 'child done' })
      },
      new Date()
    );
    const items = new SessionItemProjection({ store: c.store });
    await items.advance(tenantScope, sessionId);
    const rows = await c.store.listItems(tenantScope, sessionId);
    expect(rows.find((row) => row.itemId === `run:${created.childRunId}`)).toBeUndefined();
    expect(rows.find((row) => row.itemId.startsWith('run:'))?.itemId).toBe(`run:${parent}`);
  });

  it('W04: schema validation gates settlement — exit 0 is not acceptance', async () => {
    const pool = await freshSchema('session_graph');
    const c = ctx(pool);
    const sessionId = await startSession(c);
    const parent = await mainlineRun(c, sessionId);
    const created = await delegate(c, sessionId, parent, 'd1');
    if (created.outcome !== 'created') throw new Error('delegate failed');
    const bad = await c.delegations.settleChild(tenantScope, owner, sessionId, 'd1', {
      status: 'succeeded',
      output: { summary: 42 }
    });
    expect(bad.outcome).toBe('settled');
    if (bad.outcome !== 'settled') return;
    expect(bad.delegation.state).toBe('failed');
    expect(bad.delegation.failure?.code).toBe('result_schema_invalid');
    expect(bad.delegation.resultValid).toBeFalsy();
    // The valid shape settles as success with the digest recorded.
    const created2 = await delegate(c, sessionId, parent, 'd2');
    if (created2.outcome !== 'created') throw new Error('delegate 2 failed');
    const good = await c.delegations.settleChild(tenantScope, owner, sessionId, 'd2', {
      status: 'succeeded',
      output: { summary: 'ok' }
    });
    expect(good.outcome).toBe('settled');
    if (good.outcome !== 'settled') return;
    expect(good.delegation.state).toBe('settled');
    expect(good.delegation.resultValid).toBe(true);
    expect(good.delegation.resultDigest).toMatch(/^sha256:[a-f0-9]{64}$/);
  });

  it('B09: depth ladder and per-parent child caps bound fan-out', async () => {
    const pool = await freshSchema('session_graph');
    const c = ctx(pool, { maxDepth: 2 });
    const sessionId = await startSession(c);
    const root = await mainlineRun(c, sessionId);
    const first = await delegate(c, sessionId, root, 'd1');
    if (first.outcome !== 'created' || !first.childRunId) throw new Error('d1 failed');
    expect(first.delegation.depth).toBe(1);
    const second = await delegate(c, sessionId, first.childRunId, 'd2');
    if (second.outcome !== 'created' || !second.childRunId) throw new Error('d2 failed');
    expect(second.delegation.depth).toBe(2);
    const third = await delegate(c, sessionId, second.childRunId, 'd3');
    expect(third.outcome).toBe('refused');
    if (third.outcome !== 'refused') return;
    expect(third.code).toBe('depth_exceeded');
    // Same-parent cap: d1 already holds one active slot under root, so the
    // second slot fills and the third is refused.
    const capped = await delegate(c, sessionId, root, 'c1', { maxChildRuns: 2 });
    expect(capped.outcome).toBe('created');
    const over = await delegate(c, sessionId, root, 'c2', { maxChildRuns: 2 });
    expect(over.outcome).toBe('refused');
    if (over.outcome !== 'refused') return;
    expect(over.code).toBe('max_children');
  });

  it('B09: authority widening and membership gates refuse without creating anything', async () => {
    const pool = await freshSchema('session_graph');
    const c = ctx(pool);
    const sessionId = await startSession(c);
    const parent = await mainlineRun(c, sessionId);
    const escalation = await delegate(c, sessionId, parent, 'd1', {
      childAuthorityCeiling: { tenantId: TENANT, workspaceId: 'other-ws' }
    });
    expect(escalation.outcome).toBe('refused');
    if (escalation.outcome !== 'refused') return;
    expect(escalation.code).toBe('permission_escalation');
    expect(await c.store.getDelegation(tenantScope, sessionId, 'd1')).toBeNull();
    // A viewer member cannot delegate; a non-creator cannot settle.
    const viewer: SessionActorRef = { type: 'human', id: 'u-viewer' };
    await c.store.addMembership({
      sessionId,
      tenantId: TENANT,
      principalType: 'human',
      principalId: 'u-viewer',
      role: 'viewer',
      historyGrant: false,
      now: new Date()
    });
    const denied = await c.delegations.delegate(scope, viewer, sessionId, {
      delegationId: 'd2',
      parentRunId: parent,
      taskPrompt: 'nope',
      resultSchema: RESULT_SCHEMA
    });
    expect(denied.outcome).toBe('refused');
    if (denied.outcome !== 'refused') return;
    expect(denied.code).toBe('permission_denied');
    const created = await delegate(c, sessionId, parent, 'd3');
    if (created.outcome !== 'created') throw new Error('d3 failed');
    const editor: SessionActorRef = { type: 'human', id: 'u-editor' };
    await c.store.addMembership({
      sessionId,
      tenantId: TENANT,
      principalType: 'human',
      principalId: 'u-editor',
      role: 'editor',
      historyGrant: false,
      now: new Date()
    });
    const forbidden = await c.delegations.settleChild(tenantScope, editor, sessionId, 'd3', {
      status: 'canceled'
    });
    expect(forbidden.outcome).toBe('forbidden');
    // The runtime (service actor) settles the same delegation.
    const runtime = await c.delegations.settleChild(
      tenantScope,
      { type: 'service', id: 'run-projection' },
      sessionId,
      'd3',
      { status: 'canceled' }
    );
    expect(runtime.outcome).toBe('settled');
  });

  it('R10: exclusive resource claims serialize through refusal and release on settle', async () => {
    const pool = await freshSchema('session_graph');
    const c = ctx(pool);
    const sessionId = await startSession(c);
    const parent = await mainlineRun(c, sessionId);
    const holder = await delegate(c, sessionId, parent, 'd1', { resourceKeys: ['file:report'] });
    expect(holder.outcome).toBe('created');
    const contended = await delegate(c, sessionId, parent, 'd2', { resourceKeys: ['file:report'] });
    expect(contended.outcome).toBe('refused');
    if (contended.outcome !== 'refused') return;
    expect(contended.code).toBe('resource_conflict');
    expect(contended.resourceKey).toBe('file:report');
    expect(contended.heldBy).toBe('d1');
    expect(await c.store.getDelegation(tenantScope, sessionId, 'd2')).toBeNull();
    // Settlement releases the claim; the refused caller's retry succeeds.
    await c.delegations.settleChild(tenantScope, owner, sessionId, 'd1', {
      status: 'succeeded',
      output: { summary: 'done' }
    });
    const retry = await delegate(c, sessionId, parent, 'd3', { resourceKeys: ['file:report'] });
    expect(retry.outcome).toBe('created');
  });

  it('delegate is idempotent by delegation id: replay, exactly one child run', async () => {
    const pool = await freshSchema('session_graph');
    const c = ctx(pool);
    const sessionId = await startSession(c);
    const parent = await mainlineRun(c, sessionId);
    const first = await delegate(c, sessionId, parent, 'd1');
    if (first.outcome !== 'created' || !first.childRunId) throw new Error('d1 failed');
    const replay = await delegate(c, sessionId, parent, 'd1');
    expect(replay.outcome).toBe('replay');
    const rows = await pool.query<{ id: string }>(
      `SELECT id FROM agent_runs WHERE tenant_id = $1 AND idempotency_key = $2`,
      [TENANT, 'delegation:d1']
    );
    expect(rows.rows).toHaveLength(1);
    expect(rows.rows[0]!.id).toBe(first.childRunId);
  });

  it('DC03: blocking scopes, option validation, answer binding, durable follow-up input', async () => {
    const pool = await freshSchema('session_graph');
    const c = ctx(pool);
    const sessionId = await startSession(c);
    const parent = await mainlineRun(c, sessionId);
    // d2 is independent; d1 waits for d2's settlement.
    const independent = await delegate(c, sessionId, parent, 'd3');
    if (independent.outcome !== 'created') throw new Error('d3 failed');
    expect(independent.delegation.state).toBe('dispatched');
    const prerequisite = await delegate(c, sessionId, parent, 'd2');
    if (prerequisite.outcome !== 'created' || !prerequisite.childRunId)
      throw new Error('d2 failed');
    const waiting = await delegate(c, sessionId, parent, 'd1', { waitFor: ['d2'] });
    if (waiting.outcome !== 'created') throw new Error('d1 failed');
    expect(waiting.delegation.state).toBe('pending');
    expect(waiting.childRunId).toBeNull();

    // A question blocks d1 (dependencies): independent d3 keeps running.
    const asked = await c.delegations.ask(scope, owner, sessionId, {
      questionId: 'q1',
      question: 'Should the report include the appendix?',
      options: ['yes', 'no'],
      blocking: 'dependencies',
      waitingDelegationIds: ['d1']
    });
    expect(asked.outcome).toBe('asked');
    if (asked.outcome !== 'asked') return;
    expect((await c.store.getDelegation(tenantScope, sessionId, 'd1'))?.state).toBe(
      'waiting_question'
    );
    expect((await c.store.getDelegation(tenantScope, sessionId, 'd3'))?.state).toBe('dispatched');
    // No deadline exists to expire: nothing auto-answers by construction.
    expect(asked.question.status).toBe('asked');
    expect(asked.question.answeredAt).toBeNull();

    // Empty answers are refused; members may provide nonempty free-text answers.
    const emptyAnswer = await c.delegations.answer(scope, owner, sessionId, 'q1', {
      answer: '   '
    });
    expect(emptyAnswer.outcome).toBe('invalid_answer');
    expect((await c.store.getQuestion(tenantScope, sessionId, 'q1'))?.status).toBe('asked');

    // Settling d2 does NOT unblock d1 — the question still holds it.
    await c.delegations.settleChild(tenantScope, owner, sessionId, 'd2', {
      status: 'succeeded',
      output: { summary: 'prereq done' }
    });
    expect((await c.store.getDelegation(tenantScope, sessionId, 'd1'))?.state).toBe(
      'waiting_question'
    );

    // The asking run has ENDED before the answer lands (DC03 durability).
    await pool.query(`UPDATE agent_runs SET status = 'succeeded' WHERE id = $1`, [parent]);
    const answered = await c.delegations.answer(scope, owner, sessionId, 'q1', { answer: 'yes' });
    expect(answered.outcome).toBe('answered');
    if (answered.outcome !== 'answered') return;
    expect(answered.question.status).toBe('answered');
    expect(answered.question.answer).toBe('yes');
    // The blocked dependency woke and dispatched.
    expect((await c.store.getDelegation(tenantScope, sessionId, 'd1'))?.state).toBe('dispatched');
    // The answer minted a REAL follow-up input via the deterministic token.
    expect(answered.followUpInputId).toBeTruthy();
    const followUp = await c.admission.getInput(tenantScope, sessionId, answered.followUpInputId!);
    expect(followUp).not.toBeNull();
    expect(followUp?.claim).toMatchObject({ claimedByRun: expect.any(String) });

    // Divergent answers conflict; identical ones replay without new inputs.
    const divergent = await c.delegations.answer(scope, owner, sessionId, 'q1', { answer: 'no' });
    expect(divergent.outcome).toBe('answer_conflict');
    const replay = await c.delegations.answer(scope, owner, sessionId, 'q1', { answer: 'yes' });
    expect(replay.outcome).toBe('replay');
    const inputsAfterReplay = await c.admission.listInputs(tenantScope, sessionId, { limit: 100 });
    expect(inputsAfterReplay.filter((input) => input.id === answered.followUpInputId)).toHaveLength(
      1
    );
    // The question is timeline-visible as ONE notice item.
    const items = new SessionItemProjection({ store: c.store });
    await items.advance(tenantScope, sessionId);
    const rows = await c.store.listItems(tenantScope, sessionId);
    const questionItem = rows.find((row) => row.itemId === 'question:q1');
    // The dedicated 'question' kind (contracts sessionItemKindSchema) — the
    // client routes it to the answer dock (US10 DC03 binding).
    expect(questionItem?.kind).toBe('question');
  });

  it('DC06: recovery converges from the ledger and never replays unknown writes', async () => {
    const pool = await freshSchema('session_graph');
    const c = ctx(pool);
    const sessionId = await startSession(c);
    const parent = await mainlineRun(c, sessionId);
    // (1) Crash before the ledger commit: neither a run nor a child binding
    // was committed. Restore that pending fixture; a successfully bound child
    // cannot predate its ledger row and must never be overwritten.
    const resubmit = await delegate(c, sessionId, parent, 'd-resubmit', {
      kind: 'code',
      recoveryCapability: 'unknown_writes'
    });
    if (resubmit.outcome !== 'created' || !resubmit.childRunId)
      throw new Error('d-resubmit failed');
    await pool.query(`DELETE FROM agent_runs WHERE id = $1`, [resubmit.childRunId]);
    await pool.query(
      `UPDATE session_delegations SET child_run_id=NULL, state='pending' WHERE id=$1 AND session_id=$2`,
      ['d-resubmit', sessionId]
    );
    await c.delegations.dispatchPending(scope, sessionId);
    const afterResubmit = await c.store.getDelegation(tenantScope, sessionId, 'd-resubmit');
    expect(afterResubmit?.childRunId).toBeTruthy();
    expect(afterResubmit?.childRunId).not.toBe(resubmit.childRunId);
    const keysA = await pool.query(
      `SELECT id FROM agent_runs WHERE tenant_id = $1 AND idempotency_key = $2`,
      [TENANT, 'delegation:d-resubmit']
    );
    expect(keysA.rows).toHaveLength(1);

    // (2) A live ledger row is authoritative: never steal it.
    await pool.query(`UPDATE agent_runs SET status = 'running' WHERE id = $1`, [
      afterResubmit!.childRunId
    ]);
    const recoveryB = await c.delegations.recoverPending(scope, sessionId);
    expect(recoveryB).toContainEqual(
      expect.objectContaining({
        delegationId: 'd-resubmit',
        outcome: 'ledger_holds',
        status: 'running'
      })
    );
    expect((await c.store.getDelegation(tenantScope, sessionId, 'd-resubmit'))?.state).toBe(
      'dispatched'
    );

    // (3) A settled unknown-writes CODE delegation awaits resolution — the
    // whole program is never blindly replayed.
    await pool.query(`UPDATE agent_runs SET status = 'succeeded' WHERE id = $1`, [
      afterResubmit!.childRunId
    ]);
    const recoveryC = await c.delegations.recoverPending(scope, sessionId);
    expect(recoveryC).toContainEqual({
      delegationId: 'd-resubmit',
      outcome: 'awaiting_resolution'
    });
    expect((await c.store.getDelegation(tenantScope, sessionId, 'd-resubmit'))?.state).toBe(
      'awaiting_resolution'
    );

    // (4) A terminal TASK run without settlement reports settlement_missing.
    const missing = await delegate(c, sessionId, parent, 'd-missing');
    if (missing.outcome !== 'created' || !missing.childRunId) throw new Error('d-missing failed');
    await pool.query(`UPDATE agent_runs SET status = 'succeeded' WHERE id = $1`, [
      missing.childRunId
    ]);
    const recoveryD = await c.delegations.recoverPending(scope, sessionId);
    expect(recoveryD).toContainEqual(
      expect.objectContaining({
        delegationId: 'd-missing',
        outcome: 'settlement_missing',
        status: 'succeeded'
      })
    );
  });

  it('DC06: a port without runStatus reports honestly instead of guessing', async () => {
    const pool = await freshSchema('session_graph');
    const c = ctx(pool);
    const sessionId = await startSession(c);
    const parent = await mainlineRun(c, sessionId);
    const created = await delegate(c, sessionId, parent, 'd1');
    if (created.outcome !== 'created' || !created.childRunId) throw new Error('d1 failed');
    const blind = new SessionDelegation({
      store: c.store,
      delegations: c.store,
      sessions: c.service,
      execution: {
        preflight: async () => ({ ok: true as const }),
        submitRun: async () => ({ outcome: 'refused' as const, reason: 'blind port' }),
        cancelRun: async () => true
      }
    });
    const recovery = await blind.recoverPending(scope, sessionId);
    expect(recovery).toContainEqual({
      delegationId: 'd1',
      outcome: 'run_status_unavailable'
    });
  });

  it('W02: plain Q&A never enters the graph lane', async () => {
    const pool = await freshSchema('session_graph');
    const c = ctx(pool);
    const sessionId = await startSession(c);
    const credential = await c.service.createDraft(TENANT, owner);
    const reply = await c.service.submit(scope, owner, {
      submissionToken: credential.submissionToken,
      sessionId,
      text: 'just a question, no graph',
      kind: 'advance'
    });
    expect(reply.ok).toBe(true);
    expect(await c.store.listDelegations(tenantScope, sessionId)).toHaveLength(0);
    const events = await c.store.listEvents(tenantScope, sessionId, { afterSeq: -1 });
    expect(
      events.events.filter(
        (e) => e.type.startsWith('delegation.') || e.type.startsWith('question.')
      )
    ).toHaveLength(0);
  });
});
