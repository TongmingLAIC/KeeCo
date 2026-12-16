import { expect, it, vi } from 'vitest';
import { projectLibraryContent } from '@keeco/plugins/memory/library-content';
import { libraryAccess } from '../apps/api/src/memory-library-content.js';
import { readLibraryGraph } from '../apps/api/src/memory-library-graph.js';
import { withLibraryOperation } from '../apps/api/src/memory-library-tools.js';

const seed = { id: 't1', label: '搜索团队', type: '团队' };
const peer = { id: 'p1', label: '林青', type: '人员' };
const edge = { source: 'p1', target: 't1', relation: '属于', weight: 0.8 };
const summary = {
  nodes: 2,
  edges: 3,
  node_types: { 团队: 1, 人员: 1 },
  relations: { 属于: 2, 审核: 1 }
};

it('projects a complete native graph in one call and strips storage fields', async () => {
  const call = vi.fn(async () => ({
    ...summary,
    graph: {
      nodes: [seed, { ...peer, properties: { private: 'record' } }],
      edges: [{ ...edge, evidence: [{ source: '/private/path' }] }],
      truncated: true
    }
  }));
  expect((await readLibraryGraph(call, true)).graph).toEqual({
    nodes: [seed, peer],
    edges: [edge],
    truncated: true
  });
  expect(call.mock.calls).toHaveLength(1);
  expect(call).toHaveBeenCalledWith('graph_overview', {});
});

it('preserves parallel edges and self-loops and reports undiscovered isolated entities', async () => {
  const loop = { source: 't1', target: 't1', relation: '审核', weight: 1 };
  const edges = [loop, edge, edge];
  let nodes = 2;
  const call = vi.fn(async (name: string, args: Record<string, unknown>) => {
    if (name === 'graph_schema') return { ...summary, nodes };
    if (name === 'graph_search_entities')
      return { entities: args.query === seed.type ? [seed] : [] };
    return {
      entity: args.entity,
      truncated: false,
      edges: [
        ...edges.filter((item) => item.source === args.entity),
        ...(args.direction === 'both' ? edges.filter((item) => item.target === args.entity) : [])
      ]
    };
  });
  const full = await readLibraryGraph(call, false);
  expect(full.graph).toEqual({
    nodes: [seed, { id: 'p1', label: 'p1', type: '' }],
    edges: [edge, edge, loop],
    truncated: false
  });
  nodes++;
  expect((await readLibraryGraph(call, false)).graph).toEqual({ ...full.graph, truncated: true });
});

it('keeps recall-only services searchable and returns safe public memory metadata', () => {
  expect(libraryAccess(new Set(['memory_recall'])).listMemories).toBeUndefined();
  expect(libraryAccess(new Set(['memory_recall', 'memory_list'])).listMemories).toBe(true);
  const item = {
    id: 'm1',
    kind: 'decision',
    person: '林青',
    content: '每月复核',
    createdAt: '2026-12-01',
    layer: 'team',
    recallCount: 2
  };
  expect(
    projectLibraryContent('memories', {
      total: 1,
      results: [{ ...item, sessionKey: 'private', metadata: { source: '/private/path' } }]
    })
  ).toEqual({ view: 'memories', total: 1, results: [item] });
});

it('stops issuing new discovery calls once a slow legacy peer exhausts the browse budget', async () => {
  let now = 0;
  const clock = vi.spyOn(performance, 'now').mockImplementation(() => now);
  try {
    const call = vi.fn(async (name: string) => {
      if (name === 'graph_schema') return summary;
      now += 1250;
      return name === 'graph_search_entities'
        ? { entities: [seed] }
        : { entity: seed.id, edges: [edge], truncated: false };
    });
    expect((await readLibraryGraph(call, false)).graph).toEqual({
      nodes: [seed, { id: peer.id, label: peer.id, type: '' }],
      edges: [edge],
      truncated: true
    });
    expect(call).toHaveBeenCalledTimes(3);
  } finally {
    clock.mockRestore();
  }
});

