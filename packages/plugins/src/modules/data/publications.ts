import { z } from 'zod';
import { newEntityId } from '@keeco/ids';
import type { SqliteDatabase, SqliteStatement } from '@keeco/storage';
import { versionRefSchema, type DataInvocation } from './contracts.js';
import type { DataCatalogEntry } from './repository.js';
import { encodeDataArchive, decodeDataArchive, type DataArchiveOwner } from './archive.js';
import { textDigest, type Representation, type UnifiedDataStore } from './store.js';
import { readDataRepresentations, type DataReadView } from './exploration.js';
import { dataGenerationInsert, readDataGeneration } from './generations.js';
import { dataCollectionReadGuard, withDataCollectionScope } from './collections.js';

const id = z
  .string()
  .regex(/^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
export const dataPublicationSchemas = {
  'data.workspace.prepare': z.strictObject({
    collectionId: id.optional(),
    generationIds: z.array(id).max(1000)
  }),
  'data.build.status': z.strictObject({ collectionId: id.optional(), buildId: id }),
  'data.build.verify': z.strictObject({ collectionId: id.optional(), buildId: id }),
  'data.build.freeze': z.strictObject({ collectionId: id.optional(), buildId: id }),
  'data.build.abort': z.strictObject({ collectionId: id.optional(), buildId: id }),
  'data.workspace.export': z.strictObject({ collectionId: id.optional(), revisionId: id }),
  'data.workspace.export.release': z.strictObject({ collectionId: id.optional(), exportId: id }),
  'data.workspace.restore': z.strictObject({
    collectionId: id.optional(),
    artifactId: id,
    digest: z.string().regex(/^sha256:[a-f0-9]{64}$/)
  }),
  'data.workspace.publish': z.strictObject({ collectionId: id.optional(), buildId: id }),
  'data.workspace.history': z.strictObject({
    collectionId: id.optional(),
    offset: z.number().int().min(0).default(0),
    limit: z.number().int().min(1).max(100).default(20)
  }),
  'data.workspace.rollback': z.strictObject({
    collectionId: id.optional(),
    revisionId: id,
    expectedRevisionId: id,
    expectedEpoch: z.number().int().min(0)
  }),
  'data.workspace.protect': z.strictObject({
    collectionId: id.optional(),
    revisionId: id,
    protected: z.boolean()
  }),
  'data.workspace.retention': z.strictObject({
    collectionId: id.optional(),
    mode: z.enum(['latest', 'recent', 'all']),
    keepLast: z.number().int().min(1).max(1000).default(10)
  }),
  'data.workspace.collect': z.strictObject({
    collectionId: id.optional(),
    dryRun: z.boolean().default(true)
  }),
  'data.read.begin': z.strictObject({ collectionId: id.optional(), revisionId: id.optional() }),
  'data.read.close': z.strictObject({ collectionId: id.optional(), readId: id })
};
export type DataPublicationTool = keyof typeof dataPublicationSchemas;
export const dataPublicationDescriptions: Record<DataPublicationTool, string> = {
  'data.build.status': '读取当前数据集合的构建状态、冻结摘要及发布结果；构建可跨任务继续。',
  'data.build.verify':
    '验证构建中每个来源的内容摘要、表示和当前访问权限；未冻结构建还必须匹配当前原文件。',
  'data.build.freeze':
    '验证后冻结构建的不可变内容与摘要，后续原文件更新不改变它，发布时仍重新校验访问权限。',
  'data.build.abort': '废弃未发布构建，释放数据保留引用；已发布版本不能通过此操作删除。',
  'data.workspace.export':
    '通过制品所有者导出保留的数据版本，包含带摘要的文档、表和图。导出引用保留原版本，模型缓存、记忆和技能不在快照中。',
  'data.workspace.export.release': '释放导出对原版本和制品的保留引用，不删除原文件或导出制品。',
  'data.workspace.restore':
    '校验本人制品、格式、摘要和当前来源权限，恢复为新的冻结构建；需另行 publish，失败不改变当前版本。不执行包内代码或文件路径。',
  'data.workspace.prepare':
    '为当前会话的数据集合准备一次发布，明确传入完整选定的来源 generationIds。返回新增、修改、移除和未变来源；未列入的旧来源会从新版本移除，原文件不删除。',
  'data.workspace.publish':
    '校验准备阶段的所有来源仍未变化，原子发布其文档、表和关系表示。并发更新冲突时拒绝覆盖，旧版仍可读；buildId 由 prepare 返回。',
  'data.workspace.history':
    '分页查看当前会话数据集合的已发布/已清理历史、head 和 epoch。版本固定数据，不延续已撤销权限。',
  'data.workspace.rollback':
    '将当前会话的数据集合 head 回滚到保留版本。必须传入 history 返回的 expectedRevisionId 和 expectedEpoch；不改变已经打开的读取上下文。',
  'data.workspace.protect': '保护或取消保护数据发布版本，保护版本不被历史清理删除。',
  'data.workspace.retention':
    '设置当前会话数据集合的历史保留策略：latest、recent 或 all。设置不会立即删除历史，清理由 collect 单独执行。',
  'data.workspace.collect':
    '预览或应用发布历史清理。默认 dryRun=true；保留当前 head、受保护版本及有效读取租约。清理不再保留的发布清单和无引用的数据表示；其他集合、live 来源和未发布构建引用的数据保留，不删除原始文件、记忆、技能或宿主审计记录。',
  'data.read.begin':
    '固定当前会话数据集合的已发布版本，返回 readId；后续 data.sources/read/search/table/graph 工具传同一 readId。读取租约每次使用续期五分钟，过期拒绝而不切换版本。',
  'data.read.close': '关闭当前任务的读取上下文并释放历史保留租约。结束探索后调用，可重复关闭。'
};
interface Manifest {
  id: string;
  sources: string[];
  parent: string | null;
  epoch: number;
  createdAt: number;
}
const key = (inv: DataInvocation) => [
  inv.subjectId,
  inv.installationId,
  inv.collectionId ?? inv.sessionId ?? inv.operationId
];
const readLeaseMs = 300000;
const readLifecycle = (signal: AbortSignal) => ({
  get active() {
    return !signal.aborted;
  },
  onDispose: (revoke: () => void) => {
    signal.addEventListener('abort', revoke, { once: true });
    return () => signal.removeEventListener('abort', revoke);
  }
});

// References only: no content/row/vector tables and no live-head selector.
const readReferencesSql = `SELECT r.revision_id,p.manifest,
  (SELECT json_group_array(json_array(source_id,generation_id,representation_id,name,kind,json(source))) FROM (
    SELECT j.value AS source_id,g.id AS generation_id,json_extract(g.representation,'$.id') AS representation_id,
      NULLIF(json_extract(g.representation,'$.name'),'') AS name,
      json_extract(g.representation,'$.kind') AS kind,json_extract(g.representation,'$.source') AS source
    FROM json_each(p.manifest,'$.sources') j
    LEFT JOIN data_generations g ON g.id=j.value AND g.owner_id=r.owner_id
    ORDER BY CAST(j.key AS INTEGER))) AS sources
  FROM data_publication_readers r JOIN data_publications p
    ON p.id=r.revision_id AND p.owner_id=r.owner_id
      AND p.installation_id=r.installation_id AND p.scope_id=r.scope_id
  WHERE r.id=? AND r.owner_id=? AND r.installation_id=? AND r.scope_id=? AND r.run_id=?
    AND r.expires_at>(julianday('now')-2440587.5)*86400000
    AND p.manifest IS NOT NULL AND json_array_length(p.manifest,'$.sources')<=1000`;

const readReferencesSchema = z
  .array(
    z.tuple([
      z.string(),
      z.string().nullable(),
      z.string().nullable(),
      z.string().nullable(),
      z.enum(['document', 'table', 'graph']).nullable(),
      versionRefSchema.nullable()
    ])
  )
  .max(1000);

// The expressions below are local SQL constants, never caller-supplied SQL.
const generationReferences = (owner: string, ids: string) => `(SELECT json_group_array(
  json_array(source_id,generation_id,representation_id,name,kind,json(source))) FROM (
    SELECT j.value AS source_id,g.id AS generation_id,json_extract(g.representation,'$.id') AS representation_id,
      NULLIF(json_extract(g.representation,'$.name'),'') AS name,
      json_extract(g.representation,'$.kind') AS kind,json_extract(g.representation,'$.source') AS source
    FROM json_each(${ids}) j LEFT JOIN data_generations g ON g.id=j.value AND g.owner_id=${owner}
    ORDER BY CAST(j.key AS INTEGER)))`;
const buildReferencesSql = `SELECT b.state,b.frozen_digest,b.published_id,b.sources AS source_ids,
  json_array(b.id,b.state,b.frozen_digest,b.published_id,b.sources) AS proof,
  ${generationReferences('b.owner_id', 'b.sources')} AS sources
  FROM data_publication_builds b WHERE b.id=? AND b.owner_id=? AND b.installation_id=? AND b.scope_id=?
    AND b.state IN ('prepared','frozen') AND json_array_length(b.sources)<=1000
    AND (b.state='frozen' OR b.published_id IS NULL OR EXISTS(
      SELECT 1 FROM data_publications p WHERE p.id=b.published_id AND p.owner_id=b.owner_id
        AND p.installation_id=b.installation_id AND p.scope_id=b.scope_id
        AND p.manifest IS NOT NULL AND json_extract(p.manifest,'$.id')=p.id
        AND json_extract(p.manifest,'$.sources')=b.sources))`;
const revisionReferencesSql = `SELECT json_extract(p.manifest,'$.sources') AS source_ids,
  json_array(p.id,p.manifest) AS proof,
  ${generationReferences('p.owner_id', "json_extract(p.manifest,'$.sources')")} AS sources
  FROM data_publications p WHERE p.id=? AND p.owner_id=? AND p.installation_id=? AND p.scope_id=?
    AND p.manifest IS NOT NULL AND json_extract(p.manifest,'$.id')=p.id
    AND json_array_length(p.manifest,'$.sources')<=1000`;

// Preparing a diff consumes identity metadata, not the previous source's bytes.
const diffReferences = (owner: string, ids: string) => `(SELECT json_group_array(
  json_array(source_id,generation_id,representation_id,json(resource),kind,table_key)) FROM (
    SELECT j.value AS source_id,g.id AS generation_id,json_extract(g.representation,'$.id') AS representation_id,
      json_extract(g.representation,'$.source.resource') AS resource,
      json_extract(g.representation,'$.kind') AS kind,json_extract(g.representation,'$.table.key') AS table_key
    FROM json_each(${ids}) j LEFT JOIN data_generations g ON g.id=j.value AND g.owner_id=${owner}
    ORDER BY CAST(j.key AS INTEGER)))`;
const preparationReferencesSql = `WITH original AS (
    SELECT b.id,b.parent,b.epoch,b.sources,p.manifest,
      ${diffReferences('b.owner_id', 'b.sources')} AS current_sources,
      ${diffReferences('b.owner_id', "json_extract(p.manifest,'$.sources')")} AS previous_sources
    FROM data_publication_builds b LEFT JOIN data_publications p ON p.id=b.parent
      AND p.owner_id=b.owner_id AND p.installation_id=b.installation_id AND p.scope_id=b.scope_id
    WHERE b.id=? AND b.owner_id=? AND b.installation_id=? AND b.scope_id=?
      AND json_array_length(b.sources)<=1000
      AND (b.parent IS NULL OR (p.manifest IS NOT NULL AND json_extract(p.manifest,'$.id')=p.id
        AND json_array_length(p.manifest,'$.sources')<=1000))
  ) SELECT parent,epoch,current_sources,previous_sources,'[]' AS source_ids,'[]' AS sources,
    json_array(id,parent,epoch,sources,manifest,current_sources,previous_sources) AS proof FROM original`;
const diffReferencesSchema = z
  .array(
    z.tuple([
      z.string().min(1),
      z.string().nullable(),
      z.string().nullable(),
      versionRefSchema.shape.resource.nullable(),
      z.enum(['document', 'table', 'graph']).nullable(),
      z.string().nullable()
    ])
  )
  .max(1000);
function preparationIdentities(value: unknown) {
  const entries = diffReferencesSchema.parse(JSON.parse(String(value)));
  if (new Set(entries.map(([sourceId]) => sourceId)).size !== entries.length)
    throw new Error('data_revision_source_missing');
  return entries.map(([sourceId, generationId, representationId, resource, kind, tableKey]) => {
    if (sourceId !== generationId || representationId !== generationId || !resource || !kind)
      throw new Error('data_revision_source_missing');
    return { id: sourceId, identity: JSON.stringify([resource, kind, tableKey ?? '']) };
  });
}

const headReferencesSql = `WITH request AS (
    SELECT ? AS owner_id,? AS installation_id,? AS scope_id
  ) SELECT h.revision_id,
  CASE WHEN h.revision_id IS NULL THEN '[]' ELSE json_extract(p.manifest,'$.sources') END AS source_ids,
  json_array(h.scope_id,h.revision_id,h.epoch,p.manifest) AS proof,
  ${generationReferences('p.owner_id', "json_extract(p.manifest,'$.sources')")} AS sources
  FROM request r LEFT JOIN data_publication_heads h ON h.owner_id=r.owner_id
    AND h.installation_id=r.installation_id AND h.scope_id=r.scope_id
  LEFT JOIN data_publications p ON p.id=h.revision_id
    AND p.owner_id=h.owner_id AND p.installation_id=h.installation_id AND p.scope_id=h.scope_id
  WHERE h.revision_id IS NULL OR (p.manifest IS NOT NULL AND json_extract(p.manifest,'$.id')=p.id
    AND json_array_length(p.manifest,'$.sources')<=1000)`;

// The extra row is part of the pagination proof but contributes no source grant.
const historyReferencesSql = `WITH request AS (
    SELECT ? AS paging,? AS owner_id,? AS installation_id,? AS scope_id
  ), page AS (
    SELECT p.id,p.manifest,p.created_at,p.protected FROM data_publications p,request r
    WHERE p.owner_id=r.owner_id AND p.installation_id=r.installation_id AND p.scope_id=r.scope_id
    ORDER BY p.created_at DESC,p.id DESC
    LIMIT (SELECT json_extract(paging,'$.limit')+1 FROM request)
    OFFSET (SELECT json_extract(paging,'$.offset') FROM request)
  ), snapshot AS (
    SELECT json_group_array(json_array(id,manifest,created_at,protected)) AS revisions FROM page
  ) SELECT '[]' AS source_ids,'[]' AS sources,revisions,
    json_array(json(revisions),(SELECT json_array(h.revision_id,h.epoch,h.retention,h.keep_last)
      FROM data_publication_heads h,request r WHERE h.owner_id=r.owner_id
        AND h.installation_id=r.installation_id AND h.scope_id=r.scope_id)) AS proof FROM snapshot`;

async function selectRetainedSources(
  db: SqliteDatabase,
  inv: DataInvocation,
  sql: string,
  selector: string | undefined,
  unavailable: string
) {
  const scope = key(inv),
    operationId = inv.operationId,
    collectionId = inv.collectionId,
    sessionId = inv.sessionId,
    releaseDigest = inv.releaseDigest,
    signal = inv.signal;
  const checkScope = () => {
    signal.throwIfAborted();
    inv.signal.throwIfAborted();
    if (
      JSON.stringify(key(inv)) !== JSON.stringify(scope) ||
      inv.operationId !== operationId ||
      inv.collectionId !== collectionId ||
      inv.sessionId !== sessionId ||
      inv.releaseDigest !== releaseDigest
    )
      throw new Error(unavailable);
  };
  checkScope();
  const params = selector === undefined ? scope : [selector, ...scope];
  const row = (await db.query(sql, params)).rows[0];
  checkScope();
  if (!row) throw new Error(unavailable);
  const collection = dataCollectionReadGuard(inv);
  if (collection && !(await db.query(collection.sql, collection.params)).rows.length)
    throw new Error('data_collection_unavailable');
  checkScope();
  const sourceIds = String(row.source_ids),
    sources = String(row.sources),
    proof = String(row.proof);
  const ids = z.array(z.string().min(1)).max(1000).parse(JSON.parse(sourceIds));
  const references = readReferencesSchema.parse(JSON.parse(sources));
  if (ids.length !== references.length || new Set(ids).size !== ids.length)
    throw new Error('data_revision_source_missing');
  const catalog: DataCatalogEntry[] = references.map(
    ([sourceId, generationId, representationId, name, kind, source], index) => {
      if (
        !generationId ||
        ids[index] !== sourceId ||
        sourceId !== generationId ||
        representationId !== generationId ||
        !kind ||
        !source
      )
        throw new Error('data_revision_source_missing');
      Object.freeze(source.resource);
      if (source.extraction) Object.freeze(source.extraction);
      Object.freeze(source);
      return Object.freeze({ id: generationId, ...(name === null ? {} : { name }), kind, source });
    }
  );
  const guard: SqliteStatement = {
    sql: `SELECT 1 FROM (${sql}) WHERE source_ids=? AND sources=? AND proof=?`,
    params: [...params, sourceIds, sources, proof],
    expectRows: 1,
    beforeCommit: true
  };
  return {
    row,
    guard,
    selection: Object.freeze({
      catalog: Object.freeze(catalog),
      withRead: <T>(task: () => Promise<T>): Promise<T> => {
        checkScope();
        return db.withLifecycleCommitGuard(readLifecycle(signal), () =>
          db.withReadConsumerGuard(() =>
            db.withCommitGuard(collection ? [guard, collection] : [guard], async () => {
              checkScope();
              await db.query('SELECT 1');
              const result = await db.withLifecycleCommitGuard(readLifecycle(signal), task);
              checkScope();
              return result;
            })
          )
        );
      }
    })
  };
}

/** Publication metadata references existing immutable generations; source bytes are not duplicated. */
export class DataPublications {
  constructor(
    private readonly db: SqliteDatabase,
    private readonly data: UnifiedDataStore,
    private readonly archives?: DataArchiveOwner
  ) {}

  /** Read-only original build references. Prepared builds still require live reads. */
  static async selectBuildSources(db: SqliteDatabase, inv: DataInvocation, buildId: string) {
    const { row, selection } = await selectRetainedSources(
      db,
      inv,
      buildReferencesSql,
      buildId,
      'data_build_unavailable'
    );
    const state = z.enum(['prepared', 'frozen']).parse(row.state);
    const digest = z
      .string()
      .regex(/^sha256:[a-f0-9]{64}$/)
      .nullable()
      .parse(row.frozen_digest);
    const revisionId = z.string().min(1).nullable().parse(row.published_id);
    if (state === 'frozen' && !digest) throw new Error('data_build_digest_mismatch');
    return Object.freeze({
      ...selection,
      buildId,
      state,
      digest,
      revisionId,
      frozen: state === 'frozen' || revisionId !== null
    });
  }

  /** Original prepare facts. Previous sources only prove the diff and never enter the read catalog. */
  static async selectPreparationSources(db: SqliteDatabase, inv: DataInvocation, buildId: string) {
    const build = await DataPublications.selectBuildSources(db, inv, buildId);
    const { row, selection } = await selectRetainedSources(
      db,
      inv,
      preparationReferencesSql,
      buildId,
      'data_preparation_unavailable'
    );
    const current = preparationIdentities(row.current_sources);
    const previous = preparationIdentities(row.previous_sources);
    const before = new Map(previous.map((entry) => [entry.identity, entry.id]));
    const after = new Map(current.map((entry) => [entry.identity, entry.id]));
    if (after.size !== current.length) throw new Error('data_duplicate_source');
    const changes = Object.freeze({
      added: Object.freeze(
        current.filter((entry) => !before.has(entry.identity)).map((entry) => entry.id)
      ),
      modified: Object.freeze(
        current
          .filter((entry) => before.has(entry.identity) && before.get(entry.identity) !== entry.id)
          .map((entry) => entry.id)
      ),
      unchanged: Object.freeze(
        current.filter((entry) => before.get(entry.identity) === entry.id).map((entry) => entry.id)
      ),
      removed: Object.freeze(
        previous.filter((entry) => !after.has(entry.identity)).map((entry) => entry.id)
      )
    });
    const withRead = <T>(task: () => Promise<T>): Promise<T> =>
      build.withRead(() => selection.withRead(task));
    await withRead(async () => {});
    return Object.freeze({
      ...build,
      parentRevisionId: z.string().min(1).nullable().parse(row.parent),
      parentEpoch: z.number().int().min(0).parse(row.epoch),
      changes,
      withRead
    });
  }

  /** Select one retained revision without consulting or changing the current head. */
  static async selectRevisionSources(db: SqliteDatabase, inv: DataInvocation, revisionId: string) {
    const { selection } = await selectRetainedSources(
      db,
      inv,
      revisionReferencesSql,
      revisionId,
      'data_revision_unavailable'
    );
    return Object.freeze({ ...selection, revisionId });
  }

  /** Revalidate exactly the revisions recorded by an original history receipt. */
  static async selectRevisionSetSources(
    db: SqliteDatabase,
    inv: DataInvocation,
    revisionIds: readonly string[]
  ) {
    const ids = z.array(z.string().min(1)).min(1).max(100).parse(revisionIds);
    if (new Set(ids).size !== ids.length) throw new Error('data_revision_set_invalid');
    const selections: Awaited<ReturnType<typeof selectRetainedSources>>[] = [];
    const catalog = new Map<string, DataCatalogEntry>();
    for (const revisionId of ids) {
      const retained = await selectRetainedSources(
        db,
        inv,
        revisionReferencesSql,
        revisionId,
        'data_revision_unavailable'
      );
      selections.push(retained);
      for (const entry of retained.selection.catalog) catalog.set(entry.id, entry);
    }
    const guards = selections.map((retained) => retained.guard);
    const withRead = <T>(task: () => Promise<T>): Promise<T> =>
      selections[0]!.selection.withRead(() =>
        db.withCommitGuard(guards, async () => {
          await db.query('SELECT 1');
          return task();
        })
      );
    await withRead(async () => {});
    return Object.freeze({
      revisionIds: Object.freeze(ids),
      catalog: Object.freeze([...catalog.values()]),
      withRead
    });
  }

  /** Resolve the default read target without opening or renewing a reader. */
  static async selectHeadSources(db: SqliteDatabase, inv: DataInvocation) {
    const { row, selection } = await selectRetainedSources(
      db,
      inv,
      headReferencesSql,
      undefined,
      'data_no_published_revision'
    );
    return Object.freeze({
      ...selection,
      revisionId: z.string().min(1).nullable().parse(row.revision_id)
    });
  }

  /** Read only the requested page's references; pruned and lookahead rows grant no sources. */
  static async selectHistorySources(
    db: SqliteDatabase,
    inv: DataInvocation,
    paging: { offset?: number; limit?: number } = {}
  ) {
    const { offset, limit } = dataPublicationSchemas['data.workspace.history'].parse(paging);
    const { row, selection } = await selectRetainedSources(
      db,
      inv,
      historyReferencesSql,
      JSON.stringify({ offset, limit }),
      'data_history_unavailable'
    );
    const revisions = z
      .array(z.tuple([z.string().min(1), z.string().nullable(), z.number(), z.number()]))
      .max(101)
      .parse(JSON.parse(String(row.revisions)))
      .slice(0, limit)
      .filter((item) => item[1] !== null);
    const retained = revisions.length
      ? await DataPublications.selectRevisionSetSources(
          db,
          inv,
          revisions.map(([revisionId]) => revisionId)
        )
      : null;
    // Validate the combined snapshot after selecting all revisions, including an empty page.
    const withRead = <T>(task: () => Promise<T>): Promise<T> =>
      selection.withRead(() => (retained ? retained.withRead(task) : task()));
    await withRead(async () => {});
    return Object.freeze({
      revisionIds: Object.freeze(revisions.map(([revisionId]) => revisionId)),
      catalog: retained?.catalog ?? Object.freeze([]),
      withRead
    });
  }

  /** Trusted declaration selection, not a content read or access grant. The
   * original reader still authorizes resources and alone renews its lease. */
  static async selectReadSources(db: SqliteDatabase, inv: DataInvocation, readId: string) {
    const scope = key(inv),
      runId = inv.operationId,
      signal = inv.signal,
      collectionId = inv.collectionId,
      sessionId = inv.sessionId,
      releaseDigest = inv.releaseDigest;
    const checkScope = () => {
      signal.throwIfAborted();
      inv.signal.throwIfAborted();
      if (
        JSON.stringify(key(inv)) !== JSON.stringify(scope) ||
        inv.operationId !== runId ||
        inv.collectionId !== collectionId ||
        inv.sessionId !== sessionId ||
        inv.releaseDigest !== releaseDigest
      )
        throw new Error('data_read_context_unavailable');
    };
    checkScope();
    const params = [readId, ...scope, runId];
    const row = (await db.query(readReferencesSql, params)).rows[0];
    checkScope();
    if (!row) throw new Error('data_read_context_unavailable');
    const collectionGuard = dataCollectionReadGuard(inv);
    if (
      collectionGuard &&
      !(await db.query(collectionGuard.sql, collectionGuard.params)).rows.length
    )
      throw new Error('data_collection_unavailable');
    checkScope();
    const revisionId = String(row.revision_id),
      manifest = String(row.manifest),
      sources = String(row.sources);
    const parsedManifest = JSON.parse(manifest) as Manifest;
    const references = readReferencesSchema.parse(JSON.parse(sources));
    if (
      parsedManifest.id !== revisionId ||
      !Array.isArray(parsedManifest.sources) ||
      parsedManifest.sources.length !== references.length ||
      new Set(parsedManifest.sources).size !== references.length
    )
      throw new Error('data_revision_source_missing');
    const catalog: DataCatalogEntry[] = references.map(
      ([sourceId, generationId, representationId, name, kind, source], index) => {
        if (
          !generationId ||
          generationId !== sourceId ||
          representationId !== generationId ||
          parsedManifest.sources[index] !== generationId ||
          !kind ||
          !source
        )
          throw new Error('data_revision_source_missing');
        Object.freeze(source.resource);
        if (source.extraction) Object.freeze(source.extraction);
        Object.freeze(source);
        return Object.freeze({
          id: generationId,
          ...(name === null ? {} : { name }),
          kind,
          source
        });
      }
    );
    const guard: SqliteStatement = {
      sql: `SELECT 1 FROM (${readReferencesSql}) WHERE revision_id=? AND manifest=? AND sources=?`,
      params: [...params, revisionId, manifest, sources],
      expectRows: 1,
      beforeCommit: true
    };
    return Object.freeze({
      revisionId,
      catalog: Object.freeze(catalog),
      withRead: <T>(task: () => Promise<T>): Promise<T> => {
        checkScope();
        return db.withLifecycleCommitGuard(readLifecycle(signal), () =>
          db.withReadConsumerGuard(() =>
            db.withCommitGuard(collectionGuard ? [guard, collectionGuard] : [guard], async () => {
              checkScope();
              await db.query('SELECT 1');
              const result = await db.withLifecycleCommitGuard(readLifecycle(signal), task);
              checkScope();
              return result;
            })
          )
        );
      }
    });
  }
  private async authorize(inv: DataInvocation, write = false) {
    inv.signal.throwIfAborted();
    await this.data.authority.authorize(inv, write ? 'store' : 'query');
  }
  private async head(inv: DataInvocation) {
    const row = (
      await this.db.query(
        'SELECT * FROM data_publication_heads WHERE owner_id=? AND installation_id=? AND scope_id=?',
        key(inv)
      )
    ).rows[0];
    return {
      revisionId: row?.revision_id ? String(row.revision_id) : null,
      epoch: Number(row?.epoch ?? 0),
      mode: String(row?.retention ?? 'latest'),
      keepLast: Number(row?.keep_last ?? 10)
    };
  }
  private async manifest(inv: DataInvocation, revisionId: string): Promise<Manifest> {
    const row = (
      await this.db.query(
        'SELECT manifest FROM data_publications WHERE id=? AND owner_id=? AND installation_id=? AND scope_id=?',
        [revisionId, ...key(inv)]
      )
    ).rows[0];
    if (!row?.manifest) throw new Error('data_revision_unavailable');
    return JSON.parse(String(row.manifest)) as Manifest;
  }
  private async previousIdentities(inv: DataInvocation, revisionId: string) {
    const row = (
      await this.db.query(
        `SELECT ${diffReferences('p.owner_id', "json_extract(p.manifest,'$.sources')")} AS sources
        FROM data_publications p WHERE p.id=? AND p.owner_id=? AND p.installation_id=? AND p.scope_id=?
          AND p.manifest IS NOT NULL AND json_extract(p.manifest,'$.id')=p.id
          AND json_array_length(p.manifest,'$.sources')<=1000`,
        [revisionId, ...key(inv)]
      )
    ).rows[0];
    if (!row) throw new Error('data_revision_unavailable');
    return preparationIdentities(row.sources);
  }
  private async withSourceRead<T>(inv: DataInvocation, task: () => Promise<T>): Promise<T> {
    inv.signal.throwIfAborted();
    const result = this.data.authority.withRead
      ? await this.data.authority.withRead(inv, task)
      : await task();
    inv.signal.throwIfAborted();
    return result;
  }
  private async sources(inv: DataInvocation, manifest: Manifest) {
    return this.withSourceRead(inv, () => this.sourcesInRead(inv, manifest));
  }
  private async sourcesInRead(inv: DataInvocation, manifest: Manifest) {
    const result: Representation[] = [];
    for (const generationId of manifest.sources) {
      const r = await readDataGeneration(this.db, inv.subjectId, generationId);
      if (!r) throw new Error('data_revision_source_missing');
      if (this.data.resources.authorizeRead) await this.data.resources.authorizeRead(inv, r.source);
      else await this.data.resources.read(inv, r.source); // No separate authority port means historical access may fail, never bypass.
      inv.signal.throwIfAborted();
      result.push(r);
    }
    return result;
  }
  private async build(inv: DataInvocation, buildId: string) {
    const build = (
      await this.db.query(
        'SELECT * FROM data_publication_builds WHERE id=? AND owner_id=? AND installation_id=? AND scope_id=?',
        [buildId, ...key(inv)]
      )
    ).rows[0];
    if (!build) throw new Error('data_build_unavailable');
    return build;
  }
  private async verifyBuild(inv: DataInvocation, build: Record<string, unknown>) {
    if (build.state === 'aborted') throw new Error('data_build_aborted');
    const ids = JSON.parse(String(build.sources)) as string[];
    const records =
      build.state === 'frozen' || build.published_id
        ? await this.sources(inv, { sources: ids } as Manifest)
        : await readDataRepresentations(this.data, inv, ids);
    const encoded = encodeDataArchive(records);
    if (build.frozen_digest && textDigest(encoded) !== build.frozen_digest)
      throw new Error('data_build_digest_mismatch');
    return records;
  }
  async assertLiveReadAllowed(inv: DataInvocation) {
    await this.authorize(inv);
    const active = (
      await this.db.query(
        'SELECT id FROM data_publication_readers WHERE owner_id=? AND installation_id=? AND scope_id=? AND run_id=? AND expires_at>? ORDER BY id LIMIT 2',
        [...key(inv), inv.operationId, Date.now()]
      )
    ).rows;
    if (active.length)
      throw new Error(
        `data_read_context_required: pass an active readId (${active.map((row) => String(row.id)).join(', ')}) to read the pinned revision, or close the contexts before a live read`
      );
  }
  async reader(
    inv: DataInvocation,
    readId: string
  ): Promise<{ revisionId: string; view: DataReadView }> {
    await this.authorize(inv);
    const renew = async () => {
      await this.authorize(inv);
      const now = Date.now();
      const rows = (
        await this.db.query(
          'UPDATE data_publication_readers SET expires_at=? WHERE id=? AND owner_id=? AND installation_id=? AND scope_id=? AND run_id=? AND expires_at>? RETURNING revision_id',
          [now + readLeaseMs, readId, ...key(inv), inv.operationId, now]
        )
      ).rows;
      if (!rows[0]) throw new Error('data_read_context_unavailable');
      return String(rows[0].revision_id);
    };
    await withDataCollectionScope(this.db, inv, renew);
    const selected = await DataPublications.selectReadSources(this.db, inv, readId);
    const { revisionId } = selected;
    const checkRequest = (request: DataInvocation) => {
      if (
        JSON.stringify(key(request)) !== JSON.stringify(key(inv)) ||
        request.operationId !== inv.operationId
      )
        throw new Error('data_read_context_unavailable');
      request.signal.throwIfAborted();
    };
    const withRead = async <T>(request: DataInvocation, task: () => Promise<T>): Promise<T> => {
      checkRequest(request);
      const result = await selected.withRead(() =>
        this.data.authority.withRead ? this.data.authority.withRead(inv, task) : task()
      );
      checkRequest(request);
      return result;
    };
    const { manifest, records } = await withRead(inv, async () => {
      const manifest = await this.manifest(inv, revisionId);
      return { manifest, records: await this.sourcesInRead(inv, manifest) };
    });
    return {
      revisionId,
      view: {
        list: async (request) => {
          return withRead(request, async () => {
            await renew();
            await this.sourcesInRead(inv, manifest);
            return records;
          });
        },
        resources: {
          read: async (request, source) => {
            return withRead(request, async () => {
              await renew();
              const record = records.find(
                (r) => JSON.stringify(r.source) === JSON.stringify(source)
              );
              if (!record) throw new Error('data_source_outside_revision');
              if (this.data.resources.authorizeRead)
                await this.data.resources.authorizeRead(inv, source);
              else await this.data.resources.read(inv, source);
              return record.text;
            });
          }
        },
        authority: {
          authorize: async (request, operation) => {
            checkRequest(request);
            if (operation !== 'query') throw new Error('data_read_context_is_read_only');
            await withRead(request, async () => {
              await renew();
              await this.sourcesInRead(inv, manifest);
            });
          },
          withRead
        }
      }
    };
  }
  async call(inv: DataInvocation, tool: DataPublicationTool, raw: unknown): Promise<unknown> {
    return withDataCollectionScope(this.db, inv, () => this.callInCollection(inv, tool, raw));
  }
  private async callInCollection(
    inv: DataInvocation,
    tool: DataPublicationTool,
    raw: unknown
  ): Promise<unknown> {
    const writing = ![
      'data.workspace.history',
      'data.build.status',
      'data.build.verify',
      'data.read.begin',
      'data.read.close'
    ].includes(tool);
    await this.authorize(inv, writing);
    return this.db.coordinate(`data-publication:${JSON.stringify(key(inv))}`, async () => {
      await this.authorize(inv, writing);
      if (tool === 'data.workspace.export.release') {
        const args = dataPublicationSchemas[tool].parse(raw);
        await this.db.transaction([
          {
            sql: 'DELETE FROM data_publication_exports WHERE id=? AND owner_id=? AND installation_id=? AND scope_id=?',
            params: [args.exportId, ...key(inv)]
          }
        ]);
        return { released: true };
      }
      if (tool === 'data.workspace.export') {
        if (!this.archives) throw new Error('data_archive_owner_unavailable');
        const args = dataPublicationSchemas[tool].parse(raw);
        const manifest = await this.manifest(inv, args.revisionId);
        const content = encodeDataArchive(await this.sources(inv, manifest));
        const exportId = newEntityId();
        const artifact = await this.archives.put(
          content,
          `data-${manifest.id}.json`,
          `data-export:${inv.subjectId}:${manifest.id}:${textDigest(content)}`
        );
        await this.authorize(inv, true);
        await this.sources(inv, manifest);
        await this.db.transaction([
          {
            sql: 'INSERT INTO data_publication_exports VALUES(?,?,?,?,?,?,?)',
            params: [exportId, ...key(inv), manifest.id, artifact.artifactId, artifact.digest]
          }
        ]);
        return { exportId, revisionId: manifest.id, ...artifact, formatVersion: 1 };
      }
      if (tool === 'data.workspace.restore') {
        if (!this.archives) throw new Error('data_archive_owner_unavailable');
        const archives = this.archives;
        const args = dataPublicationSchemas[tool].parse(raw);
        const records = await this.withSourceRead(inv, async () => {
          const content = await archives.read(args.artifactId, args.digest);
          if (textDigest(content) !== args.digest) throw new Error('data_archive_digest_mismatch');
          const records = decodeDataArchive(content);
          for (const r of records) {
            if (this.data.resources.authorizeRead)
              await this.data.resources.authorizeRead(inv, r.source);
            else await this.data.resources.read(inv, r.source);
          }
          return records;
        });
        await this.authorize(inv, true);
        const head = await this.head(inv),
          buildId = newEntityId();
        const restored = records.map((r) => ({ ...r, id: newEntityId() }));
        const digest = textDigest(encodeDataArchive(restored));
        await this.db.transaction([
          ...restored.flatMap((r) =>
            dataGenerationInsert(
              inv.subjectId,
              JSON.stringify([r.source.resource, r.kind, r.table?.key ?? '']),
              r
            )
          ),
          {
            sql: "INSERT INTO data_publication_builds(id,owner_id,installation_id,scope_id,run_id,sources,parent,epoch,published_id,state,frozen_digest) VALUES(?,?,?,?,?,?,?,?,NULL,'frozen',?)",
            params: [
              buildId,
              ...key(inv),
              inv.operationId,
              JSON.stringify(restored.map((r) => r.id)),
              head.revisionId,
              head.epoch,
              digest
            ]
          }
        ]);
        return {
          buildId,
          state: 'frozen',
          digest,
          generationIds: restored.map((r) => r.id),
          ...head
        };
      }
      if (tool.startsWith('data.build.')) {
        const { buildId } = dataPublicationSchemas['data.build.status'].parse(raw);
        const build = await this.build(inv, buildId);
        if (tool === 'data.build.status')
          return {
            buildId,
            state: build.published_id ? 'published' : build.state,
            digest: build.frozen_digest,
            revisionId: build.published_id,
            generationIds: JSON.parse(String(build.sources))
          };
        if (tool === 'data.build.abort') {
          if (build.published_id) throw new Error('data_build_already_published');
          await this.db.transaction([
            {
              sql: "UPDATE data_publication_builds SET state='aborted' WHERE id=? AND published_id IS NULL",
              params: [buildId]
            }
          ]);
          return { buildId, state: 'aborted' };
        }
        const records = await this.verifyBuild(inv, build);
        const digest = textDigest(encodeDataArchive(records));
        if (tool === 'data.build.freeze')
          await this.db.transaction([
            {
              sql: "UPDATE data_publication_builds SET state='frozen',frozen_digest=? WHERE id=? AND state!='aborted'",
              params: [digest, buildId]
            }
          ]);
        return {
          buildId,
          verified: true,
          state: tool === 'data.build.freeze' ? 'frozen' : build.state,
          digest,
          sourceCount: records.length
        };
      }
      if (tool === 'data.workspace.prepare') {
        const args = dataPublicationSchemas[tool].parse(raw);
        const sources = await readDataRepresentations(this.data, inv, args.generationIds);
        const head = await this.head(inv),
          previous = head.revisionId ? await this.previousIdentities(inv, head.revisionId) : [];
        const identity = (r: Representation) =>
          JSON.stringify([r.source.resource, r.kind, r.table?.key ?? '']);
        const before = new Map(previous.map((r) => [r.identity, r]));
        const after = new Map(sources.map((r) => [identity(r), r]));
        if (after.size !== sources.length) throw new Error('data_duplicate_source');
        const buildId = newEntityId();
        await this.db.transaction([
          {
            sql: 'INSERT INTO data_publication_builds(id,owner_id,installation_id,scope_id,run_id,sources,parent,epoch,published_id) VALUES(?,?,?,?,?,?,?,?,NULL)',
            params: [
              buildId,
              ...key(inv),
              inv.operationId,
              JSON.stringify(args.generationIds),
              head.revisionId,
              head.epoch
            ]
          }
        ]);
        return {
          buildId,
          ...head,
          changes: {
            added: sources.filter((r) => !before.has(identity(r))).map((r) => r.id),
            modified: sources
              .filter((r) => before.has(identity(r)) && before.get(identity(r))!.id !== r.id)
              .map((r) => r.id),
            unchanged: sources.filter((r) => before.get(identity(r))?.id === r.id).map((r) => r.id),
            removed: previous.filter((r) => !after.has(r.identity)).map((r) => r.id)
          }
        };
      }
      if (tool === 'data.workspace.publish') {
        const args = dataPublicationSchemas[tool].parse(raw);
        const build = await this.build(inv, args.buildId);
        if (build.published_id) {
          const manifest = await this.manifest(inv, String(build.published_id));
          await this.sources(inv, manifest);
          return { ...manifest, replayed: true };
        }
        const sources = JSON.parse(String(build.sources)) as string[];
        await this.verifyBuild(inv, build);
        const head = await this.head(inv);
        if (head.revisionId !== build.parent || head.epoch !== Number(build.epoch))
          throw new Error('data_publication_conflict');
        await this.authorize(inv, true);
        const manifest: Manifest = {
          id: newEntityId(),
          sources,
          parent: head.revisionId,
          epoch: head.epoch + 1,
          createdAt: Date.now()
        };
        await this.db.transaction([
          {
            sql: 'INSERT OR IGNORE INTO data_publication_heads(owner_id,installation_id,scope_id) VALUES(?,?,?)',
            params: key(inv)
          },
          {
            sql: 'INSERT INTO data_publications VALUES(?,?,?,?,?,?,0)',
            params: [manifest.id, ...key(inv), JSON.stringify(manifest), manifest.createdAt]
          },
          {
            sql: 'UPDATE data_publication_heads SET revision_id=?,epoch=epoch+1 WHERE owner_id=? AND installation_id=? AND scope_id=? AND revision_id IS ? AND epoch=? RETURNING epoch',
            params: [manifest.id, ...key(inv), head.revisionId, head.epoch],
            expectRows: 1
          },
          {
            sql: 'UPDATE data_publication_builds SET published_id=? WHERE id=?',
            params: [manifest.id, args.buildId]
          }
        ]);
        return { ...manifest, replayed: false };
      }
      if (tool === 'data.read.begin') {
        const args = dataPublicationSchemas[tool].parse(raw);
        const revisionId = args.revisionId ?? (await this.head(inv)).revisionId;
        if (!revisionId) throw new Error('data_no_published_revision');
        const manifest = await this.manifest(inv, revisionId);
        await this.sources(inv, manifest);
        const readId = newEntityId(),
          expiresAt = Date.now() + readLeaseMs;
        await this.db.transaction([
          {
            sql: 'INSERT INTO data_publication_readers VALUES(?,?,?,?,?,?,?)',
            params: [readId, ...key(inv), inv.operationId, revisionId, expiresAt]
          }
        ]);
        return { readId, revisionId, expiresAt, generationIds: manifest.sources };
      }
      if (tool === 'data.read.close') {
        const args = dataPublicationSchemas[tool].parse(raw);
        await this.db.transaction([
          {
            sql: 'DELETE FROM data_publication_readers WHERE id=? AND owner_id=? AND installation_id=? AND scope_id=? AND run_id=?',
            params: [args.readId, ...key(inv), inv.operationId]
          }
        ]);
        return { closed: true };
      }
      if (tool === 'data.workspace.history') {
        const args = dataPublicationSchemas[tool].parse(raw);
        const rows = (
          await this.db.query(
            'SELECT * FROM data_publications WHERE owner_id=? AND installation_id=? AND scope_id=? ORDER BY created_at DESC,id DESC LIMIT ? OFFSET ?',
            [...key(inv), args.limit + 1, args.offset]
          )
        ).rows;
        for (const row of rows.slice(0, args.limit))
          if (row.manifest) await this.sources(inv, JSON.parse(String(row.manifest)) as Manifest);
        return {
          ...(await this.head(inv)),
          revisions: rows.slice(0, args.limit).map((row) => ({
            id: row.id,
            createdAt: row.created_at,
            protected: !!row.protected,
            state: row.manifest ? 'published' : 'pruned'
          })),
          nextOffset: rows.length > args.limit ? args.offset + args.limit : null
        };
      }
      if (tool === 'data.workspace.rollback') {
        const args = dataPublicationSchemas[tool].parse(raw);
        await this.sources(inv, await this.manifest(inv, args.revisionId));
        await this.db.transaction([
          {
            sql: 'UPDATE data_publication_heads SET revision_id=?,epoch=epoch+1 WHERE owner_id=? AND installation_id=? AND scope_id=? AND revision_id=? AND epoch=? RETURNING epoch',
            params: [args.revisionId, ...key(inv), args.expectedRevisionId, args.expectedEpoch],
            expectRows: 1
          }
        ]);
        return this.head(inv);
      }
      if (tool === 'data.workspace.protect') {
        const args = dataPublicationSchemas[tool].parse(raw);
        await this.sources(inv, await this.manifest(inv, args.revisionId));
        await this.db.transaction([
          {
            sql: 'UPDATE data_publications SET protected=? WHERE id=? AND owner_id=? AND installation_id=? AND scope_id=?',
            params: [args.protected ? 1 : 0, args.revisionId, ...key(inv)]
          }
        ]);
        return args;
      }
      if (tool === 'data.workspace.retention') {
        const args = dataPublicationSchemas[tool].parse(raw);
        await this.db.transaction([
          {
            sql: 'INSERT INTO data_publication_heads(owner_id,installation_id,scope_id,retention,keep_last) VALUES(?,?,?,?,?) ON CONFLICT(owner_id,installation_id,scope_id) DO UPDATE SET retention=excluded.retention,keep_last=excluded.keep_last',
            params: [...key(inv), args.mode, args.keepLast]
          }
        ]);
        return args;
      }
      const args = dataPublicationSchemas['data.workspace.collect'].parse(raw);
      const head = await this.head(inv),
        now = Date.now();
      const rows = (
        await this.db.query(
          'SELECT id,protected FROM data_publications WHERE owner_id=? AND installation_id=? AND scope_id=? AND manifest IS NOT NULL AND NOT EXISTS(SELECT 1 FROM data_publication_exports e WHERE e.revision_id=data_publications.id) ORDER BY created_at DESC,id DESC',
          key(inv)
        )
      ).rows;
      const active = new Set(
        (
          await this.db.query(
            'SELECT revision_id FROM data_publication_readers WHERE expires_at>?',
            [now]
          )
        ).rows.map((row) => String(row.revision_id))
      );
      const keepCount =
        head.mode === 'all' ? rows.length : head.mode === 'recent' ? head.keepLast : 1;
      const candidates = rows
        .filter(
          (row, index) =>
            index >= keepCount &&
            row.id !== head.revisionId &&
            !row.protected &&
            !active.has(String(row.id))
        )
        .map((row) => String(row.id));
      // Published builds retain identifiers after manifest pruning, so a later collection
      // can retry reclamation once references in other collections have been released.
      const ownedGenerations = (
        await this.db.query(
          "SELECT DISTINCT j.value AS id FROM data_publication_builds b,json_each(b.sources) j WHERE b.owner_id=? AND b.installation_id=? AND b.scope_id=? AND (b.published_id IS NOT NULL OR b.state='aborted')",
          key(inv)
        )
      ).rows.map((row) => String(row.id));
      const eligible: string[] = [];
      let reclaimablePayloadBytes = 0;
      const unreferenced = `NOT EXISTS(SELECT 1 FROM data_heads h WHERE h.generation_id=g.id)
        AND NOT EXISTS(SELECT 1 FROM data_publications p,json_each(p.manifest,'$.sources') j WHERE j.value=g.id AND p.id NOT IN (SELECT value FROM json_each(?)))
        AND NOT EXISTS(SELECT 1 FROM data_publication_builds b,json_each(b.sources) j WHERE b.published_id IS NULL AND b.state!='aborted' AND j.value=g.id)`;
      for (const generationId of ownedGenerations) {
        const row = (
          await this.db.query(
            `SELECT payload_bytes AS bytes FROM data_generations g WHERE g.id=? AND g.owner_id=? AND ${unreferenced}`,
            [generationId, inv.subjectId, JSON.stringify(candidates)]
          )
        ).rows[0];
        if (row) {
          eligible.push(generationId);
          reclaimablePayloadBytes += Number(row.bytes);
        }
      }
      let revisions = candidates,
        generations = eligible,
        reclaimedPayloadBytes = 0;
      if (!args.dryRun) {
        const statements: SqliteStatement[] = candidates.map((revisionId) => ({
          sql: 'UPDATE data_publications SET manifest=NULL WHERE id=? AND protected=0 AND NOT EXISTS(SELECT 1 FROM data_publication_exports e WHERE e.revision_id=data_publications.id) AND NOT EXISTS(SELECT 1 FROM data_publication_heads h WHERE h.revision_id=data_publications.id) AND NOT EXISTS(SELECT 1 FROM data_publication_readers WHERE revision_id=? AND expires_at>?) RETURNING id',
          params: [revisionId, revisionId, now]
        }));
        // Recheck every reference inside the same write transaction. Cross-collection
        // publishers cannot acquire a new reference between this check and deletion.
        for (const generationId of eligible)
          statements.push({
            sql: `DELETE FROM data_generations AS g WHERE id=? AND owner_id=? AND ${unreferenced} RETURNING id,payload_bytes AS bytes`,
            params: [generationId, inv.subjectId, '[]']
          });
        statements.push({
          sql: 'DELETE FROM data_publication_readers WHERE expires_at<=?',
          params: [now]
        });
        const results = await this.db.transaction(statements);
        revisions = results
          .slice(0, candidates.length)
          .flatMap((r) => r.rows.map((row) => String(row.id)));
        const deleted = results
          .slice(candidates.length, candidates.length + eligible.length)
          .flatMap((r) => r.rows);
        generations = deleted.map((row) => String(row.id));
        reclaimedPayloadBytes = deleted.reduce((total, row) => total + Number(row.bytes), 0);
      }
      return {
        dryRun: args.dryRun,
        revisions,
        generations,
        reclaimablePayloadBytes,
        reclaimedPayloadBytes,
        scope: 'unreferenced-publication-data',
        storageEffect:
          'Deleted payload space is reusable by SQLite; database file compaction is not performed.',
        originalResourcesDeleted: false
      };
    });
  }
}
