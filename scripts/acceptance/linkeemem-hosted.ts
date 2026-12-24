/** Exercise the actual packaged LinkeeMem, its MCP approval and the workspace API on disposable storage. */
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { configSchema } from '@keeco/config';
import { pluginTool } from '../lib/plugin-tools.mjs';
import { createMcpHttpClient } from '@keeco/protocol-mcp/sdk';
import { startPersonalLocal } from '../../apps/api/src/local-entry.js';
import { readLibraryGraph } from '../../apps/api/src/memory-library-graph.js';
import { withLibraryOperation } from '../../apps/api/src/memory-library-tools.js';

const { createManagedMemoryEngine } = await pluginTool<{
  createManagedMemoryEngine(
    directory: string,
    root: string
  ): {
    start(ownerId: string): Promise<{ url: string; token: string }>;
    close(): Promise<void>;
  };
}>('memory.hosted');

const root = await mkdtemp(join(tmpdir(), 'keeco-hosted-memory-'));
const key = randomBytes(32);
const config = configSchema.parse({
  personal: { dataRoot: join(root, 'profile') },
  artifacts: { directory: join(root, 'objects') },
  identity: {
    mode: 'local-default',
    localOrigin: 'http://127.0.0.1',
    cookieName: 'isolated_hosted_memory'
  },
  logging: { level: 'silent' }
});
const start = () =>
  startPersonalLocal(config, {
    admissionRuns: true,
    userTerminalHome: root,
    localMcpListeners: async () => [],
    hostKey: {
      id: 'fixture',
      state: async () => 'available',
      current: async () => ({ keyId: 'fixture', key }),
      historical: async () => null,
      close: async () => {}
    }
  });