it('uses schema-derived characters to discover entities and reads an edge immediately on the first hit', async () => {
  const model = [
    { id: 'n1', label: '回访老客', type: '客户' },
    { id: 'n2', label: '值班人', type: '人员' },
    { id: 'n3', label: '甲', type: '事项' },
    { id: 'n4', label: 'Ω', type: '客户类型' }
  ];
  const links = [
    { source: 'n3', target: 'n1', relation: '负责', weight: 0 },
    { source: 'n1', target: 'n2', relation: '协作', weight: 2 }
  ];
  const calls: { name: string; query?: unknown }[] = [];
  const read = async (name: string, args: Record<string, unknown>) => {
    calls.push({ name, query: args.query });
    if (name === 'graph_schema')
      return {
        nodes: 4,
        edges: 2,
        node_types: { 客户: 1, 人员: 1, 事项: 1, 客户类型: 1 },
        relations: { 负责: 1, 协作: 1 }
      };
    if (name === 'graph_search_entities')
      return { entities: model.filter((n) => n.label.includes(String(args.query))) };
    return {
      entity: args.entity,
      truncated: false,
      edges: links.filter((e) => e.source === args.entity || e.target === args.entity)
    };
  };
  const result = await readLibraryGraph(read, false);
  const firstHit = calls.findIndex((c) => c.query === '客' || c.query === '人');
  expect(calls[1]?.query).toBe('客');
  expect(firstHit).toBe(1);
  expect(calls[firstHit + 1]?.name).toBe('graph_neighbors');
  expect(result.graph?.nodes.map((n) => n.id).sort()).toEqual(['n1', 'n2', 'n3']);
  expect(result.graph?.nodes.find((n) => n.id === 'n2')).toEqual(model[1]);
  expect(result.graph?.edges).toEqual(links);
  expect(result.graph?.truncated).toBe(true);
});

it('reports an empty partial snapshot honestly after exhausting the bounded search vocabulary', async () => {
  const queries: string[] = [];
  const types = {
    开发人员: 1,
    行政人员: 1,
    销售团队: 1,
    国际团队: 1,
    培训小组: 1,
    信贷客户: 1,
    业务事项: 1,
    产品物料: 1
  };
  const result = await readLibraryGraph(async (name, args) => {
    if (name === 'graph_schema')
      return { nodes: 8, edges: 2, node_types: types, relations: { 负责: 1, 属于: 1 } };
    expect(name).toBe('graph_search_entities');
    queries.push(String(args.query));
    return { entities: [] };
  }, false);
  expect(result.graph).toEqual({ nodes: [], edges: [], truncated: true });
  expect(queries.length).toBeLessThanOrEqual(12);
  expect(new Set(queries).size).toBe(queries.length);
  expect(
    queries.every(
      (q) => Object.keys(types).some((k) => k.includes(q)) || ['负责', '属于'].includes(q)
    )
  ).toBe(true);
});

it('marks legacy topology partial if the live edge vocabulary changed after reading the summary', async () => {
  const found = { source: 'a', target: 'b', relation: '更新后的关系' };
  const result = await readLibraryGraph(async (name, args) => {
    if (name === 'graph_schema')
      return { nodes: 2, edges: 1, node_types: { person: 2 }, relations: { old: 1 } };
    if (name === 'graph_search_entities')
      return { entities: [{ id: 'a', label: 'a', type: 'person' }] };
    return { entity: args.entity, truncated: false, edges: [found] };
  }, false);
  expect(result.graph?.nodes).toHaveLength(2);
  expect(result.graph?.edges).toEqual([found]);
  expect(result.graph?.truncated).toBe(true);
});

it('covers a leaf-heavy graph with more than one search page inside the shared request budget', async () => {
  const nodes = [
    ...Array.from({ length: 4 }, (_, i) => ({ id: '团队' + i, label: '团队' + i, type: '团队' })),
    ...Array.from({ length: 48 }, (_, i) => ({ id: '事项' + i, label: '事项' + i, type: '事项' }))
  ];
  const edges = Array.from({ length: 73 }, (_, i) => ({
    source: '团队' + ((i < 48 ? i : i + 1) % 4),
    target: '事项' + (i % 48),
    relation: i < 48 ? '负责' : '协作'
  }));
  const names: string[] = [];
  const result = await readLibraryGraph(async (name, args) => {
    names.push(name);
    if (name === 'graph_schema')
      return {
        nodes: 52,
        edges: 73,
        node_types: { 团队: 4, 事项: 48 },
        relations: { 负责: 48, 协作: 25 }
      };
    if (name === 'graph_search_entities')
      return { entities: nodes.filter((n) => n.label.includes(String(args.query))).slice(0, 20) };
    return {
      entity: args.entity,
      truncated: false,
      edges: edges.filter((e) => e.source === args.entity || e.target === args.entity)
    };
  }, false);
  expect(result.graph?.nodes).toHaveLength(52);
  expect(result.graph?.edges).toHaveLength(73);
  expect(result.graph?.truncated).toBe(false);
  expect(names.filter((name) => name === 'graph_search_entities').length).toBeLessThanOrEqual(12);
  expect(names.filter((name) => name === 'graph_neighbors').length).toBeLessThanOrEqual(32);
  expect(names.length).toBeLessThanOrEqual(41);
});

