import { createHash } from 'node:crypto';
import { newEntityId } from '@keeco/ids';
import type { SqliteDatabase } from '@keeco/storage';
import { versionRefSchema, type DataInvocation, type VersionRef } from './contracts.js';
import {
  withDataRead,
  type DataAuthority,
  type DataModels,
  type DataResourceOwner
} from './ports.js';
import { parseDataTables } from './tables.js';
import { parseTable } from './csv.js';
import type { DataRepository } from './repository.js';
import { openSqliteDataRepository } from './repository-sqlite.js';
export const textDigest = (text: string) =>
  `sha256:${createHash('sha256').update(text).digest('hex')}`;
export const sourceTextDigest = (source: VersionRef) => source.extraction?.digest ?? source.digest;
export interface Representation {
  id: string;
  name?: string;
  kind: 'document' | 'table' | 'graph';
  source: VersionRef;
  text: string;
  columns: string[];
  rows: Record<string, string>[];
  vector: number[];
  table?: {
    key: string;
    format: 'json' | 'xlsx';
    rowLocators: string[];
    cellTypes: Record<string, string>[];
  };
  graphEvidence?: { quote: string; offset: number; method: 'agent-extracted' }[];
  graphTruncated?: boolean;
}
export class UnifiedDataStore {
  constructor(
    private readonly repository: DataRepository,
    readonly resources: DataResourceOwner,
    readonly models: DataModels,
    readonly authority: DataAuthority
  ) {}
  static async open(
    db: SqliteDatabase,
    resources: DataResourceOwner,
    models: DataModels,
    authority: DataAuthority
  ) {
    return new UnifiedDataStore(await openSqliteDataRepository(db), resources, models, authority);
  }
  async store(
    inv: DataInvocation,
    source: VersionRef,
    kind: Representation['kind'],
    expectedGeneration: string | null,
    name?: string
  ) {
    inv.signal.throwIfAborted();
    await this.authority.authorize(inv, 'store');
    source = versionRefSchema.parse(source);
    if (source.readMode === 'observed') throw new Error('data_snapshot_required');
    const embed = kind === 'document' ? this.models.embed?.bind(this.models) : undefined;
    const read = () => this.resources.read(inv, source);
    const prepare = async (read: () => Promise<string>) => {
      const text = await read();
      if (textDigest(text) !== sourceTextDigest(source)) throw new Error('data_source_changed');
      if (Buffer.byteLength(text) > 2 * 1024 * 1024) throw new Error('data_source_limit');
      const table = kind === 'document' ? { columns: [], rows: [] } : parseTable(text);
      if (
        kind === 'graph' &&
        ['subject', 'relation', 'object'].some((column) => !table.columns.includes(column))
      )
        throw new Error('data_graph_schema_invalid');
      const vector = embed ? await embed(inv, text) : [];
      if (
        embed &&
        (!vector.length || vector.length > 4096 || vector.some((v) => !Number.isFinite(v)))
      )
        throw new Error('data_vector_invalid');
      const representation: Representation = {
        id: newEntityId(),
        ...(name ? { name } : {}),
        kind,
        source,
        text,
        ...table,
        vector
      };
      await this.authority.authorize(inv, 'store');
      inv.signal.throwIfAborted();
      if (textDigest(await read()) !== sourceTextDigest(source))
        throw new Error('data_source_changed');
      return representation;
    };
    // Pure parsing and source revalidation share one original read interval.
    // Model IO/settlement still separates the two reads; publication stays outside.
    const representation = embed
      ? await prepare(() => withDataRead(this.authority, inv, read))
      : await withDataRead(this.authority, inv, () => prepare(read));
    const key = JSON.stringify(source.resource);
    // A candidate never hides the previous complete generation. CAS and all surfaces publish together.
    await this.repository.publish({
      scope: inv,
      resourceKey: key,
      expected: expectedGeneration,
      records: [{ sourceKey: key, value: representation }]
    });
    return { generationId: representation.id, source };
  }
  /** Import document and each structured table as one atomic source generation set. */
  async storeStructured(
    inv: DataInvocation,
    source: VersionRef,
    name: string,
    expectedGeneration: string | null
  ) {
    await this.authority.authorize(inv, 'store');
    inv.signal.throwIfAborted();
    source = versionRefSchema.parse(source);
    if (source.readMode === 'observed') throw new Error('data_snapshot_required');
    const { document, records } = await withDataRead(this.authority, inv, async () => {
      const text = await this.resources.read(inv, source);
      if (textDigest(text) !== sourceTextDigest(source)) throw new Error('data_source_changed');
      if (Buffer.byteLength(text) > 2 * 1024 * 1024) throw new Error('data_source_limit');
      const tables = parseDataTables(name, text);
      const document: Representation = {
        id: newEntityId(),
        name,
        kind: 'document',
        source,
        text,
        columns: [],
        rows: [],
        vector: []
      };
      const records: Representation[] = [
        document,
        ...tables.map((t) => ({
          id: newEntityId(),
          name: `${name} / ${t.name}`,
          kind: 'table' as const,
          source,
          text,
          columns: t.columns,
          rows: t.rows,
          vector: [],
          table: {
            key: t.key,
            format: t.format,
            rowLocators: t.rowLocators,
            cellTypes: t.cellTypes
          }
        }))
      ];
      await this.authority.authorize(inv, 'store');
      inv.signal.throwIfAborted();
      if (textDigest(await this.resources.read(inv, source)) !== sourceTextDigest(source))
        throw new Error('data_source_changed');
      return { document, records };
    });
    const key = JSON.stringify(source.resource);
    await this.repository.publish({
      scope: inv,
      resourceKey: key,
      expected: expectedGeneration,
      records: records.map((value) => ({
        sourceKey: value.table ? JSON.stringify([source.resource, 'table', value.table.key]) : key,
        value
      }))
    });
    return {
      generationId: document.id,
      source,
      tables: records
        .filter((r) => r.table)
        .map((r) => ({ generationId: r.id, name: r.name, rows: r.rows.length }))
    };
  }
  async catalog(
    inv: DataInvocation
  ): Promise<Pick<Representation, 'id' | 'name' | 'kind' | 'source'>[]> {
    return this.catalogSelected(inv);
  }
  /** Exact resource metadata within the existing owner/session catalog. This
   * neither binds resources to the session nor authorizes their content. */
  async catalogForResources(inv: DataInvocation, sources: readonly VersionRef[]) {
    const keys = new Set(
      sources.map((source) => JSON.stringify(versionRefSchema.parse(source).resource))
    );
    return this.catalogSelected(inv, keys);
  }
  private async catalogSelected(
    inv: DataInvocation,
    resourceKeys?: ReadonlySet<string>
  ): Promise<Pick<Representation, 'id' | 'name' | 'kind' | 'source'>[]> {
    await this.authority.authorize(inv, 'query');
    inv.signal.throwIfAborted();
    if (resourceKeys?.size === 0) return [];
    const rows = await this.repository.catalog(inv);
    const visible: Pick<Representation, 'id' | 'name' | 'kind' | 'source'>[] = [];
    for (const value of rows) {
      inv.signal.throwIfAborted();
      const source = versionRefSchema.parse(value.source);
      // Explicit ingestion consumes only this original. Other catalog entries
      // must not enter unrelated resource authorities before being discarded.
      if (resourceKeys !== undefined && !resourceKeys.has(JSON.stringify(source.resource)))
        continue;
      if (!this.resources.visible || (await this.resources.visible(inv, source)))
        visible.push({
          id: value.id,
          ...(value.name ? { name: value.name } : {}),
          kind: value.kind,
          source
        });
    }
    return visible;
  }
  async forResource(inv: DataInvocation, source: VersionRef) {
    const ids = await this.bindResource(inv, source);
    return this.list(inv, ids);
  }
  /** Original generation identity for ingestion CAS/replay. Retained bodies and
   * derived table/graph contents are not needed to identify their original. */
  async originalForResource(
    inv: DataInvocation,
    source: VersionRef
  ): Promise<Pick<Representation, 'id' | 'name' | 'kind' | 'source'> | undefined> {
    source = versionRefSchema.parse(source);
    const ids = await this.bindResource(inv, source);
    await this.authority.authorize(inv, 'query');
    inv.signal.throwIfAborted();
    const headers = await this.repository.headers(inv, ids);
    inv.signal.throwIfAborted();
    for (const { value } of headers) {
      inv.signal.throwIfAborted();
      if (value.table || value.graphEvidence) continue;
      const original = versionRefSchema.parse(value.source);
      if (JSON.stringify(original.resource) !== JSON.stringify(source.resource)) continue;
      if (this.resources.visible && !(await this.resources.visible(inv, original))) continue;
      inv.signal.throwIfAborted();
      return {
        id: value.id,
        ...(value.name ? { name: value.name } : {}),
        kind: value.kind,
        source: original
      };
    }
    return undefined;
  }
  private async bindResource(inv: DataInvocation, source: VersionRef) {
    // Called by explicit ingestion only. Revalidate the original before making
    // a retained representation visible in this session; naming an ID alone
    // in a query never extends its scope.
    await this.authority.authorize(inv, 'store');
    await withDataRead(this.authority, inv, () => this.resources.read(inv, source));
    inv.signal.throwIfAborted();
    await this.repository.bindSession(inv, JSON.stringify(source.resource));
    return (await this.catalogSelected(inv, new Set([JSON.stringify(source.resource)]))).map(
      (r) => r.id
    );
  }
  /** Account-owned ingestion receipts for management, never a query source selector.
   * Metadata remains removable after access to the original resource is revoked. */
  async ownedSources(inv: DataInvocation, after?: string, search = '') {
    await this.authority.authorize(inv, 'query');
    inv.signal.throwIfAborted();
    const rows = await this.repository.ownedSources(inv.subjectId, after, search);
    return {
      items: rows.slice(0, 50).map((row) => ({
        id: String(row.id),
        name: row.name,
        source: row.owner,
        sessionIds: row.sessionIds,
        status:
          row.kind === 'document' && !Number(row.vectors)
            ? ('partial' as const)
            : ('ready' as const),
        ...(row.kind === 'document' && !Number(row.vectors)
          ? { reason: '未建立语义索引；仍可读取原文和进行结构化查询。' }
          : {})
      })),
      ...(rows.length > 50 ? { nextCursor: String(rows[49]!.id) } : {})
    };
  }
  async list(inv: DataInvocation, ids?: string[]): Promise<Representation[]> {
    await this.authority.authorize(inv, 'query');
    inv.signal.throwIfAborted();
    const rows = await this.repository.headers(inv, ids);
    if (rows.reduce((bytes, row) => bytes + row.bytes, 0) > 64 * 1024 * 1024)
      throw new Error('data_catalog_byte_budget');
    const visible: Representation[] = [];
    for (const { value } of rows) {
      inv.signal.throwIfAborted();
      if (!this.resources.visible || (await this.resources.visible(inv, value.source))) {
        const full = await this.repository.readGeneration(inv.subjectId, value.id);
        if (!full) throw new Error('data_source_unavailable');
        visible.push(full);
      }
    }
    return visible;
  }

