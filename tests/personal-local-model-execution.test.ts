import { describe, expect, it } from 'vitest';
import type { ExecutionCommand, SessionPreviewFrame } from '@keeco/contracts';
import { InMemoryRunStore } from '@keeco/agent-runtime';
import type { RunRecord, RunStore, ToolCapability } from '@keeco/agent-runtime';
import { InMemoryModelCatalogStore, ProviderCredentialResolver } from '@keeco/model-gateway';
import { SecretsBox } from '@keeco/secrets';
import type { SessionPreviewPort } from '../packages/execution-plane/src/harness/runs.js';
import {
  createPersonalLocalExecutionPump,
  createPersonalLocalModelTarget,
  createPersonalLocalSessionPreviewPort,
  type PersonalLocalExecutionPumpService
} from '../packages/execution-plane/src/personal-local-execution.js';
import { createAgentRunDelegationExecution } from '../packages/plugins/src/modules/sessions/service/src/delegation-execution-agentrun.js';
import type { AgentRunService } from '../packages/agent-runtime/src/service.js';

/**
 * A2 model-target binding slice (resume 2026-10-18 A04-2): the ports that let
 * a personal-local host actually EXECUTE submitted runs instead of leaving
 * them pending forever — the model ExecutionTarget over the host's own
 * catalog (fail-closed, no echo stand-in) and the single-flight dispatch
 * pump. Pure composition semantics here; the end-to-end ledger path
 * (submit → intent → claim → receipt) is the agent-runtime harness suites'
 * domain and is deliberately not duplicated.
 *
 * Not run during the development freeze; A05 executes it at unified
 * verification.
 */

const wait = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

const principal = { tenantId: 'tenant-a', userId: 'user-1' } as const;

const makeTarget = (
  over: Partial<Parameters<typeof createPersonalLocalModelTarget>[0]> = {}
): ReturnType<typeof createPersonalLocalModelTarget> =>
  createPersonalLocalModelTarget({
    store: new InMemoryModelCatalogStore(),
    credentials: new ProviderCredentialResolver(new SecretsBox({ allowDevFallback: true })),
    principal: { ...principal },
    ...over
  });

const modelCommand = (): ExecutionCommand => ({
  callId: 'call_m1',
  attemptId: 'attempt_m1',
  leaseGeneration: 1,
  capabilityId: 'model.generate',
  capabilityVersion: '1.0.0',
  input: { transcript: [], tools: [] },
  idempotencyKey: 'test:model:g1:1',
  deadlineMs: 60_000,
  authorization: { tenantId: 'tenant-a', workspaceId: 'ws-1', subject: 'user:user-1', grants: [] },
  target: { id: 'personal-local-model', kind: 'local-trusted' }
});

