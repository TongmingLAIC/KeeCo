import {
  defineTable,
  type EngineStatement,
  type EngineValue,
  type StorageEngine
} from '@keeco/storage/driver';
import type { Representation } from './store.js';
import { dataGenerationInsert, readDataGeneration } from './generations.js';
import type {
  DataRepository,
  DataScope,
  DataPublication,
  DataCatalogEntry,
  DataGenerationHeader,
  DataGenerationRow
} from './repository.js';

export const dataGenerationsTable = defineTable({
  name: 'data_generations',
  columns: {
    id: { type: 'text', primaryKey: true },
    owner_id: { type: 'text' },
    source_key: { type: 'text' },
    representation: { type: 'json' },
    payload_bytes: { type: 'integer' },
    row_count: { type: 'integer' },
    vector_count: { type: 'integer' },
    source_resource: { type: 'text' },
    name: { type: 'text', nullable: true },
    primary_source: { type: 'boolean' }
  }
});

export const dataHeadsTable = defineTable({
  name: 'data_heads',
  columns: {
    owner_id: { type: 'text' },
    source_key: { type: 'text' },
    generation_id: { type: 'text' }
  },
  unique: [['owner_id', 'source_key']]
});

export const dataSessionSourcesTable = defineTable({
  name: 'data_session_sources',
  columns: {
    owner_id: { type: 'text' },
    session_id: { type: 'text' },
    source_key: { type: 'text' }
  },
  unique: [['owner_id', 'session_id', 'source_key']]
});

export const dataGenerationContentTable = defineTable({
  name: 'data_generation_content',
  columns: {
    generation_id: { type: 'text', primaryKey: true },
    text: { type: 'text' },
    vector: { type: 'json' }
  }
});

export const dataGenerationRowsTable = defineTable({
  name: 'data_generation_rows',
  columns: {
    generation_id: { type: 'text' },
    row_index: { type: 'integer' },
    row_values: { type: 'json' },
    locator: { type: 'text', nullable: true },
    cell_types: { type: 'json', nullable: true },
    graph_evidence: { type: 'json', nullable: true }
  },
  unique: [['generation_id', 'row_index']]
});

type Row = Record<string, EngineValue>;

const json = <T>(value: EngineValue | undefined): T => JSON.parse(String(value)) as T;
const header = (r: Row): DataGenerationHeader => ({
  value: json<Representation>(r['representation']),
  sourceKey: String(r['source_key']),
  bytes: Number(r['payload_bytes']),
  rowCount: Number(r['row_count']),
  vectorCount: Number(r['vector_count'])
});
const row = (r: Row): DataGenerationRow => ({
  index: Number(r['row_index']),
  values: json(r['row_values']),
  locator: r['locator'] === null ? null : String(r['locator']),
  cellTypes: r['cell_types'] === null ? null : json(r['cell_types']),
  evidence: r['graph_evidence'] === null ? null : json(r['graph_evidence'])
});
const HEADER = 'g.id, g.source_key, g.representation, g.payload_bytes, g.row_count, g.vector_count';

/** The live heads of the subject, narrowed to the session's bound sources when there is one. */
function sourceScope(scope: DataScope): { sql: string; params: EngineValue[] } {
  return {
    sql: `FROM data_heads h JOIN data_generations g ON g.id = h.generation_id AND g.owner_id = h.owner_id
      WHERE h.owner_id = ?${
        scope.sessionId
          ? ' AND EXISTS (SELECT 1 FROM data_session_sources s WHERE s.owner_id = g.owner_id AND s.session_id = ? AND s.source_key = g.source_resource)'
          : ''
      }`,
    params: scope.sessionId ? [scope.subjectId, scope.sessionId] : [scope.subjectId]
  };
}

const bind = (scope: DataScope, resourceKey: string): EngineStatement[] =>
  scope.sessionId
    ? [
        {
          sql: 'INSERT INTO data_session_sources (owner_id, session_id, source_key) VALUES (?,?,?) ON CONFLICT DO NOTHING',
          params: [scope.subjectId, scope.sessionId, resourceKey]
        }
      ]
    : [];