  /** Bounded live table projection: neither full text nor unrelated rows enter this read. */
  async tablePage(inv: DataInvocation, id: string, offset: number, limit: number) {
    await this.authority.authorize(inv, 'query');
    inv.signal.throwIfAborted();
    if (
      !Number.isSafeInteger(offset) ||
      offset < 0 ||
      !Number.isSafeInteger(limit) ||
      limit < 1 ||
      limit > 100
    )
      throw new Error('data_page_invalid');
    const page = await this.repository.tablePage(inv, id, offset, limit);
    const { header, items } = page;
    if (!header) throw new Error('data_source_unavailable');
    const r = header.value;
    if (this.resources.visible && !(await this.resources.visible(inv, r.source)))
      throw new Error('data_source_unavailable');
    if (r.kind === 'document') throw new Error('data_table_required');
    inv.signal.throwIfAborted();
    const total = header.rowCount;
    if (
      items.length !== Math.min(limit, Math.max(0, total - offset)) ||
      items.some((row, index) => row.index !== offset + index)
    )
      throw new Error('data_generation_parts_missing');
    return {
      metadata: {
        id: r.id,
        ...(r.name ? { name: r.name } : {}),
        source: r.source,
        columns: r.columns,
        format: r.table?.format ?? 'csv'
      },
      total,
      nextOffset: offset + limit < total ? offset + limit : null,
      ...(r.table
        ? {
            cellTypes: items.map((row) => {
              if (row.cellTypes === null) throw new Error('data_generation_parts_missing');
              return row.cellTypes;
            })
          }
        : {}),
      items: items.map((row) => {
        const evidence = row.evidence;
        if ((r.graphEvidence && !evidence) || (r.table && row.locator === null))
          throw new Error('data_generation_parts_missing');
        return {
          values: row.values,
          locator: evidence
            ? `text:${evidence.offset}`
            : row.locator === null
              ? `csv:record:${row.index + 2}`
              : String(row.locator),
          ...(evidence ? { quote: evidence.quote, derived: true } : {})
        };
      })
    };
  }

