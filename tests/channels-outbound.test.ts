import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { loadConfig } from '@keeco/config';
import { SqliteDatabase, createPool, postgresEngine } from '@keeco/storage';
import { sqliteEngine, type StorageEngine } from '@keeco/storage/driver';
import {
  ChannelError,
  ConfirmedDeliveryRejection,
  ChannelHostTokenSigner,
  InMemoryOutboundStore,
  InMemoryRunCompletionRouteStore,
  OutboundDispatcher,
  OutboundRunCompletion,
  OutboundService,
  SqlOutboundStore,
  SqlRunCompletionRouteStore,
  RunCompletionReconciler,
  outboundFailureCode,
  type OutboundCipher,
  type OutboundDelivery,
  type OutboundEnqueueRequest,
  type OutboundSender,
  type OutboundStore,
  type RunCompletionRouteStore,
  type RunLaunchRequest,
  type RunOutcome
} from '@keeco/channels';
import { migrateTestSchema, testDatabaseConfigPath } from './helpers/bounded-test-database.js';

/**
 * P15 batch 2 contract: channel outbound outbox + fenced run-completion
 * routes (legacy messaging/service/outbound.go + execution.go +
 * run_completion_reconciler.go over repository/postgres). Runs identically
 * against the in-memory and PostgreSQL adapters with a deterministic stub
 * cipher and controllable clocks. The PostgreSQL suite shares one database
 * with earlier runs, so every case isolates itself with a per-process and
 * per-test identity and asserts only on its own rows.
 */

const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});

/** Per-process suffix so repeated PG runs never collide on delivery keys. */
const RUN = randomBytes(3).toString('hex');

/** Per-test sequence so cases sharing one PG database stay isolated. */
let testSeq = 0;
beforeEach(() => {
  testSeq += 1;
});

/** Deterministic AAD-bound stub cipher: open fails on any transplant. */
const stubCipher: OutboundCipher = {
  seal: (plaintext, aad) =>
    Promise.resolve(`${aad.toString('base64url')}!${plaintext.toString('base64url')}`),
  open: (ciphertext, aad) => {
    const [sealedAad, body] = ciphertext.split('!');
    if (sealedAad !== aad.toString('base64url') || body === undefined || body === '')
      return Promise.reject(new Error('aad_mismatch'));
    return Promise.resolve(Buffer.from(body, 'base64url'));
  }
};

class SenderSpy implements OutboundSender {
  readonly deliveries: OutboundDelivery[] = [];
  constructor(private readonly failure?: Error) {}
  send(delivery: OutboundDelivery): Promise<void> {
    if (this.failure) return Promise.reject(this.failure);
    this.deliveries.push(delivery);
    return Promise.resolve();
  }
}

function enqueueRequest(overrides: Partial<OutboundEnqueueRequest> = {}): OutboundEnqueueRequest {
  return {
    actor: { tenantId: 't1', userId: 'user-1' },
    collaborationId: 'collab-1',
    runId: `run-1-${RUN}-${testSeq}`,
    provider: 'feishu',
    accountId: 'acc-1',
    providerConversation: `conv-1-${RUN}-${testSeq}`,
    kind: 'final_reply',
    text: '处理完成',
    ...overrides
  };
}

function launchRequest(overrides: Partial<RunLaunchRequest> = {}): RunLaunchRequest {
  return {
    actor: { tenantId: 't1', userId: 'user-1' },
    collaborationId: 'collab-1',
    runId: `run-1-${RUN}-${testSeq}`,
    provider: 'feishu',
    accountId: 'acc-1',
    providerConversation: `conv-1-${RUN}-${testSeq}`,
    ...overrides
  };
}

/** Silent terminal outcome used to drain routes left over from other cases. */
const SILENT_OUTCOME: RunOutcome = { state: 'cancelled', answer: '', failureCode: '' };

interface Stores {
  outbound: OutboundStore;
  routes: RunCompletionRouteStore;
}

