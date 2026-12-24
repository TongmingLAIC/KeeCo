import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import type { SqliteDatabase, SqliteStatement } from '@keeco/storage';
import { versionRefSchema, type DataInvocation, type VersionRef } from './contracts.js';
import { dataCollectionReadGuard } from './collections.js';

import { dataDirectorySchema } from '../../libraries/analysis/directory.js';
export { dataDirectorySchema } from '../../libraries/analysis/directory.js';
export interface DataDirectoryPort {
  /** Trusted host binding, required for declaration selection; this grants no access. */
  assertInvocation?(invocation: DataInvocation): void | Promise<void>;
  target(): Promise<{ projectId: string }>;
  list(path: string): Promise<{ entries: { name: string; kind: string }[]; truncated: boolean }>;
  read(path: string): Promise<{ name: string; text: string; source: VersionRef }>;
}
export function parseDataDirectoryArgs(raw: unknown) {
  const args = dataDirectorySchema.parse(raw);
  if (
    args.projectPath &&
    (args.projectPath.startsWith('/') ||
      args.projectPath.split('/').some((part) => !part || part === '.' || part === '..') ||
      args.projectPath.includes('\\'))
  )
    throw new Error('data_directory_path_invalid');
  return args;
}

/** Every list is authorized by the original host. No file contents or writes. */
export async function listDataDirectory(
  port: DataDirectoryPort,
  inv: DataInvocation,
  args: Pick<z.infer<typeof dataDirectorySchema>, 'projectPath' | 'recursive'>
) {
  const paths: string[] = [],
    skipped: string[] = [],
    listedEntries: string[] = [],
    directories: string[] = [];
  let entries = 0;
  const walk = async (path: string, depth: number) => {
    inv.signal.throwIfAborted();
    if (depth > 20) throw new Error('data_directory_depth_limit');
    const listing = await port.list(path);
    inv.signal.throwIfAborted();
    if (listing.truncated) throw new Error('data_directory_listing_truncated');
    directories.push(path);
    const names = new Set<string>();
    for (const entry of listing.entries) {
      if (++entries > 2000) throw new Error('data_directory_entry_limit');
      if (
        !entry.name ||
        /[\\/]/.test(entry.name) ||
        ['.', '..'].includes(entry.name) ||
        names.has(entry.name)
      )
        throw new Error('data_directory_entry_invalid');
      names.add(entry.name);
      const child = path ? `${path}/${entry.name}` : entry.name;
      listedEntries.push(JSON.stringify([child, entry.kind]));
      if (entry.kind === 'directory') {
        if (args.recursive) await walk(child, depth + 1);
      } else if (
        entry.kind === 'file' &&
        /\.(txt|md|csv|json|jsonl|ndjson|xlsx|docx|pdf|pptx)$/i.test(child)
      )
        paths.push(child);
      else skipped.push(child);
    }
  };
  await walk(args.projectPath, 0);
  if (paths.length > 500) throw new Error('data_directory_source_limit');
  return Object.freeze({
    paths: Object.freeze(paths.sort()),
    skipped: Object.freeze(skipped.sort()),
    listedEntries: Object.freeze(listedEntries.sort()),
    directories: Object.freeze(directories.sort())
  });
}

const previousSchema = z
  .array(
    z.strictObject({
      path: z.string().min(1).max(1000),
      source: versionRefSchema,
      generationId: z.uuidv7()
    })
  )
  .max(500);
const stateSql =
  'SELECT revision,sources FROM data_directories WHERE owner_id=? AND installation_id=? AND scope_id=? AND project_id=? AND path=? AND recursive=?';

/** Original directory observation and current owner-authorized listing. Previous file
 * references describe the diff only; they are not a content catalog or file grants. */
