import { expect, it } from 'vitest';
import {
  catalogAssetKind,
  createSessionCatalogRanker,
  rankSessionCatalog,
  type SessionCatalogSearchRow
} from '@keeco/contracts';

const catalog = () =>
  catalogAssetKind.options.map((kind) => ({
    kind,
    id: 'shared',
    name: kind + ' suite',
    description: 'Export monthly balances',
    contracts: [
      {
        operation: 'export',
        objects: ['balances'],
        parameters: ['period'],
        inputs: ['csv'],
        outputs: ['json'],
        constraints: ['offline'],
        readOnly: true
      }
    ]
  }));

it('reuses unchanged declarations across searches and rebuilds only edited rows', () => {
  const rank = createSessionCatalogRanker();
  const rows = catalog();
  const check = (query: string) =>
    expect(rank(rows, query, 'owner', 3)).toEqual(rankSessionCatalog(rows, query, undefined, 3));
  check('export balances');
  expect(rank.stats()).toMatchObject({ contractHits: 0, contractMisses: rows.length });
  rows.reverse();
  rows[0]!.name += ' v2';
  rows[1] = structuredClone(rows[1]!);
  check('convert csv to json');
  expect(rank.stats()).toMatchObject({ contractHits: rows.length, contractMisses: rows.length });
  const entry = rows[2]!.contracts[0]!;
  for (const edit of [
    () => (entry.outputs[0] = 'xml'),
    () => (entry.inputs[0] = 'text'),
    () => entry.objects.push('receipts'),
    () => (entry.parameters[0] = 'region'),
    () => (entry.constraints[0] = 'network required'),
    () => (entry.readOnly = false),
    () => (entry.operation = 'import')
  ]) {
    const before = rank.stats();
    edit();
    check('export balances to JSON offline');
    expect(rank.stats()).toMatchObject({
      contractHits: before.contractHits + rows.length - 1,
      contractMisses: before.contractMisses + 1
    });
  }
});

it('drops stale declarations and never retains a partial set of run-local operations', () => {
  const rank = createSessionCatalogRanker();
  const row: SessionCatalogSearchRow = catalog()[0]!;
  const check = (scope?: string) => {
    const query = 'export balances to JSON';
    expect(rank([row], query, scope)).toEqual(rankSessionCatalog([row], query));
  };
  check();
  expect(rank.stats()).toMatchObject({ contractBypasses: 1, contractBytes: 0, entries: 0 });
  check('alice');
  const size = rank.stats().contractBytes;
  expect(size).toBeGreaterThan(0);
  check('bob');
  expect(rank.stats()).toMatchObject({
    contractMisses: 2,
    contractHits: 0,
    contractBytes: 2 * size
  });
  row.contracts = [...row.contracts!, { volatile: true, operation: 'read' }];
  check('alice');
  check('alice');
  expect(rank.stats()).toMatchObject({ contractBypasses: 3, contractHits: 0, contractBytes: size });
  delete row.contracts;
  check('bob');
  expect(rank.stats().contractBytes).toBe(0);
  row.contracts = catalog()[0]!.contracts;
  check('alice');
  expect(rank.stats().contractMisses).toBe(3);
  row.status = 'unauthorized';
  check('alice');
  expect(rank.stats().contractBytes).toBe(0);
  row.status = 'ready';
  check('alice');
  expect(rank.stats().contractMisses).toBe(4);
  rank([], 'export', 'alice');
  expect(rank.stats().contractBytes).toBe(0);
});

it.each(['cost', 'lru'] as const)('shares the %s index budget with postings', (eviction) => {
  const rows = catalog();
  const rank = createSessionCatalogRanker({ maxBytes: 12000, eviction });
  for (let i = 0; i < 20; i++) {
    rows[0]!.contracts[0]!.parameters = [i % 2 ? 'period' : 'z'.repeat(9000)];
    const scope = String(Math.floor(i / 2));
    for (const query of ['balances', 'export balances to JSON', 'export csv to xml']) {
      expect(rank(rows, query, scope)).toEqual(rankSessionCatalog(rows, query));
      const { bytes, contractBytes } = rank.stats();
      expect(bytes).toBeLessThanOrEqual(12000);
      expect(contractBytes).toBeLessThanOrEqual(bytes);
    }
  }
  expect(rank.stats().evictions).toBeGreaterThan(0);
  expect(rank.stats().contractHits).toBeGreaterThan(0);
});
