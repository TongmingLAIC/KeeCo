import { describe, expect, it } from 'vitest';
import {
  SyncEngine,
  SyncError,
  assertCursorBound,
  assertCursorContinuation,
  cursorFor,
  decodeCursor,
  type SyncDomainPort,
  type SyncIncrementalPage,
  type SyncPageRequest,
  type SyncPendingIntent,
  type SyncPendingOutcome,
  type SyncScope,
  type SyncSnapshotPage,
  type SyncStateStore,
  type SyncTombstone,
  type SyncAuthorizationSnapshot,
  type SyncChange,
  type SyncResourceKind
} from '@keeco/session';

/**
 * EC-05b engine contract (source only; executed by A05 in the isolated gate):
 * opaque cursors bind scope/authorization/projection; snapshot baselines are
 * frozen and minted once; a stale CAS is dropped, not re-applied; revocation
 * yields an explicit rebuild.
 */

const scope: SyncScope = {
  tenantId: 't1',
  principal: { type: 'user', id: 'u1' },
  resourceKind: 'session' as SyncResourceKind,
  resourceId: ''
};
const authorization: SyncAuthorizationSnapshot = { generation: '0', projection: 'p1' };

const cursor = (watermark = '100', position = '99|a', snapshotId = 'snap-1', ordinal = 100) =>
  cursorFor(scope, authorization, watermark, position, snapshotId, ordinal);

describe('sync cursors', () => {
  it('round-trips and rejects tampering', () => {
    const encoded = cursor();
    const decoded = decodeCursor(encoded);
    expect(decoded.watermark).toBe('100');
    expect(decoded.snapshotId).toBe('snap-1');
    const [body, mac] = encoded.split('.');
    const forged = `${body}.${mac!.slice(0, -1)}x`;
    expect(() => decodeCursor(forged)).toThrow(SyncError);
    expect(() => decodeCursor('nonsense')).toThrow(SyncError);
  });

  it('binds scope, authorization generation and projection generation', () => {
    const payload = decodeCursor(cursor());
    expect(() => assertCursorBound(payload, scope, authorization)).not.toThrow();
    expect(() =>
      assertCursorBound(payload, { ...scope, resourceId: 'other' }, authorization)
    ).toThrow(/其他范围/);
    expect(() => assertCursorBound(payload, scope, { ...authorization, generation: '1' })).toThrow(
      /授权已变更/
    );
    expect(() => assertCursorBound(payload, scope, { ...authorization, projection: 'p2' })).toThrow(
      /投影已变更/
    );
  });

  it('never accepts a regression in the domain ordinal', () => {
    const previous = decodeCursor(cursor('100', '99|a', 'snap-1', 100));
    const next = cursorFor(scope, authorization, '90', '90|z', undefined, 90);
    expect(() => assertCursorContinuation(previous, next, scope, authorization)).toThrow(/回退了/);
  });
});

class FakeStateStore implements SyncStateStore {
  cursors = new Map<string, string>();
  committedAt = new Map<string, Date>();
  intents = new Map<string, SyncPendingIntent>();
  tombstones: SyncTombstone[] = [];
  generation = '0';
  staleOnce = false;

  private key(scope: SyncScope, checkpointId: string): string {
    return `${scope.tenantId}|${scope.principal.type}|${scope.principal.id}|${scope.resourceKind}|${scope.resourceId}|${checkpointId}`;
  }

  readCursor(scope: SyncScope, checkpointId: string): Promise<string | null> {
    return Promise.resolve(this.cursors.get(this.key(scope, checkpointId)) ?? null);
  }

  cursorState(
    scope: SyncScope,
    checkpointId: string
  ): Promise<{ cursor: string; updatedAt: Date } | null> {
    const key = this.key(scope, checkpointId);
    const cursor = this.cursors.get(key);
    if (cursor === undefined) return Promise.resolve(null);
    return Promise.resolve({ cursor, updatedAt: this.committedAt.get(key) ?? new Date() });
  }

  commitCursor(
    scope: SyncScope,
    checkpointId: string,
    expected: string | null,
    next: string,
    now: Date = new Date()
  ): Promise<'committed' | 'stale'> {
    if (this.staleOnce) {
      this.staleOnce = false;
      return Promise.resolve('stale');
    }
    const key = this.key(scope, checkpointId);
    const current = this.cursors.get(key) ?? null;
    if (current !== expected) return Promise.resolve('stale');
    this.cursors.set(key, next);
    this.committedAt.set(key, now);
    return Promise.resolve('committed');
  }

