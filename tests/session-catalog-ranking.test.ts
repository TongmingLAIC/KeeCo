import { expect, it } from 'vitest';
import {
  catalogAssetKind,
  createSessionCatalogRanker,
  rankSessionCatalog,
  sessionCatalogQuery,
  type SessionCatalogSearchRow
} from '@keeco/contracts';

const rows: SessionCatalogSearchRow[] = Array.from({ length: 173 }, (_, i) => ({
  id: String(i),
  kind: catalogAssetKind.options[i % 6]!,
  name: '资源 ' + (i % 19),
  description: i % 3 ? '产品发布与文档库' : '撰写商业报告',
  keywords: ['show data', i % 5 ? 'draft' : 'release'],
  status: i % 7 ? 'ready' : 'setup-required'
}));

it('agrees with unbounded ranking for all page sizes, kinds and ties', () => {
  const rank = createSessionCatalogRanker();
  for (const query of [
    undefined,
    '产品',
    '文档 发布',
    '数据库 导入',
    '资源 3',
    'unknown',
    'report draft',
    'ＳＨＯＷ',
    '工作流',
    'models'
  ]) {
    const all = rankSessionCatalog(rows, query);
    for (const k of [1, 2, 5, 8, 50, 51, 300]) {
      const ranked = rank(rows, query, 'owner', k);
      expect(ranked.match).toBe(all.match);
      expect(ranked.rows.map((r) => r.id)).toEqual(all.rows.slice(0, k).map((r) => r.id));
    }
  }
  expect(rank.stats().postingHits).toBeGreaterThan(0);
});

it('revalidates searchable content and returns fresh statuses, revisions and instances on a hit', () => {
  const rank = createSessionCatalogRanker();
  const first = { ...rows[0]!, status: 'ready' as const, revision: 'v1', keywords: ['alpha'] };
  rank([first], 'alpha', 'alice');
  const next = { ...first, status: 'unavailable' as const, revision: 'v2' };
  expect(rank([next], 'alpha', 'alice').rows[0]).toBe(next);
  expect(rank.stats()).toMatchObject({ hits: 1, postingHits: 1 });
  next.keywords[0] = 'beta';
  expect(rank([next], 'alpha', 'alice').rows).toHaveLength(0);
  expect(rank([next], 'beta', 'bob').rows).toEqual([next]);
  expect(rank.stats()).toMatchObject({ hits: 1, misses: 3, entries: 2 });
  expect(rank([next, first], 'beta', 'alice').rows).toHaveLength(2);
  expect(rank([first, { ...next, id: 'other' }], 'beta', 'alice').rows[1]?.id).toBe('other');
});

it.each(['cost', 'lru'] as const)(
  'bounds %s storage and skips over-budget or unscoped snapshots',
  (eviction) => {
    const rank = createSessionCatalogRanker({ maxBytes: 3800, eviction });
    for (let i = 0; i < 40; i++) {
      expect(rank([rows[i]!], '资源', 'actor-' + i).rows.length).toBe(1);
      expect(rank.stats().bytes).toBeLessThanOrEqual(3800);
    }
    const { entries, evictions } = rank.stats();
    expect(evictions).toBeGreaterThan(0);
    rank(rows, '商业', 'new');
    rank([rows[0]!], '报告');
    expect(rank.stats().entries).toBe(entries);
    expect(() => createSessionCatalogRanker({ maxBytes: -1 })).toThrow(RangeError);
  }
);

it('limits preferred searches to host purpose requests', () => {
  for (const bad of [
    { prefer: ['skill'] },
    { prefer: [] },
    { query: 'A', prefer: ['agent'], source: 'market' },
    { query: 'A', kind: 'skill', prefer: ['agent'] },
    { query: 'A', kinds: ['mcp'], prefer: ['skill'] }
  ]) {
    expect(sessionCatalogQuery.safeParse(bad).success).toBe(false);
  }
});

