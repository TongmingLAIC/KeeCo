import { StorageEngineError, defineTable, type StorageEngine } from '@keeco/storage/driver';
import type { SessionMeeting } from '@keeco/contracts';
import { publicMeeting, type MeetingStore, type MeetingResearchDelivery } from './store.js';
import { splitMeetingParts } from './parts.js';

export const sessionMeetingsTable = defineTable({
  name: 'session_meetings',
  columns: {
    session_id: { type: 'text', primaryKey: true },
    owner_id: { type: 'text' },
    body: { type: 'json' },
    research_enabled: { type: 'boolean' },
    created_at: { type: 'text', nullable: true },
    research_due_at: { type: 'text', nullable: true }
  }
});

export const sessionMeetingCallsTable = defineTable({
  name: 'session_meeting_calls',
  columns: {
    id: { type: 'text', primaryKey: true },
    session_id: { type: 'text' },
    owner_id: { type: 'text' },
    model_id: { type: 'text' },
    through_position: { type: 'integer' },
    final: { type: 'boolean' },
    status: { type: 'text' },
    model_fingerprint: { type: 'text', nullable: true },
    usage: { type: 'json', nullable: true },
    created_at: { type: 'timestamp' },
    finished_at: { type: 'timestamp', nullable: true }
  }
});

export const sessionMeetingSourcesTable = defineTable({
  name: 'session_meeting_sources',
  columns: {
    session_id: { type: 'text' },
    position: { type: 'integer' },
    body: { type: 'json' }
  },
  unique: [['session_id', 'position']]
});

export const sessionMeetingRevisionsTable = defineTable({
  name: 'session_meeting_revisions',
  columns: {
    session_id: { type: 'text' },
    revision: { type: 'integer' },
    body: { type: 'json' }
  },
  unique: [['session_id', 'revision']]
});

type StoredMeeting = SessionMeeting & { _researchDelivery?: MeetingResearchDelivery | null };
type Revision = NonNullable<SessionMeeting['revisions']>[number];

/**
 * The instant a finalized meeting's follow-up is next due for delivery, or
 * null when nothing is owed: research is off, there is no question, no
 * delivery is recorded, or the submitted task still matches the meeting.
 */
export function meetingResearchDueAt(body: StoredMeeting): string | null {
  const task = body.research?.task;
  const due =
    body.research?.enabled === true &&
    body.finalized === true &&
    body.status === 'ended' &&
    Array.isArray(body.digest?.questions) &&
    body.digest.questions.length > 0 &&
    (task?.inputId == null ||
      task.basis?.revision !== body.revision ||
      task.basis?.epoch !== body.research.epoch);
  return due ? (body._researchDelivery?.nextAttemptAt ?? null) : null;
}

/** `research_enabled`, `created_at` and `research_due_at` repeat the body so that listing and recovery compare columns. */
function columns(body: StoredMeeting): [number, string | null, string | null] {
  return [
    body.research?.enabled === true ? 1 : 0,
    typeof body.createdAt === 'string' ? body.createdAt : null,
    meetingResearchDueAt(body)
  ];
}

export interface MeetingStoreOptions {
  /**
   * A host whose processes come and go independently has no single start at
   * which to fail an analysis that died with its process, so the store does
   * it whenever the meeting is next coordinated.
   */
  readonly failAbandonedAnalysis?: boolean;
}

/**
 * The meeting store of every host; the host supplies the engine. Every write
 * to a meeting runs under `meeting:<session>`, and a meeting only ever changes
 * for the owner it was created for.
 */
