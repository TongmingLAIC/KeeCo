import { ensureTestLocalOwner, seedLegacyLocalAccount } from './helpers/local-owner.js';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { newEntityId } from '@keeco/ids';
import { SqliteDatabase } from '@keeco/storage/local';
import { meetingPartsSqliteMigration } from '../packages/plugins/src/modules/meeting/parts.js';
import { createSqliteMeetingStore } from '@keeco/plugins/meeting';
import { authorizeMeetingResearch } from '../packages/agent-runtime/src/store/meeting-research-authorization.js';
import {
  emptyMeetingDraft,
  meetingDigestSchema,
  meetingSnapshot,
  mergeMeetingSnapshot,
  type SessionMeeting
} from '@keeco/contracts';

it.each([false, true])(
  'migrates complete legacy parts atomically (invalid=%s)',
  async (invalid) => {
    const root = await mkdtemp(join(tmpdir(), 'keeco-meeting-parts-'));
    const db = await SqliteDatabase.open(join(root, 'parts.sqlite'));
    try {
      const id = newEntityId();
      const source = { position: 1, elapsedMs: 100, text: 'Stored transcript persistence fixture' };
      const revision = {
        revision: 1,
        callId: 'existing-call-reference',
        through: 1,
        digest: { notes: [] }
      };
      const body = {
        sources: invalid ? [source, source] : [source],
        revisions: [revision],
        _researchDelivery: { attempts: 2 },
        audioIds: [newEntityId()]
      };
      await db.query(
        'CREATE TABLE session_meetings(session_id TEXT PRIMARY KEY,body TEXT NOT NULL)'
      );
      await db.query('INSERT INTO session_meetings VALUES(?,?)', [id, JSON.stringify(body)]);
      if (invalid) {
        await expect(
          db.migrate('meeting-parts-check', 1, meetingPartsSqliteMigration)
        ).rejects.toThrow();
        expect(
          JSON.parse(String((await db.query('SELECT body FROM session_meetings')).rows[0]!.body))
        ).toEqual(body);
        expect(
          (await db.query("SELECT name FROM sqlite_master WHERE name='session_meeting_sources'"))
            .rows
        ).toEqual([]);
      } else {
        await db.migrate('meeting-parts-check', 1, meetingPartsSqliteMigration);
        expect(
          JSON.parse(
            String((await db.query('SELECT body FROM session_meeting_sources')).rows[0]!.body)
          )
        ).toEqual(source);
        expect(
          JSON.parse(
            String((await db.query('SELECT body FROM session_meeting_revisions')).rows[0]!.body)
          )
        ).toEqual(revision);
        expect(
          JSON.parse(String((await db.query('SELECT body FROM session_meetings')).rows[0]!.body))
        ).toEqual({ ...body, sources: [], revisions: [] });
      }
    } finally {
      await db.close();
      await rm(root, { recursive: true, force: true });
    }
  }
);