export async function selectDataDirectoryObservation(
  db: SqliteDatabase,
  port: DataDirectoryPort,
  inv: DataInvocation,
  raw: unknown
) {
  const args = parseDataDirectoryArgs(raw);
  if (args.collectionId !== undefined && args.collectionId !== inv.collectionId)
    throw new Error('data_directory_scope_changed');
  if (!port.assertInvocation) throw new Error('data_directory_scope_unavailable');
  const assertInvocation = port.assertInvocation.bind(port);
  const request = Object.freeze({ ...inv });
  const signal = inv.signal;
  const scope = () =>
    JSON.stringify([
      inv.subjectId,
      inv.installationId,
      inv.operationId,
      inv.sessionId,
      inv.collectionId,
      inv.releaseDigest
    ]);
  const originalScope = scope();
  const check = () => {
    signal.throwIfAborted();
    inv.signal.throwIfAborted();
    if (scope() !== originalScope) throw new Error('data_directory_scope_changed');
  };
  check();
  await assertInvocation(request);
  check();
  const collection = dataCollectionReadGuard(request);
  if (collection && !(await db.query(collection.sql, collection.params)).rows.length)
    throw new Error('data_collection_unavailable');
  check();
  const projectId = z.uuidv7().parse((await port.target()).projectId);
  check();
  const params = [
    request.subjectId,
    request.installationId,
    request.collectionId ?? request.sessionId ?? request.operationId,
    projectId,
    args.projectPath,
    args.recursive ? 1 : 0
  ];
  const row = (await db.query(stateSql, params)).rows[0];
  check();
  const previous = row ? previousSchema.parse(JSON.parse(String(row.sources))) : [];
  const revision = row ? z.number().int().positive().parse(row.revision) : 0;
  const prefix = args.projectPath ? `${args.projectPath}/` : '';
  if (
    new Set(previous.map((entry) => entry.path)).size !== previous.length ||
    previous.some(
      (entry) =>
        !entry.path.startsWith(prefix) ||
        entry.path.split('/').some((part) => !part || part === '.' || part === '..') ||
        entry.path.includes('\\') ||
        (!args.recursive && entry.path.slice(prefix.length).includes('/'))
    )
  )
    throw new Error('data_directory_observation_invalid');
  for (const entry of previous) {
    Object.freeze(entry.source.resource);
    if (entry.source.extraction) Object.freeze(entry.source.extraction);
    Object.freeze(entry.source);
    Object.freeze(entry);
  }
  const listing = await listDataDirectory(port, request, args);
  const guard: SqliteStatement = {
    sql: row
      ? `SELECT 1 FROM (${stateSql}) WHERE revision=? AND sources=?`
      : `SELECT 1 WHERE NOT EXISTS(${stateSql})`,
    params: row ? [...params, revision, String(row.sources)] : params,
    expectRows: 1,
    beforeCommit: true
  };
  const lifecycle = {
    get active() {
      return !signal.aborted;
    },
    onDispose: (revoke: () => void) => {
      signal.addEventListener('abort', revoke, { once: true });
      return () => signal.removeEventListener('abort', revoke);
    }
  };
  const verify = async () => {
    check();
    await assertInvocation(request);
    if (
      (await port.target()).projectId !== projectId ||
      !isDeepStrictEqual(await listDataDirectory(port, request, args), listing) ||
      (await port.target()).projectId !== projectId
    )
      throw new Error('data_directory_changed');
    await assertInvocation(request);
    check();
  };
  const consume = <T>(task: () => Promise<T>, hasConsumer: boolean): Promise<T> => {
    check();
    return db.withLifecycleCommitGuard(lifecycle, () =>
      db.withReadConsumerGuard(() =>
        db.withCommitGuard(collection ? [guard, collection] : [guard], async () => {
          await db.query('SELECT 1');
          if (hasConsumer) await verify();
          const value = await db.withLifecycleCommitGuard(lifecycle, task);
          await verify();
          return value;
        })
      )
    );
  };
  // Selection already captured the original listing; verify it once under its
  // final SQL fence. Real consumers always keep both boundary checks.
  await consume(async () => {}, false);
  const withRead = <T>(task: () => Promise<T>): Promise<T> => consume(task, true);
  return Object.freeze({
    projectId,
    projectPath: args.projectPath,
    recursive: args.recursive,
    revision,
    previous: Object.freeze(previous),
    listing,
    withRead
  });
}
