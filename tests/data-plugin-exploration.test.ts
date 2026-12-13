import { ensureTestLocalOwner } from './helpers/local-owner.js';
// Pure data tools on actual isolated SQLite and filesystem resources; no model substitute.
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { newEntityId } from '@keeco/ids';
import { SqliteDatabase } from '@keeco/storage';
import {
  UnifiedDataStore,
  textDigest,
  exploreData,
  dataTextChunks,
  readDataRepresentations,
  mutateDataGraph,
  type DataInvocation,
  type VersionRef
} from '@keeco/plugins/data';
import { queryDataSql, dataSqlTableName } from '../packages/plugins/dist/modules/data/sql.js';
import { openUnifiedDataStore, openDataSemanticIndex } from './helpers/local-stores.js';

let root: string, db: SqliteDatabase, store: UnifiedDataStore, allowed: boolean;
const inv: DataInvocation = {
  subjectId: newEntityId(),
  operationId: newEntityId(),
  installationId: newEntityId(),
  releaseDigest: 'sha256:' + 'a'.repeat(64),
  signal: new AbortController().signal
};
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'keeco-data-exploration-'));
  db = await SqliteDatabase.open(join(root, 'data.sqlite'));
  await ensureTestLocalOwner(db);
  allowed = true;
  store = await openUnifiedDataStore(
    db,
    {
      read: async (_inv, source) => {
        if (!allowed || source.resource.kind !== 'keeco') throw new Error('source_denied');
        return readFile(join(root, source.resource.entityId), 'utf8');
      }
    },
    {},
    {
      authorize: async () => {
        if (!allowed) throw new Error('query_denied');
      }
    }
  );
});
afterEach(async () => {
  await db?.close();
  if (root) await rm(root, { recursive: true, force: true });
});
async function add(text: string, kind: 'document' | 'table' | 'graph', name = '资料') {
  const entityId = newEntityId();
  await writeFile(join(root, entityId), text);
  const source: VersionRef = {
    resource: { kind: 'keeco', owner: 'test-file', entityId },
    revision: '1',
    digest: textDigest(text),
    readMode: 'conditional'
  };
  return { ...(await store.store(inv, source, kind, null, name)), entityId };
}
it.each([
  'representation',
  'sources',
  'read',
  'table',
  'search',
  'sql',
  'graph.replace',
  'graph.forget',
  'index.status',
  'index.remove'
] as const)(
  'consumes live %s sources in the original authority interval and writes after it closes',
  async (operation) => {
    const document = await add('Alpha knows Beta', 'document');
    const table = await add('name,amount\nAlpha,0.10\nBeta,0.20', 'table');
    const index = await openDataSemanticIndex(db);
    const graph =
      operation === 'graph.forget'
        ? await mutateDataGraph(store, inv, 'data.graph.replace', {
            generationId: document.generationId,
            truncated: false,
            triples: [
              {
                subject: 'Alpha',
                relation: 'knows',
                object: 'Beta',
                quote: 'Alpha knows Beta',
                offset: 0
              }
            ]
          })
        : null;
    let active = 0,
      intervals = 0;
    store.authority.withRead = async (_inv, task) => {
      active++;
      intervals++;
      try {
        return await task();
      } finally {
        active--;
      }
    };
    const read = store.resources.read.bind(store.resources);
    store.resources.read = async (...args) => {
      if (!active) throw new Error('original_live_read_scope_missing');
      return read(...args);
    };
    const transaction = db.transaction.bind(db);
    const writes = vi.spyOn(db, 'transaction').mockImplementation((statements) => {
      if (statements.some((statement) => /\b(?:INSERT|UPDATE|DELETE)\b/i.test(statement.sql)))
        expect(active).toBe(0);
      return transaction(statements);
    });
    try {
      if (operation === 'representation')
        await readDataRepresentations(store, inv, [document.generationId]);
      else if (operation === 'sources') await exploreData(store, inv, 'data.sources', {});
      else if (operation === 'read')
        await exploreData(store, inv, 'data.read', { generationId: document.generationId });
      else if (operation === 'table')
        await exploreData(store, inv, 'data.table.rows', { generationId: table.generationId });
      else if (operation === 'search')
        await exploreData(store, inv, 'data.search', {
          generationIds: [document.generationId],
          query: 'Alpha'
        });
      else if (operation === 'sql')
        await queryDataSql(store, inv, {
          generationIds: [table.generationId],
          sql: `SELECT * FROM "${dataSqlTableName(table.generationId)}"`
        });
      else if (operation === 'graph.replace')
        await mutateDataGraph(store, inv, 'data.graph.replace', {
          generationId: document.generationId,
          truncated: false,
          triples: []
        });
      else if (operation === 'graph.forget')
        await mutateDataGraph(store, inv, 'data.graph.forget', {
          generationId: (graph as { generationId: string }).generationId
        });
      else
        await index.call(
          store,
          {},
          inv,
          operation === 'index.status' ? 'data.index.status' : 'data.index.remove',
          {
            generationId: document.generationId,
            ...(operation === 'index.remove' ? { profile: 'original-index-profile' } : {})
          }
        );
      expect(active).toBe(0);
      expect(intervals).toBeGreaterThan(0);
    } finally {
      writes.mockRestore();
    }
  }
);
it('finds late evidence and reads exact pages without a model configuration', async () => {
  const text = '其他资料。'.repeat(4000) + '验收必须由林工签字。' + '附件内容。'.repeat(1000);
  const file = await add(text, 'document', '验收规则.txt');
  const raw = await exploreData(store, inv, 'data.search', {
    query: '林工签字',
    generationIds: [file.generationId],
    limit: 1
  });
  const found = raw as {
    semantic: boolean;
    items: { offset: number; text: string; generationId: string }[];
  };
  expect(found.semantic).toBe(false);
  expect(found.items[0]!.text).toContain('验收必须由林工签字');
  const offset = found.items[0]!.offset;
  const page = (await exploreData(store, inv, 'data.read', {
    generationId: file.generationId,
    offset,
    length: 1600
  })) as { text: string; nextOffset: number };
  expect(page.text).toBe(text.slice(offset, offset + 1600));
  expect(page.nextOffset).toBe(offset + 1600);
  expect(dataTextChunks(text).every((c) => c.text === text.slice(c.offset, c.end))).toBe(true);
});
it('returns original CSV records including quoted newlines and rejects wrong source types', async () => {
  const table = await add('名称,金额\n"第一\n项目",0.10\n第二,0.20\n', 'table');
  const result = (await exploreData(store, inv, 'data.table.rows', {
    generationId: table.generationId,
    offset: 1,
    limit: 1
  })) as { items: { values: Record<string, string>; locator: string }[]; total: number };
  expect(result.items).toEqual([
    { values: { 名称: '第二', 金额: '0.20' }, locator: 'csv:record:3' }
  ]);
  expect(result.total).toBe(2);
  await expect(
    exploreData(store, inv, 'data.graph.schema', { generationIds: [table.generationId] })
  ).rejects.toThrow('data_graph_required');
});
it('reads only the requested stored rows without loading text and still checks current source access', async () => {
  const text = 'name,amount\n' + Array.from({ length: 400 }, (_, i) => `row-${i},0.10`).join('\n');
  const table = await add(text, 'table');
  const lists = vi.spyOn(store, 'list');
  const reads = vi.spyOn(db, 'transaction');
  try {
    const result = await exploreData(store, inv, 'data.table.rows', {
      generationId: table.generationId,
      offset: 137,
      limit: 2
    });
    expect(result).toMatchObject({
      rowCount: 400,
      total: 400,
      nextOffset: 139,
      items: [
        { values: { name: 'row-137', amount: '0.10' }, locator: 'csv:record:139' },
        { values: { name: 'row-138', amount: '0.10' }, locator: 'csv:record:140' }
      ]
    });
    expect(lists).not.toHaveBeenCalled();
    const statements = reads.mock.calls.flatMap((call) => call[0]);
    expect(statements.some((statement) => statement.sql.includes('LIMIT ? OFFSET ?'))).toBe(true);
    expect(statements.some((statement) => statement.sql.includes('data_generation_content'))).toBe(
      false
    );
    await expect(
      exploreData(store, { ...inv, subjectId: newEntityId() }, 'data.table.rows', {
        generationId: table.generationId
      })
    ).rejects.toThrow('data_source_unavailable');
    await expect(
      exploreData(store, { ...inv, sessionId: newEntityId() }, 'data.table.rows', {
        generationId: table.generationId
      })
    ).rejects.toThrow('data_source_unavailable');
    await writeFile(join(root, table.entityId), text + '\nchanged,1.00');
    await expect(
      exploreData(store, inv, 'data.table.rows', { generationId: table.generationId })
    ).rejects.toThrow('data_source_changed');
    allowed = false;
    await expect(
      exploreData(store, inv, 'data.table.describe', { generationId: table.generationId })
    ).rejects.toThrow('query_denied');
  } finally {
    lists.mockRestore();
    reads.mockRestore();
  }
});