  deleteCursor(scope: SyncScope, checkpointId: string): Promise<boolean> {
    const key = this.key(scope, checkpointId);
    this.committedAt.delete(key);
    return Promise.resolve(this.cursors.delete(key));
  }

  recordTombstone(tombstone: SyncTombstone): Promise<void> {
    this.tombstones.push(tombstone);
    return Promise.resolve();
  }

  listTombstones(): Promise<SyncTombstone[]> {
    return Promise.resolve([...this.tombstones]);
  }

  sweepTombstones(before: Date): Promise<number> {
    const kept = this.tombstones.filter((row) => Date.parse(row.expiresAt) > before.getTime());
    const removed = this.tombstones.length - kept.length;
    this.tombstones = kept;
    return Promise.resolve(removed);
  }

  findIntent(_tenantId: string, requestKey: string): Promise<SyncPendingIntent | null> {
    return Promise.resolve(this.intents.get(requestKey) ?? null);
  }

  saveIntent(_tenantId: string, intent: SyncPendingIntent): Promise<'saved' | 'conflict'> {
    if (this.intents.has(intent.requestKey)) return Promise.resolve('conflict');
    this.intents.set(intent.requestKey, intent);
    return Promise.resolve('saved');
  }

  settleIntent(
    _tenantId: string,
    requestKey: string,
    outcome: SyncPendingOutcome
  ): Promise<SyncPendingIntent | null> {
    const intent = this.intents.get(requestKey);
    if (!intent) return Promise.resolve(null);
    this.intents.set(requestKey, { ...intent, settled: outcome });
    return Promise.resolve(this.intents.get(requestKey) ?? null);
  }

  listOpenIntents(): Promise<SyncPendingIntent[]> {
    return Promise.resolve([...this.intents.values()].filter((row) => !row.settled));
  }

  authorizationGeneration(): Promise<string> {
    return Promise.resolve(this.generation);
  }

  bumpAuthorization(_tenantId: string): Promise<string> {
    this.generation = String(Number(this.generation) + 1);
    return Promise.resolve(this.generation);
  }
}

class FakeDomain implements SyncDomainPort<{ id: string }> {
  readonly projectionGeneration = 'p1';
  snapshotCalls = 0;

  snapshot(scope: SyncScope, request: SyncPageRequest): Promise<SyncSnapshotPage<{ id: string }>> {
    this.snapshotCalls += 1;
    if (request.cursor === null)
      return Promise.resolve({
        snapshotId: 'snap-1',
        items: [{ id: 'a' }],
        nextCursor: cursor('100', '100|a', 'snap-1', 100),
        position: '100|a',
        highWater: { value: '100', committedAt: '', ordinal: 100 }
      });
    return Promise.resolve({
      snapshotId: 'snap-1',
      items: [{ id: 'b' }],
      nextCursor: null,
      position: '100|b',
      highWater: { value: '100', committedAt: '', ordinal: 100 }
    });
  }

  incremental(): Promise<SyncIncrementalPage<{ id: string }>> {
    const changes: SyncChange<{ id: string }>[] = [
      { kind: 'upsert', resourceId: 'c', version: '1', digest: null, item: { id: 'c' } }
    ];
    return Promise.resolve({
      changes,
      nextCursor: cursorFor(scope, authorization, '110', '110|c', undefined, 110),
      hasMore: false,
      highWater: { value: '110', committedAt: '', ordinal: 110 }
    });
  }

  highWater(): Promise<{ value: string; committedAt: string; ordinal: number }> {
    return Promise.resolve({ value: '110', committedAt: '', ordinal: 110 });
  }
}