it('uses related concepts only for partial matches and keeps exact identifiers first', () => {
  const assets = [
    { ...rows[0]!, id: 'transcribe', name: '语音转写' },
    { ...rows[1]!, id: 'dictation', name: '备忘录' }
  ];
  expect(rankSessionCatalog(assets, '听写')).toEqual({ match: 'partial', rows: assets });
  expect(rankSessionCatalog(assets, 'ＤＩＣＴＡＴＩＯＮ')).toEqual({
    match: 'all',
    rows: [assets[1]]
  });
});

it('recycles a full term cache without starving recent searches', () => {
  const rank = createSessionCatalogRanker();
  const words = Array.from({ length: 300 }, (_, i) => 'entry-' + i);
  const assets = [{ ...rows[0]!, keywords: words }];
  for (const q of words) rank(assets, q, 'alice');
  rank(assets, words.at(-1), 'alice');
  expect(rank.stats().postingHits).toBe(1);
});

it('keeps a complete label independent of translated prose and ahead of incidental mentions', () => {
  const mention = {
    kind: 'workflow' as const,
    id: 'w',
    name: 'Alpha',
    description: 'Needs clearance'
  };
  const label = { ...mention, id: 'z', name: 'Zeta', description: '', keywords: ['Clearance'] };
  const long = { ...label, keywords: [...label.keywords, 'Another language. '.repeat(80)] };
  for (const row of [label, long]) {
    expect(rankSessionCatalog([mention, row], 'clearance').rows).toEqual([row, mention]);
    expect(rankSessionCatalog([mention, row], 'please find clearance guidance')).toEqual({
      match: 'partial',
      rows: [row, mention]
    });
  }
});

it('admits an alternate wording alongside literal evidence without promoting a partial match', () => {
  const audit = {
    kind: 'agent' as const,
    id: 'compliance',
    name: 'Policy review',
    description: ''
  };
  const archive = { ...audit, id: 'archive', name: '归档', description: 'document retention' };
  const rows = [audit, archive];
  const partial = rankSessionCatalog(rows, '文件 policy');
  expect(partial.match).toBe('partial');
  expect(partial.rows).toContain(archive);
  expect(partial.rows).toContain(audit);
  expect(rankSessionCatalog(rows, 'policy')).toEqual({ match: 'all', rows: [audit] });
  expect(rankSessionCatalog(rows, 'can you find icy xenoliths?').rows).toEqual([]);
});

it('splits mixed scripts while keeping incomplete matches partial', () => {
  const row = {
    kind: 'model' as const,
    id: 'v11',
    name: 'Nova',
    description: 'render scene geometry'
  };
  expect(rankSessionCatalog([row], '帮我查Nova空间建模').rows).toEqual([row]);
  expect(rankSessionCatalog([row], '帮我查Nova空间建模').match).toBe('partial');
  expect(rankSessionCatalog([row], 'unavailable 3D scene').match).toBe('partial');
});

it('keeps cached substring filtering equal to fresh ranking across scripts, mutations and eviction', () => {
  const rank = createSessionCatalogRanker({ maxBytes: 200000 });
  const set = rows.map((row, i) => ({
    ...row,
    description: i % 7 ? 'sailboat lagoon' : '古籍修复 档案 \u{20000}新',
    keywords: [String(i), 'Métrique-fixture']
  }));
  const queries = [
    'ＳＡＩＬ',
    'lagoon',
    '籍修',
    '\u{20000}新',
    'me\u0301trique',
    'fixture',
    'Métrique-fixture',
    'unknown',
    '船舶海港',
    'archive lagoon',
    'search for lagoon'
  ];
  for (const scope of ['first', 'second', 'first']) {
    for (const query of queries) {
      expect(rank(set, query, scope, 9)).toEqual(rankSessionCatalog(set, query, undefined, 9));
      expect(rank.stats().bytes).toBeLessThanOrEqual(200000);
    }
  }
  expect(rank.stats().hits).toBeGreaterThan(0);
  expect(rank(set, '珊瑚', 'first').rows).toEqual([]);
  set[1]!.description = '珊瑚';
  expect(rank(set, '珊瑚', 'first').rows).toEqual([set[1]]);
});

