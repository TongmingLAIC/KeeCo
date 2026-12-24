/**
 * US11 (docs/plans/2026-09-29-unified-session-runtime-implementation.md):
 * SessionDelegationPump — the delegation lane of the convergence pump over
 * the in-memory twin. The PG behavior underneath (scan, wake, DC06 recovery)
 * is covered by unified-session-graph.pg.test.ts; this suite pins the LANE:
 *
 * - one bounded scan, then per session wake-then-recover in order;
 * - a stranded pending join (sibling settled while nobody watched) is
 *   dispatched by the pass — the crash window the pump exists to close;
 * - a missing ledger row resubmits through the same deterministic key
 *   (duplicate converges onto one child run);
 * - a live ledger row is never stolen ('ledger_holds');
 * - the limit bounds sessions per pass;
 * - a failing session isolates: onError records it, others still converge.
 *
 * WRITTEN, NOT RUN — executed in the unified verification phase.
 */
import { describe, expect, it, vi } from 'vitest';
import type { RunRecord } from '@keeco/agent-runtime';
import { sessionRuntimeTools } from '@keeco/plugins/sessions';
import {
  InMemorySessionAdmission,
  InMemorySessionStore,
  SessionDelegation,
  SessionDelegationPump,
  SessionService,
  createMemorySessionCore,
  type SessionActorRef,
  type SessionExecutionPort
} from '@keeco/session';

const TENANT = 'tenant-a';
const WORKSPACE = 'ws-1';
const scope = { tenantId: TENANT, workspaceId: WORKSPACE };
const actor: SessionActorRef = {
  type: 'human',
  id: 'u1',
  authorityCeiling: { tenantId: TENANT, workspaceId: WORKSPACE }
};
const RESULT_SCHEMA = {
  type: 'object' as const,
  properties: { summary: { type: 'string' as const } },
  required: ['summary']
};

/** Scripted ledger: created runs are 'running' unless a test settles them. */
class ScriptedLedger implements SessionExecutionPort {
  /** Every submitRun CALL (a resubmission converges but still calls). */
  calls: { key: string; prompt: string }[] = [];
  /** Keys that actually created a run — one per deterministic key. */
  created: string[] = [];
  private readonly statuses = new Map<string, string>();

  async preflight() {
    return { ok: true as const };
  }
  async submitRun(input: { idempotencyKey: string; prompt: string; kind: string }) {
    if (input.kind === 'steer') {
      return { outcome: 'deferred' as const, reason: 'steer_run_input_adoption_pending' };
    }
    this.calls.push({ key: input.idempotencyKey, prompt: input.prompt });
    // Duplicate keys converge onto the FIRST run id — the ledger contract.
    if (this.created.includes(input.idempotencyKey)) {
      return { outcome: 'duplicate' as const, runId: this.runOf(input.idempotencyKey) };
    }
    this.created.push(input.idempotencyKey);
    const runId = this.runOf(input.idempotencyKey);
    this.statuses.set(runId, 'running');
    return { outcome: 'created' as const, runId };
  }
  async cancelRun() {
    return true;
  }
  async runStatus(tenantId: string, runId: string) {
    if (tenantId !== TENANT) return null;
    return this.statuses.has(runId) ? { status: this.statuses.get(runId)! } : null;
  }
  /** Simulate the ledger losing a row (the crash window DC06 closes). */
  forget(runId: string): void {
    this.statuses.delete(runId);
  }
  private runOf(key: string): string {
    return `run-${key.replace(/[^a-z0-9]/gi, '')}`;
  }
}

interface Harness {
  store: InMemorySessionStore;
  service: SessionService;
  delegations: SessionDelegation;
  pump: SessionDelegationPump;
  ledger: ScriptedLedger;
  errors: string[];
}

function harness(limit?: number): Harness {
  const core = createMemorySessionCore();
  const store = new InMemorySessionStore(core);
  const admission = new InMemorySessionAdmission(core);
  const ledger = new ScriptedLedger();
  const service = new SessionService({ store, admission, execution: ledger });
  const delegations = new SessionDelegation({
    store,
    delegations: store,
    sessions: service,
    execution: ledger
  });
  const errors: string[] = [];
  const pump = new SessionDelegationPump({
    delegations,
    store,
    workspaceId: WORKSPACE,
    ...(limit ? { limit } : {}),
    onError: (sessionId) => errors.push(sessionId)
  });
  return { store, service, delegations, pump, ledger, errors };
}