function contractSuite(label: string, make: () => Promise<Stores>): void {
  describe(`channel outbox (${label})`, () => {
    it('enqueue is idempotent by delivery key and validates input', async () => {
      const { outbound } = await make();
      const service = new OutboundService(outbound, stubCipher);
      expect(await service.enqueue(enqueueRequest())).toBe(true);
      // Same run + kind replays to the same delivery key: no duplicate row.
      expect(await service.enqueue(enqueueRequest())).toBe(false);
      // A different kind is a distinct delivery key.
      expect(await service.enqueue(enqueueRequest({ kind: 'status_notice' }))).toBe(true);
      await expect(service.enqueue(enqueueRequest({ text: '' }))).rejects.toMatchObject({
        code: 'channel_outbound_invalid'
      });
      await expect(
        service.enqueue(enqueueRequest({ text: 'x'.repeat(32 * 1024 + 1) }))
      ).rejects.toMatchObject({ code: 'channel_outbound_invalid' });
      await expect(
        service.enqueue(enqueueRequest({ kind: 'nope' as never }))
      ).rejects.toMatchObject({ code: 'channel_outbound_invalid' });
      await expect(
        service.enqueue(enqueueRequest({ actor: { tenantId: '', userId: 'u' } }))
      ).rejects.toMatchObject({ code: 'channel_outbound_invalid' });
    });

    it('delivers due rows exactly once and never redelivers a sent row', async () => {
      const { outbound } = await make();
      const service = new OutboundService(outbound, stubCipher);
      const sender = new SenderSpy();
      const dispatcher = new OutboundDispatcher(
        outbound,
        stubCipher,
        new Map([['feishu', sender]]),
        { batchSize: 50 }
      );
      const request = enqueueRequest();
      await service.enqueue(request);
      await dispatcher.dispatchDue();
      const own = () =>
        sender.deliveries.filter(
          (delivery) => delivery.providerConversation === request.providerConversation
        );
      expect(own()).toHaveLength(1);
      expect(own()[0]).toMatchObject({
        tenantId: 't1',
        provider: 'feishu',
        accountId: 'acc-1',
        providerConversation: request.providerConversation,
        text: '处理完成'
      });
      // Sent rows leave the due set; event redelivery enqueues nothing new.
      await dispatcher.dispatchDue();
      expect(await service.enqueue(request)).toBe(false);
      await dispatcher.dispatchDue();
      expect(own()).toHaveLength(1);
    });

    it('retries with exponential backoff and dead-letters after max attempts', async () => {
      const { outbound } = await make();
      let now = new Date('2026-09-18T10:00:00Z');
      const clock = () => now;
      const service = new OutboundService(outbound, stubCipher, { now: clock, maxAttempts: 3 });
      const sender = new SenderSpy(new ConfirmedDeliveryRejection('provider_500'));
      const dispatcher = new OutboundDispatcher(
        outbound,
        stubCipher,
        new Map([['feishu', sender]]),
        {
          now: clock,
          backoffMs: 60_000,
          maxAttempts: 3,
          batchSize: 50
        }
      );
      const request = enqueueRequest();
      await service.enqueue(request);
      const ownClaims = async (at: Date, staleBefore: Date) =>
        (await outbound.claimDue(at, 50, staleBefore)).filter((row) => row.runId === request.runId);
      // Attempt 1: fails, retry in backoff<<(1-1)=1min.
      await dispatcher.dispatchDue();
      expect(await ownClaims(now, new Date(now.getTime() - 120_000))).toHaveLength(0);
      now = new Date(now.getTime() + 61_000);
      // Attempt 2: fails, retry in 2min.
      await dispatcher.dispatchDue();
      now = new Date(now.getTime() + 121_000);
      // Attempt 3 == maxAttempts: dead, never due again.
      await dispatcher.dispatchDue();
      expect(await ownClaims(new Date(now.getTime() + 3_600_000), now)).toHaveLength(0);
      expect(sender.deliveries).toHaveLength(0);
    });

    it('does not replay a transport error or a timed-out send with an unknown outcome', async () => {
      const { outbound } = await make();
      let calls = 0;
      for (const failure of ['transport', 'timeout']) {
        const request = enqueueRequest({ runId: `unknown-${failure}-${RUN}-${testSeq}` });
        await new OutboundService(outbound, stubCipher).enqueue(request);
        const sender: OutboundSender = {
          send: () => {
            calls++;
            return failure === 'transport'
              ? Promise.reject(new Error('lost_ack'))
              : new Promise(() => {});
          }
        };
        const dispatcher = new OutboundDispatcher(
          outbound,
          stubCipher,
          new Map([['feishu', sender]]),
          { leaseMs: 20 }
        );
        await dispatcher.dispatchDue();
        expect(
          (await outbound.claimDue(new Date(Date.now() + 3600000), 50, new Date())).filter(
            (r) => r.runId === request.runId
          )
        ).toEqual([]);
      }
      expect(calls).toBe(2);
    });

    it('bounds the durable failure taxonomy (no credential-shaped codes)', async () => {
      expect(outboundFailureCode(new Error('Provider_500'))).toBe('provider_500');
      expect(outboundFailureCode(new Error('secret token abc!'))).toBe('delivery_failed');
      expect(outboundFailureCode(new Error('x'.repeat(100)))).toBe('delivery_failed');
      expect(outboundFailureCode(null)).toBe('delivery_failed');
    });

    it('dead-letters an unreadable payload immediately; missing sender retries', async () => {
      const { outbound } = await make();
      const service = new OutboundService(outbound, stubCipher);
      const first = enqueueRequest();
      await service.enqueue(first);
      const ownRows = async (runId: string, at: Date) =>
        (await outbound.claimDue(at, 50, new Date(0))).filter((row) => row.runId === runId);
      // Tamper: transplant fails AAD open → payload_unreadable, dead at once.
      const claimed = await ownRows(first.runId, new Date());
      expect(claimed).toHaveLength(1);
      await outbound.markFailed(claimed[0]!.id, 'payload_unreadable', new Date(), true);
      expect(await ownRows(first.runId, new Date(Date.now() + 3_600_000))).toHaveLength(0);

      // Provider without a registered sender: retry later, not dead.
      const dispatcher = new OutboundDispatcher(outbound, stubCipher, new Map(), {
        backoffMs: 1000,
        batchSize: 50
      });
      const second = enqueueRequest({ runId: `run-2-${RUN}-${testSeq}` });
      await service.enqueue(second);
      await dispatcher.dispatchDue();
      expect(await ownRows(second.runId, new Date(Date.now() - 10_000))).toHaveLength(0);
      const due = await ownRows(second.runId, new Date(Date.now() + 2000));
      expect(due.map((row) => row.lastFailureCode)).toEqual(['sender_unavailable']);
      expect(due[0]!.state).toBe('delivering'); // reclaimed for the next pass
    });

    it('continues delivering remaining claimed messages when persisting one outcome fails', async () => {
      const { outbound } = await make();
      const service = new OutboundService(outbound, stubCipher);
      const first = enqueueRequest({ runId: `batch-1-${RUN}-${testSeq}`, text: 'first' });
      const second = enqueueRequest({ runId: `batch-2-${RUN}-${testSeq}`, text: 'second' });
      await service.enqueue(first);
      await service.enqueue(second);

      let markSentCalls = 0;
      const wrappedStore: OutboundStore = {
        enqueue: (message) => outbound.enqueue(message),
        claimDue: (now, batchSize, staleBefore) => outbound.claimDue(now, batchSize, staleBefore),
        markSent: async (id, sentAt, attemptCount, receipt) => {
          markSentCalls += 1;
          if (markSentCalls === 1) throw new Error('transient_mark_sent_failure');
          return outbound.markSent(id, sentAt, attemptCount, receipt);
        },
        markFailed: (id, code, retryAt, dead, attemptCount) =>
          outbound.markFailed(id, code, retryAt, dead, attemptCount)
      };

      const sender = new SenderSpy();
      const dispatcher = new OutboundDispatcher(
        wrappedStore,
        stubCipher,
        new Map([['feishu', sender]]),
        { batchSize: 50 }
      );

      await expect(dispatcher.dispatchDue()).rejects.toThrow('transient_mark_sent_failure');
      expect(sender.deliveries.map((d) => d.text)).toEqual(['first', 'second']);
    });
  });

  describe(`run completion routes (${label})`, () => {
    it('registers once per run; a conflicting identity fails loudly', async () => {
      const { routes } = await make();
      const reconciler = new RunCompletionReconciler(
        routes,
        { outcome: () => Promise.reject(new Error('unused')) },
        new OutboundRunCompletion(new OutboundService(new InMemoryOutboundStore(), stubCipher))
      );
      await reconciler.register(launchRequest());
      // Same identity: pulls next_check_at earlier, no error.
      await reconciler.register(launchRequest());
      await expect(
        reconciler.register(launchRequest({ providerConversation: 'conv-2' }))
      ).rejects.toMatchObject({ code: 'channel_route_conflict' });
      await expect(
        reconciler.register(launchRequest({ authorizationKey: 'grant:other' }))
      ).rejects.toMatchObject({ code: 'channel_route_conflict' });
      const grantedRunId = `run-auth-${RUN}-${testSeq}`;
      await reconciler.register(
        launchRequest({ runId: grantedRunId, authorizationKey: 'grant:a' })
      );
      await reconciler.register(
        launchRequest({ runId: grantedRunId, authorizationKey: 'grant:a' })
      );
      await expect(
        reconciler.register(launchRequest({ runId: grantedRunId, authorizationKey: 'grant:b' }))
      ).rejects.toMatchObject({ code: 'channel_route_conflict' });
      await expect(reconciler.register(launchRequest({ runId: '' }))).rejects.toMatchObject({
        code: 'channel_route_invalid'
      });
    });

    it('reconciles a terminal outcome into exactly one durable reply', async () => {
      const { outbound, routes } = await make();
      const service = new OutboundService(outbound, stubCipher);
      const completion = new OutboundRunCompletion(service);
      const sender = new SenderSpy();
      const dispatcher = new OutboundDispatcher(
        outbound,
        stubCipher,
        new Map([['feishu', sender]]),
        { batchSize: 50 }
      );
      const outcome: RunOutcome = { state: 'succeeded', answer: '答案正文', failureCode: '' };
      const reconciler = new RunCompletionReconciler(
        routes,
        { outcome: () => Promise.resolve(outcome) },
        completion
      );
      const request = launchRequest();
      await reconciler.register(request);
      // The first pass completes our route (plus any due leftovers); later
      // passes find nothing, proving completed routes leave the due set.
      expect(await reconciler.reconcileOnce()).toBeGreaterThanOrEqual(1);
      let guard = 0;
      while (guard < 8 && (await reconciler.reconcileOnce()) > 0) guard += 1;
      await dispatcher.dispatchDue();
      const replies = sender.deliveries.filter(
        (delivery) => delivery.providerConversation === request.providerConversation
      );
      expect(replies.map((delivery) => delivery.text)).toEqual(['答案正文']);
    });

    it('delivers a single readable excerpt only above the outbound text limit', async () => {
      const { outbound, routes } = await make();
      const sender = new SenderSpy();
      const dispatcher = new OutboundDispatcher(
        outbound,
        stubCipher,
        new Map([['feishu', sender]])
      );
      const answer = '文'.repeat(1023) + '😀' + '字'.repeat(32768 - 1025);
      const request = launchRequest();
      const reconciler = new RunCompletionReconciler(
        routes,
        {
          outcome: async ({ runId }) => ({
            state: 'succeeded',
            answer: runId === request.runId ? answer : answer + '！',
            failureCode: ''
          })
        },
        new OutboundRunCompletion(new OutboundService(outbound, stubCipher))
      );
      await reconciler.register(request);
      await reconciler.register({ ...request, runId: request.runId + '-long' });
      expect(await reconciler.reconcileOnce()).toBe(2);
      expect(await reconciler.reconcileOnce()).toBe(0);
      await dispatcher.dispatchDue();
      const replies = sender.deliveries.map((delivery) => delivery.text);
      expect(replies).toHaveLength(2);
      expect(replies).toContain(answer);
      expect(replies).toContain(
        '文'.repeat(1023) + '…\n\n回复较长，请在 KeeCo 工作台查看完整内容。'
      );
    });

    it('maps outcome states to reply kinds with the legacy文案', async () => {
      const { outbound, routes } = await make();
      const service = new OutboundService(outbound, stubCipher);
      const completion = new OutboundRunCompletion(service);
      const states: Record<string, RunOutcome> = {
        [`run-succeeded-${RUN}-${testSeq}`]: { state: 'succeeded', answer: 'ok', failureCode: '' },
        [`run-empty-${RUN}-${testSeq}`]: { state: 'succeeded', answer: '  ', failureCode: '' },
        [`run-failed-${RUN}-${testSeq}`]: { state: 'failed', answer: '', failureCode: 'boom' },
        [`run-waiting-${RUN}-${testSeq}`]: {
          state: 'waiting_approval',
          answer: '',
          failureCode: ''
        },
        [`run-cancelled-${RUN}-${testSeq}`]: { state: 'cancelled', answer: '', failureCode: '' },
        [`run-active-${RUN}-${testSeq}`]: { state: 'running', answer: '', failureCode: '' }
      };
      const reconciler = new RunCompletionReconciler(
        routes,
        {
          outcome: (outcomeRequest) =>
            Promise.resolve(
              Object.hasOwn(states, outcomeRequest.runId)
                ? states[outcomeRequest.runId]!
                : SILENT_OUTCOME
            )
        },
        completion,
        { batchSize: 50 }
      );
      for (const runId of Object.keys(states)) {
        await reconciler.register(launchRequest({ runId }));
      }
      await reconciler.reconcileOnce();
      const claimed = (await outbound.claimDue(new Date(), 50, new Date(0))).filter(
        (row) => row.runId in states
      );
      const texts = claimed.map((row) => row.runId);
      // cancelled resolves silently (no row); running stays pending.
      expect(texts.sort()).toEqual(
        Object.keys(states)
          .filter((runId) => !runId.startsWith('run-cancelled') && !runId.startsWith('run-active'))
          .sort()
      );
      const byRun = new Map(claimed.map((row) => [row.runId, row]));
      expect(byRun.get(`run-empty-${RUN}-${testSeq}`)!.kind).toBe('final_reply');
      expect(byRun.get(`run-failed-${RUN}-${testSeq}`)!.kind).toBe('failure_notice');
      expect(byRun.get(`run-waiting-${RUN}-${testSeq}`)!.kind).toBe('final_reply');
    });

    it('fences expired checkers: stale fence tokens cannot release or complete', async () => {
      const { routes } = await make();
      const t0 = new Date('2026-09-18T10:00:00Z');
      const request = launchRequest({ runId: `run-fence-${RUN}-${testSeq}` });
      const reconciler = new RunCompletionReconciler(
        routes,
        { outcome: () => Promise.reject(new Error('boom')) },
        new OutboundRunCompletion(new OutboundService(new InMemoryOutboundStore(), stubCipher)),
        { scanIntervalMs: 1000, now: () => t0 }
      );
      await reconciler.register(request);
      const first = (await routes.claimDue(t0, new Date(0), 8)).filter(
        (route) => route.runId === request.runId
      );
      expect(first).toHaveLength(1);
      const fence = first[0]!.fenceToken;
      // The claim stalls past its lease; a newer checker reclaims it.
      const t1 = new Date(t0.getTime() + 10 * 120_000);
      const reclaimed = (await routes.claimDue(t1, new Date(t0.getTime() + 120_000), 8)).filter(
        (route) => route.runId === request.runId
      );
      expect(reclaimed).toHaveLength(1);
      expect(reclaimed[0]!.fenceToken).toBe(fence + 1);
      // The stale checker's release/complete lose the fence race.
      expect(await routes.release(request.runId, fence, t1, t1)).toBe(false);
      expect(await routes.complete(request.runId, fence, t1)).toBe(false);
      expect(await routes.complete(request.runId, fence + 1, t1)).toBe(true);
    });

    it('outcome read failure releases the route for the next pass', async () => {
      const { outbound, routes } = await make();
      const request = launchRequest();
      let calls = 0;
      const reconciler = new RunCompletionReconciler(
        routes,
        {
          outcome: (outcomeRequest) => {
            if (outcomeRequest.runId !== request.runId) return Promise.resolve(SILENT_OUTCOME);
            calls += 1;
            return calls === 1
              ? Promise.reject(new Error('read_failed'))
              : Promise.resolve({ state: 'succeeded', answer: 'done', failureCode: '' });
          }
        },
        new OutboundRunCompletion(new OutboundService(outbound, stubCipher)),
        { scanIntervalMs: 1, batchSize: 50 }
      );
      // Drain routes left pending by earlier contract cases first.
      let guard = 0;
      while (guard < 8 && (await reconciler.reconcileOnce()) > 0) guard += 1;
      await reconciler.register(request);
      expect(await reconciler.reconcileOnce()).toBe(0);
      // Released back to pending; the retry completes it.
      await new Promise((resolvePromise) => setTimeout(resolvePromise, 5));
      expect(await reconciler.reconcileOnce()).toBe(1);
    });
  });
}

