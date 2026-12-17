import { expect, it } from 'vitest';
import {
  createCapabilityIndex,
  type CapabilityDocument,
  type CapabilityRouteConfig
} from '@keeco/contracts';

const config: CapabilityRouteConfig = {
  minScore: 0,
  minOwnerShare: 0.6,
  topK: 5,
  maxBytes: 8000,
  maxTools: 5
};
const group = {
  id: 'publishing',
  title: 'Delivery',
  summary: 'Distribute copies',
  translations: { zh: { title: '发布', summary: '分发副本' } }
};
const report = {
  owner: 'reports',
  name: 'reports.export',
  description: '导出报表 📊',
  title: 'Export a report',
  groups: [group],
  keywords: ['quarterly'],
  parameters: {
    required: ['range'],
    properties: { range: { properties: { startDate: { description: 'exampleword' } } } }
  }
};
const preview = {
  owner: 'reports',
  name: 'reports.preview',
  description: 'View a report',
  groups: [group]
};
const asset: CapabilityDocument = {
  owner: 'reports',
  name: 'reports',
  kind: 'plugin',
  title: 'Reports',
  description: 'Analytics'
};

it('indexes multilingual declarations without treating product rows or schema examples as operations', () => {
  const index = createCapabilityIndex([report, preview, asset]);
  expect(index.modules).toEqual([{ owner: 'reports', title: 'Reports', count: 2 }]);
  expect(index.cards[0]).toMatchObject({
    name: report.name,
    title: report.title,
    required: ['range'],
    groups: [group.id]
  });
  expect(index.rank('analytics')[0]?.name).toBe(asset.name);
  expect(index.route('analytics', { ...config, preset: [asset.name] }).selected).toEqual([]);
  expect(index.rank('exampleword')).toEqual([]);
  expect(index.rank('startDate')[0]?.name).toBe(report.name);
  expect(index.route('startDate', config).reason).toBe('no_match');
  for (const query of ['quarterly', '导出', 'Export a report'])
    expect(index.route(query, config).selected[0]?.name).toBe(report.name);
});

it('requires purpose evidence and ignores incidental English fragments and excluded clauses', () => {
  const index = createCapabilityIndex([
    { ...report, tags: ['spreadsheet'] },
    { ...preview, description: 'Preview an invoice' }
  ]);
  for (const query of ['view', 'port', 'the', '什么', '不要导出报表', "Don't export reports"])
    expect(index.rank(query)).toEqual([]);
  expect(index.rank('spreadsheet')[0]?.name).toBe(report.name);
  expect(index.route('spreadsheet', config).reason).toBe('no_match');
  for (const query of ['Preview without export', '不要导出报表，preview'])
    expect(index.route(query, config).selected.map((entry) => entry.name)).toEqual([preview.name]);
});

it('translates only normalized name tokens, including camel case and plurals', () => {
  const index = createCapabilityIndex([
    { owner: 'staff', name: 'staff.listProjects', description: 'Portfolio' },
    { owner: 'notes', name: 'notes.read', description: 'Read a project overview' }
  ]);
  expect(index.rank('项目').map((row) => row.name)).toEqual(['staff.listProjects']);
});

it('does not nominate an operation from a quote, a negative clause, or a request to explain it', () => {
  const index = createCapabilityIndex([report, preview]);
  for (const query of [
    "Don't use reports.export",
    '不要执行 reports.export。',
    '解释“导出报表”是什么意思。',
    'Translate “export quarterly reports” into French',
    'What does export mean?',
    'Never mind, leave the report alone.'
  ]) {
    const route = index.route(query, { ...config, recent: [preview.name] });
    expect(route.selected.map((entry) => entry.name)).toEqual([preview.name]);
    expect(route.routeBytes).toBe(0);
  }
  for (const query of [
    '不要解释，导出报表',
    '先读取 quarterly，再解释这份报表',
    'Read the quarterly report, then explain it',
    'Export the report called “why”',
    "Don't use reports.preview. Export quarterly reports."
  ])
    expect(index.route(query, config).selected[0]?.name).toBe(report.name);
});

it('scores the declared owner separately from the action and ignores bare or repeated names', () => {
  const own = { owner: 'acme', ownerTitles: ['Acme+', '艾克米'] };
  const archive = { ...own, name: 'acme.archiveFile', description: 'Archive a file' };
  const catalog = [
    archive,
    { ...own, name: 'acme.status', description: 'Check the Acme+ connection' },
    { ...asset, owner: 'acme', name: 'acme', title: 'Acme+' },
    { ...archive, name: 'other.archiveFile', owner: 'other', ownerTitles: ['Acme'] }
  ];
  for (const docs of [catalog, catalog.toReversed()]) {
    const index = createCapabilityIndex(docs);
    expect(index.rank('Acme+').map((row) => row.name)).toEqual(['acme']);
    for (const query of ['Acme+ Acme+', '艾克米', 'Acme+'])
      expect(index.route(query, config).selected).toEqual([]);
    for (const query of [
      'Archive a file in ACME+',
      '艾克米 archiveFile',
      'notAcme+ Acme+ archiveFile'
    ])
      expect(index.route(query, config).selected[0]?.name).toBe(archive.name);
  }
});