describe('sync engine', () => {
  it('freezes a snapshot and mints the incremental baseline on the final page', async () => {
    const engine = new SyncEngine(new FakeStateStore());
    const domain = new FakeDomain();
    const first = await engine.snapshotPage(scope, domain, null);
    expect(first.complete).toBe(false);
    expect(decodeCursor(first.cursor!).snapshotId).toBe('snap-1');
    const second = await engine.snapshotPage(scope, domain, first.cursor);
    expect(second.complete).toBe(true);
    const baseline = decodeCursor(second.cursor!);
    expect(baseline.snapshotId).toBeUndefined();
    expect(baseline.watermark).toBe('100');
    expect(baseline.position).toBe('100|b');
  });

  it('applies then commits; a stale CAS drops the page instead of re-applying', async () => {
    const state = new FakeStateStore();
    const engine = new SyncEngine(state);
    const domain = new FakeDomain();
    // Seed a baseline as a completed snapshot would.
    await state.commitCursor(scope, 'cp', null, cursor('100', '100|b', undefined, 100));
    state.staleOnce = true;
    const outcome = await engine.pull(scope, domain, 'cp', async () => undefined);
    expect(outcome.outcome).toBe('stale');
    const stored = await state.readCursor(scope, 'cp');
    expect(decodeCursor(stored!).watermark).toBe('100');
  });

  it('turns a revocation into an explicit rebuild', async () => {
    const state = new FakeStateStore();
    const engine = new SyncEngine(state);
    const domain = new FakeDomain();
    await state.commitCursor(scope, 'cp', null, cursor('100', '100|b', undefined, 100));
    state.generation = '1';
    const outcome = await engine.pull(scope, domain, 'cp', async () => undefined);
    expect(outcome).toEqual({ outcome: 'rebuild', reason: 'authorization' });
  });

  it('rebuilds when the checkpoint is older than tombstone retention (S06)', async () => {
    const now = new Date('2026-10-17T00:00:00Z');
    const day = 24 * 60 * 60 * 1000;
    const state = new FakeStateStore();
    const domain = new FakeDomain();
    const engine = new SyncEngine(state, { now: () => now });
    // The swept deletions can no longer be replayed: a 91-day-old baseline
    // would silently miss them, so the pull must rebuild instead.
    await state.commitCursor(
      scope,
      'cp',
      null,
      cursor('100', '100|b', undefined, 100),
      new Date(now.getTime() - 91 * day)
    );
    expect(await engine.pull(scope, domain, 'cp', async () => undefined)).toEqual({
      outcome: 'rebuild',
      reason: 'expired'
    });
    await expect(engine.incrementalPage(scope, domain, 'cp')).rejects.toMatchObject({
      code: 'sync_cursor_expired'
    });
    // Inside the window the incremental stream stays usable.
    await state.commitCursor(
      scope,
      'cp',
      cursor('100', '100|b', undefined, 100),
      cursor('100', '100|b', undefined, 100),
      new Date(now.getTime() - 89 * day)
    );
    expect((await engine.pull(scope, domain, 'cp', async () => undefined)).outcome).toBe('applied');
  });

  it('replays a pending intent by key+digest and refuses a different payload', async () => {
    const state = new FakeStateStore();
    const engine = new SyncEngine(state);
    const first = await engine.enqueueIntent(scope, {
      requestKey: 'r1',
      resourceId: 's1',
      operation: 'upsert',
      payload: { title: 'one' }
    });
    expect(first.outcome).toBe('queued');
    const replay = await engine.enqueueIntent(scope, {
      requestKey: 'r1',
      resourceId: 's1',
      operation: 'upsert',
      payload: { title: 'one' }
    });
    expect(replay.outcome).toBe('queued');
    await expect(
      engine.enqueueIntent(scope, {
        requestKey: 'r1',
        resourceId: 's1',
        operation: 'upsert',
        payload: { title: 'two' }
      })
    ).rejects.toMatchObject({ code: 'sync_conflict' });
  });

  it('records deletions as tombstones and sweeps only expired ones', async () => {
    const state = new FakeStateStore();
    let now = new Date('2026-01-01T00:00:00Z');
    const engine = new SyncEngine(state, { now: () => now });
    const tombstone = await engine.recordDeletion(
      scope,
      's1',
      'r3',
      new Date('2026-01-01T00:00:00Z')
    );
    expect(Date.parse(tombstone.expiresAt) - Date.parse(tombstone.deletedAt)).toBe(
      90 * 24 * 60 * 60 * 1000
    );
    expect(await engine.sweepTombstones()).toBe(0);
    now = new Date(Date.parse(tombstone.expiresAt) + 1);
    expect(await engine.sweepTombstones()).toBe(1);
    expect(await engine.sweepTombstones()).toBe(0);
  });

  it('never lets a device clock decide a conflict', () => {
    const engine = new SyncEngine(new FakeStateStore());
    expect(
      engine.resolveConflict('session', {
        resourceId: 's1',
        baseVersion: 'r1',
        localVersion: 'r2',
        remoteVersion: 'r1'
      })
    ).toBeNull();
    const conflict = engine.resolveConflict('session', {
      resourceId: 's1',
      baseVersion: 'r1',
      localVersion: 'r2',
      remoteVersion: 'r3'
    });
    expect(conflict?.strategy).toBe('conflict');
    expect(conflict?.reason).toBe('divergent_edit');
  });
});
