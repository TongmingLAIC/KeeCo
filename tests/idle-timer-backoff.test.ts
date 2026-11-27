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
import {
  VideoGateway,
  startVideoGatewayPump
} from '../packages/model-gateway/src/video/service.js';
import type { VideoJobStore } from '../packages/model-gateway/src/video/types.js';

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

    // 100 + 200 + 400 + 800 => 4 idle timer ticks over 1500ms instead of 15 fixed ticks.
    await vi.advanceTimersByTimeAsync(1550);
    expect(claimCount).toBe(5);

    // Waking via cancel resets delay and triggers a pass immediately.
    await gateway.cancel({ tenantId: 't1', userId: 'u1' }, '01900000-0000-7000-8000-000000000001');
    await vi.advanceTimersByTimeAsync(0);
    expect(claimCount).toBe(6);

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

      // Over 31s (1s + 2s + 4s + 8s + 16s) only 5 additional ticks occur instead of 31.
      await vi.advanceTimersByTimeAsync(31_500);
      expect(runSpy.mock.calls.length).toBeLessThanOrEqual(7);
      await service.dispose();
    } finally {
      await db.close();
      await rm(root, { recursive: true, force: true });
    }
  });

  it('registerHumanDecisionRoutes backs off idle sweeps and retries promptly after failed wake', async () => {
    const readyRunIds = vi.fn(async () => [] as string[]);
    const decisions = {
      readyRunIds,
      answer: vi.fn(async () => ({ runId: 'run-1', duplicate: false }))
    } as unknown as SqliteHumanDecisions;
    const wake = vi.fn(async () => undefined);
    const app = Fastify();
    registerHumanDecisionRoutes(app, {
      decisions,
      actorOf: () => ({ tenantId: 't1', userId: 'u1', ownerId: 'o1' }),
      wake,
      sweepBaseMs: 30,
      sweepMaxMs: 400
    });
    await app.ready();
    await vi.waitFor(() => expect(readyRunIds.mock.calls.length).toBeGreaterThanOrEqual(1));

    // Over 350ms (30 + 60 + 120 + 240ms) only a handful of idle sweeps run vs ~12 at a flat 30ms.
    await new Promise((resolve) => setTimeout(resolve, 350));
    const countAfterIdle = readyRunIds.mock.calls.length;
    expect(countAfterIdle).toBeLessThanOrEqual(6);

    wake.mockRejectedValueOnce(new Error('temporary'));
    await app.inject({
      method: 'POST',
      url: '/api/v1/sessions/s1/human-decisions/d1/answer',
      payload: { digest: 'a'.repeat(64), choice: 'ok' }
    });
    await vi.waitFor(() => expect(readyRunIds.mock.calls.length).toBeGreaterThan(countAfterIdle));
    await app.close();
  });

  it('createAutomationPlugin backs off idle dispatcher polls when idleMaxTickMs is set and wakes on write', async () => {
    vi.useFakeTimers();
    const materializeDue = vi.fn(async () => 0);
    const claim = vi.fn(async () => null);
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
      watched: async () => []
    } as never;
    const execution: AutomationExecutionPort = {
      prepare: async () => ({}),
      find: async () => null,
      start: async () => 'exec-1',
      outcome: async () => ({ status: 'succeeded' })
    };
    const ctx = new Context();
    const fork = ctx.plugin(
      createAutomationPlugin({ store, execution, tickMs: 100, idleMaxTickMs: 800 })
    );
    await fork;
    await vi.advanceTimersByTimeAsync(1550);
    const countAfterIdle = materializeDue.mock.calls.length;
    expect(countAfterIdle).toBeLessThanOrEqual(6);

    await ctx.get('automation')!.write(
      { tenantId: 't1', userId: 'u1' },
      {
        name: 'Task',
        prompt: 'Prompt',
        schedule: { kind: 'daily', time: '09:00', timezone: 'UTC' },
        enabled: false
      }
    );
    await vi.advanceTimersByTimeAsync(120);
    expect(materializeDue.mock.calls.length).toBeGreaterThan(countAfterIdle);
    await fork.dispose();
  });
});
