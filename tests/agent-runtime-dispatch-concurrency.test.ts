import { dropTestSchema, migrateTestSchema } from './helpers/bounded-test-database.js';
import { existsSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { loadConfig } from '@keeco/config';
import { createPool } from '@keeco/storage';
import {
  AgentRunService,
  EchoModelAdapter,
  InMemoryRunStore,
  LocalTrustedTarget,
  PgRunStore,
  builtinTestCapabilities,
  type ModelClient,
  type RunStore,
  type ServiceObservation
} from '@keeco/agent-runtime';
import { runApproval } from './helpers/permission-policy.js';

/**
 * O05 bounded dispatch concurrency + lease renewal. Covers:
 *  - two claimed attempts genuinely overlap under capacity > 1, and the
 *    capacity bound is never exceeded;
 *  - the default service stays sequential (pre-O05 semantics preserved);
 *  - the heartbeat renews the ledger lease so a long call is never falsely
 *    recovered mid-flight, and stops renewing past the command deadline;
 *  - a refused renewal (run canceled out from under the attempt) aborts the
 *    orphaned executor;
 *  - the store-level renewal fence, identical for memory and PostgreSQL.
 */

interface StoreHandle {
  store: RunStore;
  close?: () => Promise<void>;
}

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of cleanups.splice(0).reverse()) await close();
});

const runOf = (submitted: Awaited<ReturnType<AgentRunService['submit']>>) => {
  if (submitted.outcome === 'refused')
    throw new Error(`submission refused: ${submitted.reason} (${submitted.message})`);
  return submitted.run;
};

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

