import { migrateLocalOwnerTables } from '@keeco/identity/portable';
import type { SqliteDatabase } from '@keeco/storage/local';
import type { SessionMeeting } from '@keeco/contracts';
import { publicMeeting, type MeetingStore, type MeetingResearchDelivery } from './store.js';
import { meetingPartsSqliteMigration, splitMeetingParts } from './parts.js';

export type MeetingSqliteDatabase = Pick<
  SqliteDatabase,
  'query' | 'migrate' | 'coordinate' | 'transaction'
>;

export async function createSqliteMeetingStore(db: MeetingSqliteDatabase): Promise<MeetingStore> {
  await db.coordinate('session-meetings:initialize', async () => {
    const version = Number(
      (
        await db.query('SELECT version FROM keeco_schema_versions WHERE domain=?', [
          'session-meetings'
        ])
      ).rows[0]?.['version'] ?? 0
    );
    if (version < 2)
      await db.migrate('session-meetings', 1, [
        {
          sql: `CREATE TABLE session_meetings (
    session_id TEXT PRIMARY KEY, account_id TEXT NOT NULL REFERENCES identity_accounts(id), body TEXT NOT NULL
  )`
        }
      ]);
    if (version < 3)
      await db.migrate('session-meetings', 2, [
        {
          sql: `CREATE TABLE session_meeting_calls (
    id TEXT PRIMARY KEY, session_id TEXT NOT NULL, account_id TEXT NOT NULL,
    model_id TEXT NOT NULL, through_position INTEGER NOT NULL, final INTEGER NOT NULL,
    status TEXT NOT NULL, model_fingerprint TEXT, usage TEXT, created_at TEXT NOT NULL, finished_at TEXT
  )`
        }
      ]);
    if (version <= 3) await db.migrate('session-meetings', 3, meetingPartsSqliteMigration);
    await migrateLocalOwnerTables(db, 'meetings', [
      {
        table: 'session_meetings',
        legacyColumn: 'account_id',
        ownerColumn: 'owner_id',
        preserveChildren: ['session_meeting_sources', 'session_meeting_revisions']
      },
      { table: 'session_meeting_calls', legacyColumn: 'account_id', ownerColumn: 'owner_id' }
    ]);
    await db.migrate('meeting_owner_metadata', 1, [
      {
        script: true,
        sql: `
    UPDATE session_meetings SET body=json_remove(json_set(body,'$._researchDelivery.actor.ownerId',owner_id),'$._researchDelivery.actor.accountId')
      WHERE json_type(body,'$._researchDelivery.actor.accountId')='text';
    UPDATE session_meetings SET body=json_remove(json_set(body,'$.research.task.basis.ownerId',owner_id),'$.research.task.basis.accountId')
      WHERE json_type(body,'$.research.task.basis.accountId')='text';
  `
      }
    ]);
    await db.migrate('session-meetings', 4, [
      {
        sql: `CREATE INDEX IF NOT EXISTS session_meetings_research_pending
        ON session_meetings(json_extract(body,'$._researchDelivery.nextAttemptAt'), session_id)
        WHERE json_extract(body,'$.research.enabled')=1
          AND json_extract(body,'$.finalized')=1
          AND json_extract(body,'$.status')='ended'
          AND json_array_length(body,'$.digest.questions')>0
          AND json_extract(body,'$._researchDelivery.nextAttemptAt') IS NOT NULL`
      }
    ]);
  });
  await db.query(
    "UPDATE session_meeting_calls SET status='interrupted', finished_at=? WHERE status='running'",
    [new Date().toISOString()]
  );
  for (const row of (await db.query('SELECT session_id,body FROM session_meetings', [])).rows) {
    const record = JSON.parse(String(row['body'])) as SessionMeeting;
    if (
      !['recording', 'paused'].includes(record.status) &&
      !(record.analysis === 'running' && !record.task)
    )
      continue;
    if (record.status === 'recording' || record.status === 'paused') record.status = 'interrupted';
    if (record.analysis === 'running' && !record.task) {
      record.analysis = 'failed';
      record.error = '上次整理被中断，可以重新整理。';
    }
    await db.query('UPDATE session_meetings SET body=? WHERE session_id=?', [
      JSON.stringify(record),
      String(row['session_id'])
    ]);
  }
  const hydrate = async (body: SessionMeeting, history = true): Promise<SessionMeeting> => {
    const sources = await db.query(
      'SELECT body FROM session_meeting_sources WHERE session_id=? ORDER BY position',
      [body.sessionId]
    );
    const revisions = history
      ? await db.query(
          'SELECT body FROM session_meeting_revisions WHERE session_id=? ORDER BY revision',
          [body.sessionId]
        )
      : { rows: [] };
    return publicMeeting({
      ...body,
      sources: sources.rows.map((row) => JSON.parse(String(row['body']))),
      revisions: revisions.rows.map((row) => JSON.parse(String(row['body'])))
    });
  };
  const store: MeetingStore = {
    coordinate: (id, action, beforeCommit) =>
      db.coordinate(`meeting:${id}`, async () => {
        const result = await action(store);
        await beforeCommit?.();
        return result;
      }),
    async read(id, options) {
      const row = (
        await db.query('SELECT owner_id,body FROM session_meetings WHERE session_id=?', [id])
      ).rows[0];
      return row
        ? {
            subjectId: String(row['owner_id']),
            meeting: await hydrate(JSON.parse(String(row['body'])), options?.history !== false)
          }
        : null;
    },
    async revisionForCall(id, runId, callId) {
      const row = (
        await db.query(
          "SELECT body FROM session_meeting_revisions WHERE session_id=? AND json_extract(body,'$.runId')=? AND json_extract(body,'$.callId')=? LIMIT 1",
          [id, runId, callId]
        )
      ).rows[0];
      return row ? JSON.parse(String(row['body'])) : null;
    },
    async save(subjectId, record, delivery, beforeCommit) {
      const counts = (
        await db.query(
          `SELECT
        (SELECT COALESCE(MAX(position),0) FROM session_meeting_sources WHERE session_id=?) AS sources,
        (SELECT COALESCE(MAX(revision),0) FROM session_meeting_revisions WHERE session_id=?) AS revision,
        (SELECT json_extract(body,'$.revision') FROM session_meetings WHERE session_id=?) AS current_revision`,
          [record.sessionId, record.sessionId, record.sessionId]
        )
      ).rows[0]!;
      const parts = splitMeetingParts(
        record,
        Number(counts['sources']),
        Number(counts['revision']),
        Number(counts['current_revision'] ?? 0)
      );
      await beforeCommit?.();
      await db.transaction([
        {
          sql: "INSERT INTO session_meetings(session_id,owner_id,body) VALUES(?,?,?) ON CONFLICT(session_id) DO UPDATE SET body=CASE WHEN json_type(excluded.body,'$._researchDelivery') IS NOT NULL THEN excluded.body ELSE json_set(excluded.body,'$._researchDelivery',json_extract(session_meetings.body,'$._researchDelivery')) END WHERE session_meetings.owner_id=excluded.owner_id RETURNING session_id",
          params: [
            record.sessionId,
            subjectId,
            JSON.stringify({
              ...parts.body,
              ...(delivery !== undefined ? { _researchDelivery: delivery } : {})
            })
          ],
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
    },
    async list(subjectId, after, limit, all = false, time = {}) {
      const rows = await db.query(
        "SELECT body FROM session_meetings WHERE owner_id=? AND (? IS NULL OR session_id<?) AND (?=1 OR json_extract(body,'$.research.enabled')=1) AND (? IS NULL OR json_extract(body,'$.createdAt')>=?) AND (? IS NULL OR json_extract(body,'$.createdAt')<?) ORDER BY session_id DESC LIMIT ?",
        [
          subjectId,
          after ?? null,
          after ?? null,
          all ? 1 : 0,
          time.from ?? null,
          time.from ?? null,
          time.until ?? null,
          time.until ?? null,
          limit
        ]
      );
      return Promise.all(rows.rows.map((row) => hydrate(JSON.parse(String(row['body'])), false)));
    },
    async pendingResearch(now, limit) {
      const rows = await db.query(
        `SELECT session_id FROM session_meetings
        WHERE json_extract(body,'$.research.enabled')=1 AND json_extract(body,'$.finalized')=1
          AND json_extract(body,'$.status')='ended' AND json_array_length(body,'$.digest.questions')>0
          AND json_extract(body,'$._researchDelivery.nextAttemptAt')<=?
          AND (json_extract(body,'$.research.task.inputId') IS NULL
            OR json_extract(body,'$.research.task.basis.revision')!=json_extract(body,'$.revision')
            OR json_extract(body,'$.research.task.basis.epoch')!=json_extract(body,'$.research.epoch'))
        ORDER BY json_extract(body,'$._researchDelivery.nextAttemptAt'),session_id LIMIT ?`,
        [now, limit]
      );
      return rows.rows.map((row) => String(row['session_id']));
    },
    async delivery(id) {
      const row = (
        await db.query(
          "SELECT json_extract(body,'$._researchDelivery') AS delivery FROM session_meetings WHERE session_id=?",
          [id]
        )
      ).rows[0];
      return row?.['delivery']
        ? (JSON.parse(String(row['delivery'])) as MeetingResearchDelivery)
        : null;
    },
    async saveDelivery(id, delivery) {
      await db.query(
        "UPDATE session_meetings SET body=json_set(body,'$._researchDelivery',json(?)) WHERE session_id=?",
        [JSON.stringify(delivery), id]
      );
    }
  };
  return store;
}
