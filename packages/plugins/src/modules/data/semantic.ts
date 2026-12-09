import { z } from 'zod';
import type { SqliteDatabase } from '@keeco/storage';
import type { DataInvocation } from './contracts.js';
import type { DataModels } from './ports.js';
import { dataTextChunks, readDataRepresentations, type DataReadView } from './exploration.js';
import { textDigest } from './store.js';

export const dataSemanticSchemas = {
  'data.index.status': z.strictObject({ generationId: z.string().uuid() }),
  'data.index.remove': z.strictObject({
    generationId: z.string().uuid(),
    profile: z.string().min(1).max(200)
  }),
  'data.index': z.strictObject({
    generationId: z.string().uuid(),
    offset: z.number().int().min(0).default(0),
    limit: z.number().int().min(1).max(32).default(16)
  }),
  'data.search.semantic': z.strictObject({
    generationIds: z.array(z.string().uuid()).min(1).max(100),
    collectionId: z.string().uuid().optional(),
    readId: z.string().uuid().optional(),
    query: z.string().trim().min(1).max(4000),
    limit: z.number().int().min(1).max(100).default(10)
  })
};
export type DataSemanticTool = keyof typeof dataSemanticSchemas;
export const dataSemanticDescriptions: Record<DataSemanticTool, string> = {
  'data.index.status':
    '检查指定文档的实际分块索引配置、已完成分块数和存储量；未配置模型也可检查已有索引。',
  'data.index.remove':
    '删除指定文档、指定模型配置的派生向量索引，释放索引配额。不会删除原文或其他模型配置，可按需重建。',
  'data.index':
    '使用 DataMind 设置中选择的 embedding 模型分批建立文档分块索引。offset 是分块序号；按 nextOffset 继续。已完成且模型配置相同的分块可复用；失败保留此前完成部分，未配置模型则明确拒绝，不自动替换模型。',
  'data.search.semantic':
    '使用已配置的 embedding 模型检索指定资料的向量分块，返回原文位置和索引覆盖率。缺少索引时先 data.index；partial 表示部分资料尚未索引，不能将未命中解释为没有相关事实。模型配置不同的索引不混用。'
};
const validVector = (vector: number[]) =>
  vector.length > 0 &&
  vector.length <= 4096 &&
  vector.every(Number.isFinite) &&
  Number.isFinite(Math.hypot(...vector)) &&
  Math.hypot(...vector) > 0;
