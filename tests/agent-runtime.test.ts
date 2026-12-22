import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { beforeAll, afterAll, beforeEach, describe, expect, it } from 'vitest';
import type { Pool } from 'pg';
import type { RunBudget } from '@keeco/contracts';
import { loadConfig } from '@keeco/config';
import { createPool } from '@keeco/storage';
import {
  InMemoryRunStore,
  PgRunStore,
  canRewind,
  canTransitionRun,
  initialDriverState,
  isDriverState,
  nextDriverAction,
  applyModelResponse,
  applyToolReceipts,
  prepareToolInput,
  toolUserArguments,
  coerceToolArguments,
  receiptAdvances,
  recoveryDecision,
  resolveSealedToolAlias,
  retryDecision,
  validateToolArguments,
  type DriverState,
  type RunRecord,
  type RunStore
} from '@keeco/agent-runtime';
import {
  dropTestSchema,
  migrateTestSchema,
  testDatabaseConfigPath
} from './helpers/bounded-test-database.js';

const BUDGET: RunBudget = { maxCalls: 10, maxAttemptsPerCall: 3, runDeadlineMs: 3_600_000 };
const T0 = new Date('2026-09-17T00:00:00Z');
const later = (ms: number) => new Date(T0.getTime() + ms);

describe('domain rules', () => {
  it('validates run transitions and rewind eligibility', () => {
    expect(canTransitionRun('pending', 'running')).toBe(true);
    expect(canTransitionRun('running', 'succeeded')).toBe(true);
    expect(canTransitionRun('running', 'canceled')).toBe(false);
    expect(canTransitionRun('succeeded', 'running')).toBe(false);
    expect(canRewind('running', false)).toBe(true);
    expect(canRewind('running', true)).toBe(false);
    expect(canRewind('failed', false)).toBe(false);
  });
  it('applies receipts only for the current in-flight generation', () => {
    expect(receiptAdvances({ generation: 2, status: 'in-flight' }, 2)).toBe(true);
    expect(receiptAdvances({ generation: 1, status: 'in-flight' }, 2)).toBe(false);
    expect(receiptAdvances({ generation: 2, status: 'succeeded' }, 2)).toBe(false);
  });
  it('never blindly retries unknown external effects', () => {
    expect(retryDecision('none', undefined)).toBe('retry');
    expect(retryDecision('idempotent', undefined)).toBe('retry');
    expect(retryDecision('external-unknown', true)).toBe('fail');
    expect(retryDecision('external-unknown', false)).toBe('retry');
    expect(retryDecision('external-unknown', undefined)).toBe('unknown');
    expect(recoveryDecision('external-unknown', true, false)).toBe('unknown');
    expect(recoveryDecision('none', true, true)).toBe('fail-run');
    expect(recoveryDecision('none', false, false)).toBe('await');
  });
  it('drives the agent loop through model and tool phases', () => {
    let state = initialDriverState('summarize this');
    expect(nextDriverAction(state)).toMatchObject({ action: 'create-model-call' });
    state = applyModelResponse(state, {
      content: null,
      toolCalls: [{ id: 'tc1', name: 'test.echo', arguments: '{"text":"hi"}' }]
    });
    expect(state.phase).toBe('tools');
    expect(nextDriverAction(state)).toMatchObject({ action: 'create-tool-calls' });
    state = applyToolReceipts(state, [{ toolCallId: 'tc1', succeeded: true, output: 'hi' }]);
    expect(state.transcript.at(-1)).toMatchObject({ role: 'tool', content: 'hi' });
    expect(nextDriverAction(state)).toMatchObject({ action: 'create-model-call' });
    state = applyModelResponse(state, { content: 'done', toolCalls: [] });
    expect(state.phase).toBe('done');
    expect(nextDriverAction(state)).toMatchObject({ action: 'complete', output: 'done' });
    expect(isDriverState(state)).toBe(true);
    expect(isDriverState({ nope: true })).toBe(false);
  });
  it('does not impose an implicit driver iteration limit', () => {
    const state: DriverState = { ...initialDriverState('x'), iteration: 1200, phase: 'model' };
    expect(nextDriverAction(state)).toMatchObject({ action: 'create-model-call', iteration: 1200 });
  });
  it('persists model-emitted tool calls verbatim on assistant transcript entries (replay contract)', () => {
    const state = applyModelResponse(initialDriverState('p'), {
      content: 'thinking',
      toolCalls: [{ id: 'tc7', name: 'test.echo', arguments: '{"text":"keep me"}' }]
    });
    expect(state.version).toBe(2);
    const assistant = state.transcript.at(-1);
    expect(assistant?.role).toBe('assistant');
    expect(assistant?.toolCalls).toEqual([
      { id: 'tc7', name: 'test.echo', arguments: '{"text":"keep me"}' }
    ]);
    // Pre-contract (v1) states without version/toolCalls remain valid driver
    // state: old checkpoints must keep restoring after the upgrade.
    expect(
      isDriverState({
        iteration: 1,
        transcript: [{ role: 'assistant', content: 'old', toolName: 'test.echo' }],
        pendingTools: [{ toolCallId: 'tc1', name: 'test.echo', arguments: '{}' }],
        phase: 'tools',
        finalOutput: null
      })
    ).toBe(true);
  });
  it('separates trusted tool metadata from model-controlled arguments', () => {
    const prepared = prepareToolInput(
      { toolCallId: 'tc1', name: 'test.echo', arguments: '{"text":"hi"}' },
      3
    );
    expect(prepared.admission).toBeUndefined();
    expect(prepared.input).toEqual({
      toolCallId: 'tc1',
      name: 'test.echo',
      round: 3,
      rawArguments: '{"text":"hi"}',
      text: 'hi'
    });
  });
  it('preserves a declared business name without changing trusted routing metadata', () => {
    const tool = { toolCallId: 'call', name: 'project.create', arguments: '{"name":"Release"}' };
    expect(prepareToolInput(tool, 1).admission?.code).toBe('reserved_tool_argument');
    const schema = { type: 'object', properties: { name: { type: 'string' } } };
    const accepted = prepareToolInput(tool, 1, schema);
    expect(accepted.admission).toBeUndefined();
    expect(accepted.input.name).toBe('project.create');
    expect(toolUserArguments(accepted.input)).toEqual({ name: 'Release' });
    expect(
      prepareToolInput({ ...tool, arguments: '{"declaredNameArgument":"forged"}' }, 1, schema)
        .admission?.code
    ).toBe('reserved_tool_argument');
  });
  it('resolves a provider-sanitized wire alias only against an unambiguous sealed capability', () => {
    const sealed = [
      { capability: 'connector.feishu-workspace.read-document' },
      { capability: 'connector.feishu-calendar.list-calendars' }
    ];
    expect(resolveSealedToolAlias('connector_feishu-workspace_read-document', sealed)).toBe(
      'connector.feishu-workspace.read-document'
    );
    // The exact capability id is returned unchanged.
    expect(resolveSealedToolAlias('connector.feishu-workspace.read-document', sealed)).toBe(
      'connector.feishu-workspace.read-document'
    );
    // An unknown wire name stays unresolved so the existing refusal path stays fail-closed.
    expect(resolveSealedToolAlias('connector_feishu-workspace_missing', sealed)).toBe(
      'connector_feishu-workspace_missing'
    );
  });
  it('refuses an ambiguous wire alias instead of widening the sealed surface', () => {
    const sealed = [
      { capability: 'connector.feishu-workspace.read-document' },
      { capability: 'connector_feishu-workspace.read-document' }
    ];
    // Both sealed capabilities sanitize to the same wire name.
    expect(resolveSealedToolAlias('connector_feishu-workspace_read-document', sealed)).toBe(
      'connector_feishu-workspace_read-document'
    );
  });
  it('flags reserved keys, non-objects and unparseable arguments without losing the payload', () => {
    const reserved = prepareToolInput(
      { toolCallId: 'tc1', name: 'test.echo', arguments: '{"round":99,"text":"x"}' },
      1
    );
    expect(reserved.admission?.code).toBe('reserved_tool_argument');
    expect(reserved.input.toolCallId).toBe('tc1');
    expect(reserved.input.round).toBe(1);
    expect(reserved.input.rawArguments).toBe('{"round":99,"text":"x"}');
    expect('text' in reserved.input).toBe(false);

    const badJson = prepareToolInput(
      { toolCallId: 'tc2', name: 'test.echo', arguments: 'not json {' },
      1
    );
    expect(badJson.admission?.code).toBe('invalid_tool_arguments');
    expect(badJson.input.rawArguments).toBe('not json {');

    const notObject = prepareToolInput(
      { toolCallId: 'tc3', name: 'test.echo', arguments: '[1,2]' },
      1
    );
    expect(notObject.admission?.code).toBe('invalid_tool_arguments');
    expect(notObject.input.rawArguments).toBe('[1,2]');
  });
  it('validates declared constraints of capability input schemas', () => {
    const schema = {
      type: 'object',
      properties: { text: { type: 'string' }, count: { type: 'number' } },
      required: ['text']
    };
    expect(validateToolArguments(schema, { text: 'hi' })).toBeNull();
    expect(validateToolArguments(schema, { text: 'hi', count: 3 })).toBeNull();
    expect(validateToolArguments(schema, { text: 'hi', extra: true })).toBeNull();
    expect(validateToolArguments(schema, { count: 3 })).toContain('required');
    expect(validateToolArguments(schema, { text: 42 })).toContain('text');
    expect(validateToolArguments(schema, { text: 'hi', count: 'many' })).toContain('count');
    expect(validateToolArguments(schema, { text: 'hi', count: 'many' })).toContain(
      'Supply correct parameters before retrying'
    );
    const coerced = coerceToolArguments(
      {
        type: 'object',
        properties: {
          count: { type: 'integer' },
          ready: { type: 'boolean' },
          commands: { type: 'array' }
        }
      },
      { count: '3', ready: 'true', commands: '[{"type":"insertSlide"}]', note: 'kept' }
    );
    expect(coerced).toEqual({
      count: 3,
      ready: true,
      commands: [{ type: 'insertSlide' }],
      note: 'kept'
    });
    expect(
      validateToolArguments({ type: 'object', properties: { count: { type: 'integer' } } }, coerced)
    ).toBeNull();
  });

  it('enforces additionalProperties: false without properties and ignores Object.prototype keys', () => {
    expect(
      validateToolArguments({ type: 'object', additionalProperties: false }, { unexpected: 1 })
    ).toContain('not an allowed property');
    expect(validateToolArguments({ type: 'object', additionalProperties: false }, {})).toBeNull();
    expect(
      validateToolArguments(
        { type: 'object', properties: { text: { type: 'string' } }, additionalProperties: false },
        { text: 'hi', toString: 'evil' }
      )
    ).toContain('arguments.toString is not an allowed property');
    expect(
      validateToolArguments(
        { type: 'object', properties: { toString: { type: 'string' } }, required: ['toString'] },
        {}
      )
    ).toContain('arguments.toString is required');
  });
});

