import type { StorageEngine } from '@keeco/storage/driver';
import type { Representation } from './store.js';
import { splitDataGeneration } from './repository.js';

const ROWS_PER_STATEMENT = 500;

/** Fits a SQLite host batch and an engine batch alike. */
type GenerationInsert = { sql: string; params: (string | number | null)[] };

export function dataGenerationInsert(
  subjectId: string,
  sourceKey: string,
  value: Representation
): GenerationInsert[] {
  const { compact, bytes, rows } = splitDataGeneration(value);
  const statements: GenerationInsert[] = [
    {
      sql: 'INSERT INTO data_generations(id,owner_id,source_key,representation,payload_bytes,row_count,vector_count,source_resource,name,primary_source) VALUES(?,?,?,?,?,?,?,?,?,?)',
      params: [
        value.id,
        subjectId,
        sourceKey,
        JSON.stringify(compact),
        bytes,
        value.rows.length,
        value.vector.length,
        JSON.stringify(value.source.resource),
        value.name ?? null,
        value.graphEvidence == null && value.table == null ? 1 : 0
      ]
    },
    {
      sql: 'INSERT INTO data_generation_content(generation_id,text,vector) VALUES(?,?,?)',
      params: [value.id, value.text, JSON.stringify(value.vector)]
    }
  ];
  for (let offset = 0; offset < rows.length; offset += ROWS_PER_STATEMENT) {
    const page = rows.slice(offset, offset + ROWS_PER_STATEMENT);
    statements.push({
      sql: `INSERT INTO data_generation_rows(generation_id,row_index,row_values,locator,cell_types,graph_evidence) VALUES${page.map(() => '(?,?,?,?,?,?)').join(',')}`,
      params: page.flatMap(({ index, values, locator, cellTypes, evidence }) => [
        value.id,
        index,
        JSON.stringify(values),
        locator,
        cellTypes === null ? null : JSON.stringify(cellTypes),
        evidence === null ? null : JSON.stringify(evidence)
      ])
    });
  }
  return statements;
}

/** Internal storage read. The caller still owns manifest/session/resource authorization. */
export async function readDataGeneration(
  db: Pick<StorageEngine, 'transaction'>,
  subjectId: string,
  id: string
): Promise<Representation | undefined> {
  const results = await db.transaction([
    {
      sql: 'SELECT representation,row_count,vector_count,payload_bytes FROM data_generations WHERE owner_id=? AND id=?',
      params: [subjectId, id]
    },
    {
      sql: 'SELECT c.text,c.vector FROM data_generation_content c JOIN data_generations g ON g.id=c.generation_id WHERE g.owner_id=? AND g.id=?',
      params: [subjectId, id]
    },
    {
      sql: 'SELECT r.* FROM data_generation_rows r JOIN data_generations g ON g.id=r.generation_id WHERE g.owner_id=? AND g.id=? ORDER BY r.row_index',
      params: [subjectId, id]
    }
  ]);
  const header = results[0]!.rows[0];
  if (!header) return;
  const content = results[1]!.rows[0],
    rows = results[2]!.rows;
  if (
    !content ||
    rows.length !== Number(header.row_count) ||
    rows.some((row, index) => Number(row.row_index) !== index)
  )
    throw new Error('data_generation_parts_missing');
  const value = JSON.parse(String(header.representation)) as Representation;
  const vector = JSON.parse(String(content.vector)) as number[];
  if (vector.length !== Number(header.vector_count))
    throw new Error('data_generation_parts_missing');
  return {
    ...value,
    text: String(content.text),
    vector,
    rows: rows.map((row) => JSON.parse(String(row.row_values)) as Record<string, string>),
    ...(value.table
      ? {
          table: {
            ...value.table,
            rowLocators: rows.map((row) => {
              if (row.locator === null) throw new Error('data_generation_parts_missing');
              return String(row.locator);
            }),
            cellTypes: rows.map((row) => {
              if (row.cell_types === null) throw new Error('data_generation_parts_missing');
              return JSON.parse(String(row.cell_types)) as Record<string, string>;
            })
          }
        }
      : {}),
    ...(value.graphEvidence
      ? {
          graphEvidence: rows.map((row) => {
            if (row.graph_evidence === null) throw new Error('data_generation_parts_missing');
            return JSON.parse(String(row.graph_evidence)) as NonNullable<
              Representation['graphEvidence']
            >[number];
          })
        }
      : {})
  };
}