/**
 * Generations are immutable; a head names the current one of a source. Every
 * write of one source's heads holds that source's key, so its expectations
 * still hold when the batch commits.
 */
export class SqlDataRepository implements DataRepository {
  constructor(private readonly engine: StorageEngine) {}

  private source<T>(subjectId: string, resourceKey: string, work: () => Promise<T>): Promise<T> {
    return this.engine.coordinate(JSON.stringify(['data-source', subjectId, resourceKey]), work);
  }

  async publish(input: DataPublication) {
    const { scope, resourceKey, expected, records, original } = input;
    const headKey = original ? records[0]!.sourceKey : resourceKey;
    const statements: EngineStatement[] = [
      ...(original
        ? [
            {
              sql: 'SELECT 1 FROM data_heads WHERE owner_id = ? AND source_key = ? AND generation_id = ?',
              params: [scope.subjectId, resourceKey, original],
              expectRows: 1
            }
          ]
        : bind(scope, resourceKey)),
      expected === null
        ? {
            sql: 'SELECT 1 FROM data_heads WHERE owner_id = ? AND source_key = ?',
            params: [scope.subjectId, headKey],
            expectRows: 0
          }
        : {
            sql: 'SELECT 1 FROM data_heads WHERE owner_id = ? AND source_key = ? AND generation_id = ?',
            params: [scope.subjectId, headKey, expected],
            expectRows: 1
          },
      original
        ? {
            sql: 'DELETE FROM data_heads WHERE owner_id = ? AND source_key = ?',
            params: [scope.subjectId, headKey]
          }
        : {
            sql: `DELETE FROM data_heads WHERE owner_id = ? AND generation_id IN
              (SELECT id FROM data_generations WHERE owner_id = ? AND source_resource = ?)`,
            params: [scope.subjectId, scope.subjectId, resourceKey]
          },
      ...records.flatMap(({ sourceKey, value }) => [
        ...dataGenerationInsert(scope.subjectId, sourceKey, value),
        {
          sql: 'INSERT INTO data_heads (owner_id, source_key, generation_id) VALUES (?,?,?)',
          params: [scope.subjectId, sourceKey, value.id]
        }
      ])
    ];
    await this.source(scope.subjectId, resourceKey, () => this.engine.transaction(statements));
  }

  async bindSession(scope: DataScope, resourceKey: string) {
    const statements = bind(scope, resourceKey);
    if (statements.length)
      await this.source(scope.subjectId, resourceKey, () => this.engine.transaction(statements));
  }

  async catalog(scope: DataScope): Promise<DataCatalogEntry[]> {
    const live = sourceScope(scope);
    const { rows } = await this.engine.query(
      `SELECT g.id, g.representation ${live.sql} ORDER BY g.id`,
      live.params
    );
    return rows.map((r) => {
      const value = json<Representation>(r['representation']);
      return {
        id: String(r['id']),
        ...(value.name ? { name: value.name } : {}),
        kind: value.kind,
        source: value.source
      };
    });
  }

  async headers(scope: DataScope, ids?: string[]) {
    if (ids?.length === 0) return [];
    const live = sourceScope(scope);
    const { rows } = await this.engine.query(
      `SELECT ${HEADER} ${live.sql}${ids ? ` AND g.id IN (${ids.map(() => '?').join(', ')})` : ''} ORDER BY g.id`,
      [...live.params, ...(ids ?? [])]
    );
    return rows.map(header);
  }