async function seedRun(
  store: RunStore,
  options: { id: string; idempotencyKey?: string; digest?: string; budget?: RunBudget } = {
    id: 'run_seed'
  }
): Promise<RunRecord> {
  await store.submitRun({
    runId: options.id,
    taskId: `task_${options.id}`,
    tenantId: 'tenant-a',
    workspaceId: 'ws-1',
    authority: 'local',
    idempotencyKey: options.idempotencyKey ?? `key-${options.id}`,
    idempotencyDigest: options.digest ?? 'digest-1',
    prompt: 'do the thing',
    tools: ['test.echo'],
    budget: options.budget ?? BUDGET,
    binding: null,
    principal: null,
    history: null,
    now: T0
  });
  const advanced = await store.advanceDriver(
    options.id,
    0,
    { status: 'running', driverState: initialDriverState('do the thing') },
    T0
  );
  if (!advanced) throw new Error('seed failed');
  return advanced;
}

async function openCall(store: RunStore, runId: string, key = 'm1') {
  const created = await store.createCall({
    callId: `call_${runId}_${key}`,
    runId,
    kind: 'model',
    capabilityId: 'model.generate',
    capabilityVersion: '1.0.0',
    input: { transcript: [] },
    idempotencyKey: `${runId}:${key}`,
    sideEffect: 'none',
    deadlineAt: null,
    now: T0
  });
  if (created.outcome !== 'created') throw new Error(`call rejected: ${created.reason}`);
  const claim = await store.claimDispatch({ workerId: 'w1', leaseTtlMs: 60_000, now: T0 });
  if (!claim) throw new Error('dispatch not claimed');
  return claim;
}

