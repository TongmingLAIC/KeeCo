import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { SessionMeeting } from '@keeco/contracts';
import { newEntityId } from '@keeco/ids';
import { SqliteDatabase } from '@keeco/storage/local';
import { SqliteLocalOwnerStore } from '@keeco/identity';
import { createSqliteMeetingStore } from '@keeco/plugins/meeting';

function sampleMeeting(sessionId: string, overrides: Partial<SessionMeeting> = {}): SessionMeeting {
  return {
    version: 1,
    id: newEntityId(),
    sessionId,
    status: 'ended',
    createdAt: '2026-11-24T00:00:00.000Z',
    updatedAt: '2026-11-24T00:05:00.000Z',
    analysis: 'idle',
    error: '',
    audioIds: [],
    sources: [],
    durationMs: 60_000,
    processedThrough: 1,
    revision: 1,
    finalized: true,
    feedback: [],
    digest: {
      overview: [],
      notes: [],
      decisions: [],
      actions: [],
      questions: [{ text: 'Open question?', sources: [1] }],
      requirements: [],
      issues: [],
      risks: []
    },
    research: { enabled: true, epoch: 1 },
    ...overrides
  };
}

describe('session_meetings partial research delivery index', () => {
  const cleanups: (() => Promise<void>)[] = [];

  afterEach(async () => {
    for (const fn of cleanups.splice(0).reverse()) await fn();
  });

  it('indexes pending research deliveries and selects only due meetings', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'keeco-meeting-idx-'));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    const db = await SqliteDatabase.open(join(dir, 'meetings.sqlite'));
    cleanups.push(() => db.close());

    const owner = await (
      await SqliteLocalOwnerStore.open(db, {
        deviceName: 'Test',
        sessionTtlMs: 60_000,
        sealer: {
          activeKeyId: async () => 'k1',
          seal: async (text) => text,
          unseal: async (text) => text
        }
      })
    ).ensure();

    const migrate = db.migrate.bind(db);
    const beforeIndex = vi
      .spyOn(db, 'migrate')
      .mockImplementation(async (domain, version, steps) => {
        if (domain !== 'session-meetings' || version !== 4) await migrate(domain, version, steps);
      });
    const legacyStore = await createSqliteMeetingStore(db);
    beforeIndex.mockRestore();
    const readMigrations = async () =>
      (
        await db.query(
          "SELECT version, checksum FROM keeco_domain_migrations WHERE domain='session-meetings' ORDER BY version"
        )
      ).rows;
    const legacyMigrations = await readMigrations();
    expect(legacyMigrations.map((row) => row['version'])).toEqual([1, 2, 3]);

    const dueSessionId = newEntityId();
    const futureSessionId = newEntityId();
    const disabledSessionId = newEntityId();
    const deliveryActor = {
      tenantId: owner.tenantId,
      userId: owner.userId,
      ownerId: owner.ownerId
    };

    await legacyStore.save(owner.ownerId, sampleMeeting(dueSessionId), {
      actor: deliveryActor,
      nextAttemptAt: '2026-11-24T01:00:00.000Z',
      attempts: 0
    });
    await legacyStore.save(owner.ownerId, sampleMeeting(futureSessionId), {
      actor: deliveryActor,
      nextAttemptAt: '2026-11-24T03:00:00.000Z',
      attempts: 0
    });
    await legacyStore.save(
      owner.ownerId,
      sampleMeeting(disabledSessionId, { research: { enabled: false, epoch: 1 } }),
      null
    );

    const store = await createSqliteMeetingStore(db);
    await createSqliteMeetingStore(db);
    const migrations = await readMigrations();
    expect(migrations.map((row) => row['version'])).toEqual([1, 2, 3, 4]);
    expect(migrations.slice(0, 3)).toEqual(legacyMigrations);

    const query = vi.spyOn(db, 'query');
    const due = await store.pendingResearch('2026-11-24T02:00:00.000Z', 10);
    expect(due).toEqual([dueSessionId]);
    const [sql, params] = query.mock.calls[0]!;
    query.mockRestore();
    const plan = await db.query(`EXPLAIN QUERY PLAN ${sql}`, params);
    const planText = plan.rows.map((row) => String(row.detail)).join(' | ');
    expect(planText).toContain('USING INDEX session_meetings_research_pending');
    expect(planText).not.toContain('USE TEMP B-TREE FOR ORDER BY');
  });
});