it('spends the remaining slow-peer budget on another known hit when the first is isolated', async () => {
  let now = 0;
  const clock = vi.spyOn(performance, 'now').mockImplementation(() => now);
  const names: string[] = [];
  try {
    const result = await readLibraryGraph(async (name, args) => {
      names.push(name);
      if (name === 'graph_schema')
        return { nodes: 4, edges: 1, node_types: { 客户: 4 }, relations: { 负责: 1 } };
      now += 800;
      if (name === 'graph_search_entities')
        return {
          entities: [
            { id: 'a', label: 'A', type: '客户' },
            { id: 'b', label: 'B', type: '客户' }
          ]
        };
      return {
        entity: args.entity,
        truncated: false,
        edges: args.entity === 'b' ? [{ source: 'b', target: 'c', relation: '负责' }] : []
      };
    }, false);
    expect(names.slice(0, 4)).toEqual([
      'graph_schema',
      'graph_search_entities',
      'graph_neighbors',
      'graph_neighbors'
    ]);
    expect(result.graph?.edges).toHaveLength(1);
    expect(result.graph?.truncated).toBe(true);
  } finally {
    clock.mockRestore();
  }
});

it('completes disconnected legacy components from schema fragments, then resolves endpoint labels by exact ID', async () => {
  const model = Array.from({ length: 52 }, (_, i) => ({
    id: 'id-' + i,
    label: i === 0 ? '一队甲' : i === 26 ? '分组乙' : '对象' + i,
    type: i < 26 ? '人员' : '部门'
  }));
  const edges = Array.from({ length: 73 }, (_, i) => {
    const component = i % 2;
    const pos = Math.floor(i / 2);
    return {
      source: 'id-' + (26 * component + (pos % 25)),
      target: 'id-' + (26 * component + (pos % 25) + 1),
      relation: pos < 25 ? '协作甲' : '协作乙'
    };
  });
  const queries: string[] = [];
  const expanded = new Set<unknown>();
  const result = await readLibraryGraph(
    async (name, args) => {
      if (name === 'graph_schema')
        return {
          nodes: 52,
          edges: 73,
          node_types: { 人员: 26, 部门: 26 },
          relations: { 协作乙: 23, 协作甲: 50 }
        };
      if (name === 'graph_search_entities') {
        const query = String(args.query);
        queries.push(query);
        return {
          entities: model
            .filter((n) => n.label.includes(query) || n.id.includes(query))
            .reverse()
            .slice(0, 20)
        };
      }
      expect(args.direction).toBe('both');
      expect(expanded.has(args.entity)).toBe(false);
      expanded.add(args.entity);
      return {
        entity: args.entity,
        truncated: false,
        edges: edges.filter((e) => e.source === args.entity || e.target === args.entity)
      };
    },
    false,
    true
  );
  expect(new Set(queries.slice(0, 12))).toEqual(
    new Set(['人员', '人', '员', '部门', '部', '门', '协作甲', '协', '作', '甲', '协作乙', '乙'])
  );
  expect(result.graph?.truncated).toBe(false);
  expect(result.graph?.edges).toHaveLength(73);
  expect(result.graph?.nodes).toHaveLength(52);
  for (const node of model) expect(result.graph?.nodes).toContainEqual(node);
  expect(queries.length + expanded.size).toBeLessThanOrEqual(150);
});

it.each([
  [100, 300, 64],
  [101, 300, 12],
  [100, 301, 12]
])('bounds extended seed searches for %i nodes and %i edges', async (nodes, edges, cap) => {
  const node_types = Object.fromEntries(Array.from({ length: 60 }, (_, i) => ['类型' + i, 1]));
  const queries: unknown[] = [];
  const result = await readLibraryGraph(
    async (name, args) => {
      if (name === 'graph_schema') return { nodes, edges, node_types, relations: { 属于: edges } };
      expect(name).toBe('graph_search_entities');
      queries.push(args.query);
      return { entities: [] };
    },
    false,
    true
  );
  expect(result.graph).toEqual({ nodes: [], edges: [], truncated: true });
  expect(queries).toHaveLength(cap!);
  expect(new Set(queries).size).toBe(queries.length);
});