it('preserves parallel source edges, filters every hop and avoids cycles', async () => {
  const first = await add(
    'subject,relation,object\n甲,合作,乙\n乙,合作,丙\n丙,合作,甲\n乙,雇佣,丁\n',
    'graph',
    '来源一'
  );
  const second = await add('subject,relation,object\n甲,合作,乙\n', 'graph', '来源二');
  const result = (await exploreData(store, inv, 'data.graph.traverse', {
    generationIds: [first.generationId, second.generationId],
    entity: '甲',
    relations: ['合作'],
    maxHops: 3
  })) as {
    paths: { nodes: string[]; edges: { evidence: { name: string } }[] }[];
    truncated: boolean;
  };
  expect(result.paths.filter((p) => p.nodes.join() === '甲,乙')).toHaveLength(2);
  expect(
    new Set(result.paths.filter((p) => p.nodes.length === 2).map((p) => p.edges[0]!.evidence.name))
  ).toEqual(new Set(['来源一', '来源二']));
  expect(
    result.paths.every((p) => new Set(p.nodes).size === p.nodes.length && !p.nodes.includes('丁'))
  ).toBe(true);
  const limited = (await exploreData(store, inv, 'data.graph.traverse', {
    generationIds: [first.generationId],
    entity: '甲',
    maxResults: 1,
    maxHops: 3
  })) as { truncated: boolean };
  expect(limited.truncated).toBe(true);
  const incoming = (await exploreData(store, inv, 'data.graph.traverse', {
    generationIds: [first.generationId],
    entity: '丙',
    direction: 'in'
  })) as { paths: { nodes: string[] }[] };
  expect(incoming.paths[0]!.nodes).toEqual(['丙', '乙']);
});
it('refuses changed sources, revoked authority, another account and cancellation', async () => {
  const file = await add('原文', 'document');
  await expect(
    exploreData(store, { ...inv, subjectId: newEntityId() }, 'data.read', {
      generationId: file.generationId
    })
  ).rejects.toThrow('data_source_unavailable');
  await writeFile(join(root, file.entityId), '已修改');
  await expect(
    exploreData(store, inv, 'data.read', { generationId: file.generationId })
  ).rejects.toThrow('data_source_changed');
  allowed = false;
  await expect(exploreData(store, inv, 'data.sources', {})).rejects.toThrow('query_denied');
  allowed = true;
  const abort = new AbortController();
  abort.abort(new Error('stop'));
  await expect(
    exploreData(store, { ...inv, signal: abort.signal }, 'data.sources', {})
  ).rejects.toThrow('stop');
});
it('executes actual read-only SQL on selected tables with precise sums and rejects escape attempts', async () => {
  const table = await add('项目,金额\n甲,9007199254740993.01\n乙,0.20\n', 'table');
  const name = dataSqlTableName(table.generationId);
  const result = await queryDataSql(store, inv, {
    generationIds: [table.generationId],
    sql: `SELECT decimal_sum("金额") AS total FROM "${name}"`
  });
  expect(result.rows).toEqual([{ total: '9007199254740993.21' }]);
  const rows = await queryDataSql(store, inv, {
    generationIds: [table.generationId],
    sql: `SELECT "项目",_source_record FROM "${name}" WHERE "项目"=?`,
    params: ['乙']
  });
  expect(rows.rows).toEqual([{ 项目: '乙', _source_record: '3' }]);
  for (const sql of [
    'SELECT * FROM sqlite_master',
    'SELECT * FROM data_heads',
    "SELECT load_extension('/tmp/not-allowed')",
    "SELECT * FROM pragma_table_info('data_heads')",
    `SELECT * FROM "${name}"; DELETE FROM "${name}"`,
    `DELETE FROM "${name}" RETURNING *`,
    `SELECT sum("金额") FROM "${name}"`
  ])
    await expect(
      queryDataSql(store, inv, { generationIds: [table.generationId], sql })
    ).rejects.toThrow();
  expect((await store.list(inv)).length).toBe(1);
});
it('replaces and retracts one source’s extracted relationships while retaining other support and original text', async () => {
  const first = await add('甲公司负责乙项目。', 'document', '来源一');
  const second = await add('乙项目由甲公司负责。', 'document', '来源二');
  const extract = async (generationId: string, quote: string) =>
    mutateDataGraph(store, inv, 'data.graph.replace', {
      generationId,
      truncated: false,
      triples: [
        {
          subject: '甲公司',
          relation: '负责',
          object: '乙项目',
          quote,
          offset: 0,
          subjectType: '公司',
          objectType: '项目'
        }
      ]
    }) as Promise<{ generationId: string }>;
  const a = await extract(first.generationId, '甲公司负责乙项目。');
  const b = await extract(second.generationId, '乙项目由甲公司负责。');
  const paths = (await exploreData(store, inv, 'data.graph.traverse', {
    generationIds: [a.generationId, b.generationId],
    entity: '甲公司'
  })) as { paths: { edges: { evidence: { quote: string; locator: string } }[] }[] };
  expect(paths.paths).toHaveLength(2);
  expect(paths.paths[0]!.edges[0]!.evidence).toMatchObject({
    quote: '甲公司负责乙项目。',
    locator: 'text:0'
  });
  await expect(extract(first.generationId, '未经证实的关系')).rejects.toThrow(
    'data_graph_evidence_invalid'
  );
  await mutateDataGraph(store, inv, 'data.graph.forget', { generationId: a.generationId });
  expect(
    await exploreData(store, inv, 'data.read', { generationId: first.generationId })
  ).toMatchObject({ text: '甲公司负责乙项目。' });
  expect(
    await exploreData(store, inv, 'data.graph.traverse', {
      generationIds: [b.generationId],
      entity: '甲公司'
    })
  ).toMatchObject({ paths: [{ nodes: ['甲公司', '乙项目'] }] });
  await expect(
    store.forgetSource({ ...inv, subjectId: newEntityId() }, second.generationId)
  ).rejects.toThrow('data_source_unavailable');
  expect(await store.forgetSource(inv, second.generationId)).toMatchObject({
    removedGenerations: [second.generationId, b.generationId],
    originalDeleted: false
  });
  expect(await readFile(join(root, second.entityId), 'utf8')).toBe('乙项目由甲公司负责。');
  expect((await store.list(inv)).map((source) => source.id)).toEqual([first.generationId]);
});
it('cancels an expensive SQL child without interrupting the data owner', async () => {
  const table = await add(
    'n\n' + Array.from({ length: 100 }, (_, index) => index).join('\n'),
    'table'
  );
  const name = dataSqlTableName(table.generationId);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error('acceptance_cancel')), 200);
  try {
    await expect(
      queryDataSql(
        store,
        { ...inv, signal: controller.signal },
        {
          generationIds: [table.generationId],
          sql: `SELECT count(*) FROM "${name}" a CROSS JOIN "${name}" b CROSS JOIN "${name}" c CROSS JOIN "${name}" d CROSS JOIN "${name}" e`
        }
      )
    ).rejects.toThrow('acceptance_cancel');
  } finally {
    clearTimeout(timer);
  }
  expect(
    await queryDataSql(store, inv, {
      generationIds: [table.generationId],
      sql: `SELECT count(*) AS records FROM "${name}"`
    })
  ).toMatchObject({ rows: [{ records: '100' }] });
});

