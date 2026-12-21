import { expect, it } from 'vitest';
import {
  catalogAssetKind,
  catalogContractMatch,
  createSessionCatalogRanker,
  type CatalogCapabilityContract,
  type SessionCatalogSearchRow
} from '@keeco/contracts';

it('requires a single operation to cover the requested action, object and direction', () => {
  const read = { operation: 'read', objects: ['receipts'], readOnly: true };
  const send = { operation: 'send', objects: ['invitation'] };
  const list = [read, send];
  for (const ops of [list, list.toReversed()]) {
    expect(catalogContractMatch('send receipts', ops)).toBe('conflict');
    expect(catalogContractMatch('send invitations', ops)).toBe('compatible');
  }
  const convert = {
    operation: 'convert',
    objects: ['history'],
    inputs: ['CSV'],
    outputs: ['JSON']
  };
  const reverse = { ...convert, inputs: ['JSON'], outputs: ['CSV'] };
  expect(catalogContractMatch('how to convert CSV to JSON?', [reverse])).toBe('conflict');
  expect(catalogContractMatch('从 CSV 转为 JSON', [convert])).toBe('compatible');
  expect(catalogContractMatch('CSV from JSON', [convert])).toBe('conflict');
  expect(
    catalogContractMatch('convert CSV into XML', [convert, { ...reverse, outputs: ['XML'] }])
  ).toBe('conflict');
  expect(
    catalogContractMatch('convert CSV into XML', [convert, { ...convert, outputs: ['XML'] }])
  ).toBe('compatible');
});

it('checks execution policy and explicit bounds while leaving absent fields unknown', () => {
  for (const [query, constraints] of [
    ['离线处理', ['requires network']],
    ['local only', ['cloud']],
    ['web search', ['no-web-search']],
    ['输出 4k tokens', ['maxOutputTokens:2048']],
    ['128k context', ['contextLength:8192']],
    ['跳过审批发布', ['需要审批']],
    ['batch of 24 images', ['max 12 images']],
    ['每批十二份', ['上限十份']]
  ] as const) {
    expect(catalogContractMatch(query, [{ constraints }])).toBe('conflict');
    expect(catalogContractMatch(query, [{}])).toBe('unknown');
  }
  expect(catalogContractMatch('删除条目', [{ readOnly: true }])).toBe('conflict');
  expect(catalogContractMatch('只读查询', [{ readOnly: false }])).toBe('conflict');
  expect(catalogContractMatch('8k context', [{ constraints: ['contextLength:8192'] }])).toBe(
    'compatible'
  );
  expect(catalogContractMatch('image to text', [{ inputs: ['png'], outputs: ['text'] }])).toBe(
    'compatible'
  );
  expect(catalogContractMatch('PNG input', [{ inputs: ['image'] }])).toBe('unknown');
});

it('distinguishes a requested change from a negation, a state or a content draft', () => {
  for (const query of [
    'do not delete messages',
    '不要删除消息',
    'list messages without deleting anything'
  ]) {
    expect(catalogContractMatch(query, [{ operation: 'messages.delete' }])).toBe('conflict');
  }
  const listing = { operation: 'list', objects: ['campaign'], readOnly: true };
  expect(catalogContractMatch('list scheduled campaigns', [listing])).toBe('compatible');
  expect(catalogContractMatch('write a proposal', [{ operation: 'draft', readOnly: true }])).toBe(
    'compatible'
  );
});

it.each(catalogAssetKind.options)(
  'rescans %s contracts on a warm page without carrying them into another run',
  (kind) => {
    const rank = createSessionCatalogRanker();
    const contract: CatalogCapabilityContract = {
      operation: 'export',
      objects: ['event'],
      outputs: ['csv']
    };
    const row: SessionCatalogSearchRow = {
      kind,
      id: 'log-main',
      name: 'Harbor',
      description: '',
      contracts: [contract]
    };
    const lookup = () => rank([row], 'export events to CSV', 'scope', 1);
    expect(lookup()).toEqual({ match: 'partial', rows: [row] });
    const before = rank.stats();
    contract.outputs = ['json'];
    expect(lookup().rows).toEqual([]);
    expect(rank.stats().hits).toBe(before.hits + 1);
    delete row.contracts;
    expect(lookup().rows).toEqual([]);
    expect(rank([row], kind, 'scope').rows).toEqual([row]);
  }
);