it('keeps repeated labels and product records from changing operation confidence', () => {
  const repeated = { ...report, keywords: ['quarterly', 'quarterly', report.title] };
  const query = 'quarterly report';
  expect(createCapabilityIndex([asset, repeated, preview]).route(query, config)).toEqual(
    createCapabilityIndex([report, preview]).route(query, config)
  );
});

it('divides the last vote across ties without adding extra votes', () => {
  const others = ['one', 'two', 'three'].map((owner) => ({
    owner,
    name: owner + '.export',
    description: 'Export records'
  }));
  const index = createCapabilityIndex([report, ...others]);
  const query = 'quarterly export';
  const ranked = index.rank(query);
  const first = ranked[0]!.score;
  const second = ranked[1]!.score;
  const route = index.route(query, { ...config, topK: 2 });
  expect(route.ownerShare).toBeCloseTo(first / (first + second));
  expect(route.selected[0]?.name).toBe(report.name);
});

it('keeps siblings in the same group and owner in a stable order independent of catalog order', () => {
  const catalog = [
    report,
    preview,
    { ...preview, name: 'reports.unrelated', groups: [{ ...group, id: 'other' }] },
    { ...preview, name: 'elsewhere.preview', owner: 'elsewhere', description: 'Unrelated' }
  ];
  for (const query of ['reports 分发副本', 'reports Distribute copies']) {
    const route = createCapabilityIndex(catalog).route(query, config);
    expect(route).toEqual(createCapabilityIndex(catalog.toReversed()).route(query, config));
    expect(route.selected.map((x) => x.name)).toEqual([report.name, preview.name]);
  }
});

it('does not let the owner boost break an ambiguous tie or bypass either explicit threshold', () => {
  const alternative = { ...preview, name: 'elsewhere.preview', owner: 'elsewhere' };
  const index = createCapabilityIndex([report, alternative]);
  expect(index.route('分发副本', { ...config, topK: 1 })).toMatchObject({
    reason: 'ambiguous',
    ownerShare: 0.5,
    selected: []
  });
  const query = 'quarterly copies';
  const route = index.route(query, config);
  expect(route.reason).toBe('matched');
  expect(index.route(query, { ...config, minOwnerShare: 1 }).reason).toBe('ambiguous');
  expect(index.route(query, { ...config, minScore: route.score + 1 }).reason).toBe(
    'below_threshold'
  );
});

it('keeps only known presets and recent operations on acknowledgements, without adding a definition twice', () => {
  const index = createCapabilityIndex([
    preview,
    report,
    {
      owner: 'helper',
      name: 'helper.continue',
      description: '继续。好的。下一步。接着做。Go ahead, carry on.'
    }
  ]);
  const context = {
    ...config,
    preset: ['revoked', preview.name],
    recent: [preview.name, report.name, 'removed']
  };
  for (const query of [
    '',
    '继续',
    '好的！',
    'OK, please continue.',
    'ＯＫ，谢谢 👍',
    '嗯，接着做吧。',
    '请你进入下一个环节吧！',
    'Sounds good, go ahead.',
    'Carry on…',
    '请继续吧',
    '下一步',
    'quarterly'
  ]) {
    const route = index.route(query, context);
    expect(route.selected.map((x) => [x.name, x.source])).toEqual([
      [preview.name, 'preset'],
      [report.name, 'recent']
    ]);
    expect(route.routeBytes).toBe(0);
  }
});

it('budgets complete UTF-8 definitions across all sources and separately for new matches', () => {
  const index = createCapabilityIndex([report, preview]);
  const { name, description, parameters } = report;
  const bytes = Buffer.byteLength(JSON.stringify({ name, description, parameters }));
  const previous = index.route('', { ...config, recent: [preview.name] }).bytes;
  const limits = {
    ...config,
    recent: [preview.name],
    maxBytes: previous + bytes,
    maxRouteBytes: bytes
  };
  expect(index.route('quarterly', limits)).toMatchObject({
    reason: 'matched',
    routeBytes: bytes,
    bytes: previous + bytes
  });
  for (const change of [
    { maxTools: 1 },
    { maxBytes: limits.maxBytes - 1 },
    { maxRouteBytes: bytes - 1 }
  ])
    expect(index.route('quarterly', { ...limits, ...change })).toMatchObject({
      reason: 'budget',
      routeBytes: 0,
      bytes: previous
    });
  const oversized = createCapabilityIndex([{ ...report, description: '文'.repeat(3000) }]);
  expect(
    oversized.route('quarterly', { ...config, maxBytes: 10000, preset: [report.name] }).selected
  ).toEqual([]);
});

it('rejects colliding identities and incomplete or invalid route settings', () => {
  expect(() => createCapabilityIndex([report, { ...report, owner: 'other' }])).toThrow(
    /duplicate/i
  );
  const index = createCapabilityIndex([report]);
  for (const invalid of [
    { minOwnerShare: NaN },
    { minScore: Infinity },
    { topK: 0 },
    { maxBytes: -1 },
    { maxTools: 0.5 }
  ])
    expect(() => index.route('quarterly', { ...config, ...invalid })).toThrow(RangeError);
});