it('imports typed JSON records exactly, atomically replaces tables and withdraws every representation', async () => {
  const file = await add(
    '{"invoices":[{"amount":9007199254740993.10,"paid":false,"note":null}],"projects":[{"id":"p1"}]}',
    'document',
    'records.json'
  );
  const result = await store.storeStructured(inv, file.source, 'records.json', file.generationId);
  expect(result.tables).toHaveLength(2);
  const table = (await store.list(inv)).find((r) => r.table?.key === 'invoices')!;
  expect(table.rows[0]).toEqual({ amount: '9007199254740993.10', paid: 'false', note: '' });
  expect(table.table?.cellTypes[0]).toEqual({ amount: 'number', paid: 'boolean', note: 'null' });
  expect(
    await exploreData(store, inv, 'data.table.rows', { generationId: table.id })
  ).toMatchObject({ items: [{ locator: 'json:pointer:/invoices/0' }] });
  const sql = await queryDataSql(store, inv, {
    generationIds: [table.id],
    sql: `SELECT decimal_sum(amount) AS total FROM "${dataSqlTableName(table.id)}"`
  });
  expect(JSON.stringify(sql)).toContain('9007199254740993.10');
  await expect(
    store.storeStructured(inv, file.source, 'records.json', file.generationId)
  ).rejects.toThrow();
  await store.forgetSource(inv, result.generationId);
  expect(await store.list(inv)).toEqual([]);
  expect(await readFile(join(root, file.entityId), 'utf8')).toContain('9007199254740993.10');
});
it('preserves worksheet boundaries and rejects unresolved formulas', async () => {
  const { dataSheetSnapshot, parseDataTables } =
    await import('../packages/plugins/src/modules/data/tables.js');
  const cell = (position: string, value: string, type = 's') => ({
    cell: position,
    value,
    type,
    formula: '',
    calculation: ''
  });
  const sheets = [
    { key: 'sheet1', name: '预算', cells: [cell('A2', 'amount'), cell('A4', '0.10', 'n')] },
    { key: 'sheet2', name: '实际', cells: [cell('A1', 'amount'), cell('A2', '0.20', 'n')] }
  ];
  const tables = parseDataTables('book.xlsx', dataSheetSnapshot(sheets));
  expect(tables.map((t) => t.rows)).toEqual([[{ amount: '0.10' }], [{ amount: '0.20' }]]);
  expect(tables[0]?.rowLocators).toEqual(['xlsx:sheet:"预算":row:4']);
  sheets[0]!.cells[1]!.formula = 'SUM(A1:A3)';
  expect(() => parseDataTables('book.xlsx', dataSheetSnapshot(sheets))).toThrow(
    'data_table_formula_unresolved'
  );
});
it('pages more than one hundred sources and selects exact generations independently', async () => {
  for (let i = 0; i < 105; i++) await add(`文档 ${i}`, 'document', `${i}.md`);
  expect(await exploreData(store, inv, 'data.sources', { offset: 100 })).toMatchObject({
    total: 105,
    nextOffset: null
  });
  const [last] = (await store.list(inv)).slice(-1);
  expect(await store.list(inv, [last!.id])).toHaveLength(1);
});