export function dataCosine(left: number[], right: number[]) {
  if (!validVector(left) || !validVector(right) || left.length !== right.length)
    throw new Error('data_vector_incompatible');
  const leftNorm = Math.hypot(...left),
    rightNorm = Math.hypot(...right);
  return Math.max(
    -1,
    Math.min(
      1,
      left.reduce((sum, value, index) => sum + (value / leftNorm) * (right[index]! / rightNorm), 0)
    )
  );
}
export class DataSemanticIndex {
  constructor(private readonly db: SqliteDatabase) {}
  async call(
    view: DataReadView,
    models: DataModels,
    inv: DataInvocation,
    tool: DataSemanticTool,
    raw: unknown
  ) {
    await view.authority.authorize(
      inv,
      ['data.index', 'data.index.remove'].includes(tool) ? 'store' : 'query'
    );
    if (tool === 'data.index.status' || tool === 'data.index.remove') {
      const args = dataSemanticSchemas[tool].parse(raw);
      const [source] = await readDataRepresentations(view, inv, [args.generationId]);
      if (source!.kind !== 'document') throw new Error('data_document_required');
      if (tool === 'data.index.remove') {
        const remove = dataSemanticSchemas[tool].parse(raw);
        await this.db.transaction([
          {
            sql: 'DELETE FROM data_chunk_vectors WHERE owner_id=? AND generation_id=? AND profile=?',
            params: [inv.subjectId, remove.generationId, remove.profile]
          }
        ]);
        return { removed: true, originalResourcesDeleted: false };
      }
      const profiles = (
        await this.db.query(
          'SELECT profile,COUNT(*) AS indexed,SUM(length(CAST(vector AS BLOB))) AS bytes FROM data_chunk_vectors WHERE owner_id=? AND generation_id=? GROUP BY profile',
          [inv.subjectId, args.generationId]
        )
      ).rows;
      return {
        generationId: args.generationId,
        totalChunks: dataTextChunks(source!.text).length,
        profiles,
        limits: { accountBytes: 512 * 1024 * 1024, queryBytes: 32 * 1024 * 1024 }
      };
    }
    if (!models.embed || !models.embeddingProfile) throw new Error('data_embedding_not_configured');
    await models.assertEmbeddingProfile?.(inv);
    const profile = models.embeddingProfile;
    if (tool === 'data.index') {
      const args = dataSemanticSchemas[tool].parse(raw);
      const [source] = await readDataRepresentations(view, inv, [args.generationId]);
      if (source!.kind !== 'document') throw new Error('data_document_required');
      const chunks = dataTextChunks(source!.text);
      if (args.offset > chunks.length) throw new Error('data_offset_out_of_range');
      let reused = 0,
        embedded = 0;
      for (const chunk of chunks.slice(args.offset, args.offset + args.limit)) {
        inv.signal.throwIfAborted();
        await readDataRepresentations(view, inv, [source!.id]);
        const digest = textDigest(chunk.text);
        if (
          Number(
            (
              await this.db.query(
                'SELECT COALESCE(SUM(length(CAST(vector AS BLOB))),0) AS bytes FROM data_chunk_vectors WHERE owner_id=?',
                [inv.subjectId]
              )
            ).rows[0]?.bytes ?? 0
          ) >=
          512 * 1024 * 1024
        )
          throw new Error('data_index_byte_budget');
        const cached = (
          await this.db.query(
            'SELECT vector FROM data_chunk_vectors WHERE owner_id=? AND profile=? AND digest=? LIMIT 1',
            [inv.subjectId, profile, digest]
          )
        ).rows[0];
        const vector = cached
          ? (JSON.parse(String(cached.vector)) as number[])
          : await models.embed(inv, chunk.text);
        if (!validVector(vector)) throw new Error('data_vector_invalid');
        if (cached) reused++;
        else embedded++;
        await readDataRepresentations(view, inv, [source!.id]);
        await view.authority.authorize(inv, 'store');
        await models.assertEmbeddingProfile?.(inv);
        inv.signal.throwIfAborted();
        await this.db.transaction([
          {
            sql: 'SELECT 1 WHERE COALESCE((SELECT SUM(length(CAST(vector AS BLOB))) FROM data_chunk_vectors WHERE owner_id=?),0)+?<=? OR EXISTS(SELECT 1 FROM data_chunk_vectors WHERE owner_id=? AND generation_id=? AND profile=? AND chunk_offset=?)',
            params: [
              inv.subjectId,
              Buffer.byteLength(JSON.stringify(vector)),
              512 * 1024 * 1024,
              inv.subjectId,
              source!.id,
              profile,
              chunk.offset
            ],
            expectRows: 1
          },
          {
            sql: 'INSERT INTO data_chunk_vectors VALUES(?,?,?,?,?,?) ON CONFLICT(owner_id,generation_id,profile,chunk_offset) DO NOTHING',
            params: [
              inv.subjectId,
              source!.id,
              profile,
              chunk.offset,
              digest,
              JSON.stringify(vector)
            ]
          }
        ]);
      }
      const end = Math.min(chunks.length, args.offset + args.limit);
      return {
        generationId: source!.id,
        totalChunks: chunks.length,
        embedded,
        reused,
        nextOffset: end < chunks.length ? end : null,
        profile
      };
    }
    const args = dataSemanticSchemas[tool].parse(raw);
    const sources = await readDataRepresentations(view, inv, args.generationIds);
    if (sources.some((source) => source.kind !== 'document'))
      throw new Error('data_document_required');
    const indexBytes = Number(
      (
        await this.db.query(
          'SELECT COALESCE(SUM(length(CAST(vector AS BLOB))),0) AS bytes FROM data_chunk_vectors WHERE owner_id=? AND profile=? AND generation_id IN (SELECT value FROM json_each(?))',
          [inv.subjectId, profile, JSON.stringify(args.generationIds)]
        )
      ).rows[0]?.bytes ?? 0
    );
    if (indexBytes > 32 * 1024 * 1024)
      throw new Error('data_semantic_query_byte_budget: select fewer source generations');
    const query = await models.embed(inv, args.query);
    if (!validVector(query)) throw new Error('data_vector_invalid');
    const hits = [],
      coverage = [];
    for (const source of sources) {
      const chunks = dataTextChunks(source.text);
      const rows = (
        await this.db.query(
          'SELECT chunk_offset,digest,vector FROM data_chunk_vectors WHERE owner_id=? AND generation_id=? AND profile=?',
          [inv.subjectId, source.id, profile]
        )
      ).rows;
      const byOffset = new Map(rows.map((row) => [Number(row.chunk_offset), row]));
      let indexed = 0;
      for (const chunk of chunks) {
        const row = byOffset.get(chunk.offset);
        if (!row || row.digest !== textDigest(chunk.text)) continue;
        const score = dataCosine(query, JSON.parse(String(row.vector)) as number[]);
        indexed++;
        hits.push({
          generationId: source.id,
          name: source.name ?? source.id,
          version: source.source,
          ...chunk,
          locator: `text:${chunk.offset}`,
          score
        });
      }
      coverage.push({ generationId: source.id, indexed, totalChunks: chunks.length });
    }
    await readDataRepresentations(view, inv, args.generationIds);
    await view.authority.authorize(inv, 'query');
    await models.assertEmbeddingProfile?.(inv);
    inv.signal.throwIfAborted();
    return {
      strategy: 'cosine-chunks-v1',
      semantic: true,
      profile,
      partial: coverage.some((item) => item.indexed !== item.totalChunks),
      coverage,
      items: hits
        .sort(
          (a, b) =>
            b.score - a.score || a.generationId.localeCompare(b.generationId) || a.offset - b.offset
        )
        .slice(0, args.limit)
    };
  }
}
