import { migrateLocalOwnerTables } from '@keeco/identity/portable';
import { sqliteEngine } from '@keeco/storage/driver';
import type { SqliteDatabase } from '@keeco/storage/local';
import type { SessionMeeting } from '@keeco/contracts';
import type { MeetingStore } from './store.js';
import { meetingPartsSqliteMigration } from './parts.js';
import { createMeetingStore } from './sql-store.js';

export type MeetingSqliteDatabase = Pick<
  SqliteDatabase,
  'query' | 'migrate' | 'coordinate' | 'transaction' | 'transact'
>;

/** A SQLite host creates its meeting schema when it opens; the Web host's comes from `migrations/`. */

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
    if (version <= 4)
      await db.migrate('session-meetings', 4, [
        {
          // The migration checksum includes the whitespace inside this SQL literal.
          sql: `CREATE INDEX IF NOT EXISTS session_meetings_research_pending
        ON session_meetings(json_extract(body,'$._researchDelivery.nextAttemptAt'), session_id)
        WHERE json_extract(body,'$.research.enabled')=1
          AND json_extract(body,'$.finalized')=1
          AND json_extract(body,'$.status')='ended'
          AND json_array_length(body,'$.digest.questions')>0
          AND json_extract(body,'$._researchDelivery.nextAttemptAt') IS NOT NULL`
        }
      ]);
    await db.migrate('session-meetings', 5, [
      {
        script: true,
        sql: `
    ALTER TABLE session_meetings ADD COLUMN research_enabled INTEGER NOT NULL DEFAULT 0;
    ALTER TABLE session_meetings ADD COLUMN created_at TEXT;
    ALTER TABLE session_meetings ADD COLUMN research_due_at TEXT;
    UPDATE session_meetings SET
      research_enabled=CASE WHEN json_extract(body,'$.research.enabled')=1 THEN 1 ELSE 0 END,
      created_at=CASE WHEN json_type(body,'$.createdAt')='text' THEN json_extract(body,'$.createdAt') END,
      research_due_at=CASE WHEN json_extract(body,'$.research.enabled')=1
          AND json_extract(body,'$.finalized')=1 AND json_extract(body,'$.status')='ended'
          AND json_type(body,'$.digest.questions')='array' AND json_array_length(body,'$.digest.questions')>0
          AND (json_extract(body,'$.research.task.inputId') IS NULL
            OR json_extract(body,'$.research.task.basis.revision') IS NOT json_extract(body,'$.revision')
            OR json_extract(body,'$.research.task.basis.epoch') IS NOT json_extract(body,'$.research.epoch'))
        THEN json_extract(body,'$._researchDelivery.nextAttemptAt') END;
    DROP INDEX IF EXISTS session_meetings_research_pending;
    CREATE INDEX session_meetings_research_due ON session_meetings(research_due_at,session_id);
    CREATE INDEX session_meetings_owner ON session_meetings(owner_id,session_id);
  `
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
  return createMeetingStore(sqliteEngine(db));
}
