import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import type { Pool } from 'pg';
import { loadConfig } from '@keeco/config';
import {
  WebUsageLedger,
  UsageMeter,
  UsageOutboxFlusher,
  NonModelUsageMeter,
  NonModelUsageMetering,
  type NonModelUsageEvent,
  type NonModelUsageStore
} from '@keeco/usage';
import {
  createWebSearchUsageAdapter,
  InMemoryProviderStore,
  InMemoryWebSearchAudit,
  SafeWebTransport,
  WebSearchService
} from '@keeco/websearch';
import { fixture, eventually } from '../fixtures/websearch/server.js';
import { openMigratedTestPool } from '../helpers/bounded-test-database.js';
const descriptor = resolve('.local/test-database.yaml');
const describePg = existsSync(descriptor) ? describe : describe.skip;
const cleanup: (() => Promise<unknown>)[] = [];
const at = '2026-09-19T05:00:00.000Z';
let pool: Pool;
let ledger: WebUsageLedger;
function fact(overrides: Partial<NonModelUsageEvent> = {}): NonModelUsageEvent {
  return {
    kind: 'nonmodel',
    id: randomUUID(),
    tenantId: 'preserved-tenant',
    requestId: randomUUID(),
    subject: { kind: 'service', id: 'preserved-service' },
    service: 'websearch',
    action: 'fetch',
    status: 'cancelled',
    errorCode: 'cancelled',
    requestCount: 1,
    receivedBytes: 27,
    sentBytes: null,
    occurredAt: at,
    ...overrides
  };
}
describePg('non-model usage isolated PostgreSQL schema', () => {
  beforeAll(async () => {
    const config = await loadConfig(descriptor);
    if (!config.database) throw new Error('explicit test database required');
    pool = await openMigratedTestPool(config.database, cleanup);
    ledger = new WebUsageLedger(pool);
  });
  afterAll(async () => {
    for (const close of cleanup.splice(0).reverse()) await close();
  });
  it('persists canonical non-model facts across reopen, isolates tenants, and keeps model cost semantics', async () => {
    const event = fact();
    await ledger.recordNonModel(event);
    const reopened = new WebUsageLedger(pool);
    expect((await reopened.listNonModel(event.tenantId)).events).toContainEqual(
      expect.objectContaining(event)
    );
    expect((await reopened.listNonModel('other')).events).toEqual([]);
    const modelMeter = new UsageMeter(ledger, {
      async pricingFor() {
        return { currency: 'USD', inputPer1k: '0.002', outputPer1k: '0.01' };
      }
    });
    await modelMeter.record({
      id: randomUUID(),
      tenantId: event.tenantId,
      requestId: randomUUID(),
      modelId: 'real-model',
      protocol: 'openai.chat',
      status: 'cancelled',
      usage: { promptTokens: 1000, completionTokens: 500, totalTokens: 1500 }
    });
    expect(await ledger.totals(event.tenantId)).toMatchObject({
      requests: 1,
      totalTokens: 1500,
      costByCurrency: [{ currency: 'USD', micros: '7000' }]
    });
    expect((await ledger.totalsNonModel(event.tenantId)).billable).toBe(false);
  });
  it('deduplicates concurrent identical writes and atomically rejects every changed identity/content', async () => {
    const event = fact({ tenantId: 'concurrent' });
    const results = await Promise.all(
      Array.from({ length: 12 }, () => ledger.recordNonModel(event))
    );
    expect(results.filter((result) => result.outcome === 'recorded')).toHaveLength(1);
    for (const override of [
      { receivedBytes: 28 },
      { id: randomUUID() },
      { requestId: randomUUID() },
      { subject: { kind: 'user' as const, id: event.subject.id } }
    ])
      await expect(ledger.recordNonModel({ ...event, ...override })).rejects.toMatchObject({
        code: 'identity_conflict'
      });
    expect((await ledger.listNonModel('concurrent')).events).toHaveLength(1);
    await ledger.recordNonModel({ ...event, tenantId: 'other-concurrent' });
    expect((await ledger.listNonModel('other-concurrent')).events).toHaveLength(1);
  });
  it('uses one persisted identity for failed write admission and replay, including ambiguous commit retry', async () => {
    const event = fact({ tenantId: 'recover' });
    const outbox = ledger.nonModelOutbox();
    let down = true;
    const flaky: NonModelUsageStore = {
      recordNonModel: async (input) => {
        if (down) throw new Error('transient');
        return ledger.recordNonModel(input);
      },
      listNonModel: (...args) => ledger.listNonModel(...args),
      totalsNonModel: (...args) => ledger.totalsNonModel(...args)
    };
    const meter = new NonModelUsageMeter(flaky, outbox, () => new Date(at));
    expect(await meter.record(event)).toMatchObject({ state: 'pending' });
    expect(await meter.record(event)).toMatchObject({ outcome: 'duplicate', state: 'pending' });
    await expect(ledger.recordNonModel({ ...event, receivedBytes: 99 })).rejects.toMatchObject({
      code: 'identity_conflict'
    });
    expect((await ledger.listNonModel('recover')).events).toHaveLength(0);
    const reopened = new WebUsageLedger(pool);
    down = false;
    const flusher = new UsageOutboxFlusher(
      reopened.nonModelOutbox(),
      { record: (input: NonModelUsageEvent) => reopened.recordNonModel(input) },
      {},
      () => new Date(at)
    );
    expect(await flusher.flushOnce()).toBe(1);
    await flusher.close();
    expect((await reopened.totalsNonModel('recover')).events).toBe('1');
    const ambiguous: NonModelUsageStore = {
      ...flaky,
      recordNonModel: async (input) => {
        await ledger.recordNonModel(input);
        throw new Error('commit receipt lost');
      }
    };
    expect(await new NonModelUsageMeter(ambiguous, outbox).record(event)).toEqual({
      outcome: 'duplicate',
      state: 'recorded'
    });
    expect(await outbox.pendingCount()).toBe(0);
  });
  it('claims concurrently with lease fencing and rejects stale failed/delivered acknowledgement', async () => {
    const event = fact({ tenantId: 'lease' });
    const outbox = ledger.nonModelOutbox();
    await outbox.accept(event, at);
    const claims = await Promise.all([outbox.claimDue(1, at, 10), outbox.claimDue(1, at, 10)]);
    expect(claims.flat()).toHaveLength(1);
    const old = claims.flat()[0]!;
    const later = '2026-09-19T05:00:00.011Z';
    const current = (await new WebUsageLedger(pool).nonModelOutbox().claimDue(1, later, 10))[0]!;
    await outbox.markFailed(old.id, 1, 'record_failed', '2026-09-20T00:00:00.000Z', old.leaseToken);
    await outbox.markDelivered(old.id, old.leaseToken);
    await outbox.markFailed(current.id, 1, 'record_failed', later, current.leaseToken);
    const next = (await outbox.claimDue(1, later, 10))[0]!;
    expect(next.attempts).toBe(1);
    await expect(outbox.markDelivered(next.id, next.leaseToken)).rejects.toMatchObject({
      code: 'unavailable'
    });
    await ledger.recordNonModel(event);
    await outbox.markDelivered(next.id, next.leaseToken);
    expect(await outbox.pendingCount()).toBe(0);
  });
  it('matches memory pagination/ranges and preserves exact huge byte aggregates', async () => {
    const tenantId = 'page';
    for (let index = 0; index < 3; index++)
      await ledger.recordNonModel(
        fact({
          tenantId,
          id: `event-${index}`,
          requestId: `request-${index}`,
          receivedBytes: index === 0 ? Number.MAX_SAFE_INTEGER : 1
        })
      );
    const first = await ledger.listNonModel(tenantId, { limit: 2 });
    expect(first.events.map((event) => event.id)).toEqual(['event-0', 'event-1']);
    const last = await ledger.listNonModel(tenantId, { limit: 2, cursor: first.nextCursor! });
    expect(last.events.map((event) => event.id)).toEqual(['event-2']);
    expect(last.nextCursor).toBeNull();
    expect(await ledger.totalsNonModel(tenantId)).toMatchObject({
      events: '3',
      receivedBytes: '9007199254740993'
    });
    expect((await ledger.listNonModel(tenantId, { to: at })).events).toEqual([]);
    await expect(
      ledger.listNonModel('foreign', { cursor: first.nextCursor! })
    ).rejects.toMatchObject({ code: 'invalid_event' });
    await expect(
      ledger.recordNonModel(fact({ tenantId, receivedBytes: -1 }))
    ).rejects.toMatchObject({ code: 'invalid_event' });
    expect((await ledger.totalsNonModel(tenantId)).events).toBe('3');
  });
  it('rolls back failed database writes without leaving phantom accepted events', async () => {
    await pool.query(
      `CREATE FUNCTION usage_test_reject() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.tenant_id='rollback-test' THEN RAISE EXCEPTION 'forced rollback'; END IF; RETURN NEW; END $$`
    );
    await pool.query(
      'CREATE TRIGGER usage_test_reject BEFORE INSERT ON usage_nonmodel_events FOR EACH ROW EXECUTE FUNCTION usage_test_reject()'
    );
    const event = fact({ tenantId: 'rollback-test' });
    try {
      await expect(
        new NonModelUsageMeter(ledger, ledger.nonModelOutbox()).record(event)
      ).rejects.toMatchObject({ code: 'unavailable' });
      expect((await ledger.listNonModel(event.tenantId)).events).toEqual([]);
      expect(
        (
          await pool.query(
            'SELECT count(*)::int AS n FROM usage_nonmodel_events WHERE tenant_id=$1',
            [event.tenantId]
          )
        ).rows[0].n
      ).toBe(0);
    } finally {
      await pool.query('DROP TRIGGER usage_test_reject ON usage_nonmodel_events');
      await pool.query('DROP FUNCTION usage_test_reject()');
    }
    expect(await ledger.recordNonModel(event)).toMatchObject({ outcome: 'recorded' });
  });
  it('records actual WebSearch cancellation bytes into PostgreSQL and survives domain service close', async () => {
    const net = await fixture();
    const actor = {
      tenantId: 'actual-websearch',
      workspaceId: 'workspace',
      subject: { kind: 'service' as const, id: 'actual-service' }
    };
    // Root assembly shape: one WebUsageLedger instance feeds both the metering
    // unit (meter + replay flusher) and the WebSearch adapter.
    const metering = new NonModelUsageMetering(ledger);
    const service = new WebSearchService({
      store: new InMemoryProviderStore(),
      audit: new InMemoryWebSearchAudit(),
      network: { internetBlacklist: [], internalWhitelist: ['fixture.test'] },
      authorization: {
        async authorize() {
          return true;
        }
      },
      rate: {
        async checkRequest() {
          return { allowed: true };
        }
      },
      usage: createWebSearchUsageAdapter(metering.meter),
      transport: new SafeWebTransport({
        resolver: {
          async resolve() {
            return ['127.0.0.1'];
          }
        },
        exceptions: {
          async allow({ origin }) {
            return origin === net.origin;
          }
        }
      })
    });
    try {
      const controller = new AbortController();
      const result = service
        .fetch(actor, { url: `${net.origin}/hang` }, controller.signal)
        .catch((error: unknown) => error);
      await eventually(() => net.seen.length === 1);
      await new Promise((resolve) => setTimeout(resolve, 15));
      controller.abort();
      expect(await result).toMatchObject({ code: 'cancelled' });
      await service.close();
      await metering.close();
      expect(await metering.pendingCount()).toBe(0);
      const row = (await new WebUsageLedger(pool).listNonModel(actor.tenantId)).events[0]!;
      expect(row).toMatchObject({
        subject: actor.subject,
        status: 'cancelled',
        errorCode: 'cancelled',
        requestCount: 1,
        receivedBytes: 7
      });
      // Measured request bytes on the one-use socket, persisted as-is (never null-defaulted).
      expect(row.sentBytes).toBeGreaterThan(0);
      expect(await new WebUsageLedger(pool).list(actor.tenantId)).toEqual([]);
    } finally {
      await service.close();
      await metering.close();
      await net.close();
    }
  });
});
