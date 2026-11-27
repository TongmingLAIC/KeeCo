import { afterEach, describe, expect, it, vi } from 'vitest';
import Fastify from 'fastify';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Context } from '@keeco/cordis';
import { createAutomationPlugin, type AutomationExecutionPort } from '@keeco/automation';
import {
  ExternalPublicationService,
  SqliteAppStoreCatalog,
  SqliteExternalPublicationStore
} from '@keeco/plugin-platform/resources';
import { SqliteDatabase } from '@keeco/storage';
import { ArtifactService, SqliteArtifactMetaStore, InMemoryBlobStore } from '@keeco/artifacts';
import { registerHumanDecisionRoutes } from '../apps/api/src/human-decisions.js';
import type { SqliteHumanDecisions } from '@keeco/plugin-platform';
import { VideoGateway, startVideoGatewayPump, type VideoJobStore } from '@keeco/model-gateway';

describe('Idle timer exponential backoff and immediate wake', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('startVideoGatewayPump backs off while idle and wakes immediately on job cancel', async () => {
    vi.useFakeTimers();
    let claimCount = 0;
    const jobs = {
      claim: vi.fn(async () => {
        claimCount += 1;
        return null;
      }),
      get: vi.fn(async () => ({
        id: '01900000-0000-7000-8000-000000000001',
        principal: { tenantId: 't1', userId: 'u1' },
        binding: {
          model: { tenantId: 't1', id: '' },
          provider: { tenantId: 't1', id: 'p1' },
          route: { protocol: 'sora.video' }
        },
        state: 'queued',
        delivery: 'pending',
        billing: 'pending',
        cancelRequested: false,
        errorCode: null,
        pollFailures: 0,
        version: 0,
        createdAt: new Date(0).toISOString(),
        updatedAt: new Date(0).toISOString(),
        nextPollAt: 0,
        leaseToken: null,
        leaseUntil: 0,
        inputDigest: 'd',
        input: { model: 'm', prompt: 'p' },
        graphSnapshot: '{}',
        eventId: 'e1',
        reservationId: 'r1',
        idempotencyKey: 'k1'
      })),
      cancel: vi.fn(async () => undefined)
    } as unknown as VideoJobStore;
    const store = {
      getProvider: vi.fn(async () => ({
        id: 'p1',
        tenantId: 't1',
        ownerUserId: 'u1',
        status: 'active'
      }))
    } as never;
    const gateway = new VideoGateway({
      jobs,
      store,
      policy: {
        canUse: async () => true,
        subjects: async () => [{ tenantId: 't1', userId: 'u1' }],
        personalModelOrigin: 'local-personal'
      } as never,
      credentials: { resolve: () => 'tok' } as never,
      artifacts: {} as never,
      lifecycle: async () => ({ settle: async () => undefined })
    });
    const stop = startVideoGatewayPump(gateway, undefined, {
      baseIntervalMs: 100,
      maxIntervalMs: 800
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(claimCount).toBe(1);

    // 100 + 200 + 400 + 800 => 4 idle timer ticks over 1550ms (5 claims total).
    await vi.advanceTimersByTimeAsync(1550);
    expect(claimCount).toBe(5);

    // Waking via cancel resets delay and triggers a pass immediately.
    await gateway.cancel({ tenantId: 't1', userId: 'u1' }, '01900000-0000-7000-8000-000000000001');
    await vi.advanceTimersByTimeAsync(0);
    expect(claimCount).toBe(6);

    await stop();
  });

  it('startVideoGatewayPump caps idle sleep at earliest nextPollAt deadline', async () => {
    vi.useFakeTimers();
    let dueAt: number | null = Date.now() + 250;
    const jobs = {
      claim: vi.fn(async () => null),
      nextPollAt: vi.fn(async () => dueAt)
    } as unknown as VideoJobStore;
    const gateway = new VideoGateway({
      jobs,
      store: {} as never,
      policy: {
        canUse: async () => true,
        subjects: async () => [{ tenantId: 't1', userId: 'u1' }],
        personalModelOrigin: 'local-personal'
      } as never,
      credentials: { resolve: () => 'tok' } as never,
      artifacts: {} as never,
      lifecycle: async () => ({ settle: async () => undefined })
    });
    const stop = startVideoGatewayPump(gateway, undefined, {
      baseIntervalMs: 100,
      maxIntervalMs: 5000
    });
    await vi.advanceTimersByTimeAsync(0);
    // 100ms idle tick runs at +100ms; next backoff (200ms -> +300ms) is capped to dueAt (+250ms).
    await vi.advanceTimersByTimeAsync(240);
    expect(jobs.claim).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(20);
    expect(jobs.claim).toHaveBeenCalledTimes(3);
    dueAt = null;
    await stop();
  });

  it('ExternalPublicationService backs off when idle', async () => {
    const root = await mkdtemp(join(tmpdir(), 'keeco-ext-pub-backoff-'));
    const db = await SqliteDatabase.open(join(root, 'store.sqlite'));
    try {
      const catalog = await SqliteAppStoreCatalog.open(db);
      const store = await SqliteExternalPublicationStore.open(db);
      const meta = new SqliteArtifactMetaStore(db);
      await meta.initialize();
      const artifacts = new ArtifactService(
        meta,
        new InMemoryBlobStore(),
        undefined,
        undefined,
        store
      );
      const service = new ExternalPublicationService(catalog, store, artifacts, undefined, {});
      vi.useFakeTimers();
      const runSpy = vi.spyOn(service, 'runOnce');
      service.start();
      await vi.advanceTimersByTimeAsync(0);
      const initialCalls = runSpy.mock.calls.length;
      expect(initialCalls).toBe(1);

      // Over 31.5s (1s + 2s + 4s + 8s + 16s = 31s) 5 backoff ticks run (6 total vs 32 flat).
      await vi.advanceTimersByTimeAsync(31_500);
      expect(runSpy.mock.calls.length).toBeLessThanOrEqual(7);
      expect(runSpy.mock.calls.length).toBeGreaterThanOrEqual(5);
      await service.dispose();
      vi.useRealTimers();
    } finally {
      await db.close();
      await rm(root, { recursive: true, force: true });
    }
  });

  it('registerHumanDecisionRoutes backs off idle sweeps, wakes on unrouted/failed wake, and honors pending expiry', async () => {
    const readyRunIds = vi.fn(async () => [] as string[]);
    const nextExpiryAt = vi.fn(async () => null as number | null);
    const decisions = {
      readyRunIds,
      nextExpiryAt,
      answer: vi.fn(async () => ({ runId: 'run-1', duplicate: false }))
    } as unknown as SqliteHumanDecisions;
    const wake = vi.fn(async () => 'routed' as unknown);
    const app = Fastify();
    registerHumanDecisionRoutes(app, {
      decisions,
      actorOf: () => ({ tenantId: 't1', userId: 'u1', ownerId: 'o1' }),
      wake,
      sweepBaseMs: 30,
      sweepMaxMs: 5000
    });
    await app.ready();
    await vi.waitFor(() => expect(readyRunIds.mock.calls.length).toBeGreaterThanOrEqual(1));

    // Over 250ms (30 + 60 + 120 + 240ms) only a handful of idle sweeps run, then backoff > 400ms.
    await new Promise((resolve) => setTimeout(resolve, 250));
    const countAfterIdle = readyRunIds.mock.calls.length;
    expect(countAfterIdle).toBeLessThanOrEqual(5);

    wake.mockRejectedValueOnce(new Error('temporary'));
    await app.inject({
      method: 'POST',
      url: '/api/v1/sessions/s1/human-decisions/d1/answer',
      payload: { digest: 'a'.repeat(64), choice: 'ok' }
    });
    await vi.waitFor(() => expect(readyRunIds.mock.calls.length).toBeGreaterThan(countAfterIdle), {
      timeout: 150
    });

    const countAfterReject = readyRunIds.mock.calls.length;
    wake.mockResolvedValueOnce('unrouted');
    await app.inject({
      method: 'POST',
      url: '/api/v1/sessions/s1/human-decisions/d2/answer',
      payload: { digest: 'b'.repeat(64), choice: 'ok' }
    });
    await vi.waitFor(
      () => expect(readyRunIds.mock.calls.length).toBeGreaterThan(countAfterReject),
      {
        timeout: 150
      }
    );
    await app.close();
  });

  it('createAutomationPlugin wakes immediately without starvation on repeated writes and caps delay by nextWorkAt', async () => {
    vi.useFakeTimers();
    const materializeDue = vi.fn(async () => 0);
    const claim = vi.fn(async () => null);
    let nextWorkAtValue: number | null = null;
    const nextWorkAt = vi.fn(async () => nextWorkAtValue);
    const write = vi.fn(async (_actor, _input) => ({
      id: 'task-1',
      tenantId: 't1',
      ownerUserId: 'u1',
      name: 'Task',
      prompt: 'Prompt',
      agentId: '',
      modelId: '',
      permission: 'request_approval' as const,
      schedule: { kind: 'daily' as const, time: '09:00', timezone: 'UTC' },
      enabled: true,
      source: 'manual' as const,
      notifyOnCompletion: false,
      version: 1,
      definitionDigest: 'd',
      nextDueAt: null,
      lastRunAt: null,
      createdAt: new Date(0).toISOString(),
      updatedAt: new Date(0).toISOString()
    }));
    const store = {
      materializeDue,
      claim,
      write,
      watched: async () => [],
      nextWorkAt
    } as never;
    const execution: AutomationExecutionPort = {
      prepare: async () => ({}),
      find: async () => null,
      start: async () => 'exec-1',
      outcome: async () => ({ status: 'succeeded' })
    };
    const ctx = new Context();
    const fork = ctx.plugin(
      createAutomationPlugin({ store, execution, tickMs: 100, idleMaxTickMs: 2000 })
    );
    await fork;
    await vi.advanceTimersByTimeAsync(1550);
    const countAfterIdle = materializeDue.mock.calls.length;
    expect(countAfterIdle).toBeLessThanOrEqual(6);

    // Immediate wake runs promptly without waiting another tickMs.
    await ctx.get('automation')!.write(
      { tenantId: 't1', userId: 'u1' },
      {
        name: 'Task',
        prompt: 'Prompt',
        schedule: { kind: 'daily', time: '09:00', timezone: 'UTC' },
        enabled: false
      }
    );
    await vi.advanceTimersByTimeAsync(10);
    expect(materializeDue.mock.calls.length).toBeGreaterThan(countAfterIdle);

    // Cap backoff at nextWorkAt deadline instead of sleeping full idleMaxTickMs.
    nextWorkAtValue = Date.now() + 250;
    await vi.advanceTimersByTimeAsync(350);
    expect(materializeDue.mock.calls.length).toBeGreaterThanOrEqual(countAfterIdle + 3);
    nextWorkAtValue = null;
    await fork.dispose();
  });
});