describe('personal-local model execution (A2 model-target binding slice)', () => {
  describe('createPersonalLocalModelTarget', () => {
    it('is a model-only local-trusted target by default', () => {
      const target = makeTarget();
      expect(target.id).toBe('personal-local-model');
      expect(target.kind).toBe('local-trusted');
      expect(target.trusted).toBe(true);
      expect(target.canExecute('model.generate')).toBe(true);
      // No tool capabilities this slice: anything else is honestly unexecutable
      // (admissibleCapabilityTarget skips undeclared tool capabilities too).
      expect(target.canExecute('demo.tool')).toBe(false);
      expect(target.describeCapability('demo.tool')).toBeNull();
    });

    it('honors the id and capability passthrough', () => {
      const capability: ToolCapability = {
        id: 'demo.tool',
        version: '1.0.0',
        sideEffect: 'none',
        run: async () => ({ ok: true })
      };
      const target = makeTarget({ id: 'personal-local-model-x', capabilities: [capability] });
      expect(target.id).toBe('personal-local-model-x');
      expect(target.canExecute('demo.tool')).toBe(true);
      expect(target.describeCapability('demo.tool')).toBe(capability);
    });

    it('refuses generation without a bound invocation on an empty catalog', async () => {
      const target = makeTarget();
      const receipt = await target.execute(modelCommand());
      expect(receipt.outcome).toBe('failed');
      expect(receipt.error?.code).toBe('model_error');
      expect(receipt.error?.message).toBe('model_invocation_required');
    });
  });

  describe('createPersonalLocalExecutionPump', () => {
    const fakeService = (options?: {
      failRecover?: boolean;
      failDispatch?: boolean;
      gate?: Promise<void>;
    }): {
      service: PersonalLocalExecutionPumpService;
      recoverCount: () => number;
      dispatchCount: () => number;
    } => {
      let recover = 0;
      let dispatch = 0;
      return {
        service: {
          recover: async () => {
            recover += 1;
            if (options?.failRecover) throw new Error('recover boom');
            await options?.gate;
            return 0;
          },
          dispatchReady: async () => {
            dispatch += 1;
            if (options?.failDispatch) throw new Error('dispatch boom');
            return 0;
          }
        },
        recoverCount: () => recover,
        dispatchCount: () => dispatch
      };
    };

    it('coalesces kicks during a slow pass into exactly one follow-up', async () => {
      let release!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      const fake = fakeService({ gate });
      const pump = createPersonalLocalExecutionPump({ service: fake.service });
      pump.kick();
      pump.kick();
      pump.kick();
      await wait(10);
      // One pass in flight, blocked inside recover; the other kicks coalesced.
      expect(fake.recoverCount()).toBe(1);
      expect(fake.dispatchCount()).toBe(0);
      release();
      await wait(20);
      // The in-flight pass finished and exactly ONE follow-up ran.
      expect(fake.recoverCount()).toBe(2);
      expect(fake.dispatchCount()).toBe(2);
      await wait(20);
      // And nothing further stacks behind it.
      expect(fake.recoverCount()).toBe(2);
      await pump.stop();
    });

    it('isolates recover/dispatch faults per phase and survives for the next pass', async () => {
      const errors: Array<[string, string]> = [];
      const fake = fakeService({ failRecover: true, failDispatch: true });
      const pump = createPersonalLocalExecutionPump({
        service: fake.service,
        onError: (error, phase) => errors.push([phase, String(error)])
      });
      pump.kick();
      await wait(10);
      // A failed recover did not hide the dispatchable outbox behind it, and
      // neither failure killed the loop.
      expect(fake.recoverCount()).toBe(1);
      expect(fake.dispatchCount()).toBe(1);
      expect(errors).toEqual([
        ['recover', 'Error: recover boom'],
        ['dispatch', 'Error: dispatch boom']
      ]);
      pump.kick();
      await wait(10);
      expect(fake.recoverCount()).toBe(2);
      expect(fake.dispatchCount()).toBe(2);
      await pump.stop();
    });

    it('stop() waits out an in-flight pass and later kicks are no-ops', async () => {
      let release!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      const fake = fakeService({ gate });
      const pump = createPersonalLocalExecutionPump({ service: fake.service });
      pump.kick();
      await wait(10);
      let stopped = false;
      const stoppedPromise = pump.stop().then(() => {
        stopped = true;
        return fake.recoverCount();
      });
      await wait(10);
      expect(stopped).toBe(false);
      release();
      const recoverAfterStop = await stoppedPromise;
      expect(stopped).toBe(true);
      expect(recoverAfterStop).toBe(1);
      pump.kick();
      await wait(10);
      expect(fake.recoverCount()).toBe(1);
      expect(fake.dispatchCount()).toBe(1);
    });

    it('drives interval ticks after start() and stops ticking after stop()', async () => {
      const fake = fakeService();
      const pump = createPersonalLocalExecutionPump({ service: fake.service, intervalMs: 10 });
      pump.start();
      pump.start(); // idempotent: a second start must not double the rate
      await wait(90);
      expect(fake.dispatchCount()).toBeGreaterThanOrEqual(2);
      await pump.stop();
      const after = fake.dispatchCount();
      await wait(60);
      expect(fake.dispatchCount()).toBe(after);
    });

    it('drains pause without reopening admission, resumes kicks, and cannot resume a final stop', async () => {
      let release!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      const fake = fakeService({ gate });
      const pump = createPersonalLocalExecutionPump({ service: fake.service, intervalMs: 10 });
      try {
        pump.kick();
        pump.kick(); // Pending wake must not survive a pause as another pass.
        let drained = false;
        const pausing = pump.pause().then(() => {
          drained = true;
        });
        pump.start();
        pump.kick();
        await wait(10);
        expect(drained).toBe(false);
        release();
        await pausing;
        await wait(20);
        expect(fake.recoverCount()).toBe(1);
        pump.resume();
        pump.kick();
        await wait(10);
        expect(fake.dispatchCount()).toBe(2);
        pump.start();
        await wait(30);
        expect(fake.dispatchCount()).toBeGreaterThan(2);
        await pump.stop();
        const count = fake.dispatchCount();
        pump.resume();
        pump.start();
        pump.kick();
        await wait(20);
        expect(fake.dispatchCount()).toBe(count);
      } finally {
        release();
        await pump.stop();
      }
    });
  });

  describe('delegation execution onSubmitted seam (admit-path wake)', () => {
    const fakeRunService = (
      outcome: 'created' | 'duplicate' | 'refused'
    ): Pick<AgentRunService, 'submit'> =>
      ({
        submit: async () =>
          outcome === 'refused'
            ? { outcome: 'refused', reason: 'missing_service', message: 'no scope' }
            : { outcome, run: { id: `run_${outcome}` } }
      }) as unknown as Pick<AgentRunService, 'submit'>;

    const order = (key: string) => ({
      orderKey: key,
      tenantId: 'tenant-a',
      taskPrompt: 'do the thing',
      resultSchema: null,
      context: null,
      authorityCeiling: null,
      hardDeadline: Date.now() + 60_000,
      receivedAt: Date.now(),
      budgetReference: null,
      materials: null,
      materialsDigest: null,
      sessionRef: 'sess_w1',
      delegationRef: 'del_w1'
    });

    it('fires the wake after a created run lands (before submit returns)', async () => {
      const woken: string[] = [];
      const execution = createAgentRunDelegationExecution({
        service: fakeRunService('created'),
        // The real store is not consulted on the submit path.
        store: new InMemoryRunStore(),
        onSubmitted: (runId) => woken.push(runId)
      });
      const result = await execution.submit(order('delegation:del_w1'));
      expect(result).toEqual({ outcome: 'submitted', runId: 'run_created' });
      expect(woken).toEqual(['run_created']);
    });

    it('re-kicks on a duplicate replay (the original kick may have died with the process)', async () => {
      const woken: string[] = [];
      const execution = createAgentRunDelegationExecution({
        service: fakeRunService('duplicate'),
        store: new InMemoryRunStore(),
        onSubmitted: (runId) => woken.push(runId)
      });
      const result = await execution.submit(order('delegation:del_w2'));
      expect(result).toEqual({ outcome: 'submitted', runId: 'run_duplicate' });
      expect(woken).toEqual(['run_duplicate']);
    });

    it('never fires on a refusal, and a throwing hook cannot break the admit path', async () => {
      const woken: string[] = [];
      const refused = createAgentRunDelegationExecution({
        service: fakeRunService('refused'),
        store: new InMemoryRunStore(),
        onSubmitted: (runId) => woken.push(runId)
      });
      const refusedResult = await refused.submit(order('delegation:del_w3'));
      expect(refusedResult).toEqual({ outcome: 'unavailable' });
      expect(woken).toEqual([]);
      const created = createAgentRunDelegationExecution({
        service: fakeRunService('created'),
        store: new InMemoryRunStore(),
        onSubmitted: () => {
          throw new Error('hook bug');
        }
      });
      // The wake hook is best-effort by contract: its failure must never
      // turn an admitted order into an error the facade would classify as
      // an unreachable target.
      await expect(created.submit(order('delegation:del_w4'))).resolves.toEqual({
        outcome: 'submitted',
        runId: 'run_created'
      });
    });
  });
});

