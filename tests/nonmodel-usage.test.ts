import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { sqliteEngine } from '@keeco/storage/driver';
import { SqliteDatabase } from '@keeco/storage/local';
import {
  SqlNonModelUsageLedger,
  usageNonModelEventsTable,
  InMemoryUsageStore,
  UsageMeter,
  UsageOutboxFlusher,
  NonModelUsageMeter,
  NonModelUsageMetering,
  NonModelUsageError,
  normalizeNonModelEvent,
  type NonModelUsageEvent,
  type NonModelUsageLedger,
  type NonModelUsageStore
} from '@keeco/usage';
const at = '2026-09-19T05:00:00.000Z';
function fact(overrides: Partial<NonModelUsageEvent> = {}): NonModelUsageEvent {
  return {
    kind: 'nonmodel',
    id: 'event',
    tenantId: 'tenant',
    requestId: 'request',
    subject: { kind: 'service', id: 'service-account' },
    service: 'websearch',
    action: 'fetch',
    status: 'succeeded',
    errorCode: null,
    requestCount: 2,
    receivedBytes: 123,
    sentBytes: null,
    occurredAt: at,
    ...overrides
  };
}
function flaky(store: NonModelUsageStore, state: { down: boolean }): NonModelUsageStore {
  return {
    recordNonModel: async (input) => {
      if (state.down) throw new Error('secret-bearing connection failure');
      return store.recordNonModel(input);
    },
    listNonModel: (...args) => store.listNonModel(...args),
    totalsNonModel: (...args) => store.totalsNonModel(...args)
  };
}