it('appends sources without rewriting earlier evidence and restores them after reopening SQLite', async () => {
  const root = await mkdtemp(join(tmpdir(), 'keeco-meeting-append-'));
  const db = await SqliteDatabase.open(join(root, 'parts.sqlite'));
  try {
    const accountId = await seedLegacyLocalAccount(db);
    const { ownerId } = await ensureTestLocalOwner(db);
    const store = await createSqliteMeetingStore(db);
    await db.query(
      "CREATE TRIGGER immutable_meeting_sources BEFORE UPDATE ON session_meeting_sources BEGIN SELECT RAISE(ABORT,'source_rewrite'); END"
    );
    const record: SessionMeeting = {
      ...emptyMeetingDraft(),
      id: newEntityId(),
      sessionId: newEntityId(),
      status: 'ended',
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      analysis: 'idle',
      error: '',
      audioIds: [],
      feedback: []
    };
    await store.save(ownerId, record);
    const size = Number(
      (await db.query('SELECT length(body) AS size FROM session_meetings')).rows[0]!.size
    );
    for (let position = 1; position <= 30; position++) {
      record.sources.push({
        position,
        elapsedMs: position * 1000,
        text: 'Persistent evidence '.repeat(100)
      });
      await store.coordinate(record.sessionId, (tx) => tx.save(ownerId, record));
    }
    expect(
      Number((await db.query('SELECT length(body) AS size FROM session_meetings')).rows[0]!.size)
    ).toBeLessThan(size + 100);
    expect(
      Number(
        (await db.query('SELECT count(*) AS count FROM session_meeting_sources')).rows[0]!.count
      )
    ).toBe(30);
    const delta = meetingSnapshot({ meeting: record }, { afterSource: 29, meetingId: record.id });
    expect(delta.meeting?.sources).toEqual(record.sources.slice(29));
    expect(
      mergeMeetingSnapshot({ ...record, sources: record.sources.slice(0, 29) }, delta)?.sources
    ).toEqual(record.sources);
    expect(() =>
      mergeMeetingSnapshot({ ...record, sources: record.sources.slice(0, 28) }, delta)
    ).toThrow('缺口');
    expect(
      meetingSnapshot({ meeting: record }, { afterSource: 29, meetingId: newEntityId() })
        .sourceOffset
    ).toBe(0);
    expect(
      meetingSnapshot({ meeting: record }, { afterSource: 31, meetingId: record.id }).sourceOffset
    ).toBe(0);
    record.revision = 1;
    const revision = {
      revision: 1,
      at: record.updatedAt,
      runId: newEntityId(),
      callId: 'stored-call-reference',
      modelId: 'persistence-only',
      through: 30,
      final: false,
      digest: meetingDigestSchema.parse({
        notes: [],
        overview: [],
        decisions: [],
        actions: [],
        questions: []
      }),
      captureIssues: []
    };
    record.revisions = [revision];
    await store.save(ownerId, record);
    expect((await store.read(record.sessionId, { history: false }))?.meeting.revisions).toEqual([]);
    expect(await store.revisionForCall(record.sessionId, revision.runId, revision.callId)).toEqual(
      revision
    );
    await store.save(ownerId, { ...record, revisions: [] });
    expect((await store.read(record.sessionId))?.meeting.revisions).toEqual([revision]);
    record.finalized = true;
    record.processedThrough = 30;
    record.research = { enabled: true, epoch: 1 };
    await store.save(ownerId, record);
    await db.query(
      'CREATE TABLE session_inputs(session_id TEXT,input_seq INTEGER,actor_type TEXT,actor_id TEXT,authority_ceiling TEXT)'
    );
    const basis = { ownerId, meetingId: record.id, revision: 1, through: 30, epoch: 1 };
    await db.query('INSERT INTO session_inputs VALUES(?,?,?,?,?)', [
      record.sessionId,
      1,
      'service',
      'meeting-research',
      JSON.stringify({ meetingResearch: basis })
    ]);
    const query = async (sql: string, params: (string | number)[]) =>
      (await db.query(sql, params)).rows;
    expect(await authorizeMeetingResearch(query, 'owner', record.sessionId, 1, 'ask')).toBe(true);
    const { ownerId: currentOwner, ...fields } = basis;
    const historical = JSON.stringify({ meetingResearch: { ...fields, accountId } });
    await db.query('UPDATE session_inputs SET authority_ceiling=?', [historical]);
    expect(await authorizeMeetingResearch(query, 'owner', record.sessionId, 1, 'ask')).toBe(true);
    expect((await db.query('SELECT authority_ceiling FROM session_inputs')).rows).toEqual([
      { authority_ceiling: historical }
    ]);
    await db.query('DELETE FROM host_owner_legacy_accounts WHERE owner_id=? AND account_id=?', [
      currentOwner,
      accountId
    ]);
    expect(await authorizeMeetingResearch(query, 'owner', record.sessionId, 1, 'ask')).toBe(false);
    await db.query('UPDATE session_inputs SET authority_ceiling=?', [
      JSON.stringify({ meetingResearch: basis })
    ]);
    record.research.epoch = 2;
    await store.save(ownerId, record);
    expect(await authorizeMeetingResearch(query, 'owner', record.sessionId, 1, 'ask')).toBe(false);
    // Older versions incremented revision without archiving every snapshot.
    await store.save(ownerId, { ...record, revision: 5, revisions: [] });
    await expect(store.save(ownerId, record)).rejects.toThrow('meeting_snapshot_stale');
    record.revision = 6;
    record.revisions = [{ ...revision, revision: 6, callId: 'new-after-legacy-gap' }];
    await store.save(ownerId, record);
    expect(
      (await store.read(record.sessionId))?.meeting.revisions?.map((item) => item.revision)
    ).toEqual([1, 6]);
    const reopened = await createSqliteMeetingStore(db);
    expect((await reopened.read(record.sessionId))?.meeting.sources).toEqual(record.sources);
    const stale = { ...record, sources: record.sources.slice(0, 2) };
    await expect(store.save(ownerId, stale)).rejects.toThrow('meeting_snapshot_stale');
    await expect(store.save(newEntityId(), record)).rejects.toThrow();
    expect((await store.read(record.sessionId))?.subjectId).toBe(ownerId);
    expect((await store.read(record.sessionId))?.meeting.sources).toHaveLength(30);
  } finally {
    await db.close();
    await rm(root, { recursive: true, force: true });
  }
});
