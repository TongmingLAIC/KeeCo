import { expect, it, vi } from 'vitest';
import { readLibraryNeighbors } from '../apps/api/src/memory-library-graph.js';

it('counts parallel self-loops once per occurrence and keeps incoming and outgoing peers', async () => {
  const loop = { source: 'hub', target: 'hub', relation: '反身', weight: 0 };
  const incoming = { source: 'dock', target: 'hub', relation: '连接' };
  const outgoing = { source: 'hub', target: 'dock', relation: '连接' };
  const unrelated = { source: 'dock', target: 'ship', relation: '连接' };
  const call = vi.fn(async (_name: string, args: Record<string, unknown>) => ({
    entity: 'hub',
    truncated: args.direction === 'both',
    edges:
      args.direction === 'both'
        ? [loop, loop, incoming, outgoing, outgoing, loop, unrelated]
        : [loop, loop, outgoing, outgoing]
  }));
  expect(await readLibraryNeighbors(call, 'hub')).toEqual({
    view: 'neighbors',
    entity: 'hub',
    truncated: true,
    edges: [incoming, outgoing, outgoing, loop, loop]
  });
  expect(call.mock.calls).toEqual([
    ['graph_neighbors', { entity: 'hub', direction: 'both', limit: 30 }],
    ['graph_neighbors', { entity: 'hub', direction: 'out', limit: 30 }]
  ]);
  const mismatched = vi.fn(async () => ({ entity: 'other', truncated: false, edges: [incoming] }));
  await expect(readLibraryNeighbors(mismatched, 'hub')).rejects.toThrow();
  const simple = vi.fn(async () => ({ entity: 'hub', truncated: false, edges: [incoming] }));
  expect((await readLibraryNeighbors(simple, 'hub')).edges).toEqual([incoming]);
  expect(simple).toHaveBeenCalledTimes(1);
});