  /** Publish derived relationships independently of the original document representation. */
  async replaceGraph(
    inv: DataInvocation,
    original: Representation,
    rows: Record<string, string>[],
    evidence: NonNullable<Representation['graphEvidence']>,
    expectedGeneration: string | null,
    truncated: boolean
  ) {
    await this.authority.authorize(inv, 'store');
    inv.signal.throwIfAborted();
    if (
      rows.length !== evidence.length ||
      rows.some((row) => !row.subject || !row.relation || !row.object) ||
      evidence.some(
        (item) =>
          !item.quote ||
          original.text.slice(item.offset, item.offset + item.quote.length) !== item.quote
      )
    )
      throw new Error('data_graph_evidence_invalid');
    if (
      textDigest(
        await withDataRead(this.authority, inv, () => this.resources.read(inv, original.source))
      ) !== sourceTextDigest(original.source)
    )
      throw new Error('data_source_changed');
    const representation: Representation = {
      id: newEntityId(),
      ...(original.name ? { name: original.name } : {}),
      kind: 'graph',
      source: original.source,
      text: original.text,
      columns: ['subject', 'relation', 'object', 'subjectType', 'objectType'],
      rows,
      vector: [],
      graphEvidence: evidence,
      graphTruncated: truncated
    };
    const key = JSON.stringify([original.source.resource, 'derived-graph']);
    await this.authority.authorize(inv, 'store');
    inv.signal.throwIfAborted();
    if (
      textDigest(
        await withDataRead(this.authority, inv, () => this.resources.read(inv, original.source))
      ) !== sourceTextDigest(original.source)
    )
      throw new Error('data_source_changed');
    await this.repository.publish({
      scope: inv,
      resourceKey: JSON.stringify(original.source.resource),
      expected: expectedGeneration,
      original: original.id,
      records: [{ sourceKey: key, value: representation }]
    });
    return {
      generationId: representation.id,
      source: original.source,
      triples: rows.length,
      truncated,
      evidence: 'exact-source-quotes; relationship-semantics-are-agent-extracted'
    };
  }
  async forgetGraph(inv: DataInvocation, graph: Representation) {
    await this.authority.authorize(inv, 'store');
    inv.signal.throwIfAborted();
    if (graph.kind !== 'graph' || !graph.graphEvidence)
      throw new Error('data_managed_graph_required');
    await withDataRead(this.authority, inv, () => this.resources.read(inv, graph.source));
    await this.authority.authorize(inv, 'store');
    await this.repository.removeGraph(
      inv.subjectId,
      JSON.stringify(graph.source.resource),
      graph.id
    );
    return {
      retracted: true,
      generationId: graph.id,
      originalDeleted: false,
      publishedRevisionsChanged: false
    };
  }
  /** Withdrawing account-owned derived data must remain possible after source access is revoked. */
  async forgetSource(inv: DataInvocation, generationId: string) {
    await this.authority.authorize(inv, 'store');
    inv.signal.throwIfAborted();
    const rows = await this.repository.headers(inv, [generationId]);
    if (!rows[0]) throw new Error('data_source_unavailable');
    const source = rows[0].value;
    if (source.graphEvidence || source.table)
      throw new Error('data_original_representation_required');
    await this.authority.authorize(inv, 'store');
    inv.signal.throwIfAborted();
    const removedGenerations = await this.repository.removeSource(
      inv,
      JSON.stringify(source.source.resource),
      generationId
    );
    return {
      removedGenerations,
      originalDeleted: false,
      publishedRevisionsChanged: false
    };
  }
}