describe('createPersonalLocalSessionPreviewPort', () => {
  type PreviewInput = Parameters<SessionPreviewPort['publish']>[0];
  const frame = (over: Partial<PreviewInput> = {}): PreviewInput => ({
    runId: 'run_p1',
    itemId: 'item_p1',
    attemptId: 'attempt_p1',
    streamEpoch: 'epoch_1',
    chunkIndex: 0,
    contentKind: 'text',
    delta: 'hello',
    ...over
  });
  const fakeRuns = (
    sessionId: string | null,
    reads: { count: number }
  ): Pick<RunStore, 'getRun'> => ({
    getRun: async () => {
      reads.count += 1;
      // The adapter reads exactly one field; a full RunRecord fixture would
      // test nothing but the fixture.
      return (sessionId === null ? null : { sessionId }) as unknown as RunRecord;
    }
  });
  const recordingHub = (): {
    hub: { publish(frame: SessionPreviewFrame): void };
    frames: SessionPreviewFrame[];
  } => {
    const frames: SessionPreviewFrame[] = [];
    return { hub: { publish: (f) => frames.push(f) }, frames };
  };

  it('resolves the session binding from the run row and maps the frame field-for-field', async () => {
    const { hub, frames } = recordingHub();
    const reads = { count: 0 };
    const port = createPersonalLocalSessionPreviewPort({
      hub,
      runs: fakeRuns('sess_p1', reads)
    });
    port.publish(
      frame({
        anchorItemId: 'item_prev',
        toolName: 't'.repeat(250),
        contentKind: 'tool',
        delta: '{"x":1}'
      })
    );
    await wait(10);
    expect(frames).toHaveLength(1);
    expect(frames[0]).toEqual({
      sessionId: 'sess_p1',
      runId: 'run_p1',
      itemId: 'item_p1',
      anchorItemId: 'item_prev',
      attemptId: 'attempt_p1',
      streamEpoch: 'epoch_1',
      chunkIndex: 0,
      contentKind: 'tool',
      toolName: 't'.repeat(200),
      delta: '{"x":1}'
    });
    // The binding is cached — a second frame re-uses it without re-reading.
    port.publish(frame({ chunkIndex: 1, delta: ' world' }));
    expect(frames).toHaveLength(2);
    expect(reads.count).toBe(1);
  });

  it('shares one binding lookup and isolates failed frames in publication order', async () => {
    const reads = { count: 0 };
    const seen: number[] = [];
    const port = createPersonalLocalSessionPreviewPort({
      runs: fakeRuns('sess_p1', reads),
      hub: {
        publish({ chunkIndex }) {
          if (chunkIndex === 3) port.publish(frame({ chunkIndex: 9 }));
          if (chunkIndex === 7) throw new Error('dropped');
          seen.push(chunkIndex);
        }
      }
    });
    for (const chunkIndex of [3, 7, 6, 5]) port.publish(frame({ chunkIndex }));
    expect(reads.count).toBe(1);
    expect(seen).toEqual([]);
    await wait(0);
    expect(seen).toEqual([3, 6, 5, 9]);
    expect(() => port.publish(frame({ chunkIndex: 7 }))).not.toThrow();
    port.publish(frame({ chunkIndex: 10 }));
    expect(seen).toEqual([3, 6, 5, 9, 10]);
    expect(reads.count).toBe(1);
  });

  it('drops frames for unbound runs and caches the negative binding', async () => {
    const { hub, frames } = recordingHub();
    const reads = { count: 0 };
    const port = createPersonalLocalSessionPreviewPort({
      hub,
      runs: fakeRuns(null, reads)
    });
    port.publish(frame());
    await wait(10);
    port.publish(frame({ chunkIndex: 1 }));
    await wait(10);
    expect(frames).toHaveLength(0);
    expect(reads.count).toBe(1);
  });

  it('retries a failed lookup on the next publication without failing a dispatch', async () => {
    const { hub, frames } = recordingHub();
    let reads = 0;
    const port = createPersonalLocalSessionPreviewPort({
      hub,
      runs: {
        getRun: async () => {
          if (++reads === 1) throw new Error('store exploded');
          return { sessionId: 'sess_p1' } as RunRecord;
        }
      }
    });
    expect(() => port.publish(frame())).not.toThrow();
    await wait(0);
    expect(frames).toHaveLength(0);
    port.publish(frame({ chunkIndex: 1 }));
    await wait(0);
    expect(reads).toBe(2);
    expect(frames).toMatchObject([{ sessionId: 'sess_p1', chunkIndex: 1 }]);
  });

  it('clears the whole binding cache when it exceeds capacity (re-resolve is free)', async () => {
    const { hub, frames } = recordingHub();
    const reads = { count: 0 };
    const port = createPersonalLocalSessionPreviewPort({
      hub,
      runs: fakeRuns('sess_p1', reads),
      cacheCapacity: 2
    });
    for (const [index, runId] of ['run_p1', 'run_p2', 'run_p3', 'run_p4'].entries()) {
      port.publish(frame({ runId, chunkIndex: index }));
      await wait(5);
    }
    expect(frames).toHaveLength(4);
    expect(reads.count).toBe(4);
    // run_p1 was evicted by the capacity clear — its binding re-resolves.
    port.publish(frame({ chunkIndex: 4 }));
    await wait(5);
    expect(frames).toHaveLength(5);
    expect(reads.count).toBe(5);
  });
});
