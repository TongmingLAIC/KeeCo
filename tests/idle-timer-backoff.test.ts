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
import { SqliteAutomationStore } from '@keeco/automation';
import {
  SqliteVideoJobStore,
  VideoGateway,
  startVideoGatewayPump,
  type VideoJob,
  type VideoJobStore
} from '@keeco/model-gateway';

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
      try {
        service.start();
        for (const [index, delay] of [1000, 2000, 4000, 8000, 16000].entries()) {
          expect(runSpy).toHaveBeenCalledTimes(index + 1);
          // The next timer is armed after the real SQLite worker finishes this pass.
          await runSpy.mock.results[index]!.value;
          await vi.advanceTimersByTimeAsync(delay - 1);
          expect(runSpy).toHaveBeenCalledTimes(index + 1);
          await vi.advanceTimersByTimeAsync(1);
        }
        expect(runSpy).toHaveBeenCalledTimes(6);
      } finally {
        await service.dispose();
        vi.useRealTimers();
      }
    } finally {
      await db.close();
      await rm(root, { recursive: true, force: true });
    }
  });

  it('registerHumanDecisionRoutes backs off idle sweeps, wakes on unrouted/failed wake, and honors pending expiry', async () => {
    const readyRunIds = vi.fn(async () => [] as string[]);
    let nextExpiry: number | null = Date.now() + 90;
    const nextExpiryAt = vi.fn(async () => nextExpiry);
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
    await vi.waitFor(() => expect(readyRunIds.mock.calls.length).toBeGreaterThanOrEqual(2));
    nextExpiry = null;

    // Over 250ms (30 + 60 + 120 + 240ms) idle sweeps back off > 200ms.
    await new Promise((resolve) => setTimeout(resolve, 420));
    const countAfterIdle = readyRunIds.mock.calls.length;
    expect(countAfterIdle).toBeLessThanOrEqual(7);

    wake.mockRejectedValueOnce(new Error('temporary'));
    await app.inject({
      method: 'POST',
      url: '/api/v1/sessions/s1/human-decisions/d1/answer',
      payload: { digest: 'a'.repeat(64), choice: 'ok' }
    });
    await vi.waitFor(() => expect(readyRunIds.mock.calls.length).toBeGreaterThan(countAfterIdle), {
      timeout: 150
    });

    // Wait out backoff before testing 'unrouted' wake so only requestFastRetry can wake inside 100ms.
    await new Promise((resolve) => setTimeout(resolve, 260));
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
        timeout: 100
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

    // Cap backoff at nextWorkAt deadline instead of sleeping full idleMaxTickMs, and check strictly before uncapped (+300ms) tick.
    nextWorkAtValue = Date.now() + 250;
    await vi.advanceTimersByTimeAsync(260);
    expect(materializeDue.mock.calls.length).toBe(countAfterIdle + 3);
    nextWorkAtValue = null;
    await fork.dispose();
  });

  it('checks the next automation deadline on the store clock when an overdue run cannot be claimed', async () => {
    vi.useFakeTimers();
    const now = () => new Date(Date.now() - 60_000);
    const overdue = now().getTime() - 1;
    const due = now().getTime() + 5000;
    const attempts: number[] = [];
    const store = {
      watched: async () => [],
      materializeDue: async () => 0,
      claim: async () => {
        attempts.push(now().getTime());
        return null;
      },
      nextWorkAt: async (after?: number) =>
        [overdue, due].find((deadline) => after === undefined || deadline > after) ?? null
    };
    const ctx = new Context();
    const fork = ctx.plugin(
      createAutomationPlugin({
        now,
        store: store as never,
        execution: {} as AutomationExecutionPort,
        tickMs: 1000,
        idleMaxTickMs: 30_000
      })
    );
    try {
      await fork;
      await vi.advanceTimersByTimeAsync(5000);
      expect(attempts).toContain(due);
    } finally {
      await fork.dispose();
    }
  });

  it('retains backoff after repeated overdue no-progress passes, honors future deadlines, and retries once promptly', async () => {
    vi.useFakeTimers();
    const now = () => Date.now() - 60_000;
    let dueAt: number | null = null;
    let futureDueAt: number | null = null;
    const claim = vi.fn(async () => null);
    const nextPollAt = vi.fn(async (_now: number, after?: number) =>
      after !== undefined
        ? futureDueAt !== null && futureDueAt > after
          ? futureDueAt
          : null
        : dueAt
    );
    const jobs = {
      claim,
      nextPollAt
    } as unknown as VideoJobStore;
    const gateway = new VideoGateway({
      jobs,
      now,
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
      maxIntervalMs: 1600
    });
    await vi.advanceTimersByTimeAsync(0);
    // Advance into 400ms backoff window.
    await vi.advanceTimersByTimeAsync(310);
    const claimsBeforeOverdue = claim.mock.calls.length;
    // Deadline already overdue: first no-progress overdue check schedules prompt capped retry (<=100ms), subsequent overdue checks back off.
    dueAt = now() - 5;
    await vi.advanceTimersByTimeAsync(410);
    const afterPromptRetry = claim.mock.calls.length;
    expect(afterPromptRetry).toBeGreaterThan(claimsBeforeOverdue);
    // Set an unrelated future deadline before the prompt retry runs at +100ms and switches to future-deadline lookup.
    futureDueAt = now() + 330;
    await vi.advanceTimersByTimeAsync(110);
    expect(claim.mock.calls.length).toBeGreaterThan(afterPromptRetry);
    const countAfterFirstOverdue = claim.mock.calls.length;
    // Persistent overdue no-progress backs off (>100ms), while still waking on the 330ms future deadline instead of sleeping 800ms.
    await vi.advanceTimersByTimeAsync(180);
    expect(claim.mock.calls.length).toBe(countAfterFirstOverdue);
    await vi.advanceTimersByTimeAsync(60);
    expect(claim.mock.calls.length).toBe(countAfterFirstOverdue + 1);
    await stop();
  });

  it('does not lose wakes arriving while deadline lookup is in flight (human-decisions)', async () => {
    let releaseExpiry!: (val: number | null) => void;
    let expiryCalls = 0;
    const readyRunIds = vi.fn(async () => [] as string[]);
    const nextExpiryAt = vi.fn(async () => {
      expiryCalls += 1;
      if (expiryCalls === 2) {
        return new Promise<number | null>((resolve) => {
          releaseExpiry = resolve;
        });
      }
      return Date.now() + 60;
    });
    const decisions = {
      readyRunIds,
      nextExpiryAt,
      answer: vi.fn(async () => ({ runId: 'run-wake', duplicate: false }))
    } as unknown as SqliteHumanDecisions;
    const wake = vi.fn(async () => 'unrouted' as unknown);
    const app = Fastify();
    registerHumanDecisionRoutes(app, {
      decisions,
      actorOf: () => ({ tenantId: 't1', userId: 'u1', ownerId: 'o1' }),
      wake,
      sweepBaseMs: 40,
      sweepMaxMs: 5000
    });
    await app.ready();
    await vi.waitFor(() => expect(expiryCalls).toBe(2));
    const countBeforeAnswer = readyRunIds.mock.calls.length;
    await app.inject({
      method: 'POST',
      url: '/api/v1/sessions/s1/human-decisions/d-race/answer',
      payload: { digest: 'c'.repeat(64), choice: 'ok' }
    });
    releaseExpiry(null);
    await vi.waitFor(
      () => expect(readyRunIds.mock.calls.length).toBeGreaterThan(countBeforeAnswer),
      {
        timeout: 200
      }
    );
    await app.close();
  });

  it('SQLite nextPollAt and nextWorkAt include live leases and ignore missing/corrupt deadlines', async () => {
    const root = await mkdtemp(join(tmpdir(), 'keeco-sqlite-nextwork-'));
    const db = await SqliteDatabase.open(join(root, 'store.sqlite'));
    try {
      const now = 10_000;
      const videoStore = await SqliteVideoJobStore.open(db);
      const job: VideoJob = {
        id: '01900000-0000-7000-8000-000000000099',
        principal: { tenantId: 't1', userId: 'u1' },
        binding: {
          model: { tenantId: 't1', id: '' },
          provider: { tenantId: 't1', id: 'p1' },
          route: { protocol: 'sora.video' }
        } as unknown as VideoJob['binding'],
        state: 'running',
        delivery: 'pending',
        billing: 'pending',
        cancelRequested: false,
        errorCode: null,
        pollFailures: 0,
        version: 0,
        createdAt: new Date(now).toISOString(),
        updatedAt: new Date(now).toISOString(),
        nextPollAt: now - 500,
        leaseToken: 'tok-1',
        leaseUntil: now + 8_000,
        inputDigest: 'd',
        input: { model: 'm', prompt: 'p', seconds: 4, size: '1280x720' },
        graphSnapshot: '{}',
        eventId: 'e1',
        reservationId: 'r1',
        idempotencyKey: 'k-lease'
      };
      await db.query(
        'INSERT INTO model_video_jobs(id, tenant_id, user_id, model_identifier, idempotency_key, record, version, next_poll_at, lease_token, lease_until, cancel_requested) VALUES(?,?,?,?,?,?,?,?,?,?,?)',
        [
          job.id,
          job.principal.tenantId,
          job.principal.userId,
          'm',
          job.idempotencyKey,
          JSON.stringify(job),
          job.version,
          job.nextPollAt,
          job.leaseToken,
          now + 8_000,
          0
        ]
      );
      expect(await videoStore.nextPollAt(now)).toBe(now + 8_000);

      const autoStore = await SqliteAutomationStore.open(db, { now: () => new Date(now) });
      // Corrupt legacy nextDueAt must be ignored (not coerced to now); run without availableAt ignored; leased run uses max(availableAt, leaseUntil).
      await db.query(
        'INSERT INTO automation_tasks(id, tenant_id, owner_user_id, facts) VALUES(?,?,?,?)',
        [
          'task-bad-due',
          't1',
          'u1',
          JSON.stringify({
            id: 'task-bad-due',
            enabled: true,
            deleted: false,
            nextDueAt: 'not-a-date'
          })
        ]
      );
      await db.query(
        'INSERT INTO automation_runs(id, task_id, tenant_id, owner_user_id, scheduled_at, facts) VALUES(?,?,?,?,?,?)',
        [
          'run-null-avail',
          'task-bad-due',
          't1',
          'u1',
          new Date(now).toISOString(),
          JSON.stringify({ run: { id: 'run-null-avail', status: 'pending' }, leaseUntil: null })
        ]
      );
      await db.query(
        'INSERT INTO automation_runs(id, task_id, tenant_id, owner_user_id, scheduled_at, facts) VALUES(?,?,?,?,?,?)',
        [
          'run-missing-lease',
          'task-bad-due',
          't1',
          'u1',
          new Date(now + 1).toISOString(),
          JSON.stringify({
            run: { id: 'run-missing-lease', status: 'pending' },
            availableAt: now - 10
          })
        ]
      );
      await db.query(
        'INSERT INTO automation_runs(id, task_id, tenant_id, owner_user_id, scheduled_at, facts) VALUES(?,?,?,?,?,?)',
        [
          'run-leased',
          'task-bad-due',
          't1',
          'u1',
          new Date(now + 2).toISOString(),
          JSON.stringify({
            run: { id: 'run-leased', status: 'running' },
            availableAt: now + 1000,
            leaseUntil: now + 6000
          })
        ]
      );
      expect(await autoStore.claim()).toBeNull();
      expect(await autoStore.nextWorkAt()).toBe(now + 6000);
    } finally {
      await db.close();
      await rm(root, { recursive: true, force: true });
    }
  });

  it('human-decisions backs off when ready rows return unrouted', async () => {
    vi.useFakeTimers();
    const readyRunIds = vi.fn(async () => ['run-unrouted']);
    const wake = vi.fn(async () => 'unrouted');
    const decisions = {
      readyRunIds,
      nextExpiryAt: vi.fn(async () => null)
    } as unknown as SqliteHumanDecisions;
    const app = Fastify();
    registerHumanDecisionRoutes(app, {
      decisions,
      actorOf: () => ({ tenantId: 't1', userId: 'u1', ownerId: 'o1' }),
      wake,
      sweepBaseMs: 50,
      sweepMaxMs: 400
    });
    await app.ready();
    await vi.advanceTimersByTimeAsync(160);
    const afterInitial = readyRunIds.mock.calls.length;
    await vi.advanceTimersByTimeAsync(120);
    // Exponential backoff (50 -> 100 -> 200 -> 400ms) avoids hammering at 50ms.
    expect(readyRunIds.mock.calls.length - afterInitial).toBeLessThanOrEqual(1);
    await app.close();
  });
});