describe('non-model facts on the existing usage authority', () => {
  it('claims the earliest due non-model fact ahead of a rescheduled earlier insertion', async () => {
    const store = new InMemoryUsageStore();
    const outbox = store.nonModelOutbox();
    const delayed = '2026-09-19T05:00:10.000Z';
    await outbox.enqueue(fact({ id: 'rescheduled', requestId: 'first' }), at);
    const [claim] = await outbox.claimDue(1, at, 10);
    if (!claim) throw new Error('Expected the originally queued fact');
    await outbox.markFailed(claim.id, 1, 'record_failed', delayed, claim.leaseToken);
    await outbox.enqueue(fact({ id: 'waiting', requestId: 'second' }), at);
    const [due] = await outbox.claimDue(1, delayed, 10);
    expect(due?.event.id).toBe('waiting');
  });
  it('records real request/byte facts, keeps subject kind, and never invents model pricing', async () => {
    const store = new InMemoryUsageStore();
    await store.recordNonModel(fact());
    const page = await store.listNonModel('tenant');
    expect(page.events[0]).toMatchObject(fact());
    expect(page.events[0]).not.toHaveProperty('modelId');
    expect(page.events[0]).not.toHaveProperty('usage');
    expect(page.events[0]).not.toHaveProperty('costMicros');
    expect(await store.totalsNonModel('tenant')).toEqual({
      events: '1',
      requestCount: '2',
      receivedBytes: '123',
      knownSentBytes: '0',
      unknownSentBytesEvents: '1',
      byStatus: { succeeded: '1' },
      billable: false
    });
    expect(await store.list('tenant')).toEqual([]);
    expect((await store.totals('tenant')).requests).toBe(0);
  });
  it('deduplicates identical concurrent events and rejects changed content or colliding identities', async () => {
    const store = new InMemoryUsageStore();
    const outcomes = await Promise.all(
      Array.from({ length: 20 }, () => store.recordNonModel(fact()))
    );
    expect(outcomes.filter((value) => value.outcome === 'recorded')).toHaveLength(1);
    for (const change of [
      { receivedBytes: 999 },
      { subject: { kind: 'user' as const, id: 'service-account' } },
      { id: 'another-event' },
      { requestId: 'another-request' },
      { status: 'cancelled' as const },
      { occurredAt: '2026-09-19T05:00:01.000Z' }
    ])
      await expect(store.recordNonModel(fact(change))).rejects.toMatchObject({
        code: 'identity_conflict'
      });
    expect((await store.listNonModel('tenant')).events).toHaveLength(1);
  });
  it('isolates tenants and services without delimiter ambiguity and clones stored/returned values', async () => {
    const store = new InMemoryUsageStore();
    const input = fact();
    await store.recordNonModel(input);
    (input.subject as { id: string }).id = 'changed';
    expect((await store.listNonModel('tenant')).events[0]?.subject.id).toBe('service-account');
    const rows = await store.listNonModel('tenant');
    (rows.events[0]!.subject as { id: string }).id = 'tamper';
    expect((await store.listNonModel('tenant')).events[0]?.subject.id).toBe('service-account');
    await store.recordNonModel(fact({ tenantId: 'other' }));
    await store.recordNonModel(fact({ id: 'tool-event', service: 'tool' }));
    expect((await store.listNonModel('tenant', { service: 'websearch' })).events).toHaveLength(1);
    expect((await store.listNonModel('other')).events).toHaveLength(1);
  });
  it('pages deterministically, filters scoped user/service identities, and rejects cross-query cursors', async () => {
    const store = new InMemoryUsageStore();
    for (let index = 0; index < 5; index++)
      await store.recordNonModel(
        fact({
          id: `event-${index}`,
          requestId: `request-${index}`,
          subject: { kind: index === 4 ? 'user' : 'service', id: 'same' }
        })
      );
    const first = await store.listNonModel('tenant', { limit: 2 });
    expect(first.events.map((event) => event.id)).toEqual(['event-0', 'event-1']);
    expect(first.nextCursor).not.toBeNull();
    const second = await store.listNonModel('tenant', { limit: 2, cursor: first.nextCursor! });
    expect(second.events.map((event) => event.id)).toEqual(['event-2', 'event-3']);
    const last = await store.listNonModel('tenant', { limit: 2, cursor: second.nextCursor! });
    expect(last.events.map((event) => event.id)).toEqual(['event-4']);
    expect(last.nextCursor).toBeNull();
    expect(
      (await store.listNonModel('tenant', { subject: { kind: 'user', id: 'same' } })).events
    ).toHaveLength(1);
    expect((await store.listNonModel('tenant', { to: at })).events).toHaveLength(0);
    await expect(store.listNonModel('other', { cursor: first.nextCursor! })).rejects.toMatchObject({
      code: 'invalid_event'
    });
    await expect(
      store.listNonModel('tenant', { cursor: first.nextCursor!, service: 'other' })
    ).rejects.toMatchObject({ code: 'invalid_event' });
  });
  it.each([
    { receivedBytes: -1 },
    { receivedBytes: NaN },
    { requestCount: 1.1 },
    { receivedBytes: Number.MAX_SAFE_INTEGER + 1 },
    { subject: { kind: 'system', id: 'admin' } },
    { occurredAt: '2026-02-31T00:00:00.000Z' },
    { kind: 'model' },
    { id: '' },
    { service: 'Invalid Space' },
    { sentBytes: undefined },
    { modelId: 'fake' },
    { costMicros: '100' },
    { tenantId: ' padded ' }
  ])('rejects invalid or invented fields %j', async (change) => {
    const store = new InMemoryUsageStore();
    const value = { ...fact(), ...change } as unknown as NonModelUsageEvent;
    await expect(store.recordNonModel(value)).rejects.toBeInstanceOf(NonModelUsageError);
    expect((await store.listNonModel('tenant')).events).toEqual([]);
  });
  it('preserves cancelled/failed consumption and sums beyond JavaScript integer precision exactly', async () => {
    const store = new InMemoryUsageStore();
    await store.recordNonModel(
      fact({
        status: 'cancelled',
        errorCode: 'cancelled',
        receivedBytes: Number.MAX_SAFE_INTEGER,
        sentBytes: 15
      })
    );
    await store.recordNonModel(
      fact({
        id: 'other',
        requestId: 'other',
        status: 'failed',
        errorCode: 'upstream_error',
        receivedBytes: 2,
        sentBytes: 0
      })
    );
    expect(await store.totalsNonModel('tenant')).toMatchObject({
      receivedBytes: '9007199254740993',
      knownSentBytes: '15',
      unknownSentBytesEvents: '0',
      byStatus: { cancelled: '1', failed: '1' },
      billable: false
    });
  });
  it('retains old model first-write/token/cost behavior alongside non-model requests', async () => {
    const store = new InMemoryUsageStore();
    const meter = new UsageMeter(store, {
      async pricingFor() {
        return { currency: 'USD', inputPer1k: '0.002', outputPer1k: '0.01' };
      }
    });
    const model = {
      id: 'model-event',
      tenantId: 'tenant',
      requestId: 'model-request',
      modelId: 'model',
      protocol: 'openai.chat',
      status: 'cancelled' as const,
      usage: { promptTokens: 1000, completionTokens: 500, totalTokens: 1500 }
    };
    await meter.record(model);
    await meter.record({
      ...model,
      id: 'redelivery',
      usage: { promptTokens: 9999, completionTokens: 0, totalTokens: 9999 }
    });
    await store.recordNonModel(fact());
    expect(await store.totals('tenant')).toMatchObject({
      requests: 1,
      promptTokens: 1000,
      completionTokens: 500,
      totalTokens: 1500,
      costByCurrency: [{ currency: 'USD', micros: '7000' }],
      byStatus: { cancelled: 1 }
    });
    expect((await store.totalsNonModel('tenant')).events).toBe('1');
  });
});