  async ownedSources(subjectId: string, after: string | undefined, search: string) {
    const { rows } = await this.engine.query(
      `SELECT g.id, g.source_key, g.representation, g.vector_count
       FROM data_heads h JOIN data_generations g ON g.id = h.generation_id AND g.owner_id = h.owner_id
       WHERE h.owner_id = ?${after === undefined ? '' : ' AND g.id > ?'} AND g.primary_source = ?
         AND lower(COALESCE(g.name, '')) LIKE '%' || lower(?) || '%' ESCAPE '!'
       ORDER BY g.id LIMIT 51`,
      [
        subjectId,
        ...(after === undefined ? [] : [after]),
        1,
        search.replace(/[!%_]/g, (char) => `!${char}`)
      ]
    );
    const keys = [...new Set(rows.map((r) => String(r['source_key'])))];
    const sessions = new Map<string, string[]>();
    if (keys.length)
      for (const binding of (
        await this.engine.query(
          `SELECT source_key, session_id FROM data_session_sources
           WHERE owner_id = ? AND source_key IN (${keys.map(() => '?').join(', ')})
           ORDER BY session_id`,
          [subjectId, ...keys]
        )
      ).rows) {
        const key = String(binding['source_key']);
        sessions.set(key, [...(sessions.get(key) ?? []), String(binding['session_id'])]);
      }
    return rows.map((r) => {
      const value = json<Representation>(r['representation']);
      const resource = value.source.resource as { owner?: string };
      return {
        id: String(r['id']),
        name: value.name ?? '未命名资料',
        owner: resource.owner ?? 'external',
        kind: value.kind,
        vectors: Number(r['vector_count']),
        sessionIds: sessions.get(String(r['source_key'])) ?? []
      };
    });
  }

  readGeneration(subjectId: string, id: string) {
    return readDataGeneration(this.engine, subjectId, id);
  }

  async tablePage(scope: DataScope, id: string, offset: number, limit: number) {
    const live = sourceScope(scope);
    const [found, parts] = await this.engine.transaction([
      { sql: `SELECT ${HEADER} ${live.sql} AND g.id = ?`, params: [...live.params, id] },
      {
        sql: `SELECT r.row_index, r.row_values, r.locator, r.cell_types, r.graph_evidence
          FROM data_generation_rows r WHERE r.generation_id IN (SELECT g.id ${live.sql} AND g.id = ?)
          ORDER BY r.row_index LIMIT ? OFFSET ?`,
        params: [...live.params, id, limit, offset]
      }
    ]);
    const first = found!.rows[0];
    return first ? { header: header(first), items: parts!.rows.map(row) } : { items: [] };
  }

  async removeGraph(subjectId: string, resourceKey: string, id: string) {
    await this.source(subjectId, resourceKey, () =>
      this.engine.transaction([
        {
          sql: 'DELETE FROM data_heads WHERE owner_id = ? AND source_key = ? AND generation_id = ? RETURNING generation_id',
          params: [subjectId, JSON.stringify([JSON.parse(resourceKey), 'derived-graph']), id],
          expectRows: 1
        }
      ])
    );
  }

  async removeSource(scope: DataScope, resourceKey: string, id: string) {
    const live = sourceScope(scope);
    const results = await this.source(scope.subjectId, resourceKey, () =>
      this.engine.transaction([
        {
          sql: `SELECT 1 ${live.sql} AND g.id = ? AND g.source_key = ?`,
          params: [...live.params, id, resourceKey],
          expectRows: 1
        },
        {
          sql: 'DELETE FROM data_heads WHERE owner_id = ? AND source_key = ? AND generation_id = ? RETURNING generation_id',
          params: [scope.subjectId, resourceKey, id],
          expectRows: 1
        },
        {
          sql: `DELETE FROM data_heads WHERE owner_id = ? AND generation_id IN
            (SELECT id FROM data_generations WHERE owner_id = ? AND source_resource = ?) RETURNING generation_id`,
          params: [scope.subjectId, scope.subjectId, resourceKey]
        },
        {
          sql: 'DELETE FROM data_session_sources WHERE owner_id = ? AND source_key = ?',
          params: [scope.subjectId, resourceKey]
        }
      ])
    );
    return results.slice(1, 3).flatMap((r) => r.rows.map((r) => String(r['generation_id'])));
  }
}