async function waitFor(condition: () => boolean, timeoutMs = 5_000): Promise<void> {
  const start = Date.now();
  for (;;) {
    if (condition()) return;
    if (Date.now() - start > timeoutMs) throw new Error('waitFor timed out');
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

/** A model whose calls block until the test releases them, recording overlap. */
class BlockingModel implements ModelClient {
  readonly id = 'blocking';
  started = 0;
  current = 0;
  max = 0;
  aborted = 0;
  private gates: Array<() => void> = [];
  private waiters: Array<() => void> = [];

  async generate(request: { signal?: AbortSignal }): Promise<{
    content: string | null;
    toolCalls: [];
  }> {
    this.started += 1;
    this.current += 1;
    this.max = Math.max(this.max, this.current);
    const gate = deferred();
    this.gates.push(gate.resolve);
    for (const wake of this.waiters.splice(0)) wake();
    try {
      await Promise.race([
        gate.promise,
        new Promise<'aborted'>((resolve) => {
          if (request.signal?.aborted) return resolve('aborted');
          request.signal?.addEventListener('abort', () => resolve('aborted'), { once: true });
        })
      ]);
      if (request.signal?.aborted) {
        this.aborted += 1;
        throw new Error('aborted');
      }
      return { content: 'released', toolCalls: [] };
    } finally {
      this.current -= 1;
    }
  }

  /** Waits until at least n calls are concurrently or cumulatively started. */
  async waitStarted(n: number): Promise<void> {
    if (this.started >= n) return;
    await new Promise<void>((resolve) => this.waiters.push(resolve));
    await waitFor(() => this.started >= n);
  }

  releaseAll(): void {
    for (const release of this.gates.splice(0)) release();
  }
}

function makeService(
  handle: StoreHandle,
  model: ModelClient,
  options: {
    leaseTtlMs?: number;
    maxConcurrentAttempts?: number;
    leaseRenewIntervalMs?: number;
  } = {}
) {
  const observations: ServiceObservation[] = [];
  const service = new AgentRunService({
    approvalPolicy: runApproval(handle.store),
    store: handle.store,
    targets: [new LocalTrustedTarget(model, builtinTestCapabilities())],
    authority: 'local-test',
    scope: { tenantId: 'tenant-a', workspaceId: 'ws-1' },
    workerId: 'w1',
    leaseTtlMs: options.leaseTtlMs ?? 60_000,
    ...(options.maxConcurrentAttempts !== undefined
      ? { maxConcurrentAttempts: options.maxConcurrentAttempts }
      : {}),
    ...(options.leaseRenewIntervalMs !== undefined
      ? { leaseRenewIntervalMs: options.leaseRenewIntervalMs }
      : {}),
    onObservation: (observation) => observations.push(observation)
  });
  return { service, observations };
}

describe('O05 bounded dispatch concurrency', () => {
  it('claims a later session in a free slot while the first model remains suspended', async () => {
    const handle = { store: new InMemoryRunStore() };
    const model = new BlockingModel();
    const { service } = makeService(handle, model, { maxConcurrentAttempts: 2 });
    await service.submit({ idempotencyKey: 'first-suspended', prompt: 'A', tools: [] });
    expect(await service.dispatchReady()).toBe(1);
    await model.waitStarted(1);
    await service.submit({ idempotencyKey: 'second-arriving', prompt: 'B', tools: [] });
    expect(await service.dispatchReady()).toBe(1);
    await model.waitStarted(2);
    expect(model.current).toBe(2);
    model.releaseAll();
    await service.dispatchAll();
  });
  it('executes two claimed attempts concurrently under capacity 2', async () => {
    const handle: StoreHandle = { store: new InMemoryRunStore() };
    const model = new BlockingModel();
    const { service } = makeService(handle, model, { maxConcurrentAttempts: 2 });
    const first = runOf(await service.submit({ idempotencyKey: 'c-1', prompt: 'one', tools: [] }));
    const second = runOf(await service.submit({ idempotencyKey: 'c-2', prompt: 'two', tools: [] }));
    const dispatching = service.dispatchAll();
    // BOTH model calls are on the wire before either is released: real overlap.
    await model.waitStarted(2);
    expect(model.current).toBe(2);
    model.releaseAll();
    expect(await dispatching).toBe(2);
    expect(model.max).toBe(2);
    expect((await handle.store.getRun(first.id))?.status).toBe('succeeded');
    expect((await handle.store.getRun(second.id))?.status).toBe('succeeded');
  });

  it('never exceeds the configured capacity across three runs', async () => {
    const handle: StoreHandle = { store: new InMemoryRunStore() };
    const model = new BlockingModel();
    const { service } = makeService(handle, model, { maxConcurrentAttempts: 2 });
    for (const key of ['cap-1', 'cap-2', 'cap-3'])
      runOf(await service.submit({ idempotencyKey: key, prompt: key, tools: [] }));
    const dispatching = service.dispatchAll();
    await model.waitStarted(2);
    // Capacity full: the third run's call is not claimed for execution yet.
    expect(model.started).toBe(2);
    model.releaseAll();
    await model.waitStarted(3);
    model.releaseAll();
    expect(await dispatching).toBe(3);
    expect(model.max).toBe(2);
  });

  it('stays sequential by default (pre-O05 dispatch semantics preserved)', async () => {
    const handle: StoreHandle = { store: new InMemoryRunStore() };
    const model = new BlockingModel();
    const { service } = makeService(handle, model);
    for (const key of ['seq-1', 'seq-2'])
      runOf(await service.submit({ idempotencyKey: key, prompt: key, tools: [] }));
    const dispatching = service.dispatchAll();
    await model.waitStarted(1);
    await new Promise((resolve) => setTimeout(resolve, 30));
    // The second attempt is not started while the first is in flight.
    expect(model.started).toBe(1);
    model.releaseAll();
    await model.waitStarted(2);
    model.releaseAll();
    expect(await dispatching).toBe(2);
    expect(model.max).toBe(1);
  });

  it('quiesces owned attempts on process shutdown without claiming more work', async () => {
    const handle: StoreHandle = { store: new InMemoryRunStore() };
    const model = new BlockingModel();
    const { service } = makeService(handle, model);
    const first = runOf(
      await service.submit({ idempotencyKey: 'shutdown-1', prompt: 'slow', tools: [] })
    );
    const second = runOf(
      await service.submit({ idempotencyKey: 'shutdown-2', prompt: 'queued', tools: [] })
    );
    const dispatching = service.dispatchAll();
    await model.waitStarted(1);

    await service.quiesce();
    expect(await dispatching).toBe(1);
    expect(model.aborted).toBe(1);
    expect(model.started).toBe(1);
    expect(await service.dispatchAll()).toBe(0);
    expect((await handle.store.getRun(first.id))?.status).toBe('running');
    expect((await handle.store.getRun(second.id))?.usage.attemptsCreated).toBe(0);
  });
});

describe('O05 dispatch lease renewal', () => {
  it('keeps a streaming model owned beyond the input-preparation window', async () => {
    const store = new InMemoryRunStore();
    const gate = deferred();
    let entered = false;
    let time = Date.now();
    let generations = 0;
    const target = new LocalTrustedTarget(
      {
        id: 'long-stream',
        async generate() {
          entered = true;
          generations++;
          await gate.promise;
          return { content: 'done', toolCalls: [] };
        }
      },
      []
    );
    const observations: ServiceObservation[] = [];
    const service = new AgentRunService({
      approvalPolicy: runApproval(store),
      store,
      targets: [target],
      authority: 'local-test',
      scope: { tenantId: 'tenant-a', workspaceId: 'ws-1' },
      leaseTtlMs: 120_000,
      leaseRenewIntervalMs: 5,
      now: () => new Date(time),
      onObservation: (event) => observations.push(event)
    });
    const run = runOf(
      await service.submit({ idempotencyKey: 'long-model', prompt: 'Continue streaming' })
    );
    const dispatching = service.dispatchAll();
    try {
      await waitFor(() => entered);
      for (let minute = 0; minute < 6; minute++) {
        time += 60_000;
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      expect(await store.recoverExpired({ now: new Date(time), limit: 10 })).toEqual([]);
      expect(observations.some((event) => event.name === 'attempt.lease_renewal_exhausted')).toBe(
        false
      );
      expect((await store.listCalls(run.id))[0]?.attemptCount).toBe(1);
    } finally {
      gate.resolve();
      await dispatching;
      await service.quiesce();
    }
    expect(generations).toBe(1);
    expect((await store.getRun(run.id))?.status).toBe('succeeded');
  });

  it('keeps a host-declared long tool owned beyond the generic command window', async () => {
    const store = new InMemoryRunStore();
    const gate = deferred();
    let entered = false;
    let time = Date.now();
    const target = new LocalTrustedTarget(new EchoModelAdapter(), [
      {
        id: 'test.echo',
        version: '1.0.0',
        sideEffect: 'idempotent',
        executionTimeoutMs: 15 * 60_000,
        async run() {
          entered = true;
          await gate.promise;
          return { text: 'done' };
        }
      }
    ]);
    const observations: ServiceObservation[] = [];
    const service = new AgentRunService({
      approvalPolicy: runApproval(store),
      store,
      targets: [target],
      authority: 'local-test',
      scope: { tenantId: 'tenant-a', workspaceId: 'ws-1' },
      workerId: 'long-tool',
      leaseTtlMs: 120_000,
      leaseRenewIntervalMs: 5,
      now: () => new Date(time),
      onObservation: (event) => observations.push(event)
    });
    const run = runOf(
      await service.submit({
        idempotencyKey: 'creator-long-tool',
        prompt: '[use-tool] long creation',
        tools: ['test.echo'],
        approvalMode: 'full_access'
      })
    );
    const dispatching = service.dispatchAll();
    try {
      await waitFor(() => entered);
      // Advance past the former 60s command + 120s renewal grace + lease,
      // allowing real heartbeat callbacks between each simulated minute.
      for (let minute = 0; minute < 6; minute++) {
        time += 60_000;
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      expect(await store.recoverExpired({ now: new Date(time), limit: 10 })).toEqual([]);
      expect(observations.some((event) => event.name === 'attempt.lease_renewal_exhausted')).toBe(
        false
      );
      const calls = await store.listCalls(run.id);
      expect(calls.find((call) => call.kind === 'tool')?.attemptCount).toBe(1);
    } finally {
      gate.resolve();
      await dispatching;
      await service.quiesce();
    }
    expect((await store.getRun(run.id))?.status).toBe('succeeded');
  });

  it('aborts a declared tool at its execution budget instead of leaving orphan work', async () => {
    const store = new InMemoryRunStore();
    const target = new LocalTrustedTarget(new EchoModelAdapter(), [
      {
        id: 'test.echo',
        version: '1.0.0',
        sideEffect: 'idempotent',
        executionTimeoutMs: 40,
        async run() {
          throw Error('handled by signal-aware executor');
        }
      }
    ]);
    const execute = target.execute.bind(target);
    let reason: unknown;
    target.execute = async (command, runtime) => {
      if (command.capabilityId !== 'test.echo') return execute(command, runtime);
      await new Promise<void>((resolve) => {
        if (runtime?.signal?.aborted) resolve();
        else runtime?.signal?.addEventListener('abort', () => resolve(), { once: true });
      });
      reason = runtime?.signal?.reason;
      return {
        attemptId: command.attemptId,
        leaseGeneration: command.leaseGeneration,
        outcome: 'failed',
        error: { code: 'deadline', message: 'bounded tool ended' }
      };
    };
    const service = new AgentRunService({
      approvalPolicy: runApproval(store),
      store,
      targets: [target],
      authority: 'local-test',
      scope: { tenantId: 'tenant-a', workspaceId: 'ws-1' },
      workerId: 'bounded-tool'
    });
    const run = runOf(
      await service.submit({
        idempotencyKey: 'tool-deadline',
        prompt: '[use-tool] bounded creation',
        tools: ['test.echo'],
        approvalMode: 'full_access'
      })
    );
    await service.dispatchAll();
    await service.quiesce();
    expect(reason).toMatchObject({ name: 'TimeoutError' });
    expect((await store.listCalls(run.id)).find((call) => call.kind === 'tool')).toMatchObject({
      status: 'failed',
      attemptCount: 1
    });
  });

  it('renews the lease of a long call so recovery never steals it mid-flight', async () => {
    const handle: StoreHandle = { store: new InMemoryRunStore() };
    const model = new BlockingModel();
    const { service } = makeService(handle, model, {
      leaseTtlMs: 300,
      leaseRenewIntervalMs: 40
    });
    const run = runOf(await service.submit({ idempotencyKey: 'renew-1', prompt: 'p', tools: [] }));
    const dispatching = service.dispatchAll();
    await model.waitStarted(1);
    // Wait past the ORIGINAL lease expiry (300ms); the heartbeat must have
    // renewed by then, so the recovery scan finds nothing to take over.
    await new Promise((resolve) => setTimeout(resolve, 450));
    const recovery = await handle.store.recoverExpired({ now: new Date(), limit: 10 });
    expect(recovery).toEqual([]);
    expect((await handle.store.getRun(run.id))?.status).toBe('running');
    model.releaseAll();
    expect(await dispatching).toBe(1);
    const settled = await handle.store.getRun(run.id);
    expect(settled?.status).toBe('succeeded');
    // Exactly one attempt: no recovery re-dispatch ever happened.
    expect(settled?.usage.attemptsCreated).toBe(1);
  });

  it('aborts the orphaned executor when renewal is refused (run canceled underneath)', async () => {
    const handle: StoreHandle = { store: new InMemoryRunStore() };
    const model = new BlockingModel();
    const { service, observations } = makeService(handle, model, {
      leaseTtlMs: 5_000,
      leaseRenewIntervalMs: 30
    });
    const run = runOf(await service.submit({ idempotencyKey: 'lost-1', prompt: 'p', tools: [] }));
    const dispatching = service.dispatchAll();
    await model.waitStarted(1);
    // Cancel through the STORE, bypassing the service's in-process controller
    // abort: the only remaining stop signal is the renewal heartbeat.
    await handle.store.cancelRun(run.id, new Date());
    await dispatching;
    expect(model.aborted).toBe(1);
    expect(observations.some((o) => o.name === 'attempt.lease_lost')).toBe(true);
  });
});

/** Store-level renewal fence, identical for both backends. */
function renewalContract(name: string, make: () => Promise<StoreHandle>) {
  describe(`${name} renewal contract`, () => {
    it('continues model → tool → model after a single nonblocking dispatch kick', async () => {
      const handle = await make();
      const gate = deferred();
      const entered = deferred();
      const echo = new EchoModelAdapter();
      let modelCalls = 0;
      const model: ModelClient = {
        id: 'single-kick-model',
        async generate(request) {
          modelCalls += 1;
          if (modelCalls === 1) {
            entered.resolve();
            await gate.promise;
          }
          return echo.generate(request);
        }
      };
      const { service } = makeService(handle, model);
      try {
        const run = runOf(
          await service.submit({
            idempotencyKey: 'single-dispatch-kick',
            prompt: '[use-tool] single kick',
            tools: ['test.echo'],
            approvalMode: 'full_access'
          })
        );
        expect(await service.dispatchReady()).toBe(1);
        await entered.promise;
        expect(modelCalls).toBe(1); // dispatchReady returned before model I/O.
        gate.resolve();
        await expect
          .poll(async () => (await handle.store.getRun(run.id))?.status, { timeout: 5000 })
          .toBe('succeeded');
        const calls = await handle.store.listCalls(run.id);
        expect(calls.map((call) => call.kind)).toEqual(['model', 'tool', 'model']);
        expect(calls.every((call) => call.status === 'succeeded')).toBe(true);
        expect(modelCalls).toBe(2);
        expect((await handle.store.getRun(run.id))?.output).toContain('single kick');
      } finally {
        gate.resolve();
        await service.quiesce();
        await handle.close?.();
      }
    });

    it('keeps blocking dispatchAll limits exact without starting a background refill', async () => {
      const handle = await make();
      const { service } = makeService(handle, new EchoModelAdapter());
      try {
        const run = runOf(
          await service.submit({
            idempotencyKey: 'bounded-dispatch-kick',
            prompt: '[use-tool] bounded',
            tools: ['test.echo'],
            approvalMode: 'full_access'
          })
        );
        expect(await service.dispatchAll(1)).toBe(1);
        const pending = await handle.store.listCalls(run.id);
        expect(pending.map((call) => [call.kind, call.status])).toEqual([
          ['model', 'succeeded'],
          ['tool', 'intended']
        ]);
        expect((await handle.store.getRun(run.id))?.usage.attemptsCreated).toBe(1);
        expect(await service.dispatchAll()).toBe(2);
        expect((await handle.store.getRun(run.id))?.status).toBe('succeeded');
      } finally {
        await service.quiesce();
        await handle.close?.();
      }
    });

    async function claimOne(store: RunStore, now: Date) {
      const submitted = await store.submitRun({
        tenantId: 'tenant-a',
        workspaceId: 'ws-1',
        runId: 'run_renewal',
        taskId: 'task_renewal',
        authority: 'local-test',
        idempotencyKey: 'renewal-contract',
        idempotencyDigest: 'digest',
        prompt: 'p',
        tools: [],
        budget: { maxCalls: 4, maxAttemptsPerCall: 2, runDeadlineMs: 60_000 },
        binding: null,
        principal: null,
        history: null,
        now
      });
      if (submitted.outcome !== 'created') throw new Error('run not created');
      // The driver normally intends the call; at store level createCall is the
      // intent+outbox write, and the run must be running for a claim to stick.
      const run = submitted.run;
      const advanced = await store.advanceDriver(
        run.id,
        run.driverVersion,
        { status: 'running' },
        now
      );
      if (!advanced) throw new Error('run did not advance to running');
      const call = await store.createCall({
        callId: 'call_renewal',
        runId: run.id,
        kind: 'model',
        capabilityId: 'model.generate',
        capabilityVersion: 'v1',
        input: {},
        idempotencyKey: 'renewal-call',
        sideEffect: 'none',
        deadlineAt: null,
        now
      });
      if (call.outcome !== 'created') throw new Error('call not created');
      const claim = await store.claimDispatch({ workerId: 'w1', leaseTtlMs: 1_000, now });
      if (!claim) throw new Error('nothing claimed');
      return claim;
    }

    it('renews an in-flight attempt and fences every non-owner case', async () => {
      const handle = await make();
      const base = new Date('2026-09-22T00:00:00Z');
      const claim = await claimOne(handle.store, base);
      const renewAt = new Date(base.getTime() + 100);
      // Happy path: lease extends from the renewal instant.
      await expect(
        handle.store.renewDispatchLease({
          attemptId: claim.attempt.id,
          generation: claim.attempt.generation,
          leaseTtlMs: 1_000,
          now: renewAt
        })
      ).resolves.toBe(true);
      // Stale generation is not the owner.
      await expect(
        handle.store.renewDispatchLease({
          attemptId: claim.attempt.id,
          generation: claim.attempt.generation + 1,
          leaseTtlMs: 1_000,
          now: renewAt
        })
      ).resolves.toBe(false);
      // An already-expired lease belongs to recovery, never to renewal.
      await expect(
        handle.store.renewDispatchLease({
          attemptId: claim.attempt.id,
          generation: claim.attempt.generation,
          leaseTtlMs: 1_000,
          now: new Date(base.getTime() + 10_000)
        })
      ).resolves.toBe(false);
      // A canceled run's attempt cannot be renewed.
      await handle.store.cancelRun(claim.run.id, renewAt);
      await expect(
        handle.store.renewDispatchLease({
          attemptId: claim.attempt.id,
          generation: claim.attempt.generation,
          leaseTtlMs: 1_000,
          now: renewAt
        })
      ).resolves.toBe(false);
      await handle.close?.();
    });

    it('refuses renewal once the attempt has settled', async () => {
      const handle = await make();
      const base = new Date('2026-09-22T01:00:00Z');
      const claim = await claimOne(handle.store, base);
      await handle.store.applyReceipt({
        attemptId: claim.attempt.id,
        receipt: {
          attemptId: claim.attempt.id,
          leaseGeneration: claim.attempt.generation,
          outcome: 'succeeded',
          output: { content: 'done', toolCalls: [] }
        },
        now: new Date(base.getTime() + 50)
      });
      await expect(
        handle.store.renewDispatchLease({
          attemptId: claim.attempt.id,
          generation: claim.attempt.generation,
          leaseTtlMs: 1_000,
          now: new Date(base.getTime() + 60)
        })
      ).resolves.toBe(false);
      await handle.close?.();
    });
  });
}

renewalContract('in-memory', async () => ({ store: new InMemoryRunStore() }));

const databaseConfig = resolve('.local/test-database.yaml');
if (existsSync(databaseConfig)) {
  renewalContract('PostgreSQL', async () => {
    const config = await loadConfig(databaseConfig);
    if (!config.database) throw new Error('Integration database is not configured');
    const schema = `dispatch_concurrency_${randomBytes(8).toString('hex')}`;
    const pool = createPool({ ...config.database, schema }, () => {});
    let closed = false;
    const close = async () => {
      if (closed) return;
      closed = true;
      try {
        await dropTestSchema(pool, schema);
      } finally {
        await pool.end();
      }
    };
    cleanups.push(close);
    await migrateTestSchema(pool, schema);
    return { store: new PgRunStore(pool), close };
  });
}