describe('typed non-model recovery using the existing outbox flusher', () => {
  it('durably accepts one canonical pending fact, refuses conflicts, and recovers without double counting', async () => {
    const store = new InMemoryUsageStore(),
      state = { down: true };
    const outbox = store.nonModelOutbox();
    const primary = flaky(store, state);
    const meter = new NonModelUsageMeter(primary, outbox, () => new Date(at));
    expect(await meter.record(fact())).toEqual({ outcome: 'recorded', state: 'pending' });
    expect(await meter.record(fact())).toEqual({ outcome: 'duplicate', state: 'pending' });
    await expect(meter.record(fact({ receivedBytes: 500 }))).rejects.toMatchObject({
      code: 'identity_conflict'
    });
    await expect(store.recordNonModel(fact({ receivedBytes: 500 }))).rejects.toMatchObject({
      code: 'identity_conflict'
    });
    expect(await outbox.pendingCount()).toBe(1);
    expect((await store.listNonModel('tenant')).events).toEqual([]);
    state.down = false;
    const flusher = new UsageOutboxFlusher(
      outbox,
      { record: (event: NonModelUsageEvent) => primary.recordNonModel(event) },
      { baseDelayMs: 1, maxDelayMs: 1 },
      () => new Date(at)
    );
    expect(await flusher.flushOnce()).toBe(1);
    expect(await outbox.pendingCount()).toBe(0);
    expect((await store.totalsNonModel('tenant')).events).toBe('1');
    expect(await meter.record(fact())).toEqual({ outcome: 'duplicate', state: 'recorded' });
    await flusher.close();
  });
  it('does not misreport infrastructure failure as durable acceptance or conflict as a retry', async () => {
    const store = new InMemoryUsageStore();
    const down = flaky(store, { down: true });
    await expect(new NonModelUsageMeter(down).record(fact())).rejects.toMatchObject({
      code: 'unavailable'
    });
    const outbox = store.nonModelOutbox();
    const dead = {
      ...outbox,
      async accept() {
        throw new Error('sensitive database URL');
      }
    };
    await expect(new NonModelUsageMeter(down, dead).record(fact())).rejects.toMatchObject({
      code: 'unavailable',
      message: 'unavailable'
    });
    await store.recordNonModel(fact());
    await expect(
      new NonModelUsageMeter(store, outbox).record(fact({ receivedBytes: 77 }))
    ).rejects.toMatchObject({ code: 'identity_conflict' });
    expect(await outbox.pendingCount()).toBe(0);
  });
  it('fences stale claims and retains events across failed retries with bounded backoff', async () => {
    const store = new InMemoryUsageStore();
    const outbox = store.nonModelOutbox();
    await outbox.accept(fact(), at);
    const [old] = await outbox.claimDue(1, at, 10);
    expect(await outbox.claimDue(1, at, 10)).toEqual([]);
    const later = '2026-09-19T05:00:00.011Z';
    const [current] = await outbox.claimDue(1, later, 10);
    await outbox.markFailed(
      old!.id,
      1,
      'record_failed',
      '2026-09-20T00:00:00.000Z',
      old!.leaseToken
    );
    await outbox.markFailed(current!.id, 1, 'record_failed', later, current!.leaseToken);
    const [next] = await outbox.claimDue(1, later, 10);
    expect(next?.attempts).toBe(1);
    await expect(outbox.markDelivered(next!.id, next!.leaseToken)).rejects.toMatchObject({
      code: 'unavailable'
    });
    expect(await outbox.pendingCount()).toBe(1);
  });
  it('parks exhausted events without payload-bearing errors and refuses invalid flush bounds', async () => {
    const store = new InMemoryUsageStore();
    const outbox = store.nonModelOutbox();
    await outbox.accept(fact(), at);
    const errors: string[] = [];
    const flusher = new UsageOutboxFlusher(
      outbox,
      {
        async record() {
          const failure = new Error('secret payload');
          failure.name = 'secret-error-name';
          throw failure;
        }
      },
      { maxAttempts: 1, baseDelayMs: 1, maxDelayMs: 1, onError: (message) => errors.push(message) },
      () => new Date(at)
    );
    expect(await flusher.flushOnce()).toBe(0);
    expect(await outbox.pendingCount()).toBe(1);
    expect(await flusher.flushOnce()).toBe(0);
    expect(errors.join(' ')).toContain('parked');
    expect(errors.join(' ')).not.toContain('secret');
    await flusher.close();
    expect(
      () => new UsageOutboxFlusher(outbox, { async record() {} }, { batchSize: 1000000 })
    ).toThrow();
  });
  it('coalesces concurrent flushes and close waits for the actual pending write', async () => {
    const store = new InMemoryUsageStore();
    const outbox = store.nonModelOutbox();
    await outbox.accept(fact(), at);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let writes = 0;
    const flusher = new UsageOutboxFlusher(
      outbox,
      {
        async record(event: NonModelUsageEvent) {
          writes++;
          await gate;
          return store.recordNonModel(event);
        }
      },
      {},
      () => new Date(at)
    );
    const first = flusher.flushOnce(),
      second = flusher.flushOnce();
    expect(first).toBe(second);
    await new Promise((resolve) => setImmediate(resolve));
    let closed = false;
    const closing = flusher.close().then(() => {
      closed = true;
    });
    await new Promise((resolve) => setImmediate(resolve));
    expect(closed).toBe(false);
    release();
    await closing;
    expect(writes).toBe(1);
    expect(await first).toBe(1);
    await expect(flusher.flushOnce()).rejects.toThrow('closed');
  });
  it('normalizes before fingerprinting and refuses unknown authority/pricing fields', () => {
    expect(
      normalizeNonModelEvent({ ...fact(), subject: { id: 'service-account', kind: 'service' } })
    ).toEqual(fact());
    expect(() => normalizeNonModelEvent({ ...fact(), trusted: true })).toThrow();
  });
});

