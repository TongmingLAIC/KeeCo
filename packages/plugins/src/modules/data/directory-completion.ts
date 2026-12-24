import { isDeepStrictEqual } from 'node:util';
import type { SqliteDatabase, SqliteStatement } from '@keeco/storage';
import { type DataInvocation } from './contracts.js';
import { DataPublications } from './publications.js';
import { dataCollectionReadGuard } from './collections.js';
import { listDataDirectory, type DataDirectoryPort } from './directory-observation.js';

const scope = ({ signal: _signal, ...value }: DataInvocation) => value;
import {
  invalid,
  parseDataDirectoryCompletion,
  type DataDirectoryCompletion
} from '../../libraries/analysis/directory.js';
export {
  dataDirectoryCompletionSchema,
  parseDataDirectoryCompletion,
  type DataDirectoryCompletion
} from '../../libraries/analysis/directory.js';
// Only the actual successful owner operation can associate a result with facts.
// No alternate ledger, durable identifier or client-supplied completion record.
const completed = new WeakMap<object, { result: unknown; facts: DataDirectoryCompletion }>();
export function rememberDataDirectoryCompletion<T extends object>(result: T, raw: unknown): T {
  completed.set(result, {
    result: structuredClone(result),
    facts: parseDataDirectoryCompletion(raw)
  });
  return result;
}
export function dataDirectoryCompletion(result: object): DataDirectoryCompletion | undefined {
  const original = completed.get(result);
  if (original && !isDeepStrictEqual(original.result, result)) throw invalid();
  return original?.facts;
}

/** Executing facts must come from the original owner's result. Recorded facts
 * must come from an already authenticated original successful ledger receipt.
 * The supplied port must enforce current host/list permissions; source content
 * access remains the resource owner's responsibility, not this metadata selector. */
async function prepareDataDirectoryCompletion(
  db: SqliteDatabase,
  port: DataDirectoryPort,
  inv: DataInvocation,
  raw: unknown,
  phase: 'executing' | 'recorded'
) {
  const facts = parseDataDirectoryCompletion(raw);
  if (!port.assertInvocation) throw new Error('data_directory_scope_unavailable');
  const request = Object.freeze({ ...inv }),
    signal = inv.signal;
  const originalScope = scope(request);
  const assertInvocation = port.assertInvocation.bind(port);
  const check = () => {
    signal.throwIfAborted();
    inv.signal.throwIfAborted();
    if (
      !isDeepStrictEqual(scope(inv), originalScope) ||
      !isDeepStrictEqual(originalScope, facts.invocation)
    )
      throw new Error('data_directory_scope_changed');
  };
  check();
  const collection = dataCollectionReadGuard(request);
  if (collection && !(await db.query(collection.sql, collection.params)).rows.length)
    throw new Error('data_collection_unavailable');
  await assertInvocation(request);
  check();
  const state = facts.after ?? facts.before;
  const where =
    'owner_id=? AND installation_id=? AND scope_id=? AND project_id=? AND path=? AND recursive=?';
  const params = [
    request.subjectId,
    request.installationId,
    request.collectionId ?? request.sessionId ?? request.operationId,
    facts.projectId,
    facts.projectPath,
    facts.recursive ? 1 : 0
  ];
  const guards: SqliteStatement[] = collection ? [collection] : [];
  if (phase === 'executing')
    guards.push({
      sql: state.revision
        ? `SELECT 1 FROM data_directories WHERE ${where} AND revision=? AND sources=?`
        : `SELECT 1 WHERE NOT EXISTS(SELECT 1 FROM data_directories WHERE ${where})`,
      params: state.revision ? [...params, state.revision, JSON.stringify(state.sources)] : params,
      expectRows: 1,
      beforeCommit: true
    });
  const build = facts.after
    ? await DataPublications.selectBuildSources(db, request, facts.after.buildId)
    : null;
  if (
    facts.after &&
    (!build?.frozen ||
      build.digest !== facts.after.buildDigest ||
      !isDeepStrictEqual(
        build.catalog.map((entry) => entry.id),
        facts.after.generationIds
      ) ||
      build.catalog.some(
        (entry) => !facts.files.some((file) => isDeepStrictEqual(file.source, entry.source))
      ) ||
      facts.after.sources.some(
        (file) =>
          !build.catalog.some(
            (entry) =>
              entry.id === file.generationId && isDeepStrictEqual(entry.source, file.source)
          )
      ))
  )
    throw new Error('data_directory_build_changed');
  const lifecycle = {
    get active() {
      return !signal.aborted;
    },
    onDispose(revoke: () => void) {
      signal.addEventListener('abort', revoke, { once: true });
      return () => signal.removeEventListener('abort', revoke);
    }
  };
  const verify = async () => {
    check();
    await assertInvocation(request);
    check();
    if ((await port.target()).projectId !== facts.projectId)
      throw new Error('data_project_changed');
    if (phase === 'executing') {
      if (!isDeepStrictEqual(await listDataDirectory(port, request, facts), facts.listing))
        throw new Error('data_directory_changed');
      for (const file of facts.files)
        if (!isDeepStrictEqual((await port.read(file.path)).source, file.source))
          throw new Error('data_directory_changed');
    } else {
      // Reauthorize the exact original directories, including empty ones. Their
      // current contents are not substituted for the authenticated historical facts.
      for (const directory of facts.listing.directories) await port.list(directory);
    }
    if ((await port.target()).projectId !== facts.projectId)
      throw new Error('data_project_changed');
    await assertInvocation(request);
    check();
  };
  const consume = <T>(task: () => Promise<T>, hasConsumer: boolean): Promise<T> => {
    check();
    const read = () =>
      db.withLifecycleCommitGuard(lifecycle, () =>
        db.withReadConsumerGuard(() =>
          db.withCommitGuard(guards, async () => {
            await db.query('SELECT 1');
            if (hasConsumer) await verify();
            const value = await db.withLifecycleCommitGuard(lifecycle, task);
            await verify();
            return value;
          })
        )
      );
    return build ? build.withRead(read) : read();
  };
  const withRead = <T>(task: () => Promise<T>): Promise<T> => consume(task, true);
  return {
    selected: Object.freeze({ facts, catalog: build?.catalog ?? Object.freeze([]), withRead }),
    validateSelection: () => consume(async () => {}, false)
  };
}

/** A reusable selector authenticates its facts before returning, then rechecks
 * both boundaries of every later consumer. */
export async function selectDataDirectoryCompletion(
  db: SqliteDatabase,
  port: DataDirectoryPort,
  inv: DataInvocation,
  raw: unknown,
  phase: 'executing' | 'recorded'
) {
  const prepared = await prepareDataDirectoryCompletion(db, port, inv, raw, phase);
  await prepared.validateSelection();
  return prepared.selected;
}

/** Consume authenticated completion facts immediately under both read boundaries. */
export async function consumeDataDirectoryCompletion<T>(
  db: SqliteDatabase,
  port: DataDirectoryPort,
  inv: DataInvocation,
  raw: unknown,
  phase: 'executing' | 'recorded',
  task: (selected: Awaited<ReturnType<typeof selectDataDirectoryCompletion>>) => Promise<T>
): Promise<T> {
  const { selected } = await prepareDataDirectoryCompletion(db, port, inv, raw, phase);
  // No facts leave the owner until the first read boundary has authenticated
  // them. The same final SQL, source and host checks guard callback completion.
  return selected.withRead(() => task(selected));
}