/** Contract suite: identical behavior for the in-memory and PostgreSQL stores. */
function runStoreContract(
  name: string,
  makeStore: () => Promise<RunStore>,
  cleanup?: () => Promise<void>
) {
  describe(`${name} store contract`, () => {
    beforeEach(async () => {
      await cleanup?.();
    });

    it('deduplicates submissions by key and digest and detects conflicts', async () => {
      const store = await makeStore();
      const first = await store.submitRun({
        runId: 'run_idem1',
        taskId: 'task_idem1',
        tenantId: 'tenant-a',
        workspaceId: 'ws-1',
        authority: 'local',
        idempotencyKey: 'op-42',
        idempotencyDigest: 'digest-1',
        prompt: 'same body',
        tools: [],
        budget: BUDGET,
        binding: null,
        principal: null,
        history: null,
        now: T0
      });
      expect(first.outcome).toBe('created');
      const again = await store.submitRun({
        runId: 'run_idem2',
        taskId: 'task_idem2',
        tenantId: 'tenant-a',
        workspaceId: 'ws-1',
        authority: 'local',
        idempotencyKey: 'op-42',
        idempotencyDigest: 'digest-1',
        prompt: 'same body',
        tools: [],
        budget: BUDGET,
        binding: null,
        principal: null,
        history: null,
        now: later(1000)
      });
      expect(again.outcome).toBe('duplicate');
      expect(again.outcome === 'duplicate' && again.run.id).toBe('run_idem1');
      const conflict = await store.submitRun({
        runId: 'run_idem3',
        taskId: 'task_idem3',
        tenantId: 'tenant-a',
        workspaceId: 'ws-1',
        authority: 'local',
        idempotencyKey: 'op-42',
        idempotencyDigest: 'digest-2',
        prompt: 'different body',
        tools: [],
        budget: BUDGET,
        binding: null,
        principal: null,
        history: null,
        now: later(2000)
      });
      expect(conflict.outcome).toBe('conflict');
      const other = await store.submitRun({
        runId: 'run_idem4',
        taskId: 'task_idem4',
        tenantId: 'tenant-b',
        workspaceId: 'ws-1',
        authority: 'local',
        idempotencyKey: 'op-42',
        idempotencyDigest: 'digest-1',
        prompt: 'same body',
        tools: [],
        budget: BUDGET,
        binding: null,
        principal: null,
        history: null,
        now: T0
      });
      expect(other.outcome).toBe('created');
    });

    it('guards driver writes with optimistic versions and legal transitions', async () => {
      const store = await makeStore();
      const run = await seedRun(store, { id: 'run_adv' });
      const stale = await store.advanceDriver(run.id, 0, { output: 'x' }, T0);
      expect(stale).toBeNull();
      const current = await store.advanceDriver(
        run.id,
        run.driverVersion,
        { output: 'partial' },
        later(1)
      );
      expect(current?.output).toBe('partial');
      expect(current?.driverVersion).toBe(run.driverVersion + 1);
      await expect(
        store.advanceDriver(run.id, current!.driverVersion, { status: 'succeeded' }, later(2))
      ).resolves.toMatchObject({ status: 'succeeded' });
      await expect(
        store.advanceDriver(run.id, current!.driverVersion + 1, { status: 'running' }, later(3))
      ).rejects.toThrow(/Illegal run transition/);
    });

    it('enforces call budgets, barrier and duplicate idempotency keys', async () => {
      const store = await makeStore();
      const run = await seedRun(store, { id: 'run_budget', budget: { ...BUDGET, maxCalls: 1 } });
      const first = await store.createCall({
        callId: 'call_budget_1',
        runId: run.id,
        kind: 'model',
        capabilityId: 'model.generate',
        capabilityVersion: '1.0.0',
        input: {},
        idempotencyKey: `${run.id}:1`,
        sideEffect: 'none',
        deadlineAt: null,
        now: T0
      });
      expect(first.outcome).toBe('created');
      const duplicate = await store.createCall({
        callId: 'call_budget_1b',
        runId: run.id,
        kind: 'model',
        capabilityId: 'model.generate',
        capabilityVersion: '1.0.0',
        input: {},
        idempotencyKey: `${run.id}:1`,
        sideEffect: 'none',
        deadlineAt: null,
        now: T0
      });
      expect(duplicate.outcome).toBe('rejected');
      expect(duplicate.outcome === 'rejected' && duplicate.reason).toBe('duplicate');
      const overBudget = await store.createCall({
        callId: 'call_budget_2',
        runId: run.id,
        kind: 'tool',
        capabilityId: 'test.echo',
        capabilityVersion: '1.0.0',
        input: {},
        idempotencyKey: `${run.id}:2`,
        sideEffect: 'none',
        deadlineAt: null,
        now: T0
      });
      expect(overBudget.outcome).toBe('rejected');
      expect(overBudget.outcome === 'rejected' && overBudget.reason).toBe('budget');
      await store.rewindRun(
        run.id,
        (
          await store.saveCheckpoint({
            id: 'cp_budget',
            runId: run.id,
            generation: run.leaseGeneration,
            state: initialDriverState('rewound'),
            reason: 'test',
            now: T0
          })
        ).id,
        T0
      );
      const afterRewind = await store.getRun(run.id);
      await store.advanceDriver(run.id, afterRewind!.driverVersion, { status: 'running' }, T0);
      const barrierBlocked = await store.createCall({
        callId: 'call_budget_3',
        runId: run.id,
        kind: 'model',
        capabilityId: 'model.generate',
        capabilityVersion: '1.0.0',
        input: {},
        idempotencyKey: `${run.id}:3`,
        sideEffect: 'none',
        deadlineAt: null,
        now: later(5)
      });
      expect(barrierBlocked.outcome === 'rejected' && barrierBlocked.reason).not.toBe(
        'barrier-active'
      );
    });

    it('settles receipts idempotently and archives receipts from inactive calls', async () => {
      const store = await makeStore();
      const run = await seedRun(store, { id: 'run_receipt' });
      const claim = await openCall(store, run.id);
      const applied = await store.applyReceipt({
        attemptId: claim.attempt.id,
        receipt: {
          attemptId: claim.attempt.id,
          leaseGeneration: claim.attempt.generation,
          outcome: 'succeeded',
          output: { content: 'answer' }
        },
        now: later(10)
      });
      expect(applied.result).toBe('settled');
      expect(applied.result === 'settled' && applied.call.status).toBe('succeeded');
      // Identical redelivery of the settled outcome is a duplicate.
      const identical = await store.applyReceipt({
        attemptId: claim.attempt.id,
        receipt: {
          attemptId: claim.attempt.id,
          leaseGeneration: claim.attempt.generation,
          outcome: 'succeeded',
          output: { content: 'answer' }
        },
        now: later(15)
      });
      expect(identical.result).toBe('duplicate');
      // A later DIFFERING outcome is a late fact (E01 R: receive ≠ advance):
      // archived with an event, never re-advancing the settled call.
      const late = await store.applyReceipt({
        attemptId: claim.attempt.id,
        receipt: {
          attemptId: claim.attempt.id,
          leaseGeneration: claim.attempt.generation,
          outcome: 'failed',
          error: { code: 'x', message: 'x' }
        },
        now: later(20)
      });
      expect(late.result).toBe('archived');
      expect(late.result === 'archived' && late.reason).toBe('attempt-settled');
      const callAfter = (await store.listCalls(run.id)).find((c) => c.id === claim.call.id);
      expect(callAfter?.status).toBe('succeeded');
      const receiptEvents = await store.listEvents(run.id, 0, 100);
      expect(
        receiptEvents.events.some((event) => event.type === 'attempt.late_receipt_archived')
      ).toBe(true);
      await store.cancelRun(run.id, later(30));
      const canceledCall = await store.createCall({
        callId: 'call_receipt_2',
        runId: run.id,
        kind: 'tool',
        capabilityId: 'test.echo',
        capabilityVersion: '1.0.0',
        input: { text: 'x' },
        idempotencyKey: `${run.id}:2`,
        sideEffect: 'none',
        deadlineAt: null,
        now: later(40)
      });
      expect(canceledCall.outcome).toBe('rejected');
    });

    it.each(['failed', 'canceled'] as const)(
      'retains partial model output on a %s receipt without accepting later replacements',
      async (outcome) => {
        const store = await makeStore();
        const run = await seedRun(store, { id: `run_partial_${outcome}` });
        const claim = await openCall(store, run.id);
        if (outcome === 'canceled') await store.cancelRun(run.id, later(1));
        const output = {
          content: 'actual partial text',
          reasoning: 'actual reasoning',
          toolCalls: [],
          partial: true
        };
        const receipt = {
          attemptId: claim.attempt.id,
          leaseGeneration: claim.attempt.generation,
          outcome,
          output,
          error: { code: 'interrupted', message: 'interrupted' }
        };
        expect(
          (await store.applyReceipt({ attemptId: claim.attempt.id, receipt, now: later(10) }))
            .result
        ).toBe('settled');
        expect((await store.listCalls(run.id))[0]).toMatchObject({
          status: outcome,
          result: output
        });
        await store.applyReceipt({
          attemptId: claim.attempt.id,
          receipt: { ...receipt, outcome: 'succeeded', output: { content: 'late replacement' } },
          now: later(20)
        });
        expect((await store.listCalls(run.id))[0]).toMatchObject({
          status: outcome,
          result: output
        });
      }
    );

    it('cancels immediately without in-flight attempts and converges with them', async () => {
      const store = await makeStore();
      const idle = await seedRun(store, { id: 'run_cancel_idle' });
      const immediate = await store.cancelRun(idle.id, T0);
      expect(immediate.outcome).toBe('canceled');
      const twice = await store.cancelRun(idle.id, later(1));
      expect(twice.outcome).toBe('rejected');
      expect(twice.outcome === 'rejected' && twice.reason).toBe('terminal');

      const busy = await seedRun(store, { id: 'run_cancel_busy' });
      const claim = await openCall(store, busy.id);
      const converging = await store.cancelRun(busy.id, T0);
      expect(converging.outcome).toBe('canceling');
      const settled = await store.applyReceipt({
        attemptId: claim.attempt.id,
        receipt: {
          attemptId: claim.attempt.id,
          leaseGeneration: claim.attempt.generation,
          outcome: 'succeeded'
        },
        now: later(10)
      });
      expect(settled.result).toBe('settled');
      expect(settled.result === 'settled' && settled.runFinalized).toBe(true);
      expect((await store.getRun(busy.id))?.status).toBe('canceled');
      const calls = await store.listCalls(busy.id);
      expect(calls.find((c) => c.id === claim.call.id)?.status).toBe('succeeded');
    });

    it('rewinds through a barrier: bump generation, stale attempts, archived late receipts', async () => {
      const store = await makeStore();
      const run = await seedRun(store, { id: 'run_rewind' });
      const checkpoint = await store.saveCheckpoint({
        id: 'cp_rewind',
        runId: run.id,
        generation: run.leaseGeneration,
        state: initialDriverState('do the thing'),
        reason: 'before tools',
        now: T0
      });
      const claim = await openCall(store, run.id);
      const rewound = await store.rewindRun(run.id, checkpoint.id, later(100));
      expect(rewound.outcome).toBe('rewound');
      if (rewound.outcome !== 'rewound') return;
      expect(rewound.run.leaseGeneration).toBe(run.leaseGeneration + 1);
      expect(rewound.run.barrier).toMatchObject({
        active: false,
        reason: 'rewound',
        targetCheckpointId: checkpoint.id
      });
      const lateReceipt = await store.applyReceipt({
        attemptId: claim.attempt.id,
        receipt: {
          attemptId: claim.attempt.id,
          leaseGeneration: claim.attempt.generation,
          outcome: 'succeeded',
          output: { content: 'late' }
        },
        now: later(200)
      });
      expect(lateReceipt.result).toBe('archived');
      expect(lateReceipt.result === 'archived' && lateReceipt.reason).toBe('call-inactive');
      const archivedCall = (await store.listCalls(run.id)).find((c) => c.id === claim.call.id);
      expect(archivedCall?.status).toBe('canceled');
      const foreign = await seedRun(store, { id: 'run_rewind_other' });
      const foreignResult = await store.rewindRun(
        run.id,
        (
          await store.saveCheckpoint({
            id: 'cp_foreign',
            runId: foreign.id,
            generation: 1,
            state: {},
            reason: 'foreign',
            now: T0
          })
        ).id,
        T0
      );
      expect(foreignResult.outcome).toBe('rejected');
      expect(foreignResult.outcome === 'rejected' && foreignResult.reason).toBe(
        'checkpoint-foreign'
      );
      const terminal = await store.advanceDriver(
        run.id,
        rewound.run.driverVersion,
        { status: 'succeeded', output: 'done' },
        later(300)
      );
      expect(terminal?.status).toBe('succeeded');
      expect((await store.rewindRun(run.id, checkpoint.id, later(301))).outcome).toBe('rejected');
    });

    it('recovers expired leases: re-dispatch pure work, never retry unknown effects', async () => {
      const store = await makeStore();
      const pure = await seedRun(store, { id: 'run_recover_pure' });
      const pureClaim = await openCall(store, pure.id, 'pure');
      const pureRecovery = await store.recoverExpired({ now: later(120_000), limit: 10 });
      expect(pureRecovery).toContainEqual({
        action: 're-dispatched',
        runId: pure.id,
        callId: pureClaim.call.id
      });
      const reClaimed = await store.claimDispatch({
        workerId: 'w2',
        leaseTtlMs: 60_000,
        now: later(120_000)
      });
      expect(reClaimed?.call.id).toBe(pureClaim.call.id);
      expect(reClaimed?.attempt.id).not.toBe(pureClaim.attempt.id);

      const unknown = await seedRun(store, { id: 'run_recover_unknown' });
      const unknownCreated = await store.createCall({
        callId: 'call_recover_unknown',
        runId: unknown.id,
        kind: 'tool',
        capabilityId: 'test.side-effects',
        capabilityVersion: '1.0.0',
        input: {},
        idempotencyKey: `${unknown.id}:u`,
        sideEffect: 'external-unknown',
        // Recovery exercises an already authorized external operation.
        approvalVerdict: { kind: 'allow' },
        deadlineAt: null,
        now: T0
      });
      expect(unknownCreated.outcome).toBe('created');
      const unknownClaim = await store.claimDispatch({
        workerId: 'w3',
        leaseTtlMs: 60_000,
        now: T0
      });
      expect(unknownClaim?.call.id).toBe('call_recover_unknown');
      const unknownRecovery = await store.recoverExpired({ now: later(120_000), limit: 10 });
      expect(unknownRecovery).toContainEqual({
        action: 'run-failed',
        runId: unknown.id,
        code: 'unknown_side_effect',
        message: expect.stringContaining('call_recover_unknown')
      });
      expect((await store.getRun(unknown.id))?.status).toBe('failed');
      expect((await store.listCalls(unknown.id))[0]?.status).toBe('unknown');

      const capped = await seedRun(store, {
        id: 'run_recover_capped',
        budget: { ...BUDGET, maxAttemptsPerCall: 1 }
      });
      await openCall(store, capped.id, 'capped');
      const cappedRecovery = await store.recoverExpired({ now: later(120_000), limit: 10 });
      expect(cappedRecovery).toContainEqual({
        action: 'call-failed',
        runId: capped.id,
        callId: 'call_run_recover_capped_capped',
        code: 'attempt_budget'
      });
    });

    it('fails runs past their deadline on lease expiry', async () => {
      const store = await makeStore();
      const run = await seedRun(store, { id: 'run_deadline' });
      await openCall(store, run.id);
      const recovery = await store.recoverExpired({
        now: later(BUDGET.runDeadlineMs! + 120_000),
        limit: 10
      });
      expect(recovery).toContainEqual({
        action: 'run-failed',
        runId: run.id,
        code: 'budget_exhausted',
        message:
          'Run deadline exceeded; declare a larger submission.budget.runDeadlineMs for this lane to continue longer'
      });
      expect((await store.getRun(run.id))?.failure?.code).toBe('budget_exhausted');
    });

    it('pages run events with a per-run cursor and detects cursor overrun', async () => {
      const store = await makeStore();
      const run = await seedRun(store, { id: 'run_events' });
      await store.appendEvent(run.id, { type: 'step.one', payload: { n: 1 } }, T0);
      await store.appendEvent(run.id, { type: 'step.two', payload: { n: 2 } }, later(1));
      const page1 = await store.listEvents(run.id, 0, 1);
      expect(page1.events.map((e) => e.type)).toEqual(['run.created']);
      const page2 = await store.listEvents(run.id, page1.cursor, 2);
      expect(page2.events.map((e) => e.type)).toEqual(['step.one', 'step.two']);
      expect(page2.cursor).toBe(page2.head);
      const empty = await store.listEvents(run.id, page2.cursor, 5);
      expect(empty.events).toEqual([]);
      expect(empty.cursor).toBe(page2.cursor);
      const overrun = await store.listEvents(run.id, page2.head + 5, 5);
      expect(overrun.snapshotRequired).toBe(true);
    });

    it('lists runs per tenant scope with keyset paging', async () => {
      const store = await makeStore();
      const first = await seedRun(store, { id: 'run_list_a' });
      await seedRun(store, { id: 'run_list_b' });
      const scoped = await store.listRuns(
        { tenantId: 'tenant-a', workspaceId: 'ws-1' },
        { limit: 10 }
      );
      expect(scoped.map((r) => r.id)).toEqual(['run_list_a', 'run_list_b']);
      const foreignScope = await store.listRuns(
        { tenantId: 'tenant-z', workspaceId: 'ws-1' },
        { limit: 10 }
      );
      expect(foreignScope).toEqual([]);
      const page = await store.listRuns(
        { tenantId: 'tenant-a', workspaceId: 'ws-1' },
        { limit: 10, afterCreatedAt: first.createdAt, afterRunId: first.id }
      );
      expect(page.map((r) => r.id)).toEqual(['run_list_b']);
    });
  });
}