contractSuite('memory', () =>
  Promise.resolve({
    outbound: new InMemoryOutboundStore(),
    routes: new InMemoryRunCompletionRouteStore()
  })
);

const describePg = existsSync(testDatabaseConfigPath) ? describe : describe.skip;

describePg('channel stores (PostgreSQL)', () => {
  async function makePg(): Promise<Stores> {
    const fileConfig = await loadConfig(testDatabaseConfigPath);
    if (!fileConfig.database) throw new Error('Integration database is not configured');
    const schema = `channel_${RUN}_${testSeq}`;
    const pool = createPool({ ...fileConfig.database, schema }, () => {});
    cleanup.push(() => pool.end());
    cleanup.push(() => pool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`));
    await migrateTestSchema(pool, schema);
    return {
      outbound: new SqlOutboundStore(postgresEngine(pool, { detached: true })),
      routes: new SqlRunCompletionRouteStore(postgresEngine(pool, { detached: true }))
    };
  }

  contractSuite('pg', makePg);
});

describe('channel host token', () => {
  const key = Buffer.from('channel-test-key-0123456789', 'utf8');
  const claims = {
    installationId: 'ins-1',
    provider: 'feishu' as const,
    accountId: 'acc-1',
    tenantId: 'tenant-1'
  };

  it('issues and resolves within the TTL; wrong keys and tampering fail', () => {
    const signer = new ChannelHostTokenSigner(key, 60_000);
    const { token, expiresAt } = signer.issue(claims);
    expect(expiresAt.getTime()).toBeGreaterThan(Date.now());
    expect(signer.resolveHostToken(token)).toEqual(claims);
    const pinned = { ...claims, authorizationKey: 'installation:3:host' };
    expect(signer.resolveHostToken(signer.issue(pinned).token)).toEqual(pinned);
    const other = new ChannelHostTokenSigner(
      Buffer.from('channel-other-key-0123456', 'utf8'),
      60_000
    );
    expect(() => other.resolveHostToken(token)).toThrowError(ChannelError);
    expect(() => signer.resolveHostToken(`${token}x`)).toThrowError(ChannelError);
    expect(() => signer.resolveHostToken('garbage')).toThrowError(ChannelError);
  });

  it('rejects out-of-window envelopes and invalid claims', () => {
    const signer = new ChannelHostTokenSigner(key, 60_000);
    expect(() => new ChannelHostTokenSigner(Buffer.from('short', 'utf8'), 60_000)).toThrowError(
      ChannelError
    );
    expect(() => new ChannelHostTokenSigner(key, 500)).toThrowError(ChannelError);
    expect(() => new ChannelHostTokenSigner(key, 121_000)).toThrowError(ChannelError);
    expect(() => signer.issue({ ...claims, tenantId: 'bad/tenant' })).toThrowError(ChannelError);
    // Unknown fields in the envelope are rejected (legacy DisallowUnknownFields).
    const forged = `${Buffer.from(
      JSON.stringify({
        claims: { installationId: 'ins-1', provider: 'feishu', accountId: 'acc-1', extra: true },
        iat: Math.floor(Date.now() / 1000),
        exp: Math.floor(Date.now() / 1000) + 60
      }),
      'utf8'
    ).toString('base64url')}.x`;
    expect(() => signer.resolveHostToken(forged)).toThrowError(ChannelError);
  });

  it('expires after the TTL window', async () => {
    const signer = new ChannelHostTokenSigner(key, 1000);
    const { token } = signer.issue(claims);
    expect(signer.resolveHostToken(token)).toEqual(claims);
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 1100));
    expect(() => signer.resolveHostToken(token)).toThrowError(ChannelError);
  });
});

describe('SqlRunCompletionRouteStore execution scope isolation', () => {
  async function openRouteStores() {
    const root = await mkdtemp(join(tmpdir(), 'keeco-channel-routes-'));
    cleanup.push(() => rm(root, { recursive: true, force: true }));
    const db = await SqliteDatabase.open(join(root, 'db.sqlite'));
    cleanup.push(() => db.close());
    await db.query(`
      CREATE TABLE channel_run_completion_routes (
        run_id TEXT PRIMARY KEY,
        tenant_id TEXT NOT NULL,
        user_id TEXT NOT NULL,
        collaboration_id TEXT NOT NULL,
        provider TEXT NOT NULL,
        account_id TEXT NOT NULL,
        provider_conversation TEXT NOT NULL,
        authorization_key TEXT NOT NULL DEFAULT '',
        state TEXT NOT NULL,
        next_check_at TEXT NOT NULL,
        fence_token INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        completed_at TEXT,
        execution_scope TEXT
      )
    `);
    const base = sqliteEngine(db);
    const scoped = (executionScope: string | null): StorageEngine => ({ ...base, executionScope });
    return {
      db,
      scopeA: new SqlRunCompletionRouteStore(scoped('scope-a')),
      scopeB: new SqlRunCompletionRouteStore(scoped('scope-b')),
      unscoped: new SqlRunCompletionRouteStore(scoped(null))
    };
  }

  it('prevents foreign execution scopes from releasing or completing another scope route', async () => {
    const { db, scopeA, scopeB, unscoped } = await openRouteStores();
    const t0 = new Date('2026-09-18T10:00:00.000Z');
    const t1 = new Date('2026-09-18T10:01:00.000Z');
    await scopeA.register({
      runId: 'run-scope-a',
      tenantId: 'tenant-1',
      userId: 'user-1',
      collaborationId: 'collab-1',
      provider: 'feishu',
      accountId: 'acc-1',
      authorizationKey: 'grant:a',
      providerConversation: 'conv-1',
      state: 'pending',
      nextCheckAt: t0,
      fenceToken: 0,
      createdAt: t0,
      updatedAt: t0,
      completedAt: null
    });

    // Foreign scopes cannot claim scope-a's route.
    expect(await scopeB.claimDue(t0, new Date(0), 8)).toEqual([]);
    expect(await unscoped.claimDue(t0, new Date(0), 8)).toEqual([]);

    const [claimed] = await scopeA.claimDue(t0, new Date(0), 8);
    expect(claimed?.runId).toBe('run-scope-a');
    expect(claimed?.fenceToken).toBe(1);

    // Foreign scopes cannot release or complete scope-a's in-flight route even with the current fence token.
    expect(await scopeB.release('run-scope-a', 1, t1, t1)).toBe(false);
    expect(await scopeB.complete('run-scope-a', 1, t1)).toBe(false);
    expect(await unscoped.release('run-scope-a', 1, t1, t1)).toBe(false);
    expect(await unscoped.complete('run-scope-a', 1, t1)).toBe(false);

    const rowAfterForeign = (
      await db.query(
        'SELECT state, fence_token FROM channel_run_completion_routes WHERE run_id=?',
        ['run-scope-a']
      )
    ).rows[0];
    expect(rowAfterForeign).toEqual({ state: 'checking', fence_token: 1 });

    // The owning scope can still release, reclaim, and complete its own route.
    expect(await scopeA.release('run-scope-a', 1, t1, t1)).toBe(true);
    const [reclaimed] = await scopeA.claimDue(t1, new Date(0), 8);
    expect(reclaimed?.fenceToken).toBe(2);
    expect(await scopeA.complete('run-scope-a', 2, t1)).toBe(true);
  });

  it('prevents scoped engines from releasing or completing an unscoped (NULL) route', async () => {
    const { scopeA, unscoped } = await openRouteStores();
    const t0 = new Date('2026-09-18T10:00:00.000Z');
    const t1 = new Date('2026-09-18T10:01:00.000Z');
    await unscoped.register({
      runId: 'run-unscoped',
      tenantId: 'tenant-1',
      userId: 'user-1',
      collaborationId: 'collab-1',
      provider: 'feishu',
      accountId: 'acc-1',
      providerConversation: 'conv-1',
      state: 'pending',
      nextCheckAt: t0,
      fenceToken: 0,
      createdAt: t0,
      updatedAt: t0,
      completedAt: null
    });

    const [claimed] = await unscoped.claimDue(t0, new Date(0), 8);
    expect(claimed?.fenceToken).toBe(1);
    expect(await scopeA.release('run-unscoped', 1, t1, t1)).toBe(false);
    expect(await scopeA.complete('run-unscoped', 1, t1)).toBe(false);
    expect(await unscoped.complete('run-unscoped', 1, t1)).toBe(true);
  });
});
