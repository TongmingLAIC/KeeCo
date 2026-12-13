import { isDeepStrictEqual } from 'node:util';
import type { SqliteDatabase } from '@keeco/storage';
import type { DataInvocation, VersionRef } from './contracts.js';
import { UnifiedDataStore, textDigest } from './store.js';
import { DataPublications } from './publications.js';
import { parseTable } from './csv.js';
import { withDataRead } from './ports.js';
import { withDataCollectionScope } from './collections.js';
import {
  parseDataDirectoryCompletion,
  rememberDataDirectoryCompletion
} from './directory-completion.js';
export {
  dataDirectoryCompletion,
  dataDirectoryCompletionSchema,
  parseDataDirectoryCompletion,
  selectDataDirectoryCompletion,
  consumeDataDirectoryCompletion,
  type DataDirectoryCompletion
} from './directory-completion.js';
import {
  parseDataDirectoryArgs,
  listDataDirectory,
  type DataDirectoryPort
} from './directory-observation.js';
export {
  dataDirectorySchema,
  selectDataDirectoryObservation,
  type DataDirectoryPort
} from './directory-observation.js';
export const dataDirectoryDescription =
  '检查当前项目指定目录的新增、修改、删除与未变来源。默认 dryRun=true；recursive=true 才访问子目录。dryRun=false 接入变化文件、撤回已删除来源并准备冻结构建，另行 publish 才切换集合版本。不删除原文件，不接入不支持格式或越过授权目录；目录截断或变化时拒绝发布。';