it('seeds the missing component from its outstanding relations after exhausting a known component', async () => {
  const chars = [...'甲乙丙丁戊己庚辛壬癸子丑寅卯辰巳午未申酉戌亥春夏秋冬东西南北山海'];
  const names = Array.from({ length: 16 }, (_, i) => chars.slice(i * 2, i * 2 + 2).join(''));
  const type = '组标签';
  const secondSeed = chars[26]!;
  const nodes = Array.from({ length: 18 }, (_, i) => ({
    id: 'n' + i,
    label: i === 0 ? '小组' : i === 12 ? '第' + secondSeed + '方' : '对象' + i,
    type
  }));
  const edges = names.map((relation, i) => ({
    source: nodes[i < 11 ? i : i + 1]!.id,
    target: nodes[i < 11 ? i + 1 : i + 2]!.id,
    relation
  }));
  const queries: string[] = [];
  const visited = new Set<string>();
  const result = await readLibraryGraph(
    async (name, args) => {
      if (name === 'graph_schema')
        return {
          nodes: nodes.length,
          edges: edges.length,
          node_types: { [type]: nodes.length },
          relations: Object.fromEntries(names.map((relation) => [relation, 1]))
        };
      if (name === 'graph_search_entities') {
        const query = String(args.query);
        queries.push(query);
        if (query === secondSeed) expect(visited.size).toBe(12);
        return {
          entities: nodes.filter((node) => node.label.includes(query) || node.id === query)
        };
      }
      visited.add(String(args.entity));
      return {
        entity: args.entity,
        truncated: false,
        edges: edges.filter((edge) => edge.source === args.entity || edge.target === args.entity)
      };
    },
    false,
    true
  );
  expect(queries.slice(0, 8)).toContain(secondSeed);
  expect(result.graph?.nodes).toHaveLength(18);
  expect(result.graph?.edges).toHaveLength(16);
  expect(result.graph?.truncated).toBe(false);
});

it('bounds the background pass on a slow peer and leaves missing components partial', async () => {
  let now = 0;
  const clock = vi.spyOn(performance, 'now').mockImplementation(() => now);
  try {
    let queries = 0;
    const result = await readLibraryGraph(
      async (name) => {
        if (name === 'graph_schema') return summary;
        expect(name).toBe('graph_search_entities');
        queries++;
        now += 40_000;
        return { entities: [] };
      },
      false,
      true
    );
    expect(queries).toBe(3);
    expect(result.graph?.truncated).toBe(true);
  } finally {
    clock.mockRestore();
  }
});

it('uses at most six concurrent reads per stage and finishes topology before trying more seed terms', async () => {
  const nodes = Array.from({ length: 12 }, (_, i) => ({
    id: 'fixture-' + i,
    label: '实体' + i,
    type: '组别'
  }));
  const edges = [
    ...Array.from({ length: 8 }, (_, i) => ({
      source: nodes[i % 4]!.id,
      target: nodes[i + 4]!.id,
      relation: '指派',
      weight: 0
    })),
    ...Array.from({ length: 2 }, () => ({
      source: nodes[0]!.id,
      target: nodes[1]!.id,
      relation: '协同',
      weight: 1
    })),
    ...nodes.slice(0, 4).map((n) => ({
      source: n.id,
      target: n.id,
      relation: '审核',
      weight: 0.5
    }))
  ];
  const maximum = new Map<string, number>();
  let active = 0;
  const seedTerms: unknown[] = [];
  const result = await readLibraryGraph(
    async (name, args) => {
      if (name === 'graph_schema')
        return {
          nodes: 12,
          edges: 14,
          node_types: { 组别: 10, 分类: 2 },
          relations: { 指派: 8, 协同: 2, 审核: 4 }
        };
      const node = nodes.find((n) => n.id === args.query);
      const stage = name === 'graph_neighbors' ? String(args.direction) : node ? 'label' : 'seed';
      active++;
      maximum.set(stage, Math.max(active, maximum.get(stage) ?? 0));
      await new Promise<void>((resolve) => setImmediate(resolve));
      active--;
      if (name === 'graph_search_entities') {
        if (node) return { entities: [nodes[0], node] };
        seedTerms.push(args.query);
        return { entities: args.query === '组' ? nodes.slice(0, 4) : [] };
      }
      return {
        entity: args.entity,
        truncated: false,
        edges: [
          ...edges.filter((edge) => edge.source === args.entity),
          ...(args.direction === 'both' ? edges.filter((edge) => edge.target === args.entity) : [])
        ]
      };
    },
    false,
    true
  );
  expect(Object.fromEntries(maximum)).toEqual({ seed: 6, both: 4, out: 4, label: 6 });
  expect(seedTerms).toHaveLength(6);
  expect(seedTerms).toContain('组');
  expect(result.graph?.truncated).toBe(false);
  expect(result.graph?.nodes).toEqual(expect.arrayContaining(nodes));
  expect(result.graph?.edges.map((e) => JSON.stringify(e)).sort()).toEqual(
    edges.map((e) => JSON.stringify(e)).sort()
  );
});

