import { afterEach, expect, it } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SqliteDatabase } from '@keeco/storage';

const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});

async function open() {
  const root = await mkdtemp(join(tmpdir(), 'keeco-read-cache-'));
  cleanup.push(() => rm(root, { recursive: true, force: true }));
  const db = await SqliteDatabase.open(join(root, 'test.sqlite3'));
  cleanup.push(() => db.close());
  await db.query('CREATE TABLE item (id INTEGER PRIMARY KEY, value TEXT)');
  await db.query("INSERT INTO item VALUES (1, 'a')");
  return db;
}
const read = async (db: Pick<SqliteDatabase, 'query'>) =>
  (await db.query('SELECT value FROM item WHERE id = ?', [1])).rows[0]?.['value'];

it('returns the current row after every kind of write', async () => {
  const db = await open();
  expect(await read(db)).toBe('a');
  await db.query("UPDATE item SET value = 'b'");
  expect(await read(db)).toBe('b');
  await db.transaction([{ sql: "UPDATE item SET value = 'c'" }]);
  expect(await read(db)).toBe('c');
  const racing = db.query("UPDATE item SET value = 'd'");
  const during = read(db);
  await racing;
  expect(['c', 'd']).toContain(await during);
  expect(await read(db)).toBe('d');
});

it('does not let a caller change what a later read returns', async () => {
  const db = await open();
  const first = await db.query('SELECT value FROM item');
  (first.rows[0] as Record<string, unknown>)['value'] = 'changed by a caller';
  expect((await db.query('SELECT value FROM item')).rows[0]?.['value']).toBe('a');
});

it('evaluates volatile expressions on each read', async () => {
  const db = await open();
  const random = async () => (await db.query('SELECT hex(randomblob(8)) AS n')).rows[0]?.['n'];
  expect(await random()).not.toBe(await random());
});

it('sees changes that a write makes through a trigger, a cascade or a view', async () => {
  const db = await open();
  await db.query('CREATE TABLE copy (value TEXT)');
  await db.query('CREATE TABLE child (item INTEGER REFERENCES item(id) ON DELETE CASCADE)');
  await db.query('CREATE TABLE other (value TEXT)');
  await db.query('CREATE TABLE log (value TEXT)');
  await db.query(
    'CREATE TRIGGER follow AFTER INSERT ON copy BEGIN INSERT INTO log VALUES (new.value); END'
  );
  await db.query('CREATE VIEW seen AS SELECT value FROM other');
  await db.query(
    'CREATE TRIGGER keep AFTER INSERT ON item BEGIN INSERT INTO copy VALUES (new.value); END'
  );
  await db.query('INSERT INTO child VALUES (1)');
  const count = async (table: string) =>
    (await db.query(`SELECT count(*) AS n FROM ${table}`)).rows[0]?.['n'];
  const counts = async () => [
    await count('copy'),
    await count('log'),
    await count('child'),
    await count('seen')
  ];
  expect(await counts()).toEqual([0, 0, 1, 0]);
  await db.query("INSERT INTO item VALUES (2, 'b')");
  expect(await counts()).toEqual([1, 1, 1, 0]);
  await db.query('DELETE FROM item WHERE id = 1');
  expect(await counts()).toEqual([1, 1, 0, 0]);
  await db.query("INSERT INTO other VALUES ('c')");
  expect(await counts()).toEqual([1, 1, 0, 1]);
  await db.query('ALTER TABLE other RENAME TO renamed');
  await db.query("INSERT INTO renamed VALUES ('d')");
  expect(await counts()).toEqual([1, 1, 0, 2]);
});

it('drops an answer read inside a transaction that later rolls back', async () => {
  const db = await open();
  await db.query("UPDATE item SET value = 'a'");
  await expect(
    db.transact(async (tx) => {
      await tx.run([{ sql: "UPDATE item SET value = 'b'" }]);
      await tx.run([{ sql: 'SELECT value FROM item WHERE id = ?', params: [1] }]);
      throw new Error('undo');
    })
  ).rejects.toThrow('undo');
  expect(await read(db)).toBe('a');
});

it('answers again from memory after a write to a table the read does not name', async () => {
  const db = await open();
  await db.query('CREATE TABLE other (value TEXT)');
  await db.query("INSERT INTO other VALUES ('x')");
  await read(db);
  let reads = 0;
  const stop = db.observeOperations(() => reads++);
  await db.query("INSERT INTO other VALUES ('y')");
  await read(db);
  expect(reads).toBe(1);
  await db.query("UPDATE item SET value = 'z'");
  expect(await read(db)).toBe('z');
  expect(reads).toBe(3);
  stop();
});
