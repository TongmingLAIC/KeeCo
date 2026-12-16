import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { newEntityId } from '@keeco/ids';
import { migrateLegacyDecisionHistory } from '@keeco/local-schema';
import { legacyDecisionTables } from '../packages/local-schema/src/legacy-decision-history.js';
import { schemaMismatches, SqliteDatabase, sqliteEngine } from '@keeco/storage';
import { ensureTestLocalOwner, seedLegacyLocalAccount } from './helpers/local-owner.js';

it('keeps decision history, answers and preferences when a legacy account becomes a local owner', async () => {
  const root = await mkdtemp(join(tmpdir(), 'keeco-decision-upgrade-'));
  const path = join(root, 'data.sqlite3');
  let db = await SqliteDatabase.open(path);
  try {
    const accountId = await seedLegacyLocalAccount(db);
    const engine = sqliteEngine(db);
    await migrateLegacyDecisionHistory(db);
    for (const { name, columns } of legacyDecisionTables('account'))
      await db.query(engine.createTable({ name, columns })[0]!);
    const session = newEntityId();
    const now = new Date().toISOString();
    await db.query("INSERT INTO account_decision_preferences VALUES (?,'human','automatic',3)", [
      accountId
    ]);
    await db.query("INSERT INTO human_decision_preferences VALUES (?,'automatic','human',2)", [
      session
    ]);
    await db.query(
      `INSERT INTO automatic_decision_history VALUES (?,?,?,'archived','complete','applied',?)`,
      [newEntityId(), session, accountId, now]
    );
    await db.query(
      `INSERT INTO human_decision_requests VALUES (?,?,?,?,?,'archived','digest','{}',
        '["complete"]',1,'answered',?,?,'complete',?,?)`,
      [newEntityId(), newEntityId(), newEntityId(), session, accountId, now, now, now, accountId]
    );

    const { ownerId } = await ensureTestLocalOwner(db);
    expect(ownerId).not.toBe(accountId);
    await migrateLegacyDecisionHistory(db);
    await db.close();
    db = await SqliteDatabase.open(path);
    await migrateLegacyDecisionHistory(db);
    for (const table of legacyDecisionTables('local-owner'))
      expect(await schemaMismatches(sqliteEngine(db), table)).toEqual([]);
    expect((await db.query('SELECT * FROM account_decision_preferences')).rows).toEqual([
      { owner_id: ownerId, completion: 'human', recovery: 'automatic', revision: 3 }
    ]);
    expect((await db.query('SELECT * FROM human_decision_preferences')).rows).toEqual([
      { session_id: session, completion: 'automatic', recovery: 'human', revision: 2 }
    ]);
    expect((await db.query('SELECT owner_id,choice FROM automatic_decision_history')).rows).toEqual(
      [{ owner_id: ownerId, choice: 'complete' }]
    );
    expect(
      (await db.query('SELECT owner_id,answered_by,status,choice FROM human_decision_requests'))
        .rows
    ).toEqual([
      { owner_id: ownerId, answered_by: ownerId, status: 'answered', choice: 'complete' }
    ]);
  } finally {
    await db.close();
    await rm(root, { recursive: true, force: true });
  }
});