async function startSession(h: Harness): Promise<string> {
  const credential = await h.service.createDraft(TENANT, actor);
  const result = await h.service.submit(scope, actor, {
    submissionToken: credential.submissionToken,
    text: 'start',
    kind: 'advance'
  });
  if (!result.ok) throw new Error(`submit failed: ${result.code}`);
  return result.sessionId;
}

const delegate = (
  h: Harness,
  sessionId: string,
  parentRunId: string,
  id: string,
  waitFor: readonly string[] = []
) =>
  h.delegations.delegate(scope, actor, sessionId, {
    delegationId: id,
    parentRunId,
    taskPrompt: `subtask ${id}`,
    resultSchema: RESULT_SCHEMA,
    waitFor
  });

describe('US11 delegation pump lane', () => {
  it.each([true, false])(
    'passes a typed contract to the child and exposes only validated JSON (%s)',
    async (valid) => {
      const h = harness();
      const sessionId = await startSession(h);
      const run = {
        id: (await h.store.getSession(scope, sessionId))!.mainRunId!,
        workspaceId: WORKSPACE,
        input: {
          principal: { tenantId: TENANT, subject: { kind: 'user', id: actor.id } },
          sessionContext: { sessionId, sourceInputSeq: 1 }
        }
      } as RunRecord;
      let memberOutput = '{ "values": [1,2] }';
      const tools = sessionRuntimeTools({
        resolve: () =>
          ({
            delegations: h.delegations,
            planRuntime: {
              store: {
                getRun: async () => ({
                  status: 'succeeded',
                  parentRunId: run.id,
                  tenantId: TENANT,
                  output: memberOutput,
                  input: { sessionContext: { sessionId } },
                  binding: { model: {} }
                })
              }
            }
          }) as never,
        interactions: []
      });
      const send = tools.find((tool) => tool.id === 'session.delegate')!;
      const receive = tools.find((tool) => tool.id === 'session.delegations')!;
      const resultSchema = {
        type: 'object',
        properties: { values: { type: 'array', items: { type: 'number' } } },
        required: ['values']
      };
      const args = send.schema.parse({ task: 'Extract amounts', resultSchema });
      const { delegationId } = await send.run(args, run, undefined, { callId: 'extract' });
      expect(JSON.parse(h.ledger.calls.at(-1)!.prompt.split('\n').at(-1)!)).toEqual(resultSchema);
      const settlement = {
        status: 'succeeded',
        sessionId,
        output: JSON.stringify({ values: valid ? [1, 2] : [1, 'two'] })
      };
      vi.spyOn(h.ledger, 'runStatus').mockResolvedValue(settlement);
      expect((await h.pump.pump()).outcomes[0]?.results).toEqual([
        { delegationId, outcome: 'settled', status: valid ? 'succeeded' : 'failed' }
      ]);
      await expect(receive.run({}, run, undefined, { callId: 'read' })).resolves.toMatchObject({
        delegations: [
          valid
            ? { state: 'settled', resultValid: true, result: { values: [1, 2] } }
            : {
                state: 'failed',
                result: null,
                failure: {
                  code: 'result_schema_invalid',
                  message: '$.values[1]: expected a number'
                }
              }
        ]
      });
      if (valid) {
        const member = tools.find((tool) => tool.id === 'session.member.result')!;
        const read = () => member.run({ delegationId }, run, undefined, { callId: 'read-member' });
        await expect(read()).resolves.toMatchObject({ result: '{"values":[1,2]}' });
        for (memberOutput of ['{"values":[1,3]}', 'invalid JSON']) {
          await expect(read()).rejects.toThrow('session_member_evidence_mismatch');
        }
      }
    }
  );

  it('never exposes a physical attempt in place of a current revision task', async () => {
    const h = harness();
    const sessionId = await startSession(h);
    const parentRunId = (await h.store.getSession(scope, sessionId))!.mainRunId!;
    const delegationId = 'revision-attempt';
    const created = await h.delegations.delegate(
      scope,
      { ...actor, authorityCeiling: { ...scope, revisionTask: true } },
      sessionId,
      {
        delegationId,
        parentRunId,
        taskPrompt: 'Analyze',
        resultSchema: { type: 'string' }
      }
    );
    expect(created.outcome).toBe('created');
    await h.delegations.settleChild(scope, actor, sessionId, delegationId, {
      status: 'succeeded',
      output: 'obsolete'
    });
    expect(await h.delegations.getDelegation(scope, sessionId, delegationId)).toMatchObject({
      state: 'settled',
      result: 'obsolete'
    });
    expect(
      await h.delegations.readMemberContribution(scope, actor, sessionId, delegationId)
    ).toBeNull();
    const run = {
      id: parentRunId,
      workspaceId: WORKSPACE,
      input: {
        principal: { tenantId: TENANT, subject: { kind: 'user', id: actor.id } },
        sessionContext: { sessionId, sourceInputSeq: 1 }
      }
    } as RunRecord;
    const receive = sessionRuntimeTools({
      resolve: () => ({ delegations: h.delegations }) as never,
      interactions: []
    }).find((tool) => tool.id === 'session.delegations')!;
    await expect(receive.run({}, run, undefined, { callId: 'read' })).resolves.toEqual({
      delegations: []
    });
  });

  it('rejects malformed and oversized contracts before creating a child', () => {
    const send = sessionRuntimeTools({ resolve: () => ({}) as never, interactions: [] }).find(
      (tool) => tool.id === 'session.delegate'
    )!;
    for (const invalid of [
      { type: 'null' },
      { type: 'array' },
      { type: 'object', required: ['unknown'] },
      { type: 'object', properties: { bad: { type: 'code' } } },
      { type: 'object', properties: { constructor: { type: 'string' } } },
      { type: 'object', properties: { ['__proto__']: { type: 'string' } } },
      {
        type: 'object',
        properties: Object.fromEntries(
          Array.from({ length: 64 }, (_, i) => [i, { type: 'number' }])
        )
      },
      Array.from({ length: 7 }).reduce((items) => ({ type: 'array', items }), { type: 'number' })
    ])
      expect(send.schema.safeParse({ task: 'Bad', resultSchema: invalid }).success).toBe(false);
  });

  it('rotates bounded scans past live children and wraps to retry earlier sessions', async () => {
    const h = harness(2);
    const ids: string[] = [];
    for (let i = 0; i < 3; i++) {
      const sessionId = await startSession(h);
      const session = await h.store.getSession({ tenantId: TENANT }, sessionId);
      const result = await delegate(h, sessionId, session!.mainRunId!, `rotation-${i}`);
      expect(result.outcome).toBe('created');
      ids.push(sessionId);
    }
    ids.sort();
    const recover = vi.spyOn(h.delegations, 'recoverPending');
    expect((await h.pump.pump()).scanned).toBe(2);
    expect((await h.pump.pump()).scanned).toBe(1);
    expect((await h.pump.pump()).scanned).toBe(2);
    expect(recover.mock.calls.map((call) => call[1])).toEqual([...ids, ...ids.slice(0, 2)]);
  });

  it('dispatches a stranded pending join whose waitFor sibling settled unwatched', async () => {
    const h = harness();
    const sessionId = await startSession(h);
    const session = await h.store.getSession({ tenantId: TENANT }, sessionId);
    const parent = session!.mainRunId!;
    const first = await delegate(h, sessionId, parent, 'd-first');
    if (first.outcome !== 'created') throw new Error('first delegate failed');
    // The join waits on the sibling; it stays pending (no child run).
    const join = await delegate(h, sessionId, parent, 'd-join', ['d-first']);
    if (join.outcome !== 'created') throw new Error('join delegate failed');
    expect(join.delegation.state).toBe('pending');
    expect(join.delegation.childRunId).toBeNull();
    // The crash window: the sibling's terminal state landed in the store but
    // the process died before the dispatchJoinUnblocked wake ran (the watched
    // path settleChild performs both; only the durable half survived). The
    // store-level settle reproduces exactly that stranded fact — no wake fires.
    const stranded = await h.store.settleDelegation(
      { tenantId: TENANT },
      sessionId,
      'd-first',
      {
        status: 'settled',
        result: { summary: 'd-first done' },
        resultDigest: 'crash-window-settlement',
        resultValid: true,
        outputLength: 1
      },
      new Date()
    );
    expect(stranded).not.toBeNull();
    const row = await h.store.listDelegations({ tenantId: TENANT }, sessionId);
    expect(row.find((d) => d.id === 'd-join')?.state).toBe('pending');
    // The pump closes the crash window: the pass dispatches the join.
    const pass = await h.pump.pump();
    expect(pass.scanned).toBe(1);
    const after = await h.store.listDelegations({ tenantId: TENANT }, sessionId);
    const dispatched = after.find((d) => d.id === 'd-join');
    expect(dispatched?.state).toBe('dispatched');
    expect(dispatched?.childRunId).toBeTruthy();
    expect(h.errors).toEqual([]);
  });

  it('resubmits a missing ledger row on the SAME deterministic key', async () => {
    const h = harness();
    const sessionId = await startSession(h);
    const session = await h.store.getSession({ tenantId: TENANT }, sessionId);
    const parent = session!.mainRunId!;
    const created = await delegate(h, sessionId, parent, 'd-lost');
    if (created.outcome !== 'created' || !created.childRunId) {
      throw new Error('delegate failed');
    }
    const before = h.ledger.calls.length;
    const createdBefore = h.ledger.created.length;
    // Crash window: the run row vanished (submit never committed / lost).
    h.ledger.forget(created.childRunId);
    const pass = await h.pump.pump();
    // DC06: one resubmission CALL on the same `delegation:d-lost` key —
    // converging onto the existing run, never minting a second one.
    expect(h.ledger.calls.length).toBe(before + 1);
    expect(h.ledger.calls.at(-1)?.key).toBe('delegation:d-lost');
    expect(h.ledger.created.length).toBe(createdBefore);
    const entry = pass.outcomes.find((o) => o.sessionId === sessionId);
    expect(entry?.results[0]).toMatchObject({ delegationId: 'd-lost', outcome: 'resubmitted' });
  });

  it('never steals a live ledger row (ledger_holds)', async () => {
    const h = harness();
    const sessionId = await startSession(h);
    const session = await h.store.getSession({ tenantId: TENANT }, sessionId);
    const parent = session!.mainRunId!;
    const created = await delegate(h, sessionId, parent, 'd-live');
    if (created.outcome !== 'created') throw new Error('delegate failed');
    const before = h.ledger.calls.length;
    const pass = await h.pump.pump();
    expect(h.ledger.calls.length).toBe(before);
    const entry = pass.outcomes.find((o) => o.sessionId === sessionId);
    expect(entry?.results[0]).toMatchObject({
      delegationId: 'd-live',
      outcome: 'ledger_holds',
      status: 'running'
    });
  });

  it('recovers siblings independently of a failing question scan, pending join or child read', async () => {
    const h = harness();
    const sessionId = await startSession(h);
    const parent = (await h.store.getSession(scope, sessionId))!.mainRunId!;
    const broken = await delegate(h, sessionId, parent, 'broken');
    const ready = await delegate(h, sessionId, parent, 'ready');
    if (broken.outcome !== 'created' || ready.outcome !== 'created')
      throw new Error('delegate failed');
    const before = h.ledger.calls.length;
    const privateError = new Error('untrusted failure details');
    vi.spyOn(h.store, 'scanPendingQuestionEffects').mockRejectedValueOnce(privateError);
    vi.spyOn(h.delegations, 'dispatchPending').mockRejectedValueOnce(privateError);
    const status = vi.spyOn(h.ledger, 'runStatus').mockImplementation(async (_tenant, runId) => {
      if (runId === broken.delegation.childRunId) throw privateError;
      return { status: 'succeeded', sessionId, output: JSON.stringify({ summary: 'ready' }) };
    });
    const seen: string[] = [];
    const pump = new SessionDelegationPump({
      delegations: h.delegations,
      store: h.store,
      workspaceId: WORKSPACE,
      onError(id, error) {
        expect(id).toBe(sessionId);
        seen.push((error as Error).message);
      }
    });
    const passes = await Promise.allSettled([pump.pump(), pump.pump()]);
    expect(passes).toEqual([
      { status: 'rejected', reason: new Error('delegation_question_scan_failed') },
      { status: 'rejected', reason: new Error('delegation_question_scan_failed') }
    ]);
    expect(seen).toEqual(['delegation_dispatch_failed', 'delegation_child_recovery_failed']);
    expect(status).toHaveBeenCalledTimes(2);
    expect((await h.delegations.getDelegation(scope, sessionId, 'ready'))?.state).toBe('settled');
    expect((await h.delegations.getDelegation(scope, sessionId, 'broken'))?.state).toBe(
      'dispatched'
    );
    status.mockResolvedValue({ status: 'running' });
    expect((await pump.pump()).outcomes[0]?.results).toEqual([
      { delegationId: 'broken', outcome: 'ledger_holds', status: 'running' }
    ]);
    expect(h.ledger.calls).toHaveLength(before);
  });

  it('bounds the pass with the limit and isolates a failing session', async () => {
    const h = harness(1);
    const first = await startSession(h);
    const second = await startSession(h);
    for (const sessionId of [first, second]) {
      const session = await h.store.getSession({ tenantId: TENANT }, sessionId);
      const created = await delegate(h, sessionId, session!.mainRunId!, `d-${sessionId}`);
      if (created.outcome !== 'created') throw new Error('delegate failed');
    }
    const bounded = await h.pump.pump();
    expect(bounded.scanned).toBe(1);
    // Force one session's convergence to throw: the store's scan is fine, so
    // sabotage the delegation service with a failing runStatus read instead —
    // recoverPending surfaces it and the pump records, never rethrows.
    const original = h.ledger.runStatus.bind(h.ledger);
    h.ledger.runStatus = async () => {
      throw new Error('ledger unreachable');
    };
    const failing = await h.pump.pump();
    expect(failing.scanned).toBe(1);
    expect(h.errors.length).toBe(1);
    h.ledger.runStatus = original;
    const recovered = await h.pump.pump();
    expect(recovered.scanned).toBeGreaterThanOrEqual(1);
    expect(h.errors.length).toBe(1);
  });
});

