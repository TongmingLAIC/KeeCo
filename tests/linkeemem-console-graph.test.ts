import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import {
  fetchConsoleGraph,
  memoryConsoleGraphEndpoint
} from '../apps/api/src/memory-library-console-graph.js';

const ws = 'sales-east';
const graph = {
  workspace: ws,
  nodes: 3,
  edges: 1,
  nodeTypes: { person: 3 },
  relations: { works_with: 1 },
  graph: {
    nodes: ['a', 'b', 'isolated'].map((id) => ({
      id,
      label: id,
      type: 'person',
      private: 'upstream-only'
    })),
    edges: [
      {
        source: 'a',
        target: 'b',
        relation: 'works_with',
        weight: 0.8,
        properties: { source: '/private/file' }
      }
    ],
    truncated: false
  }
};
let endpoint: string;
let reply = () => ({ status: 200, body: graph, location: '' });
const requests: {
  method: string | undefined;
  url: string | undefined;
  token: string | undefined;
}[] = [];
const server = createServer((req, res) => {
  requests.push({ method: req.method, url: req.url, token: req.headers.authorization });
  const { status, body, location } = reply();
  if (location) res.setHeader('Location', location);
  res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(body));
});
beforeAll(async () => {
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  endpoint = memoryConsoleGraphEndpoint(
    'http://127.0.0.1:' + (server.address() as AddressInfo).port + '/proxy/mcp/?old=query',
    ws
  );
});
afterAll(() => new Promise<void>((done) => server.close(() => done())));

const target = () => ({
  endpoint,
  profile: ws,
  addresses: ['127.0.0.1'],
  allowPrivateNetwork: true
});
const read = () => fetchConsoleGraph(target(), async () => 'fixture-read-token');

it('issues the authorized GET for this workspace and preserves isolated nodes and directed edges', async () => {
  const result = await read();
  expect(requests.at(-1)).toEqual({
    method: 'GET',
    url: '/proxy/admin/graph?full=1&workspace=sales-east',
    token: 'Bearer fixture-read-token'
  });
  expect(result.node_types).toEqual({ person: 3 });
  expect(result.graph?.truncated).toBe(false);
  expect(result.graph?.nodes[2]).toEqual({ id: 'isolated', label: 'isolated', type: 'person' });
  expect(result.graph?.edges[0]).toEqual({
    source: 'a',
    target: 'b',
    relation: 'works_with',
    weight: 0.8
  });
});

it('requires matching workspace and never follows redirects, even to the same host', async () => {
  const orig = reply;
  try {
    reply = () => ({ status: 200, body: { ...graph, workspace: 'other' }, location: '' });
    await expect(read()).rejects.toMatchObject({ code: 'console_graph_unavailable' });
    reply = () => ({ status: 302, body: graph, location: '/admin/other' });
    await expect(read()).rejects.toMatchObject({ code: 'console_graph_unavailable' });
    expect(requests.every((r) => r.url === '/proxy/admin/graph?full=1&workspace=sales-east')).toBe(
      true
    );
    reply = () => ({ status: 200, body: { ...graph, nodes: 4 }, location: '' });
    expect((await read()).graph?.truncated).toBe(true);
  } finally {
    reply = orig;
  }
});

it('refuses changed destinations, scope and revoked credentials', async () => {
  const count = requests.length;
  const bearer = vi.fn(async () => 'fixture-read-token');
  await expect(fetchConsoleGraph({ ...target(), profile: 'other' }, bearer)).rejects.toThrow();
  expect(bearer).not.toHaveBeenCalled();
  await expect(
    fetchConsoleGraph({ ...target(), addresses: ['127.0.0.2'] }, bearer)
  ).rejects.toThrow();
  await expect(
    fetchConsoleGraph(target(), async () => {
      throw new Error('revoked');
    })
  ).rejects.toThrow();
  expect(requests.length).toBe(count);
  expect(() => memoryConsoleGraphEndpoint('https://example.test/admin', ws)).toThrow();
  expect(() => memoryConsoleGraphEndpoint('https://example.test/mcp', '../other')).toThrow();
});

it('seals the distinct public console routes for the two platform MCP registrations', async () => {
  const platform = 'https://keeco.tlaic.ac.cn';
  const personal = platform + '/linkeemem/admin/graph?full=1&workspace=sales-east';
  const enterprise = platform + '/linkeemem-admin/api/workspaces/sales-east/view/graph?full=1';
  expect(memoryConsoleGraphEndpoint(platform + '/mcp/linkeemem', ws)).toBe(personal);
  expect(memoryConsoleGraphEndpoint(platform + '/mcp/linkeemem-enterprise', ws)).toBe(enterprise);

  // Fail before DNS or network I/O. These production hostnames only exercise authorization routing.
  const revoked = vi.fn(async (): Promise<string> => {
    throw new Error('revoked');
  });
  for (const url of [personal, enterprise])
    await expect(fetchConsoleGraph({ ...target(), endpoint: url }, revoked)).rejects.toMatchObject({
      code: 'console_graph_unavailable'
    });
  expect(revoked).toHaveBeenCalledTimes(2);
  revoked.mockClear();
  for (const url of [
    enterprise.replace('sales-east', 'other'),
    enterprise.replace(platform, 'https://example.test'),
    enterprise.replace('/view/graph', '/tokens'),
    enterprise + '&workspace=other',
    enterprise + '#fragment'
  ])
    await expect(fetchConsoleGraph({ ...target(), endpoint: url }, revoked)).rejects.toMatchObject({
      code: 'console_graph_unavailable'
    });
  expect(revoked).not.toHaveBeenCalled();
  for (const source of [
    'https://example.test/mcp/linkeemem',
    'https://example.test/mcp/linkeemem-enterprise',
    platform + '/mcp/linkeemem?upstream=other',
    platform + '/mcp/unknown'
  ])
    expect(() => memoryConsoleGraphEndpoint(source, ws)).toThrow();
  expect(() =>
    memoryConsoleGraphEndpoint(platform + '/mcp/linkeemem-enterprise', '../other')
  ).toThrow();
});
