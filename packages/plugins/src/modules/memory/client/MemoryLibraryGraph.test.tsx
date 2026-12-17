import { useState } from 'react';
import { fireEvent, render, screen, within } from '@testing-library/react';
import { expect, it } from 'vitest';
import { LibraryGraphOverview } from './MemoryLibraryGraph';
import type { LibraryContent } from '../library-content';

it('opens the full graph and keeps direction, parallel relations and self-loops when selecting an entity', async () => {
  const nodes = ['负责人', '搜索组', '值班表'].map((label, i) => ({
    id: String(i),
    label,
    type: 'entity'
  }));
  const edges = [
    { source: '0', target: '1', relation: '负责', weight: 0 },
    { source: '0', target: '1', relation: '加入', weight: 2 },
    { source: '1', target: '1', relation: '审核' },
    { source: '1', target: '0', relation: '包含' },
    { source: '2', target: '0', relation: '记录' }
  ];
  const data: Extract<LibraryContent, { view: 'graph' }> = {
    view: 'graph',
    nodes: nodes.length,
    edges: edges.length,
    node_types: { entity: 3 },
    relations: {},
    graph: { nodes, edges, truncated: false }
  };
  function Browser() {
    const [selected, onSelect] = useState<string>();
    return <LibraryGraphOverview data={data} selected={selected} onSelect={onSelect} />;
  }
  render(<Browser />);
  const canvas = within(screen.getByRole('group', { name: '关系全图' }));
  const group = await canvas.findByRole('button', { name: '搜索组' });
  fireEvent.keyDown(group, { key: 'Enter' });
  const table = within(screen.getByRole('table', { name: '关系详情' }));
  expect(table.getAllByRole('row')).toHaveLength(5);
  expect(table.getByRole('row', { name: '入向 负责 负责人 0' })).toBeTruthy();
  expect(table.getByRole('row', { name: '自身关系 审核 搜索组 —' })).toBeTruthy();
  expect(table.getByRole('row', { name: '出向 包含 负责人 —' })).toBeTruthy();
  expect(canvas.getByRole('button', { name: '值班表' }).getAttribute('data-muted')).toBe('true');
  expect(group.getAttribute('aria-pressed')).toBe('true');
  fireEvent.click(table.getAllByRole('button', { name: '负责人' })[0]);
  expect(screen.getByRole('heading', { name: '负责人' })).toBeTruthy();
  fireEvent.keyDown(group, { key: 'Escape' });
  expect(screen.queryByRole('table', { name: '关系详情' })).toBeNull();
});

it('draws every detail row of a partial neighborhood and retains parallel edges and self-loops', () => {
  const known = { source: 'hub', target: 'a', relation: '包含' };
  const remote = { source: 'b', target: 'hub', relation: '关联', weight: 0 };
  const loop = { source: 'hub', target: 'hub', relation: '反身' };
  const unrelated = { source: 'a', target: 'c', relation: '配送' };
  const { container, rerender } = render(
    <LibraryGraphOverview
      data={{
        view: 'graph',
        nodes: 5,
        edges: 10,
        node_types: {},
        relations: {},
        graph: {
          nodes: ['hub', 'a', 'c'].map((id) => ({ id, label: id, type: 'entity' })),
          edges: [
            { ...known, weight: 3 },
            { ...known, weight: 5 },
            { ...known, weight: 5 },
            loop,
            unrelated
          ],
          truncated: true
        }
      }}
      selected="hub"
      searchNodes={[{ id: 'b', label: '新实体', type: '配送员' }]}
      neighborhood={{
        view: 'neighbors',
        entity: 'hub',
        edges: [known, { ...known, weight: 3 }, remote, loop, loop],
        truncated: true
      }}
      onSelect={() => {}}
    />
  );
  const table = within(screen.getByRole('table', { name: '关系详情' }));
  expect(table.getAllByRole('row', { name: '出向 包含 a 5' })).toHaveLength(2);
  expect(table.getByRole('row', { name: '出向 包含 a 3' })).toBeTruthy();
  expect(table.getByRole('row', { name: '入向 关联 新实体 0' })).toBeTruthy();
  expect(table.getAllByRole('row', { name: '自身关系 反身 hub —' })).toHaveLength(2);
  expect(
    within(screen.getByRole('group', { name: '关系全图' }))
      .getByRole('button', { name: '新实体' })
      .querySelector('title')?.textContent
  ).toBe('新实体 · 配送员');
  const labels = () =>
    Array.from(
      container.querySelectorAll('.memory-graph-edge[data-active=true] text'),
      (el) => el.textContent
    );
  expect(labels()).toEqual(
    table
      .getAllByRole('row')
      .slice(1)
      .map((row) => row.querySelectorAll('td')[1]?.textContent)
  );
  expect(container.querySelectorAll('.memory-graph-edge[data-muted=true]')).toHaveLength(1);

  rerender(
    <LibraryGraphOverview
      data={{
        view: 'graph',
        nodes: 3,
        edges: 4,
        node_types: {},
        relations: {},
        graph: {
          nodes: ['hub', 'a', 'c'].map((id) => ({ id, label: id, type: '' })),
          edges: [known, known, loop, unrelated],
          truncated: true
        }
      }}
      selected="hub"
      neighborhood={{ view: 'neighbors', entity: 'hub', edges: [remote], truncated: false }}
    />
  );
  expect(labels()).toEqual(['关联']);
  expect(screen.getByRole('table').querySelectorAll('tbody tr')).toHaveLength(1);
  expect(container.querySelectorAll('.memory-graph-edge[data-muted=true]')).toHaveLength(1);
});