type Observed = { path: string; source: VersionRef; generationId: string };
export async function syncDataDirectory(
  db: SqliteDatabase,
  data: UnifiedDataStore,
  port: DataDirectoryPort,
  inv: DataInvocation,
  raw: unknown
) {
  const args = parseDataDirectoryArgs(raw);
  const request = Object.freeze({ ...inv });
  if (args.collectionId !== undefined && args.collectionId !== request.collectionId)
    throw new Error('data_directory_scope_changed');
  return withDataCollectionScope(db, request, () =>
    syncDirectoryInScope(db, data, port, request, args)
  );
}
async function syncDirectoryInScope(
  db: SqliteDatabase,
  data: UnifiedDataStore,
  port: DataDirectoryPort,
  inv: DataInvocation,
  args: ReturnType<typeof parseDataDirectoryArgs>
) {
  await data.authority.authorize(inv, args.dryRun ? 'query' : 'store');
  const observe = async <T>(task: () => Promise<T>) => {
    inv.signal.throwIfAborted();
    await port.assertInvocation?.(inv);
    const value = await task();
    await port.assertInvocation?.(inv);
    inv.signal.throwIfAborted();
    return value;
  };
  const read = <T>(task: () => Promise<T>) =>
    withDataRead(data.authority, inv, () => observe(task));
  const target = await read(() => port.target());
  const scope = inv.collectionId ?? inv.sessionId ?? inv.operationId;
  const key = [
    inv.subjectId,
    inv.installationId,
    scope,
    target.projectId,
    args.projectPath,
    args.recursive ? 1 : 0
  ];
  return db.coordinate(`data-directory:${JSON.stringify(key)}`, async () => {
    const before = (
      await db.query(
        'SELECT * FROM data_directories WHERE owner_id=? AND installation_id=? AND scope_id=? AND project_id=? AND path=? AND recursive=?',
        key
      )
    ).rows[0];
    const previous: Observed[] = before ? JSON.parse(String(before.sources)) : [];
    const enumerate = () => listDataDirectory(port, inv, args);
    const verifyRead = async (
      listing: Awaited<ReturnType<typeof listDataDirectory>>,
      files: readonly { path: string; source: VersionRef }[]
    ) => {
      if (
        (await port.target()).projectId !== target.projectId ||
        !isDeepStrictEqual(await enumerate(), listing)
      )
        throw new Error('data_directory_changed');
      for (const f of files)
        if (!isDeepStrictEqual((await port.read(f.path)).source, f.source))
          throw new Error('data_directory_changed');
      await data.authority.authorize(inv, args.dryRun ? 'query' : 'store');
      inv.signal.throwIfAborted();
    };
    const { listing, files } = await read(async () => {
      const listing = await observe(enumerate);
      const files: { path: string; name: string; text: string; source: VersionRef }[] = [];
      let bytes = 0;
      for (const path of listing.paths) {
        const file = await observe(() => port.read(path));
        bytes += Buffer.byteLength(file.text);
        if (bytes > 32 * 1024 * 1024) throw new Error('data_directory_byte_budget');
        files.push({ path, ...file });
      }
      // No model or writes intervene: retain the same declaration interval
      // while rechecking every original listing and source before proceeding.
      await observe(() => verifyRead(listing, files));
      return { listing, files };
    });
    const old = new Map(previous.map((r) => [r.path, r]));
    const changes = {
      added: files.filter((f) => !old.has(f.path)).map((f) => f.path),
      modified: files
        .filter((f) => old.has(f.path) && !isDeepStrictEqual(old.get(f.path)!.source, f.source))
        .map((f) => f.path),
      unchanged: files
        .filter((f) => isDeepStrictEqual(old.get(f.path)?.source, f.source))
        .map((f) => f.path),
      removed: previous.filter((p) => !listing.paths.includes(p.path)).map((p) => p.path)
    };
    const verify = () => read(() => verifyRead(listing, files));
    const { signal: _signal, ...invocation } = inv;
    const completion = {
      version: 'keeco-data-directory-completion-v1',
      invocation,
      projectId: target.projectId,
      projectPath: args.projectPath,
      recursive: args.recursive,
      dryRun: args.dryRun,
      before: { revision: Number(before?.revision ?? 0), sources: previous },
      listing,
      files: files.map(({ path, source }) => ({ path, source }))
    };
    if (args.dryRun)
      return rememberDataDirectoryCompletion(
        { dryRun: true as const, changes, skipped: listing.skipped, sourceCount: files.length },
        { ...completion, after: null }
      );
    // Reject malformed original metadata before importing or retracting sources.
    parseDataDirectoryCompletion({ ...completion, dryRun: true, after: null });
    const observed: Observed[] = [];
    for (const file of files) {
      const current = await data.originalForResource(inv, file.source);
      let generationId = current?.id;
      if (!current || !isDeepStrictEqual(current.source, file.source)) {
        const structured = /\.(json|jsonl|ndjson|xlsx)$/i.test(file.path);
        const columns = /\.csv$/i.test(file.path) ? parseTable(file.text).columns : [];
        const kind = columns.length
          ? ['subject', 'relation', 'object'].every((c) => columns.includes(c))
            ? 'graph'
            : 'table'
          : 'document';
        generationId = (
          structured
            ? await data.storeStructured(inv, file.source, file.name, current?.id ?? null)
            : await data.store(inv, file.source, kind, current?.id ?? null, file.name)
        ).generationId;
      }
      observed.push({ path: file.path, source: file.source, generationId: generationId! });
    }
    await verify();
    const selected = await data.catalogForResources(
      inv,
      files.map((file) => file.source)
    );
    const publications = new DataPublications(db, data);
    const build = (await publications.call(inv, 'data.workspace.prepare', {
      generationIds: selected.map((r) => r.id)
    })) as { buildId: string };
    const frozen = (await publications.call(inv, 'data.build.freeze', {
      buildId: build.buildId
    })) as { digest: string };
    await verify();
    const removedSources = previous.filter((p) => changes.removed.includes(p.path));
    for (const removed of removedSources) {
      // Only retract the exact previously observed generation, never a concurrent replacement.
      const current = await data.list(inv, [removed.generationId]);
      if (current.length) await data.forgetSource(inv, removed.generationId);
    }
    // Without removals no await separates the post-freeze observation from
    // the original SQL commit fence. Removal work still gets its own tail check.
    if (removedSources.length) await verify();
    const stateWhere =
      'owner_id=? AND installation_id=? AND scope_id=? AND project_id=? AND path=? AND recursive=?';
    const nextRevision = Number(before?.revision ?? 0) + 1;
    const nextSources = JSON.stringify(observed);
    await db.transaction([
      {
        sql: before
          ? `SELECT 1 FROM data_directories WHERE ${stateWhere} AND revision=? AND sources=?`
          : `SELECT 1 WHERE NOT EXISTS(SELECT 1 FROM data_directories WHERE ${stateWhere})`,
        params: before ? [...key, Number(before.revision), String(before.sources)] : key,
        expectRows: 1
      },
      {
        sql: 'INSERT INTO data_directories VALUES(?,?,?,?,?,?,?,?) ON CONFLICT(owner_id,installation_id,scope_id,project_id,path,recursive) DO UPDATE SET revision=excluded.revision,sources=excluded.sources WHERE data_directories.revision=? RETURNING revision',
        params: [...key, nextRevision, nextSources, Number(before?.revision ?? 0)],
        expectRows: 1
      },
      {
        sql: `SELECT 1 FROM data_directories WHERE ${stateWhere} AND revision=? AND sources=?`,
        params: [...key, nextRevision, nextSources],
        expectRows: 1,
        beforeCommit: true
      }
    ]);
    return rememberDataDirectoryCompletion(
      {
        dryRun: false as const,
        ...build,
        state: 'frozen',
        changes,
        skipped: listing.skipped,
        sourceCount: files.length,
        observationDigest: textDigest(JSON.stringify(observed)),
        originalResourcesDeleted: false
      },
      {
        ...completion,
        after: {
          revision: nextRevision,
          sources: observed,
          buildId: build.buildId,
          buildDigest: frozen.digest,
          generationIds: selected.map((entry) => entry.id)
        }
      }
    );
  });
}