let host = await start();
try {
  async function connect() {
    const user = await host.owners.bootstrap({
      ip: '127.0.0.1',
      userAgent: 'isolated-hosted-memory'
    });
    const headers = {
      host: '127.0.0.1',
      origin: 'http://127.0.0.1',
      cookie: 'isolated_hosted_memory=' + user.token
    };
    return async (url: string, payload?: object) => {
      const response = await host.app.inject(
        payload ? { url, method: 'POST', headers, payload } : { url, headers }
      );
      assert(
        response.statusCode >= 200 && response.statusCode < 300,
        url + ' ' + response.statusCode + ' ' + response.body
      );
      return response.json();
    };
  }
  let call = await connect();
  const api = '/api/v1/standard-plugins';
  const install = () => call(api + '/builtins/memory/install', { mode: 'server' });
  const registrations = () => call(api + '/mcp-registrations?integration=linkeemem');
  const { server } = await install();
  assert.equal(server.state, 'running');
  const [{ installationId: id, access, hostedMemory, availableToolCount }] = (await registrations())
    .connections;
  assert.equal(hostedMemory, true);
  assert.equal(id, server.libraryId);
  assert.deepEqual([...access.sections].sort(), [
    'experiences',
    'graph',
    'memories',
    'passages',
    'skills'
  ]);
  const content = api + '/mcp-registrations/' + id + '/library-content';
  const experience = api + '/mcp-registrations/' + id + '/experience';
  assert.equal(access.listMemories, true);
  assert.equal(access.documentIndex, true);
  assert.equal(access.evolutionStatus, true);
  const emptyGraph = { nodes: [], edges: [], truncated: false };
  assert.deepEqual((await call(content, { view: 'graph' })).graph, emptyGraph);
  assert.deepEqual(await call(content, { view: 'memories' }), {
    view: 'memories',
    total: 0,
    results: []
  });
  assert.equal((await call(content, { view: 'documents' })).items.length, 0);
  assert.equal((await call(content, { view: 'documentIndex' })).chunks, 0);
  const evolution = await call(content, { view: 'evolutionStatus' });
  assert.equal(evolution.pendingSessions, 0);
  assert.equal(evolution.pendingMaterials, 0);
  assert.equal((await call(experience, { action: 'list' })).items.length, 0);
  assert((await call(experience, { action: 'skills' })).items.length > 0);
  const { id: experienceId } = await call(experience, {
    action: 'create',
    idempotencyKey: 'isolated-workflow',
    experience: {
      title: 'Fixture',
      context: 'Isolated data',
      procedure: 'First inspect the service, then review its catalog.'
    }
  });
  assert.deepEqual((await call(experience, { action: 'list', origin: 'manual' })).items, [
    { id: experienceId, title: 'Fixture', excerpt: 'Isolated data', origin: 'manual' }
  ]);
  await call(experience, { action: 'saveSkill', id: experienceId, name: 'fixture-workflow' });
  await call(api + '/builtins/memory/server/stop', {});
  assert.equal((await registrations()).connections.length, 0);
  const writer = createManagedMemoryEngine(join(host.layout.pluginsDir, 'linkeemem'), root);
  try {
    const peer = await writer.start((await host.owners.ensure()).ownerId);
    const client = createMcpHttpClient({
      endpoint: new URL(peer.url),
      identity: { name: 'isolated-library-writer', version: '1' },
      negotiateVersion: true,
      requestInit: { headers: { Authorization: 'Bearer ' + peer.token } }
    });
    try {
      await client.connect();
      const tools = (await client.listTools()).tools.map((tool) => tool.name);
      assert(tools.includes('graph_overview') && tools.includes('memory_list'));
      const invoke = async (name: string, args: Record<string, unknown>) => {
        const response = await client.callTool({ name, arguments: args });
        assert(!response.isError && response.structuredContent, JSON.stringify(response.content));
        return response.structuredContent;
      };
      const triples = Array.from({ length: 73 }, (_, i) => ({
        subject: '团队' + ((i < 48 ? i : i + 1) % 4),
        subject_type: '团队',
        relation: i < 48 ? '负责' : '协作',
        object: '事项' + (i % 48),
        object_type: '事项'
      }));
      await withLibraryOperation(invoke, 'write', (write) =>
        write('graph_upsert_triples', { triples })
      );
      await invoke('memory_save', {
        content: '已确认隔离验收的交接流程。',
        kind: 'decision',
        person: '验收成员'
      });
      const started = performance.now();
      let calls = 0;
      const legacy = await withLibraryOperation(invoke, 'read', (read) =>
        readLibraryGraph(async (name, args) => {
          calls++;
          return read(name, args);
        }, false)
      );
      assert.equal(legacy.nodes, 52);
      assert.equal(legacy.edges, 73);
      assert(legacy.graph?.nodes.length && legacy.graph.edges.length);
      console.log(
        'Legacy graph: %d/%d nodes, %d/%d edges, %d reads, %d ms',
        legacy.graph.nodes.length,
        legacy.nodes,
        legacy.graph.edges.length,
        legacy.edges,
        calls,
        Math.round(performance.now() - started)
      );
    } finally {
      await client.close();
    }
  } finally {
    await writer.close();
  }
  assert.equal((await install()).server.libraryId, id);
  assert.equal((await call(experience, { action: 'detail', id: experienceId })).title, 'Fixture');
  await host.close();
  host = await start();
  call = await connect();
  const deadline = Date.now() + 60000;
  let restored = await call(api + '/builtins/memory/server');
  while (restored.state === 'starting' && Date.now() < deadline) {
    await delay(250);
    restored = await call(api + '/builtins/memory/server');
  }
  assert.equal(restored.libraryId, id, JSON.stringify(restored));
  assert.equal((await registrations()).connections[0].access.listMemories, true);
  const restoredGraph = await call(content, { view: 'graph' });
  assert.equal(restoredGraph.graph.nodes.length, 52);
  assert.equal(restoredGraph.graph.edges.length, 73);
  assert.equal(restoredGraph.graph.truncated, false);
  assert(
    restoredGraph.graph.edges.some(
      (edge: { source: string; target: string; relation: string }) =>
        edge.source === '团队0' && edge.target === '事项0' && edge.relation === '负责'
    )
  );
  const page = await call(content, { view: 'memories' });
  assert.equal(page.total, 1);
  assert.equal(page.results[0].content, '已确认隔离验收的交接流程。');
  assert.equal(page.results[0].person, '验收成员');
  assert.deepEqual((await call(content, { view: 'memories', offset: 1 })).results, []);
  assert.equal(
    (await call(experience, { action: 'skill', name: 'fixture-workflow' })).name,
    'fixture-workflow'
  );
  console.log(
    'Hosted LinkeeMem verified across start, stop and host restart (' +
      availableToolCount +
      ' tools)'
  );
} finally {
  await host.close();
  await rm(root, { recursive: true, force: true });
}
