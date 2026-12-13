import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { loadConfig } from '@keeco/config';
import { createPool } from '@keeco/storage';
import {
  InMemoryRunStore,
  PgRunStore,
  AgentRunService,
  EchoModelAdapter,
  LocalTrustedTarget,
  ScriptedModelAdapter,
  initialDriverState,
  applyModelResponse,
  prepareToolInput,
  passthroughAgentContextComposer,
  builtinTestCapabilities,
  type AgentContextComposer,
  type ModelClient,
  type CommitDriverInput,
  type RunStore
} from '@keeco/agent-runtime';
import { dropTestSchema, migrateTestSchema } from './helpers/bounded-test-database.js';
import { runApproval } from './helpers/permission-policy.js';

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

const now = new Date('2026-09-22T00:00:00Z');
const principal = {
  tenantId: 'personal',
  workspaceId: 'personal',
  subject: { kind: 'user' as const, id: 'person' },
  source: 'http-session' as const,
  delegatedBy: null
};

for (const backend of ['memory', 'pg'] as const) {
  const suite =
    backend === 'pg' &&
    !existsSync(process.env.KEECO_TEST_DATABASE_CONFIG ?? '.local/test-database.yaml')
      ? describe.skip
      : describe;
  suite(`${backend} atomic driver commits`, () => {
    let store: RunStore;
    let other: RunStore;
    const cleanup: (() => Promise<unknown>)[] = [];
    beforeEach(async () => {
      if (backend === 'memory') store = other = new InMemoryRunStore();
      else {
        const config = await loadConfig(
          process.env.KEECO_TEST_DATABASE_CONFIG ?? '.local/test-database.yaml'
        );
        if (!config.database) throw new Error('Integration database required');
        const schema = `driver_commit_${randomBytes(8).toString('hex')}`;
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
        const fresh = createPool(database, () => {});
        cleanup.push(() => fresh.end());
        store = new PgRunStore(pool);
        other = new PgRunStore(fresh);
      }
    });
    afterEach(async () => {
      for (const close of cleanup.splice(0).reverse()) await close();
    });

    async function pending(maxCalls = 10) {
      const result = await store.submitRun({
        runId: 'run',
        taskId: 'task',
        ...principal,
        principal,
        authority: 'test',
        idempotencyKey: 'run',
        idempotencyDigest: 'test',
        prompt: 'personal work',
        tools: ['write'],
        approvalMode: 'always_ask',
        budget: { maxCalls, maxAttemptsPerCall: 1, runDeadlineMs: 60_000 },
        binding: null,
        history: null,
        now
      });
      return result.run;
    }
    function call(id: string): CommitDriverInput['calls'][number] {
      return {
        callId: id,
        kind: 'tool',
        capabilityId: 'write',
        capabilityVersion: '1.0.0',
        input: { text: id },
        idempotencyKey: id,
        sideEffect: 'idempotent',
        // The policy asks for this write; the commit must persist the ask with the call.
        approvalVerdict: { kind: 'ask', reason: 'operation-confirmation' },
        deadlineAt: null
      };
    }
    async function decision(calls = [call('a'), call('b')]): Promise<CommitDriverInput> {
      const run = await store.getRun('run');
      if (!run) throw new Error('Missing run');
      return {
        runId: run.id,
        expectedVersion: run.driverVersion,
        expectedGeneration: run.leaseGeneration,
        calls,
        now,
        checkpoint: { id: 'cp', reason: 'decision' },
        patch: {
          status: 'running',
          driverState: { ready: ['a', 'b'] },
          event: { type: 'driver.decision', payload: { nodes: 2 } }
        }
      };
    }
    async function snapshot() {
      return {
        run: await other.getRun('run'),
        calls: await other.listCalls('run'),
        checkpoints: await other.listCheckpoints('run'),
        events: await other.listEvents('run', 0, 100)
      };
    }
    async function claim() {
      return other.claimDispatch({ workerId: 'worker', leaseTtlMs: 5000, now });
    }

    function service(
      context: AgentContextComposer = passthroughAgentContextComposer,
      model: ModelClient = new EchoModelAdapter()
    ) {
      return new AgentRunService({
        approvalPolicy: runApproval(store),
        store,
        authority: 'test',
        scope: principal,
        workerId: randomBytes(6).toString('hex'),
        now: () => now,
        context,
        targets: [new LocalTrustedTarget(model, builtinTestCapabilities())]
      });
    }

    it('persists state, calls, approvals, checkpoint and dispatchability as one decision', async () => {
      const before = await pending();
      const command = await decision();
      const result = await store.commitDriver(command);
      expect(result).toMatchObject({
        outcome: 'committed',
        run: { driverVersion: before.driverVersion + 1, usage: { callsCreated: 2 } },
        checkpoint: { state: { ready: ['a', 'b'] }, generation: before.leaseGeneration }
      });
      const persisted = await snapshot();
      expect(persisted.calls).toHaveLength(2);
      expect(
        persisted.events.events.filter((e) => e.type === 'call.approval_requested')
      ).toHaveLength(2);
      expect(persisted.events.events.filter((e) => e.type === 'driver.decision')).toHaveLength(1);
      expect(await claim()).toBeNull();
      for (const row of persisted.calls) {
        expect(row.approval?.status).toBe('pending');
        expect(
          await other.decideApproval({
            runId: 'run',
            callId: row.id,
            requestDigest: row.approval!.requestDigest,
            decision: 'approved',
            principal,
            now
          })
        ).toMatchObject({ outcome: 'decided' });
      }
      expect(new Set([(await claim())?.call.id, (await claim())?.call.id])).toEqual(
        new Set(['a', 'b'])
      );
      expect(await claim()).toBeNull();
      command.patch.driverState = { overwritten: true };
      if (result.outcome === 'committed') result.run.driverState = { overwritten: true };
      expect((await other.getRun('run'))?.driverState).toEqual({ ready: ['a', 'b'] });
    });

    it('lets only one concurrent decision commit through independent connections', async () => {
      await pending();
      const command = await decision();
      const competing = {
        ...command,
        checkpoint: { id: 'other-cp', reason: 'loser' },
        calls: [call('c')]
      };
      const results = await Promise.all([
        store.commitDriver(command),
        other.commitDriver(competing)
      ]);
      expect(results.filter((r) => r.outcome === 'committed')).toHaveLength(1);
      expect(results.filter((r) => r.outcome === 'rejected')).toEqual([
        { outcome: 'rejected', reason: 'version-conflict' }
      ]);
      const winner = results.find((r) => r.outcome === 'committed');
      if (winner?.outcome !== 'committed') throw new Error('Missing winner');
      expect((await snapshot()).calls).toHaveLength(winner.calls.length);
      expect(await store.listCheckpoints('run')).toHaveLength(1);
      expect((await store.getRun('run'))?.usage.callsCreated).toBe(winner.calls.length);
    });

    it('rejects an over-budget batch without retaining its first call or state', async () => {
      await pending(1);
      const before = await snapshot();
      expect(await store.commitDriver(await decision())).toEqual({
        outcome: 'rejected',
        reason: 'budget'
      });
      expect(await snapshot()).toEqual(before);
      expect(await claim()).toBeNull();
    });

    it('treats replay at the call limit as duplicate, not a new budget failure', async () => {
      await pending(1);
      expect(await store.commitDriver(await decision([call('a')]))).toMatchObject({
        outcome: 'committed'
      });
      const before = await snapshot();
      expect(await store.commitDriver(await decision([call('a')]))).toEqual({
        outcome: 'rejected',
        reason: 'duplicate'
      });
      expect(await snapshot()).toEqual(before);
    });

    it.each(['version', 'generation', 'barrier', 'deadline', 'batch-id', 'batch-key'] as const)(
      'refuses %s conflicts without any writes',
      async (kind) => {
        await pending();
        const command = await decision();
        if (kind === 'version') command.expectedVersion++;
        if (kind === 'generation') command.expectedGeneration++;
        if (kind === 'barrier')
          command.patch.barrier = { active: true, reason: 'test', targetCheckpointId: null };
        if (kind === 'deadline') command.now = new Date(now.getTime() + 60_001);
        if (kind === 'batch-id') command.calls = [call('a'), { ...call('b'), callId: 'a' }];
        if (kind === 'batch-key')
          command.calls = [call('a'), { ...call('b'), idempotencyKey: 'a' }];
        const reasons = {
          version: 'version-conflict',
          generation: 'generation-conflict',
          barrier: 'barrier-active',
          deadline: 'budget',
          'batch-id': 'duplicate',
          'batch-key': 'duplicate'
        };
        const before = await snapshot();
        expect(await store.commitDriver(command)).toEqual({
          outcome: 'rejected',
          reason: reasons[kind]
        });
        expect(await snapshot()).toEqual(before);
      }
    );

    it('rolls back calls, approval events and outbox if checkpoint insertion fails', async () => {
      const run = await pending();
      await store.saveCheckpoint({
        id: 'cp',
        runId: run.id,
        generation: run.leaseGeneration,
        state: { old: true },
        reason: 'existing',
        now
      });
      const before = await snapshot();
      await expect(store.commitDriver(await decision())).rejects.toThrow();
      expect(await snapshot()).toEqual(before);
      // Then retry with a valid checkpoint: the rolled-back call IDs/outbox cannot interfere.
      const retry = await decision();
      retry.checkpoint = { id: 'retry', reason: 'retry' };
      expect(await store.commitDriver(retry)).toMatchObject({ outcome: 'committed' });
      expect(
        (await store.listEvents('run', 0, 100)).events.filter(
          (e) => e.type === 'call.approval_requested'
        )
      ).toHaveLength(2);
    });

    it('does not leave earlier calls behind when preparing a later approval throws', async () => {
      await pending();
      const cyclic: Record<string, unknown> = {};
      cyclic.self = cyclic;
      const command = await decision([call('a'), { ...call('b'), input: cyclic }]);
      const before = await snapshot();
      await expect(store.commitDriver(command)).rejects.toThrow();
      expect(await snapshot()).toEqual(before);
      expect(await claim()).toBeNull();
    });

    it('rejects a decision captured before rewind and never relabels old work', async () => {
      await pending();
      await store.commitDriver(await decision([]));
      const stale = await decision();
      await store.rewindRun('run', 'cp', now);
      const before = await snapshot();
      expect(await store.commitDriver(stale)).toMatchObject({
        outcome: 'rejected',
        reason: 'version-conflict'
      });
      stale.expectedVersion = before.run!.driverVersion;
      expect(await store.commitDriver(stale)).toMatchObject({
        outcome: 'rejected',
        reason: 'generation-conflict'
      });
      expect(await snapshot()).toEqual(before);
    });

    it('rejects current-version commits after cancellation', async () => {
      await pending();
      await store.cancelRun('run', now);
      const before = await snapshot();
      expect(await store.commitDriver(await decision())).toEqual({
        outcome: 'rejected',
        reason: 'run-not-active'
      });
      expect(await snapshot()).toEqual(before);
    });

    it.each([false, true])(
      'fences stale context assembly after rewind (throws: %s)',
      async (throws) => {
        const entered = deferred<string>();
        const release = deferred<void>();
        let first = true;
        const api = service({
          async assemble(request) {
            if (first) {
              first = false;
              entered.resolve(request.runId);
              await release.promise;
              if (throws) throw new Error('Old generation context failed');
            }
            return passthroughAgentContextComposer.assemble(request);
          }
        });
        const submitting = api.submit({ idempotencyKey: 'parked', prompt: 'old prompt' });
        const runId = await entered.promise;
        try {
          await store.saveCheckpoint({
            id: 'replacement',
            runId,
            generation: 1,
            state: initialDriverState('new prompt'),
            reason: 'test rewind',
            now
          });
          expect(await api.rewind(runId, 'replacement')).toMatchObject({ outcome: 'rewound' });
        } finally {
          release.resolve();
        }
        await submitting;
        const calls = await other.listCalls(runId);
        expect(calls).toHaveLength(1);
        expect(calls[0]).toMatchObject({
          generation: 2,
          input: { transcript: [{ role: 'user', content: 'new prompt' }] }
        });
        expect(calls[0]?.idempotencyKey).toContain(':g2:');
        expect((await other.getRun(runId))?.status).toBe('running');
        await api.dispatchAll();
        expect((await other.getRun(runId))?.status).toBe('succeeded');
      }
    );

    it('ignores a settled model result whose continuation arrives after rewind', async () => {
      const api = service();
      const submitted = await api.submit({ idempotencyKey: 'receipt-race', prompt: 'old prompt' });
      if (submitted.outcome !== 'created') throw new Error('Expected new run');
      const runId = submitted.run.id;
      const dispatched = await claim();
      if (!dispatched) throw new Error('Expected model call');
      const applied = deferred<void>();
      const release = deferred<void>();
      const original = store.applyReceipt.bind(store);
      const spy = vi.spyOn(store, 'applyReceipt').mockImplementationOnce(async (input) => {
        const result = await original(input);
        applied.resolve();
        await release.promise;
        return result;
      });
      const receipt = api.submitReceipt(dispatched.attempt.id, {
        attemptId: dispatched.attempt.id,
        leaseGeneration: dispatched.attempt.generation,
        outcome: 'succeeded',
        output: { content: 'obsolete answer', toolCalls: [] }
      });
      await applied.promise;
      try {
        await store.saveCheckpoint({
          id: 'replacement',
          runId,
          generation: 1,
          state: initialDriverState('new prompt'),
          reason: 'test rewind',
          now
        });
        await api.rewind(runId, 'replacement');
      } finally {
        release.resolve();
      }
      await receipt;
      spy.mockRestore();
      expect(await other.getRun(runId)).toMatchObject({
        status: 'running',
        output: null,
        driverState: { transcript: [{ role: 'user', content: 'new prompt' }] }
      });
      await api.dispatchAll();
      expect((await other.getRun(runId))?.status).toBe('succeeded');
      expect((await other.getRun(runId))?.output).not.toBe('obsolete answer');
    });

    it('creates one initial checkpoint when recovery workers race on a pending run', async () => {
      await pending();
      await Promise.all([service().recover(), service().recover()]);
      expect(await other.listCheckpoints('run')).toHaveLength(1);
      expect(await other.listCalls('run')).toHaveLength(1);
      expect(
        (await other.listEvents('run', 0, 100)).events.filter((e) => e.type === 'run.started')
      ).toHaveLength(1);
    });

    it('does not reapply an earlier model round after another worker recovered it', async () => {
      const api = service();
      const submitted = await api.submit({
        idempotencyKey: 'round-race',
        prompt: 'tool',
        tools: ['test.echo']
      });
      if (submitted.outcome !== 'created') throw new Error('Expected new run');
      const runId = submitted.run.id;
      const dispatched = await claim();
      if (!dispatched) throw new Error('Expected model call');
      const applied = deferred<void>();
      const release = deferred<void>();
      const original = store.applyReceipt.bind(store);
      const spy = vi.spyOn(store, 'applyReceipt').mockImplementationOnce(async (input) => {
        const result = await original(input);
        applied.resolve();
        await release.promise;
        return result;
      });
      const receipt = api.submitReceipt(dispatched.attempt.id, {
        attemptId: dispatched.attempt.id,
        leaseGeneration: dispatched.attempt.generation,
        outcome: 'succeeded',
        output: {
          content: null,
          toolCalls: [{ id: 'tc1', name: 'test.echo', arguments: '{"text":"once"}' }]
        }
      });
      await applied.promise;
      let before: Awaited<ReturnType<RunStore['getRun']>>;
      try {
        const recovering = service();
        await recovering.recover();
        expect(await recovering.dispatchAll(1)).toBe(1);
        before = await other.getRun(runId);
        expect(before?.status).toBe('running');
      } finally {
        release.resolve();
      }
      await receipt;
      spy.mockRestore();
      expect(await other.getRun(runId)).toEqual(before);
      expect(await other.listCalls(runId)).toHaveLength(3);
      await api.dispatchAll();
      expect((await other.getRun(runId))?.status).toBe('succeeded');
      expect((await other.listCalls(runId)).filter((c) => c.kind === 'tool')).toHaveLength(1);
    });

    it.each([false, true])(
      'leaves no partial tool batch (duplicate model IDs: %s)',
      async (duplicateIds) => {
        const api = service(
          undefined,
          new ScriptedModelAdapter([
            {
              content: null,
              toolCalls: [
                { id: 'tc1', name: 'test.echo', arguments: '{"text":"first"}' },
                {
                  id: duplicateIds ? 'tc1' : 'tc2',
                  name: 'test.echo',
                  arguments: '{"text":"second"}'
                }
              ]
            }
          ])
        );
        const submitted = await api.submit({
          idempotencyKey: 'batch',
          prompt: 'tools',
          tools: ['test.echo'],
          budget: { maxCalls: duplicateIds ? 10 : 2, maxAttemptsPerCall: 1, runDeadlineMs: 60_000 }
        });
        if (submitted.outcome !== 'created') throw new Error('Expected new run');
        await api.dispatchAll();
        expect((await other.getRun(submitted.run.id))?.failure?.code).toBe(
          duplicateIds ? 'internal_error' : 'budget_exhausted'
        );
        expect(await other.listCalls(submitted.run.id)).toHaveLength(1);
        expect((await other.listCalls(submitted.run.id))[0]?.kind).toBe('model');
      }
    );

    it('can recover a pending final-budget call without prematurely failing the run', async () => {
      const api = service();
      const submitted = await api.submit({
        idempotencyKey: 'last-budget',
        prompt: 'one call',
        budget: { maxCalls: 1, maxAttemptsPerCall: 1, runDeadlineMs: 60_000 }
      });
      if (submitted.outcome !== 'created') throw new Error('Expected new run');
      await service().recover();
      expect((await other.getRun(submitted.run.id))?.status).toBe('running');
      await api.dispatchAll();
      expect((await other.getRun(submitted.run.id))?.status).toBe('succeeded');
    });

    it('recovers a historical partial tool batch without repeating its settled call', async () => {
      const submitted = await store.submitRun({
        runId: 'legacy',
        taskId: 'legacy-task',
        ...principal,
        principal,
        authority: 'test',
        idempotencyKey: 'legacy',
        idempotencyDigest: 'legacy',
        prompt: 'tools',
        tools: ['test.echo'],
        approvalMode: 'on_demand',
        budget: { maxCalls: 10, maxAttemptsPerCall: 1, runDeadlineMs: 60_000 },
        binding: null,
        history: null,
        now
      });
      const state = applyModelResponse(initialDriverState('tools'), {
        content: null,
        toolCalls: [
          { id: 'tc1', name: 'test.echo', arguments: '{"text":"first"}' },
          { id: 'tc2', name: 'test.echo', arguments: '{"text":"second"}' }
        ]
      });
      await store.advanceDriver(
        'legacy',
        submitted.run.driverVersion,
        { status: 'running', driverState: state },
        now
      );
      await store.createCall({
        ...call('old-tool'),
        runId: 'legacy',
        now,
        capabilityId: 'test.echo',
        sideEffect: 'none',
        // A read nobody asked about: it was dispatchable from the start.
        approvalVerdict: null,
        idempotencyKey: `legacy:tool:g1:${state.iteration}:tc1`,
        input: prepareToolInput(state.pendingTools[0]!, state.iteration).input
      });
      const dispatched = await claim();
      if (!dispatched) throw new Error('Missing historical tool');
      await store.applyReceipt({
        attemptId: dispatched.attempt.id,
        receipt: {
          attemptId: dispatched.attempt.id,
          leaseGeneration: 1,
          outcome: 'succeeded',
          output: { text: 'first' }
        },
        now
      });
      const api = service();
      await api.recover();
      expect(await other.listCalls('legacy')).toHaveLength(2);
      await api.dispatchAll();
      expect((await other.getRun('legacy'))?.status).toBe('succeeded');
      const tools = (await other.listCalls('legacy')).filter((c) => c.kind === 'tool');
      expect(tools).toHaveLength(2);
      expect(tools.every((c) => c.status === 'succeeded' && c.attemptCount === 1)).toBe(true);
    });
  });
}