describe('bounded non-model admission', () => {
  it('bounds pending facts, preserves duplicate acceptance at capacity and frees slots only on ledger completion', async () => {
    const ledger = new InMemoryUsageStore();
    const outbox = ledger.nonModelOutbox();
    for (let index = 0; index < 10000; index++)
      await outbox.accept(fact({ id: `bounded-${index}`, requestId: `bounded-${index}` }), at);
    expect(await outbox.pendingCount()).toBe(10000);
    expect(
      await outbox.accept(fact({ id: 'bounded-0', requestId: 'bounded-0' }), at)
    ).toMatchObject({ outcome: 'duplicate' });
    await expect(
      outbox.accept(fact({ id: 'overflow', requestId: 'overflow' }), at)
    ).rejects.toMatchObject({ code: 'capacity_exceeded' });
    await ledger.recordNonModel(fact({ id: 'bounded-0', requestId: 'bounded-0' }));
    await outbox.accept(fact({ id: 'overflow', requestId: 'overflow' }), at);
    expect(await outbox.pendingCount()).toBe(10000);
  });
  it('rejects malformed Unicode IDs consistently with the PG ledger and validates bounded query/claim input', async () => {
    const ledger = new InMemoryUsageStore();
    await expect(ledger.recordNonModel(fact({ id: '\ud800' }))).rejects.toMatchObject({
      code: 'invalid_event'
    });
    await expect(ledger.listNonModel('tenant', { limit: 1001 })).rejects.toMatchObject({
      code: 'invalid_event'
    });
    await expect(ledger.listNonModel('tenant', { from: at, to: at })).rejects.toMatchObject({
      code: 'invalid_event'
    });
    await expect(ledger.nonModelOutbox().claimDue(0, at, 1)).rejects.toMatchObject({
      code: 'invalid_event'
    });
  });
});

