import { afterEach, describe, expect, it, vi } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import { configSchema } from '@keeco/config';
import { Context } from '@keeco/cordis';
import { newEntityId } from '@keeco/ids';
import { MonitorService } from '@keeco/monitor';
import {
  EchoModelAdapter,
  type ExecutionPrincipal,
  type ModelClient,
  type RunRecord
} from '@keeco/agent-runtime';
import { buildApp } from '../apps/api/src/app.js';
import { registerRunRoutes } from '../apps/api/src/runs.js';
import { makeAuthority, MODEL_A, MODEL_B, PRINCIPAL, SCOPE } from './execution-binding/fixtures.js';

const config = () => configSchema.parse({ logging: { level: 'silent' } });
const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});

async function app(): Promise<FastifyInstance> {
  const built = await buildApp(config(), { modelClient: new EchoModelAdapter() });
  cleanup.push(() => built.app.close());
  return built.app;
}

interface SubmitResponse {
  outcome: 'created' | 'duplicate';
  run: {
    runId: string;
    status: string;
    output: string | null;
    leaseGeneration: number;
    usage: { callsCreated: number; attemptsCreated: number };
  };
}

/**
 * Submission is a durable accept: execution happens on the background
 * pump, so tests poll the run view until the ledger reaches a terminal state.
 */
