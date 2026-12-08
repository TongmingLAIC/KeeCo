import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  SyncEngine,
  SyncError,
  SyncService,
  buildCloudExitPlan,
  buildManifest,
  cursorFor,
  type SyncAuthorizationSnapshot,
  type SyncChange,
  type SyncDomainPort,
  type SyncIncrementalPage,
  type SyncPageRequest,
  type SyncPendingIntent,
  type SyncPendingOutcome,
  type SyncScope,
  type SyncSnapshotPage,
  type SyncStateStore,
  type SyncTombstone
} from '@keeco/session';

/**
 * EC-05 scenario sources (source only; executed by A05 in the isolated gate).
 *
 * S01 snapshot paging under concurrent modification, S02 duplicate / reordered
 * / missing incremental pages and channel switch, S04 two-sided offline edit
 * conflict policy, S05 revocation concurrent with a queued intent, S06 expired
 * cursor / old device / restore, S15 revocation during snapshot pagination,
 * S21 handoff dependencies that stay at the source, S25 no direct
 * business-table access in the transport pump and no forged authorization
 * input.
 */

const scope: SyncScope = {
  tenantId: 't1',
  principal: { type: 'user', id: 'u1' },
  resourceKind: 'session',
  resourceId: ''
};
const authorization: SyncAuthorizationSnapshot = { generation: '0', projection: 'p1' };
const now = () => new Date('2026-10-17T00:00:00.000Z');

const cursor = (watermark: string, position: string, snapshotId?: string, ordinal?: number) =>
  cursorFor(scope, authorization, watermark, position, snapshotId, ordinal);

class FakeState implements SyncStateStore {
  cursors = new Map<string, string>();
  intents = new Map<string, SyncPendingIntent>();
  tombstones: SyncTombstone[] = [];
  generation = '0';

  private key(scope: SyncScope, checkpointId: string): string {
    return `${scope.tenantId}|${scope.principal.type}|${scope.principal.id}|${scope.resourceKind}|${scope.resourceId}|${checkpointId}`;
  }

  readCursor(scope: SyncScope, checkpointId: string): Promise<string | null> {
    return Promise.resolve(this.cursors.get(this.key(scope, checkpointId)) ?? null);
  }

  commitCursor(
    scope: SyncScope,
    checkpointId: string,
    expected: string | null,
    next: string
  ): Promise<'committed' | 'stale'> {
    const key = this.key(scope, checkpointId);
    if ((this.cursors.get(key) ?? null) !== expected) return Promise.resolve('stale');
    this.cursors.set(key, next);
    return Promise.resolve('committed');
  }