describe('non-model metering assembly unit', () => {
  it('admits during ledger outage, replays on the interval, and close waits for the in-flight write', async () => {
    const ledger = new InMemoryUsageStore(),
      state = { down: true };
    const gate: { release: (() => void) | null } = { release: null };
    const gated: NonModelUsageLedger = {
      recordNonModel: async (input) => {
        if (state.down) throw new Error('connection refused: postgres://secret');
        if (gate.release === null)
          await new Promise<void>((resolve) => {
            gate.release = resolve;
          });
        return ledger.recordNonModel(input);
      },
      listNonModel: (...args) => ledger.listNonModel(...args),
      totalsNonModel: (...args) => ledger.totalsNonModel(...args),
      nonModelOutbox: () => ledger.nonModelOutbox()
    };
    const metering = new NonModelUsageMetering(
      gated,
      { baseDelayMs: 1, maxDelayMs: 1 },
      () => new Date(at)
    );
    expect(await metering.meter.record(fact())).toEqual({ outcome: 'recorded', state: 'pending' });
    expect(await metering.pendingCount()).toBe(1);
    expect((await ledger.listNonModel('tenant')).events).toEqual([]);
    state.down = false;
    metering.start(1);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(gate.release).not.toBeNull();
    let closed = false;
    const closing = metering.close().then(() => {
      closed = true;
    });
    await new Promise((resolve) => setImmediate(resolve));
    expect(closed).toBe(false);
    gate.release!();
    await closing;
    expect(await metering.pendingCount()).toBe(0);
    expect((await ledger.totalsNonModel('tenant')).events).toBe('1');
    expect(await metering.meter.record(fact())).toEqual({
      outcome: 'duplicate',
      state: 'recorded'
    });
    await expect(metering.flusher.flushOnce()).rejects.toThrow('closed');
    expect(() => metering.start()).toThrow('closed');
  });
  it('shares one identity authority between the domain adapter path and replay, and rejects non-ledgers', async () => {
    const ledger = new InMemoryUsageStore();
    const metering = new NonModelUsageMetering(ledger, {}, () => new Date(at));
    expect(await metering.meter.record(fact())).toEqual({ outcome: 'recorded', state: 'recorded' });
    await expect(metering.meter.record(fact({ receivedBytes: 1 }))).rejects.toMatchObject({
      code: 'identity_conflict'
    });
    expect(await metering.flusher.flushOnce()).toBe(0);
    expect(await metering.pendingCount()).toBe(0);
    await metering.close();
    expect(
      () =>
        new NonModelUsageMetering({
          recordNonModel: ledger.recordNonModel.bind(ledger)
        } as unknown as NonModelUsageLedger)
    ).toThrow(NonModelUsageError);
    expect(() => new NonModelUsageMetering(ledger, { batchSize: 0 })).toThrow(
      'invalid usage outbox bounds'
    );
  });
});