describe('child settlement notifications', () => {
  it.each(['succeeded', 'failed', 'canceled'] as const)(
    'observes a %s commit that preceded listener registration without waiting for the fallback',
    async (status) => {
      const h = harness();
      const sessionId = await startSession(h);
      const parent = (await h.store.getSession(scope, sessionId))!.mainRunId!;
      await delegate(h, sessionId, parent, 'late-subscriber');
      await h.delegations.settleChild(
        scope,
        actor,
        sessionId,
        'late-subscriber',
        status === 'succeeded'
          ? { status, output: { summary: 'ready' } }
          : status === 'failed'
            ? { status, failure: { code: 'failed', message: 'failed' } }
            : { status }
      );
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      try {
        let woke = false;
        const waiting = h.delegations
          .waitForSettlement(scope, sessionId, 'late-subscriber', 1000)
          .then(() => {
            woke = true;
          });
        await vi.advanceTimersByTimeAsync(0);
        expect(woke).toBe(true);
        await waiting;
        expect(vi.getTimerCount()).toBe(0);
      } finally {
        vi.useRealTimers();
      }
    }
  );

  it('notifies an existing subscriber and keeps a late read from removing a newer listener', async () => {
    const h = harness();
    const sessionId = await startSession(h);
    const parent = (await h.store.getSession(scope, sessionId))!.mainRunId!;
    await delegate(h, sessionId, parent, 'racing-subscriber');
    const delayed = Promise.withResolvers<Awaited<ReturnType<typeof h.store.getDelegation>>>();
    const get = vi.spyOn(h.store, 'getDelegation').mockImplementationOnce(() => delayed.promise);
    const abort = new AbortController();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const old = h.delegations.waitForSettlement(
        scope,
        sessionId,
        'racing-subscriber',
        1000,
        abort.signal
      );
      abort.abort();
      await old;
      let woke = false;
      const current = h.delegations
        .waitForSettlement(scope, sessionId, 'racing-subscriber', 1000)
        .then(() => {
          woke = true;
        });
      delayed.resolve(null);
      await vi.advanceTimersByTimeAsync(0);
      expect(woke).toBe(false);
      await h.delegations.settleChild(scope, actor, sessionId, 'racing-subscriber', {
        status: 'succeeded',
        output: { summary: 'ready' }
      });
      await vi.advanceTimersByTimeAsync(0);
      expect(woke).toBe(true);
      await current;
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      get.mockRestore();
      vi.useRealTimers();
    }
  });

  it('cleans up a failed durable read and preserves the cross-worker fallback', async () => {
    const h = harness();
    const sessionId = await startSession(h);
    const parent = (await h.store.getSession(scope, sessionId))!.mainRunId!;
    await delegate(h, sessionId, parent, 'remote');
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const get = vi
      .spyOn(h.store, 'getDelegation')
      .mockRejectedValueOnce(new Error('storage unavailable'));
    try {
      await expect(
        h.delegations.waitForSettlement(scope, sessionId, 'remote', 1000)
      ).rejects.toThrow('storage unavailable');
      expect(vi.getTimerCount()).toBe(0);
      let woke = false;
      const waiting = h.delegations.waitForSettlement(scope, sessionId, 'remote', 1000).then(() => {
        woke = true;
      });
      await vi.advanceTimersByTimeAsync(999);
      expect(woke).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      await waiting;
      expect(woke).toBe(true);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      get.mockRestore();
      vi.useRealTimers();
    }
  });
});
