// A store is written once against StorageEngine (packages/storage/src/engine.ts)
// and the host supplies the engine.
//
// scripts/storage-engines.json records the stores that are still written for
// one database product: every class or function outside packages/storage whose
// name begins with pg, postgres or sqlite (in any case, after create/open). A
// new one fails; so does a recorded one that is gone, until the record is
// lowered.
//
// A table is declared once with defineTable. The record also lists the tables
// a SQLite opener (a file that calls sqliteEngine or applies SQLite schema)
// creates without a declaration, under the same rule. A declared table must be
// created by a file in migrations/, which is where the Web host's schema comes
// from. The SQLite hosts' schema lives in packages/local-schema; the record
// lists the files elsewhere that still apply SQLite schema, under the same rule.
//
//   node scripts/check-storage-engines.mjs            check
//   node scripts/check-storage-engines.mjs --update   rewrite the record after
//                                                     moving a store onto an engine
import ts from 'typescript';
import { readFile, readdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { isSourceFileName, parseSource, relPath, walkFiles } from './lib/ast-imports.mjs';

const RECORD = 'scripts/storage-engines.json';
const HOST_ROOTS = ['apps/api/src', 'apps/cli/src', 'apps/desktop/src', 'apps/mobile/host'];
const ENGINE_PACKAGE = 'storage';
const HOST_SCHEMA = 'packages/local-schema/';
const TEST_FILE = /\.(test|spec)\.[cm]?[jt]sx?$|\.d\.[cm]?ts$/;
const DIALECT_NAME =
  /^(?:(?:create|open)(?:Pg|Postgres|Sqlite)|(?:pg|postgres|sqlite|Pg|Postgres|Sqlite))[A-Z]/;
const SCHEMA_CALL = /\bapplyDomainMigrations\(|\.migrate\(\s*['"`]/;
const DECLARED_TABLE = /defineTable\(\{\s*name: '(\w+)'/g;
const TABLE_DDL =
  /CREATE TABLE (?:IF NOT EXISTS )?(\w+)|DROP TABLE (?:IF EXISTS )?(\w+)|ALTER TABLE (\w+) RENAME TO (\w+)/g;

export function dialectDeclarations(path, text) {
  if (!/pg|postgres|sqlite/i.test(text)) return [];
  const names = [];
  for (const statement of parseSource(path, text).statements) {
    if (ts.isClassDeclaration(statement) || ts.isFunctionDeclaration(statement)) {
      if (statement.name) names.push(statement.name.text);
    } else if (ts.isVariableStatement(statement))
      for (const declaration of statement.declarationList.declarations)
        if (
          ts.isIdentifier(declaration.name) &&
          declaration.initializer &&
          (ts.isArrowFunction(declaration.initializer) ||
            ts.isFunctionExpression(declaration.initializer) ||
            ts.isClassExpression(declaration.initializer))
        )
          names.push(declaration.name.text);
  }
  return names.filter((name) => DIALECT_NAME.test(name)).sort();
}

export const appliesSchema = (text) => SCHEMA_CALL.test(text);

/** The tables a SQLite opener leaves behind, after its own renames and drops. */
export function openerTables(text) {
  if (!text.includes('sqliteEngine(') && !appliesSchema(text)) return [];
  const tables = new Set();
  for (const [, created, dropped, renamed, renamedTo] of text.matchAll(TABLE_DDL)) {
    if (created) tables.add(created);
    else tables.delete(dropped ?? renamed);
    if (renamedTo) tables.add(renamedTo);
  }
  return [...tables].sort();
}

async function sourceRoots(rootDir) {
  const roots = [...HOST_ROOTS];
  for (const entry of await readdir(join(rootDir, 'packages'), { withFileTypes: true }).catch(
    () => []
  ))
    if (entry.isDirectory() && entry.name !== ENGINE_PACKAGE)
      roots.push(`packages/${entry.name}/src`);
  return roots;
}

const sorted = (record) =>
  Object.fromEntries(Object.entries(record).sort(([a], [b]) => a.localeCompare(b)));

async function migratedTables(rootDir) {
  const directory = join(rootDir, 'migrations');
  const tables = new Set();
  for (const name of await readdir(directory).catch(() => []))
    if (name.endsWith('.sql'))
      for (const match of (await readFile(join(directory, name), 'utf8')).matchAll(TABLE_DDL))
        tables.add(match[1] ?? match[4]);
  return tables;
}

export async function collectStorage(rootDir) {
  const files = {};
  const opened = {};
  const declared = {};
  const schemas = [];
  for (const root of await sourceRoots(rootDir)) {
    for (const file of await walkFiles(join(rootDir, root)).catch(() => [])) {
      if (!isSourceFileName(file) || TEST_FILE.test(file)) continue;
      const text = await readFile(file, 'utf8');
      const path = relPath(rootDir, file);
      const names = dialectDeclarations(file, text);
      if (names.length > 0) files[path] = names;
      const tables = openerTables(text);
      if (tables.length > 0) opened[path] = tables;
      if (!path.startsWith(HOST_SCHEMA) && appliesSchema(text)) schemas.push(path);
      for (const [, table] of text.matchAll(DECLARED_TABLE)) declared[table] = path;
    }
  }
  const undeclared = {};
  for (const [path, tables] of Object.entries(opened)) {
    const missing = tables.filter((table) => !declared[table]);
    if (missing.length > 0) undeclared[path] = missing;
  }
  const migrated = await migratedTables(rootDir);
  const unmigrated = Object.entries(declared)
    .filter(([table]) => !migrated.has(table))
    .map(([table, path]) => `${path} declares ${table}, which no file in migrations/ creates`)
    .sort();
  return {
    files: sorted(files),
    undeclared: sorted(undeclared),
    schemas: schemas.sort(),
    unmigrated
  };
}

export async function runStorageEngineCheck(
  rootDir,
  recorded,
  recordedUndeclared = {},
  recordedSchemas = []
) {
  const { files: found, undeclared, schemas, unmigrated } = await collectStorage(rootDir);
  const failures = [...unmigrated];
  for (const file of schemas)
    if (!recordedSchemas.includes(file))
      failures.push(
        `${file} applies SQLite schema; move the steps to packages/local-schema and let the host apply them`
      );
  for (const file of recordedSchemas)
    if (!schemas.includes(file))
      failures.push(`${file} no longer applies SQLite schema; lower the record with --update`);
  for (const [file, tables] of Object.entries(undeclared))
    for (const table of tables)
      if (!recordedUndeclared[file]?.includes(table))
        failures.push(
          `${file} creates ${table} without a declaration; export a defineTable for it next to the store`
        );
  for (const [file, tables] of Object.entries(recordedUndeclared))
    for (const table of tables)
      if (!undeclared[file]?.includes(table))
        failures.push(
          `${file} no longer creates ${table} undeclared; lower the record with --update`
        );
  for (const [file, names] of Object.entries(found))
    for (const name of names)
      if (!recorded[file]?.includes(name))
        failures.push(
          `${file} declares ${name} for one database product; write the store against StorageEngine and let the host supply the engine`
        );
  for (const [file, names] of Object.entries(recorded))
    for (const name of names)
      if (!found[file]?.includes(name))
        failures.push(`${file} no longer declares ${name}; lower the record with --update`);
  return { found, undeclared, schemas, failures };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const rootDir = dirname(dirname(fileURLToPath(import.meta.url)));
  const recordPath = join(rootDir, RECORD);
  if (process.argv.includes('--update')) {
    const { files, undeclared, schemas } = await collectStorage(rootDir);
    const body = {
      note: 'Generated by scripts/check-storage-engines.mjs --update',
      files,
      undeclared,
      schemas
    };
    const { format, resolveConfig } = await import('prettier');
    await writeFile(
      recordPath,
      await format(JSON.stringify(body), {
        ...(await resolveConfig(recordPath)),
        filepath: recordPath
      })
    );
    console.log(`storage engines: record written (${Object.keys(files).length} files)`);
  } else {
    const record = JSON.parse(await readFile(recordPath, 'utf8'));
    const { found, undeclared, schemas, failures } = await runStorageEngineCheck(
      rootDir,
      record.files,
      record.undeclared,
      record.schemas
    );
    if (failures.length > 0) {
      console.error('storage engines: the record and the sources disagree:');
      for (const failure of failures) console.error(`  ${failure}`);
      process.exitCode = 1;
    } else
      console.log(
        `storage engines: ok; ${Object.values(found).flat().length} single-database stores remain in ${Object.keys(found).length} recorded files; ${Object.values(undeclared).flat().length} opener tables are undeclared; ${schemas.length} files apply SQLite schema outside packages/local-schema`
      );
  }
}
