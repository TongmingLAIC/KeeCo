import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { runStorageEngineCheck } from '../check-storage-engines.mjs';

test('a new single-database store and an over-stated record each fail', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'keeco-storage-engines-test-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const [file, content] of Object.entries({
    'packages/notes/src/pg.ts': `export class PgNoteStore {}\nexport class Pgbouncer {}\n`,
    'packages/notes/src/sqlite.ts': `export async function openSqliteNoteStore() {}\n`,
    'packages/notes/src/store.ts': `// PgNoteStore\nexport class SqlNoteStore {}\n`,
    'packages/notes/src/pg.test.ts': `export class PgFixture {}\n`,
    'packages/storage/src/sqlite.ts': `export class SqliteDatabase {}\n`,
    'apps/mobile/host/drafts.ts': `export function createSqliteDrafts() {}\n`,
    'apps/api/src/residents.ts': `export function sqliteResidents() {}\nconst pgResidents = () => {};\nexport function sqlitely() {}\n`
  })) {
    mkdirSync(dirname(join(root, file)), { recursive: true });
    writeFileSync(join(root, file), content);
  }
  const record = {
    'packages/notes/src/pg.ts': ['PgNoteStore'],
    'packages/notes/src/sqlite.ts': ['openSqliteNoteStore'],
    'apps/mobile/host/drafts.ts': ['createSqliteDrafts'],
    'apps/api/src/residents.ts': ['pgResidents', 'sqliteResidents']
  };
  assert.deepEqual((await runStorageEngineCheck(root, record)).failures, []);

  const drifted = await runStorageEngineCheck(root, {
    'packages/notes/src/pg.ts': ['PgNoteStore', 'PgRemovedStore'],
    'apps/mobile/host/drafts.ts': ['createSqliteDrafts'],
    'apps/api/src/residents.ts': ['pgResidents', 'sqliteResidents']
  });
  assert.deepEqual(
    drifted.failures.map((failure) => failure.split(' ').slice(0, 4).join(' ')),
    [
      'packages/notes/src/sqlite.ts declares openSqliteNoteStore for',
      'packages/notes/src/pg.ts no longer declares'
    ]
  );
});

test('an opener table needs a declaration, and a declaration needs a migration', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'keeco-storage-engines-test-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const [file, content] of Object.entries({
    'migrations/0001_notes.sql': `CREATE TABLE IF NOT EXISTS notes (id text PRIMARY KEY);\n`,
    'packages/notes/src/store.ts': `export const notesTable = defineTable({ name: 'notes', columns: {} });
export const tagsTable = defineTable({\n  name: 'note_tags',\n  columns: {}\n});\n`,
    'packages/notes/src/open.ts': `export async function open(db) {
  await db.migrate('notes', 1, [{ sql: 'CREATE TABLE notes_old(id TEXT)' }, { sql: 'CREATE TABLE drafts(id TEXT)' }]);
  await db.migrate('notes', 2, [{ sql: 'ALTER TABLE notes_old RENAME TO notes' }, { sql: 'CREATE TABLE scratch(id TEXT)' }, { sql: 'DROP TABLE scratch' }]);
  return sqliteEngine(db);\n}\n`
  })) {
    mkdirSync(dirname(join(root, file)), { recursive: true });
    writeFileSync(join(root, file), content);
  }
  const failures = async (undeclared) =>
    (
      await runStorageEngineCheck(root, {}, undeclared, ['packages/notes/src/open.ts'])
    ).failures.map((failure) => failure.split(' ').slice(0, 3).join(' '));
  assert.deepEqual(await failures({ 'packages/notes/src/open.ts': ['drafts', 'notes'] }), [
    'packages/notes/src/store.ts declares note_tags,',
    'packages/notes/src/open.ts no longer'
  ]);
  assert.deepEqual(await failures({}), [
    'packages/notes/src/store.ts declares note_tags,',
    'packages/notes/src/open.ts creates drafts'
  ]);
});

test('SQLite schema outside packages/local-schema is recorded', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'keeco-storage-engines-test-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const [file, content] of Object.entries({
    'migrations/0001_notes.sql': `CREATE TABLE notes (id text PRIMARY KEY);\n`,
    'packages/notes/src/store.ts': `export const notesTable = defineTable({ name: 'notes', columns: {} });\n`,
    'packages/local-schema/src/notes.ts': `export async function applyNotesSchema(db) {
  await db.migrate('notes', 1, [{ sql: 'CREATE TABLE notes(id TEXT)' }]);\n}\n`,
    'packages/drafts/src/open.ts': `export async function open(db) {
  await applyDomainMigrations(db, 'drafts', [{ version: 1, statements: [{ sql: 'CREATE TABLE drafts(id TEXT)' }] }]);\n}\n`
  })) {
    mkdirSync(dirname(join(root, file)), { recursive: true });
    writeFileSync(join(root, file), content);
  }
  const undeclared = { 'packages/drafts/src/open.ts': ['drafts'] };
  const failures = async (schemas) =>
    (await runStorageEngineCheck(root, {}, undeclared, schemas)).failures.map((failure) =>
      failure.split(' ').slice(0, 3).join(' ')
    );
  assert.deepEqual(await failures(['packages/drafts/src/open.ts']), []);
  assert.deepEqual(await failures([]), ['packages/drafts/src/open.ts applies SQLite']);
  assert.deepEqual(await failures(['packages/drafts/src/open.ts', 'packages/notes/src/open.ts']), [
    'packages/notes/src/open.ts no longer'
  ]);
});