async function waitForRun(
  server: FastifyInstance,
  runId: string,
  timeoutMs = 5_000
): Promise<SubmitResponse['run']> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const fetched = await server.inject({ url: `/api/v1/runs/${runId}` });
    const { run } = fetched.json() as { run: SubmitResponse['run'] };
    if (run.status === 'succeeded' || run.status === 'failed' || run.status === 'canceled')
      return run;
    if (Date.now() > deadline)
      throw new Error(`run ${runId} did not settle in time (status ${run.status})`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

describe('run API', () => {
  it.each(['desktop', 'web'])(
    'admits only an authorized model for the owner’s active %s retry',
    async (host) => {
      const { service, store } = makeAuthority();
      const ownerId = newEntityId();
      const deviceId = newEntityId();
      const actor = (id: string, channel: 'trusted-host' | 'loopback'): ExecutionPrincipal =>
        host === 'desktop'
          ? {
              ...PRINCIPAL,
              source: 'trusted-local',
              localOwnerAuthentication: {
                kind: 'local-owner',
                ownerId: id,
                deviceId,
                proof: { kind: 'loopback', channel, verifiedAt: new Date().toISOString() }
              }
            }
          : {
              ...PRINCIPAL,
              accountAuthentication: {
                kind: 'account-session',
                accountId: id,
                sessionId: newEntityId()
              }
            };
      const submitted = await service.submit(
        { idempotencyKey: 'model-retry-api', prompt: 'hello', modelPreference: MODEL_A, tools: [] },
        { principal: actor(ownerId, 'trusted-host') }
      );
      if (submitted.outcome !== 'created') throw new Error('expected a run');
      const sessionId = newEntityId();
      const attemptId = newEntityId();
      const run: RunRecord = {
        ...submitted.run,
        executionKind: 'harness',
        status: 'running',
        sessionId,
        runRole: 'continuation',
        input: {
          ...submitted.run.input,
          sessionContext: {
            sessionId,
            policyRevision: 1,
            digest: 'history',
            sourceInputSeq: 1,
            sections: []
          }
        }
      };
      const getRun = vi.spyOn(store, 'getRun').mockResolvedValue(run);
      const revalidate = vi.spyOn(store, 'revalidateSessionRun').mockResolvedValue({ ok: true });
      const retryModel = vi.fn(() => true);
      let principal = actor(ownerId, 'loopback');
      const server = Fastify();
      cleanup.push(() => server.close());
      registerRunRoutes(server, {
        service,
        store,
        scope: SCOPE,
        principalOf: () => principal,
        monitor: new MonitorService(new Context(), { capacity: 32 }),
        kickExecution: vi.fn(),
        retryModel
      });
      const retry = (extra = {}) =>
        server.inject({
          method: 'POST',
          url: `/api/v1/runs/${run.id}/retry-model`,
          payload: { sessionId, attemptId, modelId: MODEL_B, ...extra }
        });
      expect((await retry({ binding: run.binding })).statusCode).toBe(400);
      expect((await retry({ sessionId: newEntityId() })).statusCode).toBe(404);
      getRun.mockResolvedValueOnce({ ...run, sessionId: newEntityId() });
      expect((await retry()).statusCode).toBe(404);
      principal = actor(newEntityId(), 'loopback');
      expect((await retry()).statusCode).toBe(404);
      principal = actor(ownerId, 'loopback');
      getRun.mockResolvedValueOnce({ ...run, runRole: 'child' });
      expect((await retry()).statusCode).toBe(409);
      revalidate.mockResolvedValueOnce({ ok: false, reason: 'revoked', message: 'revoked' });
      expect((await retry()).statusCode).toBe(403);
      expect((await retry({ modelId: 'missing' })).statusCode).toBe(503);
      getRun.mockResolvedValueOnce(run).mockResolvedValueOnce({ ...run, status: 'canceled' });
      expect((await retry()).statusCode).toBe(409);
      expect(retryModel).not.toHaveBeenCalled();
      retryModel.mockReturnValueOnce(false);
      expect((await retry()).statusCode).toBe(409);
      expect((await retry()).json()).toEqual({ modelId: MODEL_B });
      expect(revalidate).toHaveBeenCalledWith(run.id, sessionId);
      expect(retryModel).toHaveBeenLastCalledWith(
        run.id,
        attemptId,
        expect.objectContaining({
          model: expect.objectContaining({ identifier: MODEL_B }),
          tools: [],
          principal
        })
      );
      expect(run.binding?.model?.identifier).toBe(MODEL_A);
    }
  );

  it('accepts a submission, executes it and reports completion', async () => {
    const server = await app();
    const submitted = await server.inject({
      method: 'POST',
      url: '/api/v1/runs',
      payload: { idempotencyKey: 'api-loop-0001', prompt: 'hello there', tools: [] }
    });
    expect(submitted.statusCode).toBe(202);
    const body = submitted.json() as SubmitResponse;
    expect(body.outcome).toBe('created');
    expect(body.run.runId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-7/);
    expect(body.run.leaseGeneration).toBe(1);
    // The deterministic echo model answers without any provider; the
    // background pump drives the loop to completion after the durable accept.
    const run = await waitForRun(server, body.run.runId);
    expect(run.status).toBe('succeeded');
    expect(run.output).toBe('echo: hello there');
    expect(run.usage.attemptsCreated).toBe(1);
  });

  it('is idempotent per key: duplicates replay, conflicts are rejected', async () => {
    const server = await app();
    const payload = { idempotencyKey: 'api-idem-0001', prompt: 'same body' };
    const first = await server.inject({ method: 'POST', url: '/api/v1/runs', payload });
    expect(first.statusCode).toBe(202);
    const replay = await server.inject({ method: 'POST', url: '/api/v1/runs', payload });
    expect(replay.statusCode).toBe(200);
    expect((replay.json() as SubmitResponse).outcome).toBe('duplicate');
    expect((replay.json() as SubmitResponse).run.runId).toBe(
      (first.json() as SubmitResponse).run.runId
    );
    const conflict = await server.inject({
      method: 'POST',
      url: '/api/v1/runs',
      payload: { idempotencyKey: 'api-idem-0001', prompt: 'different body' }
    });
    expect(conflict.statusCode).toBe(409);
    expect(conflict.json().error.code).toBe('IDEMPOTENCY_CONFLICT');
    const invalid = await server.inject({
      method: 'POST',
      url: '/api/v1/runs',
      payload: { idempotencyKey: 'short', prompt: '' }
    });
    expect(invalid.statusCode).toBe(400);
    expect(invalid.json().error.code).toBe('INVALID_SUBMISSION');
  });

  it('exposes the run list and the event cursor protocol', async () => {
    const server = await app();
    const submitted = await server.inject({
      method: 'POST',
      url: '/api/v1/runs',
      payload: { idempotencyKey: 'api-events-0001', prompt: 'cursor test', tools: ['test.echo'] }
    });
    const runId = (submitted.json() as SubmitResponse).run.runId;
    // Let the pump settle the run so the event log holds the full loop.
    await waitForRun(server, runId);
    const listed = await server.inject({ url: '/api/v1/runs?limit=10' });
    expect(listed.statusCode).toBe(200);
    expect((listed.json() as { runs: { runId: string }[] }).runs.map((r) => r.runId)).toContain(
      runId
    );
    const page = await server.inject({ url: `/api/v1/runs/${runId}/events?after=0&limit=2` });
    expect(page.statusCode).toBe(200);
    const events = page.json() as {
      events: { eventId: string; type: string }[];
      cursor: string;
      snapshotRequired: boolean;
    };
    expect(events.events.map((e) => e.type)).toEqual(['run.created', 'run.started']);
    expect(events.cursor).toBe('2');
    const rest = await server.inject({
      url: `/api/v1/runs/${runId}/events?after=${events.cursor}&limit=500`
    });
    const restEvents = (rest.json() as { events: { type: string }[] }).events.map((e) => e.type);
    expect(restEvents).toContain('call.settled');
    expect(restEvents).toContain('run.succeeded');
    const overrun = await server.inject({
      url: `/api/v1/runs/${runId}/events?after=9999`
    });
    expect((overrun.json() as { snapshotRequired: boolean }).snapshotRequired).toBe(true);
    const unknown = await server.inject({ url: '/api/v1/runs/run_missing0000/events' });
    expect(unknown.statusCode).toBe(404);
    expect(unknown.json().error.code).toBe('RUN_NOT_FOUND');
  });

  it('lists checkpoints and maps rejection codes for cancel and rewind', async () => {
    const server = await app();
    const submitted = await server.inject({
      method: 'POST',
      url: '/api/v1/runs',
      payload: { idempotencyKey: 'api-ctrl-0001', prompt: 'control test' }
    });
    const runId = (submitted.json() as SubmitResponse).run.runId;
    // The echo run settles on the background pump: control operations then
    // report terminal state.
    await waitForRun(server, runId);
    const checkpoints = await server.inject({ url: `/api/v1/runs/${runId}/checkpoints` });
    expect(checkpoints.statusCode).toBe(200);
    const { checkpoints: rows } = checkpoints.json() as {
      checkpoints: { checkpointId: string; reason: string; restorable: boolean }[];
    };
    expect(rows[0]?.reason).toBe('initial');
    expect(rows[0]?.restorable).toBe(true);
    // The echo run already succeeded: control operations report terminal state.
    const cancel = await server.inject({ method: 'POST', url: `/api/v1/runs/${runId}/cancel` });
    expect(cancel.statusCode).toBe(409);
    expect(cancel.json().error.code).toBe('RUN_TERMINAL');
    const rewind = await server.inject({
      method: 'POST',
      url: `/api/v1/runs/${runId}/rewind`,
      payload: { checkpointId: rows[0]!.checkpointId }
    });
    expect(rewind.statusCode).toBe(409);
    expect(rewind.json().error.code).toBe('REWIND_REJECTED');
    const rewindMissing = await server.inject({
      method: 'POST',
      url: `/api/v1/runs/${runId}/rewind`,
      payload: { checkpointId: 'cp_missing0000000000000000' }
    });
    // Terminal runs reject before checkpoint lookup; the echo model completes
    // every run immediately, so the 404 path stays covered by store contracts.
    expect(rewindMissing.statusCode).toBe(409);
    const cancelUnknown = await server.inject({
      method: 'POST',
      url: '/api/v1/runs/run_missing0000/cancel'
    });
    expect(cancelUnknown.statusCode).toBe(404);
    const rewindInvalid = await server.inject({
      method: 'POST',
      url: `/api/v1/runs/${runId}/rewind`,
      payload: {}
    });
    expect(rewindInvalid.statusCode).toBe(400);
  });

  it('returns the submission response while the model call is still hanging (R09)', async () => {
    let release: () => void = () => undefined;
    let hanging = true;
    const hangingModel: ModelClient = {
      id: 'hanging',
      generate() {
        if (!hanging) return Promise.resolve({ content: 'fast answer', toolCalls: [] });
        return new Promise((resolve) => {
          release = () => resolve({ content: 'late answer', toolCalls: [] });
        });
      }
    };
    const built = await buildApp(config(), { modelClient: hangingModel });
    cleanup.push(async () => {
      // Release before close: shutdown waits out the in-flight dispatch pass.
      hanging = false;
      release();
      await built.app.close();
    });
    const submitted = await built.app.inject({
      method: 'POST',
      url: '/api/v1/runs',
      payload: { idempotencyKey: 'api-r09-0001', prompt: 'slow run', tools: [] }
    });
    // The response arrived although the model call is still in flight: the
    // handler only performed the durable accept and kicked the pump.
    expect(submitted.statusCode).toBe(202);
    const body = submitted.json() as SubmitResponse;
    expect(body.outcome).toBe('created');
    expect(['pending', 'running']).toContain(body.run.status);
    hanging = false;
    release();
    const settled = await waitForRun(built.app, body.run.runId);
    expect(settled.status).toBe('succeeded');
    // The hung call resolves with its own late answer once released.
    expect(settled.output).toBe('late answer');
  });

  it('aborts an owned model attempt so application shutdown is bounded', async () => {
    let markStarted: () => void = () => undefined;
    const started = new Promise<void>((resolve) => {
      markStarted = resolve;
    });
    let aborted = false;
    const blockingModel: ModelClient = {
      id: 'shutdown-aware',
      generate(request) {
        markStarted();
        return new Promise((_, reject) => {
          const stop = () => {
            aborted = true;
            reject(new Error('shutdown'));
          };
          if (request.signal?.aborted) stop();
          else request.signal?.addEventListener('abort', stop, { once: true });
        });
      }
    };
    const built = await buildApp(config(), { modelClient: blockingModel });
    cleanup.push(() => built.app.close());
    const submitted = await built.app.inject({
      method: 'POST',
      url: '/api/v1/runs',
      payload: { idempotencyKey: 'api-shutdown-0001', prompt: 'slow run', tools: [] }
    });
    expect(submitted.statusCode).toBe(202);
    await started;

    await expect(
      Promise.race([
        built.app.close(),
        new Promise<never>((_, reject) =>
          setTimeout(() => reject(new Error('application close timed out')), 2_000)
        )
      ])
    ).resolves.toBeUndefined();
    expect(aborted).toBe(true);
  });

  it('bridges run observations into the monitor diagnostics ring', async () => {
    const { app: server, monitor } = await buildApp(config(), {
      modelClient: new EchoModelAdapter()
    });
    cleanup.push(() => server.close());
    const submitted = await server.inject({
      method: 'POST',
      url: '/api/v1/runs',
      payload: { idempotencyKey: 'api-monitor-0001', prompt: 'watch me' }
    });
    const { run: accepted } = submitted.json() as SubmitResponse;
    await waitForRun(server, accepted.runId);
    const names = monitor.snapshot().events.map((event) => event.name);
    expect(names).toContain('run.submitted');
    expect(names).toContain('call.created');
    expect(names).toContain('run.succeeded');
  });
});
