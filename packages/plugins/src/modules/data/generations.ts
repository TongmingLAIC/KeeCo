import type { SqliteStatement } from '@keeco/storage';
import type { StorageEngine } from '@keeco/storage/driver';
import type { Representation } from './store.js';
import { splitDataGeneration } from './repository.js';

/** Generation parts retain their parent's ID; row positions are not new entities.
 * Every statement runs in the same migration transaction, before legacy payloads
 * are compacted. No source ID, locator, quote or publication reference is rewritten. */
export const dataGenerationPartsMigration: SqliteStatement[] = [
  {
    sql: `SELECT 1 WHERE NOT EXISTS(SELECT 1 FROM data_generations WHERE
      json_extract(representation,'$.id') IS NOT id OR
      json_type(representation,'$.text') IS NOT 'text' OR
      json_type(representation,'$.rows') IS NOT 'array' OR
      json_type(representation,'$.vector') IS NOT 'array' OR
      (json_type(representation,'$.table') IS NOT NULL AND
        (json_array_length(representation,'$.table.rowLocators') IS NOT json_array_length(representation,'$.rows') OR
         json_array_length(representation,'$.table.cellTypes') IS NOT json_array_length(representation,'$.rows'))) OR
      (json_type(representation,'$.graphEvidence') IS NOT NULL AND
        json_array_length(representation,'$.graphEvidence') IS NOT json_array_length(representation,'$.rows')))`,
    expectRows: 1
  },
  { sql: 'ALTER TABLE data_generations ADD COLUMN payload_bytes INTEGER NOT NULL DEFAULT 0' },
  { sql: 'ALTER TABLE data_generations ADD COLUMN row_count INTEGER NOT NULL DEFAULT 0' },
  { sql: 'ALTER TABLE data_generations ADD COLUMN vector_count INTEGER NOT NULL DEFAULT 0' },
  {
    sql: 'CREATE TABLE data_generation_content(generation_id TEXT PRIMARY KEY REFERENCES data_generations(id) ON DELETE CASCADE,text TEXT NOT NULL,vector TEXT NOT NULL)'
  },
  {
    sql: 'CREATE TABLE data_generation_rows(generation_id TEXT NOT NULL REFERENCES data_generations(id) ON DELETE CASCADE,row_index INTEGER NOT NULL CHECK(row_index>=0),row_values TEXT NOT NULL,locator TEXT,cell_types TEXT,graph_evidence TEXT,PRIMARY KEY(generation_id,row_index))'
  },
  {
    sql: `UPDATE data_generations SET payload_bytes=length(CAST(representation AS BLOB)),row_count=json_array_length(representation,'$.rows'),vector_count=json_array_length(representation,'$.vector')`
  },
  {
    sql: `INSERT INTO data_generation_content SELECT id,json_extract(representation,'$.text'),json_extract(representation,'$.vector') FROM data_generations`
  },
  {
    sql: `INSERT INTO data_generation_rows
      SELECT g.id,CAST(r.key AS INTEGER),r.value,
        json_extract(g.representation,'$.table.rowLocators['||r.key||']'),
        json_extract(g.representation,'$.table.cellTypes['||r.key||']'),
        json_extract(g.representation,'$.graphEvidence['||r.key||']')
      FROM data_generations g,json_each(g.representation,'$.rows') r`
  },
  {
    sql: `SELECT 1 WHERE NOT EXISTS(SELECT 1 FROM data_generations g WHERE
      NOT EXISTS(SELECT 1 FROM data_generation_content c WHERE c.generation_id=g.id) OR
      (SELECT count(*) FROM data_generation_rows r WHERE r.generation_id=g.id)!=g.row_count)`,
    expectRows: 1
  },
  {
    sql: `UPDATE data_generations SET representation=json_set(representation,'$.text','','$.rows',json('[]'),'$.vector',json('[]'))`
  },
  {
    sql: `UPDATE data_generations SET representation=json_set(representation,'$.table.rowLocators',json('[]'),'$.table.cellTypes',json('[]')) WHERE json_type(representation,'$.table') IS NOT NULL`
  },
  {
    sql: `UPDATE data_generations SET representation=json_set(representation,'$.graphEvidence',json('[]')) WHERE json_type(representation,'$.graphEvidence') IS NOT NULL`
  }
];

const ROWS_PER_STATEMENT = 500;

/** Fits a SQLite host batch and an engine batch alike. */
type GenerationInsert = { sql: string; params: (string | number | null)[] };

/** The columns the repository filters on, derived from each stored representation. Runs after the owner column exists. */
export const dataGenerationColumnsMigration: SqliteStatement[] = [
  { sql: "ALTER TABLE data_generations ADD COLUMN source_resource TEXT NOT NULL DEFAULT ''" },
  { sql: 'ALTER TABLE data_generations ADD COLUMN name TEXT' },
  { sql: 'ALTER TABLE data_generations ADD COLUMN primary_source INTEGER NOT NULL DEFAULT 0' },
  {
    sql: `UPDATE data_generations SET source_resource=json_extract(representation,'$.source.resource'),
      name=json_extract(representation,'$.name'),
      primary_source=(json_extract(representation,'$.graphEvidence') IS NULL AND json_extract(representation,'$.table') IS NULL)`
  },
  {
    sql: 'CREATE INDEX data_generations_owner_resource ON data_generations(owner_id,source_resource)'
  }
];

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
