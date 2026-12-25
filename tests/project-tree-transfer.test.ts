import { expect, it } from 'vitest';
import {
  planProjectTreeImport,
  validateProjectTreeTransfer,
  validateProjectRootTransfer,
  type ProjectTreeTransfer
} from '../packages/session/src/project-tree-transfer.js';
const snapshot: ProjectTreeTransfer = {
  source: 'src',
  nodes: [
    { path: 'src', kind: 'directory', mode: 0o755 },
    { path: 'src/a.bin', kind: 'file', mode: 0o644, content: Buffer.from([0, 255]) }
  ]
};
it('validates the entire incoming tree before publication and rejects invalid hierarchy and destination depth', () => {
  expect(
    validateProjectTreeTransfer(snapshot, 'target/copied').nodes.map((node) => node.path)
  ).toEqual(['target/copied', 'target/copied/a.bin']);
  expect(() =>
    validateProjectTreeTransfer(
      { ...snapshot, nodes: [...snapshot.nodes, snapshot.nodes[1]!] },
      'target'
    )
  ).toThrow('结构无效');
  expect(() =>
    validateProjectTreeTransfer(
      {
        ...snapshot,
        nodes: [snapshot.nodes[0]!, { ...snapshot.nodes[1]!, path: 'outside/a.bin' }]
      },
      'target'
    )
  ).toThrow('结构无效');
  expect(() => validateProjectTreeTransfer(snapshot, Array(16).fill('deep').join('/'))).toThrow(
    '无效'
  );
});
it('checks destination collisions, absent parents and aggregate quota before writes', () => {
  const state = { files: [], directories: [{ id: 'existing', path: 'occupied', revision: 1 }] };
  expect(() => planProjectTreeImport(state, snapshot, 'occupied')).toThrow('已存在');
  expect(() => planProjectTreeImport(state, snapshot, 'missing/copied')).toThrow('不存在');
  const full = {
    files: Array.from({ length: 2000 }, (_, index) => ({
      id: String(index),
      path: `file-${index}`,
      digest: '',
      version: 1,
      sizeBytes: 0
    })),
    directories: []
  };
  expect(() => planProjectTreeImport(full, snapshot, 'new')).toThrow('超过上限');
  expect(() =>
    validateProjectTreeTransfer(
      {
        source: 'large',
        nodes: [{ path: 'large', kind: 'file', mode: 0o644, content: Buffer.alloc(1048577) }]
      },
      'copied'
    )
  ).toThrow('1 MiB');
});

it('imports the project root without consuming a path segment and still refuses escaping or duplicate nodes', () => {
  const nodes: ProjectTreeTransfer['nodes'] = [
    { path: 'transport-root', kind: 'directory', mode: 0o755 }
  ];
  for (let depth = 1; depth <= 16; depth++)
    nodes.push({
      path: 'transport-root/' + Array(depth).fill('deep').join('/'),
      kind: depth === 16 ? 'file' : 'directory',
      mode: 0o755,
      ...(depth === 16 ? { content: Buffer.from('deep content') } : {})
    });
  const source = { source: 'transport-root', nodes };
  const result = validateProjectRootTransfer(source);
  expect(result.nodes).toHaveLength(16);
  expect(result.nodes.at(-1)?.path).toBe(Array(16).fill('deep').join('/'));
  expect(() =>
    validateProjectRootTransfer({ ...source, nodes: [...nodes, nodes.at(-1)!] })
  ).toThrow('结构无效');
  expect(() =>
    validateProjectRootTransfer({
      ...source,
      nodes: [
        nodes[0]!,
        {
          path: 'elsewhere/file',
          kind: 'file',
          mode: 0o644,
          content: Buffer.from('bad')
        }
      ]
    })
  ).toThrow();
  expect(() =>
    validateProjectRootTransfer({
      ...source,
      nodes: [
        nodes[0]!,
        {
          path: 'transport-root/../outside',
          kind: 'file',
          mode: 0o644,
          content: Buffer.from('bad')
        }
      ]
    })
  ).toThrow();
  expect(() =>
    validateProjectRootTransfer({
      source: 'file',
      nodes: [
        {
          path: 'file',
          kind: 'file',
          mode: 0o644,
          content: Buffer.from('bad')
        }
      ]
    })
  ).toThrow('文件夹');
});