export function createMeetingStore(
  engine: StorageEngine,
  options: MeetingStoreOptions = {}
): MeetingStore {
  const stored = async (id: string) => {
    const row = (
      await engine.query('SELECT owner_id,body FROM session_meetings WHERE session_id=?', [id])
    ).rows[0];
    return row
      ? { ownerId: String(row['owner_id']), body: JSON.parse(String(row['body'])) as StoredMeeting }
      : null;
  };
  const revisions = async (id: string): Promise<Revision[]> =>
    (
      await engine.query(
        'SELECT body FROM session_meeting_revisions WHERE session_id=? ORDER BY revision',
        [id]
      )
    ).rows.map((row) => JSON.parse(String(row['body'])) as Revision);
  const hydrate = async (body: StoredMeeting, history = true): Promise<SessionMeeting> => {
    const sources = await engine.query(
      'SELECT body FROM session_meeting_sources WHERE session_id=? ORDER BY position',
      [body.sessionId]
    );
    return publicMeeting({
      ...body,
      sources: sources.rows.map((row) => JSON.parse(String(row['body']))),
      revisions: history ? await revisions(body.sessionId) : []
    });
  };
  const write = (body: StoredMeeting) =>
    engine.query(
      'UPDATE session_meetings SET body=?,research_enabled=?,created_at=?,research_due_at=? WHERE session_id=?',
      [JSON.stringify(body), ...columns(body), body.sessionId]
    );
  const save: MeetingStore['save'] = async (subjectId, record, delivery, beforeCommit) => {
    const counts = (
      await engine.query(
        `SELECT
    (SELECT COALESCE(MAX(position),0) FROM session_meeting_sources WHERE session_id=?) AS sources,
    (SELECT COALESCE(MAX(revision),0) FROM session_meeting_revisions WHERE session_id=?) AS revision`,
        [record.sessionId, record.sessionId]
      )
    ).rows[0]!;
    const current = await stored(record.sessionId);
    const parts = splitMeetingParts(
      record,
      Number(counts['sources']),
      Number(counts['revision']),
      Number(current?.body.revision ?? 0)
    );
    await beforeCommit?.();
    // A save that names no delivery keeps the recorded one.
    const kept = delivery !== undefined ? delivery : current?.body._researchDelivery;
    const body: StoredMeeting = {
      ...parts.body,
      ...(kept !== undefined ? { _researchDelivery: kept } : {})
    };
    try {
      await engine.transaction([
        {
          sql: `INSERT INTO session_meetings(session_id,owner_id,body,research_enabled,created_at,research_due_at) VALUES(?,?,?,?,?,?)
          ON CONFLICT(session_id) DO UPDATE SET body=excluded.body,research_enabled=excluded.research_enabled,
            created_at=excluded.created_at,research_due_at=excluded.research_due_at
          WHERE session_meetings.owner_id=excluded.owner_id RETURNING session_id`,
          params: [record.sessionId, subjectId, JSON.stringify(body), ...columns(body)],
          expectRows: 1
        },
        ...parts.sources.map((source) => ({
          sql: 'INSERT INTO session_meeting_sources(session_id,position,body) VALUES(?,?,?)',
          params: [record.sessionId, source.position, JSON.stringify(source)]
        })),
        ...parts.revisions.map((revision) => ({
          sql: 'INSERT INTO session_meeting_revisions(session_id,revision,body) VALUES(?,?,?)',
          params: [record.sessionId, revision.revision, JSON.stringify(revision)]
        }))
      ]);
    } catch (error) {
      if (error instanceof StorageEngineError && error.code === 'engine_expectation_failed')
        throw new Error('meeting_owner_mismatch', { cause: error });
      throw error;
    }
  };
  const saveDelivery: MeetingStore['saveDelivery'] = async (id, delivery) => {
    const row = await stored(id);
    if (row) await write({ ...row.body, _researchDelivery: delivery });
  };
  const store: MeetingStore = {
    coordinate: (id, action, beforeCommit) =>
      engine.coordinate(`meeting:${id}`, async () => {
        if (options.failAbandonedAnalysis) {
          const row = await stored(id);
          if (row?.body.analysis === 'running' && !('task' in row.body))
            await write({
              ...row.body,
              analysis: 'failed',
              error: '上次整理被中断，可以重新整理。'
            });
        }
        const value = await action(held);
        await beforeCommit?.();
        return value;
      }),
    async read(id, readOptions) {
      const row = await stored(id);
      return row
        ? {
            subjectId: row.ownerId,
            meeting: await hydrate(row.body, readOptions?.history !== false)
          }
        : null;
    },
    async revisionForCall(id, runId, callId) {
      return (
        (await revisions(id)).find(
          (revision) => revision.runId === runId && revision.callId === callId
        ) ?? null
      );
    },
    save: (subjectId, record, delivery, beforeCommit) =>
      engine.coordinate(`meeting:${record.sessionId}`, () =>
        save(subjectId, record, delivery, beforeCommit)
      ),
    async list(subjectId, after, limit, all = false, time = {}) {
      const rows = await engine.query(
        `SELECT body FROM session_meetings WHERE owner_id=? AND (CAST(? AS TEXT) IS NULL OR session_id<?)
            AND (?=1 OR research_enabled=?) AND (CAST(? AS TEXT) IS NULL OR created_at>=?)
            AND (CAST(? AS TEXT) IS NULL OR created_at<?) ORDER BY session_id DESC LIMIT ?`,
        [
          subjectId,
          after ?? null,
          after ?? null,
          all ? 1 : 0,
          1,
          time.from ?? null,
          time.from ?? null,
          time.until ?? null,
          time.until ?? null,
          limit
        ]
      );
      return Promise.all(
        rows.rows.map((row) => hydrate(JSON.parse(String(row['body'])) as StoredMeeting, false))
      );
    },
    async pendingResearch(now, limit) {
      const rows = await engine.query(
        'SELECT session_id FROM session_meetings WHERE research_due_at<=? ORDER BY research_due_at,session_id LIMIT ?',
        [now, limit]
      );
      return rows.rows.map((row) => String(row['session_id']));
    },
    async delivery(id) {
      return (await stored(id))?.body._researchDelivery ?? null;
    },
    saveDelivery: (id, delivery) =>
      engine.coordinate(`meeting:${id}`, () => saveDelivery(id, delivery))
  };
  // Inside `coordinate` the meeting is already held, so its writes do not take it again.
  const held: MeetingStore = Object.assign(Object.create(store) as MeetingStore, {
    save,
    saveDelivery
  });
  return store;
}
