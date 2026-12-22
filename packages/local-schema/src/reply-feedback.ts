import type { SqliteDriverPort } from '@keeco/storage/driver';

export async function applyReplyFeedbackSchema(db: SqliteDriverPort): Promise<void> {
  await db.migrate('feedback-records', 1, [
    {
      sql: `CREATE TABLE feedback_records (
      id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, user_id TEXT NOT NULL,
      source TEXT NOT NULL, title TEXT NOT NULL, description TEXT NOT NULL,
      category TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
      UNIQUE(tenant_id,user_id,source,title)
    )`
    }
  ]);
  await db.migrate('feedback-record-triage', 1, [
    { sql: "ALTER TABLE feedback_records ADD COLUMN contact_email TEXT NOT NULL DEFAULT ''" },
    { sql: "ALTER TABLE feedback_records ADD COLUMN status TEXT NOT NULL DEFAULT 'pending'" }
  ]);
}