describe('non-model ledger over a storage engine', () => {
  it('records, pages, totals and replays facts with the same identity rules', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'keeco-nonmodel-sql-'));
    const db = await SqliteDatabase.open(join(directory, 'db.sqlite'));
    try {
      const engine = sqliteEngine(db);
      for (const sql of engine.createTable(usageNonModelEventsTable)) await engine.query(sql);
      const ledger = new SqlNonModelUsageLedger(engine);
      const outcomes = await Promise.all(
        Array.from({ length: 5 }, () => ledger.recordNonModel(fact({ sentBytes: 15 })))
      );
      expect(outcomes.filter((value) => value.outcome === 'recorded')).toHaveLength(1);
      for (const change of [{ receivedBytes: 999 }, { id: 'another-event' }])
        await expect(ledger.recordNonModel(fact(change))).rejects.toMatchObject({
          code: 'identity_conflict'
        });
      for (let index = 0; index < 4; index++)
        await ledger.recordNonModel(
          fact({
            id: `event-${index}`,
            requestId: `request-${index}`,
            status: 'failed',
            receivedBytes: Number.MAX_SAFE_INTEGER,
            subject: { kind: index === 3 ? 'user' : 'service', id: 'same' }
          })
        );
      const first = await ledger.listNonModel('tenant', { limit: 3 });
      expect(first.events.map((event) => event.id)).toEqual(['event', 'event-0', 'event-1']);
      const rest = await ledger.listNonModel('tenant', { limit: 3, cursor: first.nextCursor! });
      expect(rest.events.map((event) => event.id)).toEqual(['event-2', 'event-3']);
      expect(rest.nextCursor).toBeNull();
      expect(
        (await ledger.listNonModel('tenant', { subject: { kind: 'user', id: 'same' } })).events
      ).toHaveLength(1);
      expect(await ledger.totalsNonModel('tenant', { action: 'fetch' })).toEqual({
        events: '5',
        requestCount: '10',
        receivedBytes: String(4n * BigInt(Number.MAX_SAFE_INTEGER) + 123n),
        knownSentBytes: '15',
        unknownSentBytesEvents: '4',
        byStatus: { succeeded: '1', failed: '4' },
        billable: false
      });

      const outbox = ledger.nonModelOutbox();
      const pending = fact({ id: 'pending', requestId: 'pending' });
      expect(await outbox.accept(pending, at)).toEqual({ outcome: 'recorded', state: 'pending' });
      const [old] = await outbox.claimDue(10, at, 10);
      expect(old?.event).toEqual(pending);
      expect(await outbox.claimDue(10, at, 10)).toEqual([]);
      const later = '2026-09-19T05:00:00.011Z';
      const [current] = await outbox.claimDue(10, later, 10);
      await outbox.markFailed(old!.id, 1, 'record_failed', later, old!.leaseToken);
      await outbox.markFailed(current!.id, 1, 'record_failed', later, current!.leaseToken);
      const [next] = await outbox.claimDue(10, later, 10);
      expect(next?.attempts).toBe(1);
      await expect(outbox.markDelivered(next!.id, next!.leaseToken)).rejects.toMatchObject({
        code: 'unavailable'
      });
      expect(await ledger.recordNonModel(pending)).toEqual({
        outcome: 'duplicate',
        state: 'recorded'
      });
      await outbox.markDelivered(next!.id, next!.leaseToken);
      expect(await outbox.pendingCount()).toBe(0);
      expect((await ledger.listNonModel('tenant')).events).toHaveLength(6);
    } finally {
      await db.close();
      await rm(directory, { recursive: true, force: true });
    }
  });
});
