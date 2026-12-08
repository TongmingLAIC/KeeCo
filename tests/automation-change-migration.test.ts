import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { expect, it } from 'vitest';
import { SqliteDatabase } from '@keeco/storage';
import { newEntityId } from '@keeco/ids';
import { openSqliteAutomationStore } from '@keeco/automation';

for (const cascade of [false, true])
  it(`preserves cursor facts while upgrading known automation v1 (cascade=${cascade})`, async () => {
    const root = await mkdtemp(join(tmpdir(), 'keeco-automation-migration-'));
    const db = await SqliteDatabase.open(join(root, 'isolated.sqlite'));
    try {
      // Install the exact frozen v1 core; seed only isolated authority records.
      await db.migrate('automation', 1, [
        {
          sql: `CREATE TABLE automation_tasks(id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, owner_user_id TEXT NOT NULL, facts TEXT NOT NULL);
      CREATE TABLE automation_runs(id TEXT PRIMARY KEY, task_id TEXT NOT NULL REFERENCES automation_tasks(id), tenant_id TEXT NOT NULL, owner_user_id TEXT NOT NULL, scheduled_at TEXT NOT NULL, facts TEXT NOT NULL, UNIQUE(task_id,scheduled_at));
      CREATE INDEX automation_runs_owner ON automation_runs(tenant_id,owner_user_id);
      CREATE TABLE automation_write_receipts(tenant_id TEXT NOT NULL,owner_user_id TEXT NOT NULL,command_key TEXT NOT NULL,request_digest TEXT NOT NULL,task_id TEXT NOT NULL REFERENCES automation_tasks(id),PRIMARY KEY(tenant_id,owner_user_id,command_key));`,
          script: true
        }
      ]);
      await db.migrate('automation-changes', 1, [
        {
          sql: `CREATE TABLE automation_change_cursors(task_id TEXT PRIMARY KEY REFERENCES automation_tasks(id)${cascade ? ' ON DELETE CASCADE' : ''},definition_digest TEXT NOT NULL,cursor TEXT NOT NULL)`
        }
      ]);
      const id = newEntityId(),
        tenant = newEntityId(),
        owner = newEntityId();
      await db.query('INSERT INTO automation_tasks VALUES(?,?,?,?)', [id, tenant, owner, '{}']);
      await db.query('INSERT INTO automation_change_cursors VALUES(?,?,?)', [
        id,
        'digest',
        'cursor'
      ]);
      const checksum = (
        await db.query(
          "SELECT checksum FROM keeco_domain_migrations WHERE domain='automation-changes' AND version=1"
        )
      ).rows[0]?.checksum;
      await openSqliteAutomationStore(db);
      await openSqliteAutomationStore(db);
      expect((await db.query('SELECT * FROM automation_change_cursors')).rows).toEqual([
        { task_id: id, definition_digest: 'digest', cursor: 'cursor' }
      ]);
      expect(
        (
          await db.query(
            "SELECT checksum FROM keeco_domain_migrations WHERE domain='automation-changes' AND version=1"
          )
        ).rows[0]?.checksum
      ).toBe(checksum);
      await db.query('DELETE FROM automation_tasks WHERE id=?', [id]);
      expect((await db.query('SELECT * FROM automation_change_cursors')).rows).toEqual([]);
    } finally {
      await db.close();
      await rm(root, { recursive: true, force: true });
    }
  });