runStoreContract('in-memory', async () => new InMemoryRunStore());

const runtimeSchema = `runtime_contract_${randomBytes(8).toString('hex')}`;
const runtimePools: Pool[] = [];
const isolatedPool: typeof createPool = (config, onError) => {
  const pool = createPool({ ...config, schema: runtimeSchema }, onError);
  runtimePools.push(pool);
  return pool;
};
beforeAll(async () => {
  if (!existsSync(testDatabaseConfigPath)) return;
  const config = await loadConfig(testDatabaseConfigPath);
  const pool = isolatedPool(config.database!, () => {});
  await migrateTestSchema(pool, runtimeSchema);
}, 60000);
afterAll(async () => {
  if (!existsSync(testDatabaseConfigPath)) return;
  const config = await loadConfig(testDatabaseConfigPath);
  const pool = isolatedPool(config.database!, () => {});
  try {
    await dropTestSchema(pool, runtimeSchema);
  } finally {
    await Promise.all(runtimePools.map((p) => p.end().catch(() => undefined)));
  }
});
if (existsSync(testDatabaseConfigPath)) {
  runStoreContract(
    'PostgreSQL',
    async () => {
      const config = await loadConfig(testDatabaseConfigPath);
      if (!config.database) throw new Error('Integration database is not configured');
      const pool: Pool = isolatedPool(config.database, () => {});
      await migrateTestSchema(pool, runtimeSchema);
      return new PgRunStore(pool);
    },
    async () => {
      const config = await loadConfig(testDatabaseConfigPath);
      if (!config.database) return;
      const pool = isolatedPool(config.database, () => {});
      try {
        await pool.query(
          'TRUNCATE workflow_runtime_waits, workflow_effect_resolutions, agent_executions, agent_execution_plugin_pins, agent_runs, agent_tasks, agent_calls, agent_attempts, agent_checkpoints, agent_run_events, agent_outbox, agent_import_records CASCADE'
        );
      } finally {
        await pool.end();
      }
    }
  );
}