it('matches whole plurals in either direction without accepting longer compounds', () => {
  const resources: SessionCatalogSearchRow[] = [
    { kind: 'agent', id: 'catalogued', name: 'Fiscal partner', description: 'Audits receipts' },
    { kind: 'workflow', id: 'pending', name: 'Closing', description: 'Checks receipt' },
    { kind: 'plugin', id: 'other', name: 'Archive', description: 'ReceiptStore and prereceipts' }
  ];
  for (const query of ['receipt validation', 'receipts validation']) {
    const page = rankSessionCatalog(resources, query);
    expect(page.match).toBe('partial');
    expect(new Set(page.rows.map((r) => r.id))).toEqual(new Set(['catalogued', 'pending']));
  }
});

it('does not count the prefix of a failed literal search twice during fallback', () => {
  const catalog: SessionCatalogSearchRow[] = [
    { kind: 'agent', id: 'alpha', name: 'Alpha', description: 'Amber' },
    { kind: 'agent', id: 'bravo', name: 'Bravo', description: 'Azure' }
  ];
  for (const query of ['amber azure', 'azure amber', 'unlisted azure amber']) {
    expect(rankSessionCatalog(catalog, query)).toEqual({ match: 'partial', rows: catalog });
  }
});

it('abstains on unsupported purposes, even when a kind or inflection matches', () => {
  const rank = createSessionCatalogRanker();
  const records: SessionCatalogSearchRow[] = [
    {
      kind: 'workflow',
      id: 'archive',
      name: 'Archiver',
      description: 'Stores receipts and receipt notes'
    },
    { kind: 'model', id: 'base', name: 'Quartz', description: 'Creates music' }
  ];
  expect(rank(records, 'waveform model').rows).toEqual([]);
  expect(rank(records, 'inspect unusual ancient receipts').rows).toEqual([]);
  expect(rank(records, 'model').rows).toEqual([records[1]]);
  expect(rank(records, 'inspect unusual receipt notes').rows).toEqual([records[0]]);
  expect(rank.stats().partial).toMatchObject({ abstained: 2, supported: 1 });
});

it('checks weaker evidence within a single row and never upgrades it to a complete match', () => {
  const rank = createSessionCatalogRanker();
  const first = {
    kind: 'agent' as const,
    id: 'a',
    name: 'Beacon',
    description: 'Coastal crossings'
  };
  const second = { ...first, id: 'b', name: 'Sierra', description: 'Lights flashing' };
  const phrase = 'coastal flash signal monitoring';
  expect(rank([first, second], phrase, 'reader').rows).toEqual([]);
  const both = { ...first, description: 'Coastal lights flashing' };
  expect(rank([both, second], phrase, 'reader')).toEqual({ match: 'partial', rows: [both] });
  expect(rank.stats().partial).toMatchObject({ abstained: 1, recovered: 1 });
});

it('skips cold index construction on exact replays and rechecks field boundaries during long misses', () => {
  const rank = createSessionCatalogRanker();
  const set = rows.map((row, i) => ({
    ...row,
    name: 'Signal',
    keywords: ['ferry'],
    description: i === 130 ? 'eastern estuary' : 'estuary'
  }));
  rank(set, 'Signal', 'scope');
  const size = rank.stats().bytes;
  rank(set, 'Signal', 'scope');
  expect(rank.stats().bytes).toBe(size);
  const query = 'survey uncommon seasonal river eastern estuary';
  for (const scope of ['cold', 'scope', 'scope']) {
    const result = rank(set, query, scope, 5);
    expect(result.rows[0]).toBe(set[130]);
    expect(result).toEqual(rankSessionCatalog(set, query, undefined, 5));
    expect(rank(set, 'gnalferry', 'scope').rows).toEqual([]);
  }
});