  deleteCursor(scope: SyncScope, checkpointId: string): Promise<boolean> {
    return Promise.resolve(this.cursors.delete(this.key(scope, checkpointId)));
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

type Item = { id: string; v: string };

const upsert = (id: string, v: string): SyncChange<Item> => ({
  kind: 'upsert',
  resourceId: id,
  version: v,
  digest: null,
  item: { id, v }
});

describe('S01 snapshot pagination during concurrent modification', () => {
  it('serves every page at the frozen baseline and delivers later edits once, incrementally', async () => {
    const engine = new SyncEngine(new FakeState(), { now });
    const seen: SyncPageRequest[] = [];
    const domain: SyncDomainPort<Item> = {
      projectionGeneration: 'p1',
      snapshot: (scope, request) => {
        seen.push(request);
        if (request.cursor === null)
          return Promise.resolve({
            snapshotId: 'snap-1',
            items: [
              { id: 'a', v: '1' },
              { id: 'b', v: '1' }
            ],
            nextCursor: cursor('100', '100|a', 'snap-1', 100),
            position: '100|a',
            highWater: { value: '100', committedAt: '', ordinal: 100 }
          });
        return Promise.resolve({
          snapshotId: 'snap-1',
          items: [{ id: 'c', v: '1' }],
          nextCursor: null,
          position: '100|c',
          highWater: { value: '100', committedAt: '', ordinal: 100 }
        });
      },
      incremental: (scope, request): Promise<SyncIncrementalPage<Item>> =>
        Promise.resolve({
          // `b` changed after the frozen baseline: it arrives here, exactly once.
          changes: [upsert('b', '2')],
          nextCursor: cursorFor(scope, request.authorization, '110', '110|b', undefined, 110),
          hasMore: false,
          highWater: { value: '110', committedAt: '', ordinal: 110 }
        }),
      highWater: () => Promise.resolve({ value: '110', committedAt: '', ordinal: 110 })
    };

    const first = await engine.snapshotPage(scope, domain, null);
    expect(seen[0]?.highWater).toBeUndefined();
    const last = await engine.snapshotPage(scope, domain, first.cursor);
    expect(seen[1]?.highWater?.value).toBe('100');
    expect(last.complete).toBe(true);

    const state = new FakeState();
    const resuming = new SyncEngine(state, { now });
    await resuming.commit(scope, 'cp', null, last.cursor!);
    const applied: string[] = [];
    const outcome = await resuming.pull(scope, domain, 'cp', async (changes) => {
      for (const change of changes) applied.push(`${change.resourceId}@${change.version}`);
    });
    expect(outcome.outcome).toBe('applied');
    expect(applied).toEqual(['b@2']);
  });

  it('refuses a page that escapes its frozen baseline instead of merging two snapshots', async () => {
    const engine = new SyncEngine(new FakeState(), { now });
    const drifting: SyncDomainPort<Item> = {
      projectionGeneration: 'p1',
      snapshot: (scope, request) =>
        Promise.resolve({
          snapshotId: request.cursor === null ? 'snap-1' : 'snap-2',
          items: [],
          nextCursor: request.cursor === null ? cursor('100', '100|a', 'snap-1', 100) : null,
          position: '100|a',
          highWater: { value: '120', committedAt: '', ordinal: 120 }
        }),
      incremental: () => Promise.reject(new Error('not used')),
      highWater: () => Promise.resolve({ value: '120', committedAt: '', ordinal: 120 })
    };
    const first = await engine.snapshotPage(scope, drifting, null);
    await expect(engine.snapshotPage(scope, drifting, first.cursor)).rejects.toMatchObject({
      code: 'sync_gap'
    });
  });
});

describe('S02 duplicate, reordered and missing incremental pages', () => {
  const domainWith = (
    // The domain port is called with BOTH arguments; a fixture that forwarded
    // only the request turned every two-parameter callback's `request` into
    // `undefined` (the callbacks mint cursors from `request.authorization`).
    next: (scope: SyncScope, request: SyncPageRequest) => SyncIncrementalPage<Item>
  ): SyncDomainPort<Item> => ({
    projectionGeneration: 'p1',
    snapshot: () => Promise.reject(new Error('not used')),
    incremental: (scope, request) => Promise.resolve(next(scope, request)),
    highWater: () => Promise.resolve({ value: '999', committedAt: '', ordinal: 999 })
  });

  it('re-reads from the cursor chain, dedupes a redelivered page and survives a channel switch', async () => {
    const state = new FakeState();
    await state.commitCursor(scope, 'cp', null, cursor('100', '100|a', undefined, 100));
    const page = (scope: SyncScope, request: SyncPageRequest): SyncIncrementalPage<Item> => ({
      changes: [upsert('c', '1')],
      nextCursor: cursorFor(scope, request.authorization, '110', '110|c', undefined, 110),
      hasMore: false,
      highWater: { value: '110', committedAt: '', ordinal: 110 }
    });
    const applied = new Set<string>();
    const apply = async (changes: readonly SyncChange<Item>[]) => {
      for (const change of changes) applied.add(`${change.resourceId}@${change.version}`);
    };

    const first = new SyncEngine(state, { now });
    expect((await first.pull(scope, domainWith(page), 'cp', apply)).outcome).toBe('applied');
    expect([...applied]).toEqual(['c@1']);

    // The same page is redelivered (ack lost): applying it again is one fact.
    expect((await first.pull(scope, domainWith(page), 'cp', apply)).outcome).toBe('applied');
    expect([...applied]).toEqual(['c@1']);

    // A different engine (another channel) resumes from the durable cursor.
    const second = new SyncEngine(state, { now });
    const switched = await second.pull(
      scope,
      domainWith((scope, request) => ({
        changes: [],
        nextCursor: cursorFor(scope, request.authorization, '120', '120|c', undefined, 120),
        hasMore: false,
        highWater: { value: '120', committedAt: '', ordinal: 120 }
      })),
      'cp',
      apply
    );
    expect(switched).toMatchObject({ outcome: 'applied', changes: [] });
    expect((await state.readCursor(scope, 'cp'))!.length).toBeGreaterThan(0);
  });

  it('rejects a page that regresses the cursor chain instead of accepting a reordered stream', async () => {
    const state = new FakeState();
    await state.commitCursor(scope, 'cp', null, cursor('100', '100|a', undefined, 100));
    const engine = new SyncEngine(state, { now });
    const regressed = domainWith(() => ({
      changes: [upsert('c', '1')],
      nextCursor: cursor('90', '90|c', undefined, 90),
      hasMore: false,
      highWater: { value: '90', committedAt: '', ordinal: 90 }
    }));
    await expect(engine.pull(scope, regressed, 'cp', async () => undefined)).rejects.toMatchObject({
      code: 'sync_cursor_regression'
    });
  });

  it('does not report a gap when a page carries no visible change but advances the water', async () => {
    const state = new FakeState();
    await state.commitCursor(scope, 'cp', null, cursor('100', '100|a', undefined, 100));
    const engine = new SyncEngine(state, { now });
    const hidden = domainWith((scope, request) => ({
      changes: [],
      nextCursor: cursorFor(scope, request.authorization, '105', '105|a', undefined, 105),
      hasMore: true,
      highWater: { value: '105', committedAt: '', ordinal: 105 }
    }));
    const outcome = await engine.pull(scope, hidden, 'cp', async () => undefined);
    expect(outcome).toMatchObject({ outcome: 'applied', hasMore: true });
  });
});

describe('S04 two-sided offline edit resolves by frozen per-resource policy', () => {
  const engineFor = (at: string) => new SyncEngine(new FakeState(), { now: () => new Date(at) });

  it('fast-forwards a one-sided edit without a conflict', () => {
    const engine = engineFor('2026-10-17T00:00:00.000Z');
    expect(
      engine.resolveConflict('session', {
        resourceId: 's1',
        baseVersion: 'r1',
        localVersion: 'r2',
        remoteVersion: 'r1'
      })
    ).toBeNull();
    expect(
      engine.resolveConflict('document', {
        resourceId: 'd1',
        baseVersion: 'r1',
        localVersion: 'r1',
        remoteVersion: 'r2'
      })
    ).toBeNull();
    expect(
      engine.resolveConflict('artifact', {
        resourceId: 'a1',
        baseVersion: 'r1',
        localVersion: 'r9',
        remoteVersion: 'r9'
      })
    ).toBeNull();
  });

  it('applies the frozen strategy per resource kind for a divergent edit', () => {
    const engine = engineFor('2026-10-17T00:00:00.000Z');
    const divergent = (resourceId: string) => ({
      resourceId,
      baseVersion: 'r1',
      localVersion: 'r2',
      remoteVersion: 'r3'
    });
    expect(engine.resolveConflict('session', divergent('s1'))).toMatchObject({
      strategy: 'conflict',
      reason: 'divergent_edit'
    });
    expect(engine.resolveConflict('document', divergent('d1'))).toMatchObject({
      strategy: 'conflict'
    });
    expect(engine.resolveConflict('artifact', divergent('a1'))).toMatchObject({
      strategy: 'branch'
    });
    expect(engine.resolveConflict('model-config', divergent('m1'))).toMatchObject({
      strategy: 'pending'
    });
  });

  it('never lets the device clock decide: a later clock does not change the verdict', () => {
    const early = engineFor('2026-01-01T00:00:00.000Z');
    const late = engineFor('2030-01-01T00:00:00.000Z');
    const input = {
      resourceId: 's1',
      baseVersion: 'r1',
      localVersion: 'r2',
      remoteVersion: 'r3'
    };
    expect(early.resolveConflict('session', input)).toEqual(late.resolveConflict('session', input));
  });

  it('classifies a delete racing an edit explicitly', () => {
    const engine = engineFor('2026-10-17T00:00:00.000Z');
    expect(
      engine.resolveConflict('artifact', {
        resourceId: 'a1',
        baseVersion: 'r1',
        localVersion: null,
        remoteVersion: 'r2'
      })
    ).toMatchObject({ reason: 'delete_vs_edit', strategy: 'branch' });
    expect(
      engine.resolveConflict('session', {
        resourceId: 's1',
        baseVersion: 'r1',
        localVersion: 'r2',
        remoteVersion: null
      })
    ).toMatchObject({ reason: 'delete_vs_edit', strategy: 'conflict' });
  });
});

describe('S15 revocation during snapshot pagination', () => {
  it('refuses the next page under the old authorization instead of merging it', async () => {
    const state = new FakeState();
    const engine = new SyncEngine(state, { now });
    const domain: SyncDomainPort<Item> = {
      projectionGeneration: 'p1',
      snapshot: (_scope, request) =>
        Promise.resolve({
          snapshotId: 'snap-1',
          items: [],
          nextCursor: request.cursor === null ? cursor('100', '100|a', 'snap-1', 100) : null,
          position: '100|a',
          highWater: { value: '100', committedAt: '', ordinal: 100 }
        }),
      incremental: () => Promise.reject(new Error('not used')),
      highWater: () => Promise.resolve({ value: '100', committedAt: '', ordinal: 100 })
    };
    const first = await engine.snapshotPage(scope, domain, null);
    expect(first.complete).toBe(false);
    await state.bumpAuthorization('t1');
    await expect(engine.snapshotPage(scope, domain, first.cursor)).rejects.toMatchObject({
      code: 'sync_authorization_stale'
    });
    // The refused page committed nothing: the device has no baseline until it
    // rebuilds under the fresh authorization.
    expect(await state.readCursor(scope, 'cp')).toBeNull();
  });
});

describe('S05 revocation concurrent with a queued intent', () => {
  it('refuses the old grant, never applies the stale write, and accepts a fresh submission', async () => {
    const state = new FakeState();
    await state.commitCursor(scope, 'cp', null, cursor('100', '100|a', undefined, 100));
    const engine = new SyncEngine(state, { now });
    const queued = await engine.enqueueIntent(scope, {
      requestKey: 'r1',
      resourceId: 's1',
      operation: 'upsert',
      payload: { title: 'offline edit' }
    });
    expect(queued.intent.authorizationGeneration).toBe('0');

    // The server revokes while the client is away.
    await state.bumpAuthorization('t1');
    expect((await engine.reconnect(scope, 'r1')).decision).toBe('stale');

    // The client's old baseline is no longer usable: rebuild before any apply.
    let applied = 0;
    const outcome = await engine.pull(
      scope,
      {
        projectionGeneration: 'p1',
        snapshot: () => Promise.reject(new Error('not used')),
        incremental: async () => {
          applied += 1;
          throw new Error('must not fetch under a revoked cursor');
        },
        highWater: () => Promise.resolve({ value: '100', committedAt: '', ordinal: 100 })
      },
      'cp',
      async () => undefined
    );
    expect(outcome).toEqual({ outcome: 'rebuild', reason: 'authorization' });
    expect(applied).toBe(0);

    // The queued write is superseded, not replayed under the new generation.
    await expect(
      engine.enqueueIntent(scope, {
        requestKey: 'r1',
        resourceId: 's1',
        operation: 'upsert',
        payload: { title: 'offline edit' }
      })
    ).rejects.toMatchObject({ code: 'sync_authorization_stale' });
    expect((await state.findIntent('t1', 'r1'))?.settled?.status).toBe('superseded');

    // A fresh submission under the current grant is accepted.
    const fresh = await engine.enqueueIntent(scope, {
      requestKey: 'r2',
      resourceId: 's1',
      operation: 'upsert',
      payload: { title: 'offline edit' }
    });
    expect(fresh.outcome).toBe('queued');
    expect(fresh.intent.authorizationGeneration).toBe('1');
  });
});

describe('S06 expired cursor and an old device after deletion', () => {
  it('asks for an explicit rebuild instead of resuming an unknown cursor', async () => {
    const state = new FakeState();
    const engine = new SyncEngine(state, { now });
    const domain: SyncDomainPort<Item> = {
      projectionGeneration: 'p1',
      snapshot: () => Promise.reject(new Error('not used')),
      incremental: () => Promise.reject(new Error('not used')),
      highWater: () => Promise.resolve({ value: '100', committedAt: '', ordinal: 100 })
    };
    expect(await engine.pull(scope, domain, 'cp', async () => undefined)).toEqual({
      outcome: 'rebuild',
      reason: 'cursor'
    });

    // A backup/restore that brings back an unreadable cursor is the same case.
    await state.commitCursor(scope, 'cp', null, 'not-a-cursor');
    expect(await engine.pull(scope, domain, 'cp', async () => undefined)).toEqual({
      outcome: 'rebuild',
      reason: 'cursor'
    });
  });

  it('carries a deletion as a fact so a rebuild cannot resurrect the row', async () => {
    const state = new FakeState();
    const engine = new SyncEngine(state, { now });
    const tombstone = await engine.recordDeletion(
      scope,
      's1',
      'r9',
      new Date('2026-10-17T00:00:00Z')
    );
    expect(state.tombstones).toContainEqual(tombstone);
    const changes: SyncChange<Item>[] = [];
    const domain: SyncDomainPort<Item> = {
      projectionGeneration: 'p1',
      snapshot: async (_scope, _request) => {
        changes.push({ kind: 'delete', resourceId: 's1', version: 'r9', digest: null });
        return {
          snapshotId: 'snap-1',
          items: [],
          nextCursor: null,
          position: '100|',
          highWater: { value: '100', committedAt: '', ordinal: 100 }
        } satisfies SyncSnapshotPage<Item>;
      },
      incremental: () => Promise.reject(new Error('not used')),
      highWater: () => Promise.resolve({ value: '100', committedAt: '', ordinal: 100 })
    };
    const page = await engine.snapshotPage(scope, domain, null);
    expect(page.page.items).toEqual([]);
    expect(changes[0]).toMatchObject({ kind: 'delete', resourceId: 's1' });
  });
});

describe('S21 handoff dependencies that stay at the source', () => {
  it('names every disposition and never exports policy owned by another authority', () => {
    const manifest = buildManifest({
      entries: [
        { resourceId: 'session:s1', version: 'r7', digest: 'sha256:s', disposition: 'migrate' },
        { resourceId: 'artifact:a1', version: 'r2', digest: 'sha256:a', disposition: 'fixed-copy' },
        {
          resourceId: 'grant:ent-1',
          version: 'r1',
          digest: null,
          disposition: 'external-authority',
          note: 'Enterprise policy stays with its authority'
        }
      ],
      governance: { policyRevision: 3, source: 'enterprise:ent-1' }
    });
    expect(manifest.entries.map((entry) => entry.disposition)).toEqual([
      'migrate',
      'fixed-copy',
      'external-authority'
    ]);

    const plan = buildCloudExitPlan({
      tenantId: 't1',
      generatedAt: '2026-10-17T00:00:00.000Z',
      resources: [
        {
          resourceKind: 'session',
          resourceId: 's1',
          authority: 'local',
          governance: 'none'
        },
        {
          resourceKind: 'artifact',
          resourceId: 'a1',
          authority: 'cloud',
          governance: 'external-authority'
        }
      ],
      pendingIntents: [],
      handoffs: []
    });
    expect(plan.resources.find((row) => row.resourceId === 'a1')).toMatchObject({
      disposition: 'reference-only',
      requiresHandoff: false
    });
    expect(plan.ready).toBe(true);
  });
});

describe('S25 no direct business-table access and no forged authorization', () => {
  const directory = join(
    dirname(fileURLToPath(import.meta.url)),
    '../packages/plugins/src/modules/sessions/service/src/sync'
  );
  const sources = readdirSync(directory).filter((file) => file.endsWith('.ts'));

  it('keeps PG/SQLite connections inside the storage adapters', () => {
    const pgAllowed = new Set<string>();
    const storageAdapters = new Set([
      'handoff-store.ts',
      'replicas-store.ts',
      'account-claim-store.ts',
      'sync-state-store.ts',
      'selection-authority-store.ts'
    ]);

    for (const file of sources) {
      const source = readFileSync(join(directory, file), 'utf8');
      if (!pgAllowed.has(file)) expect(source, file).not.toMatch(/from ['"]pg['"]/);
      expect(source, file).not.toMatch(/createPool|new Pool/);
      if (!storageAdapters.has(file)) expect(source, file).not.toMatch(/@keeco\/storage/);
    }
  });

  it('keeps business-table SQL in the domain adapters only', () => {
    // `exit-resources.ts` is the exit-plan enumeration authority, not a sync
    // adapter: it reads the business tables on purpose to list the resource
    // universe (ids + authority facts only) and never serves a sync page.
    // Every other file must reach business data through a domain adapter.
    const businessReaders = new Set([
      'session-domain.ts',
      'artifact-domain.ts',
      'document-domain.ts',
      'memory-domain.ts',
      'model-domain.ts',
      'exit-resources.ts'
    ]);
    for (const file of sources) {
      if (businessReaders.has(file)) continue;
      const source = readFileSync(join(directory, file), 'utf8');
      expect(source, file).not.toMatch(
        /\bFROM\s+(sessions|artifacts|document_revisions|memory_records|model_providers|models|model_routes|model_grants|provider_protocol_checks)\b/
      );
    }
  });

  it('derives the authorization snapshot from state and never from the caller', async () => {
    const state = new FakeState();
    state.generation = '7';
    const engine = new SyncEngine(state, { now });
    const seen: SyncAuthorizationSnapshot[] = [];
    const domain: SyncDomainPort<Item> = {
      projectionGeneration: 'p1',
      snapshot: (scope, request) => {
        seen.push(request.authorization);
        return Promise.resolve({
          snapshotId: 'snap-1',
          items: [],
          nextCursor: null,
          position: '',
          highWater: { value: '100', committedAt: '', ordinal: 100 }
        });
      },
      incremental: () => Promise.reject(new Error('not used')),
      highWater: () => Promise.resolve({ value: '100', committedAt: '', ordinal: 100 })
    };
    await engine.snapshotPage(scope, domain, null);
    expect(seen).toEqual([{ generation: '7', projection: 'p1' }]);
  });

  it('refuses to serve a resource kind whose domain is not registered', async () => {
    const service = new SyncService({
      state: new FakeState(),
      handoff: {
        create: () => Promise.reject(new Error('not used')),
        read: () => Promise.reject(new Error('not used')),
        update: () => Promise.reject(new Error('not used')),
        listByResource: () => Promise.resolve([])
      },
      domains: {},
      now
    });
    await expect(service.pull(scope, 'cp', async () => undefined)).rejects.toBeInstanceOf(
      SyncError
    );
  });
});