describe.skipIf(!existsSync(testDatabaseConfigPath))('PostgreSQL transactional integrity', () => {
  it('rolls back the whole ledger write when one part fails', async () => {
    const config = await loadConfig(testDatabaseConfigPath);
    if (!config.database) throw new Error('Integration database is not configured');
    const pool = isolatedPool(config.database, () => {});
    try {
      await migrateTestSchema(pool, runtimeSchema);
      const store = new PgRunStore(pool);
      const run = await seedRun(store, { id: 'run_tx' });
      // Pre-insert a colliding call id to force the insert to fail after the run row lock.
      await pool.query(
        `INSERT INTO agent_calls (id, run_id, task_id, kind, status, capability_id, capability_version,
           input, idempotency_key, generation, attempt_count, side_effect, deadline_at, created_at, updated_at)
         VALUES ('call_tx_conflict', $1, (SELECT id FROM agent_tasks WHERE run_id = $1 LIMIT 1), 'tool',
           'canceled', 'test.echo', '1.0.0', '{}', 'unused', 1, 0, 'none', NULL, now(), now())`,
        [run.id]
      );
      await expect(
        store.createCall({
          callId: 'call_tx_conflict',
          runId: run.id,
          kind: 'tool',
          capabilityId: 'test.echo',
          capabilityVersion: '1.0.0',
          input: {},
          idempotencyKey: `${run.id}:conflict`,
          sideEffect: 'none',
          deadlineAt: null,
          now: T0
        })
      ).rejects.toThrow();
      const runAfter = await store.getRun(run.id);
      expect(runAfter?.usage.callsCreated).toBe(0);
      const outbox = await pool.query('SELECT * FROM agent_outbox WHERE run_id = $1', [run.id]);
      expect(outbox.rows).toEqual([]);
    } finally {
      await pool.end();
    }
  });
});
