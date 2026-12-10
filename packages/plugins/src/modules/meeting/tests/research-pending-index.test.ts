import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { SessionMeeting } from '@keeco/contracts';
import { newEntityId } from '@keeco/ids';
import { SqliteDatabase } from '@keeco/storage/local';
import { openSqliteLocalOwnerStore } from '@keeco/identity';
import { applyMeetingSchema } from '@keeco/local-schema';
import { createMeetingStore, meetingResearchDueAt } from '@keeco/plugins/meeting';
import { sqliteEngine } from '@keeco/storage/driver';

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

describe('session_meetings research delivery columns', () => {
  const cleanups: (() => Promise<void>)[] = [];

  afterEach(async () => {
    for (const fn of cleanups.splice(0).reverse()) await fn();
  });

  it('derives the columns of stored meetings, keeps them in step and selects only due meetings', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'keeco-meeting-idx-'));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    const db = await SqliteDatabase.open(join(dir, 'meetings.sqlite'));
    cleanups.push(() => db.close());

    const owner = await (
      await openSqliteLocalOwnerStore(db, {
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
    const beforeColumns = vi
      .spyOn(db, 'migrate')
      .mockImplementation(async (domain, version, steps) => {
        if (domain !== 'session-meetings' || version !== 5) await migrate(domain, version, steps);
      });
    await applyMeetingSchema(db);
    beforeColumns.mockRestore();
    const readMigrations = async () =>
      (
        await db.query(
          "SELECT version, checksum FROM keeco_domain_migrations WHERE domain='session-meetings' ORDER BY version"
        )
      ).rows;
    const legacyMigrations = await readMigrations();
    expect(legacyMigrations.map((row) => row['version'])).toEqual([1, 2, 3, 4]);
    expect(legacyMigrations[3]?.['checksum']).toBe(
      'b48564654f8cdc14ee894fc538fb86d705387745d0d58bc31e1ad62f212561e8'
    );

    const deliveryActor = {
      tenantId: owner.tenantId,
      userId: owner.userId,
      ownerId: owner.ownerId
    };
    const delivery = (nextAttemptAt: string) => ({
      actor: deliveryActor,
      nextAttemptAt,
      attempts: 0
    });
    const due = sampleMeeting(newEntityId());
    const future = sampleMeeting(newEntityId(), { createdAt: '2026-11-25T00:00:00.000Z' });
    const disabled = sampleMeeting(newEntityId(), { research: { enabled: false, epoch: 1 } });
    const submitted = sampleMeeting(newEntityId(), {
      research: {
        enabled: true,
        epoch: 1,
        task: {
          submissionToken: 'token',
          modelId: 'model',
          inputId: newEntityId(),
          basis: {
            ownerId: owner.ownerId,
            meetingId: newEntityId(),
            revision: 1,
            through: 1,
            epoch: 1
          }
        }
      }
    });
    const legacy = [
      { ...due, _researchDelivery: delivery('2026-11-24T01:00:00.000Z') },
      { ...future, _researchDelivery: delivery('2026-11-24T03:00:00.000Z') },
      { ...disabled, _researchDelivery: delivery('2026-11-24T01:00:00.000Z') },
      { ...submitted, _researchDelivery: delivery('2026-11-24T01:00:00.000Z') }
    ];
    for (const body of legacy)
      await db.query('INSERT INTO session_meetings(session_id,owner_id,body) VALUES(?,?,?)', [
        body.sessionId,
        owner.ownerId,
        JSON.stringify(body)
      ]);
    const stored = async () =>
      (
        await db.query(
          'SELECT session_id,owner_id,body,research_enabled,created_at,research_due_at FROM session_meetings ORDER BY session_id'
        )
      ).rows;

    await applyMeetingSchema(db);
    const store = createMeetingStore(sqliteEngine(db));
    await applyMeetingSchema(db);
    const migrations = await readMigrations();
    expect(migrations.map((row) => row['version'])).toEqual([1, 2, 3, 4, 5]);
    expect(migrations.slice(0, 4)).toEqual(legacyMigrations);
    expect(await stored()).toEqual(
      legacy
        .map((body) => ({
          session_id: body.sessionId,
          owner_id: owner.ownerId,
          body: JSON.stringify(body),
          research_enabled: body.research?.enabled ? 1 : 0,
          created_at: body.createdAt,
          research_due_at: meetingResearchDueAt(body)
        }))
        .sort((a, b) => a.session_id.localeCompare(b.session_id))
    );
    expect(legacy.map(meetingResearchDueAt)).toEqual([
      '2026-11-24T01:00:00.000Z',
      '2026-11-24T03:00:00.000Z',
      null,
      null
    ]);

    const query = vi.spyOn(db, 'query');
    expect(await store.pendingResearch('2026-11-24T02:00:00.000Z', 10)).toEqual([due.sessionId]);
    const [sql, params] = query.mock.calls[0]!;
    query.mockRestore();
    const plan = await db.query(`EXPLAIN QUERY PLAN ${sql}`, params);
    const planText = plan.rows.map((row) => String(row.detail)).join(' | ');
    expect(planText).toContain('USING COVERING INDEX session_meetings_research_due');
    expect(planText).not.toContain('USE TEMP B-TREE FOR ORDER BY');

    // A save that names no delivery keeps the recorded one; the columns follow every write.
    expect(await store.delivery(future.sessionId)).toEqual(delivery('2026-11-24T03:00:00.000Z'));
    await store.save(owner.ownerId, { ...future, durationMs: 61_000 });
    expect(await store.delivery(future.sessionId)).toEqual(delivery('2026-11-24T03:00:00.000Z'));
    await store.saveDelivery(future.sessionId, delivery('2026-11-24T01:30:00.000Z'));
    expect(await store.pendingResearch('2026-11-24T02:00:00.000Z', 10)).toEqual([
      due.sessionId,
      future.sessionId
    ]);
    await store.save(owner.ownerId, { ...due, research: { enabled: false, epoch: 2 } });
    await store.save(owner.ownerId, { ...future, durationMs: 61_000 }, null);
    expect(await store.pendingResearch('2026-11-24T02:00:00.000Z', 10)).toEqual([]);
    for (const row of await stored()) {
      const body = JSON.parse(String(row['body'])) as SessionMeeting;
      expect(row).toMatchObject({
        research_enabled: body.research?.enabled ? 1 : 0,
        created_at: body.createdAt,
        research_due_at: meetingResearchDueAt(body)
      });
    }

    const mine = async (all: boolean, time = {}) =>
      (await store.list(owner.ownerId, undefined, 10, all, time)).map((item) => item.sessionId);
    const descending = (ids: string[]) => [...ids].sort().reverse();
    expect(await mine(true)).toEqual(descending(legacy.map((body) => body.sessionId)));
    expect(await mine(false)).toEqual(descending([future.sessionId, submitted.sessionId]));
    expect(await mine(true, { from: '2026-11-25T00:00:00.000Z' })).toEqual([future.sessionId]);
    expect(await mine(true, { until: '2026-11-25T00:00:00.000Z' })).toEqual(
      descending([due.sessionId, disabled.sessionId, submitted.sessionId])
    );
    expect(await store.list(newEntityId(), undefined, 10, true)).toEqual([]);
    await expect(store.save(newEntityId(), { ...due, durationMs: 62_000 })).rejects.toThrow(
      'meeting_owner_mismatch'
    );
    expect((await store.read(due.sessionId))?.subjectId).toBe(owner.ownerId);
  });
});