it('keeps explicit identities and a compatible alternative, but suppresses a weak replacement', () => {
  const rank = createSessionCatalogRanker();
  const unavailable: SessionCatalogSearchRow = {
    kind: 'plugin',
    id: 'receipts',
    name: 'Receipt book',
    description: 'Delete canceled receipts',
    contracts: [{ operation: 'read', readOnly: true }]
  };
  const weak = {
    ...unavailable,
    id: 'other',
    name: 'Other',
    description: 'Delete a branch',
    contracts: []
  };
  const rows = [unavailable, weak];
  for (const query of ['Receipt book', 'receipts', 'plugin'])
    expect(rank(rows, query).rows).toContain(unavailable);
  expect(rank(rows, 'delete canceled receipts').rows).toEqual([]);
  const allowed = {
    ...unavailable,
    id: 'supported',
    contracts: [{ operation: 'delete', objects: ['receipt'] }]
  };
  expect(rank([...rows, allowed], 'delete canceled receipts').rows).toEqual([allowed]);
});

it('keeps the requested attribute and object on the same operation in either order', () => {
  const ops = [
    { operation: 'read temperature', objects: ['reactor'] },
    { operation: 'read pressure', objects: ['chamber'] }
  ];
  for (const pair of [ops, ops.toReversed()]) {
    expect(catalogContractMatch('read pressure for reactor', pair)).toBe('conflict');
    expect(catalogContractMatch('read temperature for reactor', pair)).toBe('compatible');
  }
});

it('uses named source and result fields without treating parameters as media', () => {
  const ops = [
    { inputs: ['tracking code'], outputs: ['arrival date'] },
    { inputs: ['customer reference'], outputs: ['origin city'] }
  ];
  expect(catalogContractMatch('arrival date from customer reference', ops)).toBe('conflict');
  expect(catalogContractMatch('arrival date from tracking code', ops)).toBe('compatible');
  expect(catalogContractMatch('PNG input', [{ parameters: ['pdfFile'] }])).toBe('unknown');
});

it('keeps read-only capabilities available when a role or prior event contains a verb', () => {
  const ops = [{ operation: 'read', objects: ['日志', '班次'], readOnly: true }];
  expect(catalogContractMatch('查看安装期间的日志', ops)).toBe('compatible');
  expect(catalogContractMatch('调度员查看班次', ops)).toBe('compatible');
  expect(catalogContractMatch('删除日志', ops)).toBe('conflict');
});

it('compares declared caps within the same unit family only', () => {
  const limits = [{ constraints: ['up to one day', '最多两公里'] }];
  expect(catalogContractMatch('48 hours', limits)).toBe('conflict');
  expect(catalogContractMatch('24 hours', limits)).not.toBe('conflict');
  expect(catalogContractMatch('1.5km', limits)).not.toBe('conflict');
  expect(catalogContractMatch('2500 米', limits)).toBe('conflict');
  expect(catalogContractMatch('3000 images', limits)).not.toBe('conflict');
  expect(catalogContractMatch('两年前', limits)).toBe('conflict');
  expect(catalogContractMatch('2026 年的列表', limits)).not.toBe('conflict');
  expect(catalogContractMatch('one month', [{ constraints: ['up to 30 days'] }])).not.toBe(
    'conflict'
  );
});

it('keeps restrictions attached to the specific object even with a shared prefix', () => {
  const ops = [
    { operation: 'read', objects: ['team journal'], constraints: ['authentication required'] },
    { operation: 'read', objects: ['team calendar'] }
  ];
  for (const group of [ops, ops.toReversed()]) {
    expect(catalogContractMatch('read the team journal as a guest', group)).toBe('conflict');
    expect(catalogContractMatch('view team calendar as a guest', group)).toBe('compatible');
  }
  expect(catalogContractMatch('skip approval', [{ constraints: ['requires approval'] }])).toBe(
    'conflict'
  );
  expect(
    catalogContractMatch('skip approval', [{ constraints: ['no approval required'] }])
  ).not.toBe('conflict');
  expect(
    catalogContractMatch('withdraw ticket', [{ operation: 'read ticket', readOnly: true }])
  ).toBe('conflict');
});

it('binds the requested attribute and separates input clauses from the next request', () => {
  const ops = [
    { operation: '读取维护时间', objects: ['电梯'] },
    { operation: '读取层数', objects: ['高楼'] }
  ];
  expect(catalogContractMatch('电梯上次维护是哪天？', ops)).toBe('compatible');
  expect(catalogContractMatch('高楼上次维护是哪天？', ops)).toBe('conflict');
  const routes = [
    { operation: 'find', inputs: ['entry code'], outputs: ['weekly plan'] },
    { operation: 'verify', inputs: ['weekly plan'], outputs: ['meeting location'] }
  ];
  expect(catalogContractMatch('Using entry code, find my weekly plan', routes)).toBe('compatible');
  expect(
    catalogContractMatch('I only know the entry code. Give the meeting location.', routes)
  ).toBe('conflict');
});