it('drains all admitted readers after a refusal before closing their shared operation', async () => {
  const failure = new Error('approval revoked');
  const finished: string[] = [];
  let reads = 0;
  const run = withLibraryOperation(
    async (name, args) => {
      if (name === 'operation_begin') return { operation_id: 'fixture' };
      expect(args.operation_id).toBe('fixture');
      if (name === 'operation_close') {
        finished.push('closed');
        return {};
      }
      if (name === 'graph_schema') return summary;
      expect(name).toBe('graph_search_entities');
      reads++;
      if (reads === 1) throw failure;
      await new Promise<void>((resolve) => setImmediate(resolve));
      finished.push('read');
      return { entities: [] };
    },
    'read',
    (call) => readLibraryGraph(call, false, true)
  );
  await expect(run).rejects.toBe(failure);
  expect(reads).toBe(6);
  expect(finished).toEqual(['read', 'read', 'read', 'read', 'read', 'closed']);
});

it('caps the total number of reads even when each entity needs a second page for a self-loop', async () => {
  const type = '甲乙丙丁戊';
  let calls = 0;
  const result = await readLibraryGraph(
    async (name, args) => {
      if (name === 'graph_schema')
        return { nodes: 100, edges: 100, node_types: { [type]: 100 }, relations: { 自查: 100 } };
      calls++;
      if (name === 'graph_search_entities') {
        const prefix = String(args.query);
        const entities =
          prefix.length === 1 && type.includes(prefix)
            ? Array.from({ length: 20 }, (_, i) => ({ id: prefix + i, label: prefix + i, type }))
            : [];
        return { entities };
      }
      const entity = String(args.entity);
      const loop = { source: entity, target: entity, relation: '自查' };
      return { entity, truncated: false, edges: args.direction === 'both' ? [loop, loop] : [loop] };
    },
    false,
    true
  );
  expect(calls).toBe(150);
  expect(result.graph?.nodes).toHaveLength(100);
  expect(result.graph?.truncated).toBe(true);
  expect(new Set(result.graph?.edges.map((edge) => edge.source)).size).toBe(
    result.graph?.edges.length
  );
});

it('publishes verified topology before label reads and reuses every known entity in their search pages', async () => {
  const nodes = Array.from({ length: 9 }, (_, i) => ({
    id: 'n' + i,
    type: '小组',
    label: '成员' + i
  }));
  const edges = nodes
    .slice(1)
    .map((n, i) => ({ source: nodes[i]!.id, target: n.id, relation: '指导' }));
  const published: NonNullable<Awaited<ReturnType<typeof readLibraryGraph>>['graph']>[] = [];
  let labelReads = 0;
  const result = await readLibraryGraph(
    async (name, args) => {
      if (name === 'graph_schema')
        return { nodes: 9, edges: 8, node_types: { 小组: 9 }, relations: { 指导: 8 } };
      if (name === 'graph_search_entities') {
        if (nodes.some((n) => n.id === args.query)) {
          labelReads++;
          expect(published.at(-1)?.truncated).toBe(false);
          return {
            entities: [...nodes, { id: 'out-of-snapshot', label: '新加入实体', type: '其他' }]
          };
        }
        return { entities: args.query === '小' ? [nodes[0]] : [] };
      }
      return {
        entity: args.entity,
        edges: edges.filter((e) => e.source === args.entity || e.target === args.entity),
        truncated: false
      };
    },
    false,
    true,
    async ({ graph }) => {
      if (graph) published.push(graph);
    }
  );
  expect(published).toHaveLength(2);
  expect(published[0]).toMatchObject({ truncated: true, edges: edges.slice(0, 1) });
  expect(published[1]).toMatchObject({ truncated: false, edges });
  expect(published[1]?.nodes.filter((node) => node.type === '')).toHaveLength(8);
  expect(result.graph?.nodes).toEqual(nodes);
  expect(labelReads).toBe(6);
});
