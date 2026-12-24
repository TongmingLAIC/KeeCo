/** Run with a Python venv containing the pinned upstream checkout's dependencies.
 * Starts a real master HTTP server on loopback with fresh data, no model keys. */
import { createPluginTarget, SqliteRunStore } from '@keeco/agent-runtime';
import { ArtifactService, InMemoryArtifactMetaStore, InMemoryBlobStore } from '@keeco/artifacts';
import { configSchema } from '@keeco/config';
import { defaultMcpProfile } from '@keeco/contracts';
import { startMcpDshToolSync } from '@keeco/execution-plane';
import type { ToolDefinition } from '@keeco/harness/runtime/tools';
import { isEntityId, newEntityId } from '@keeco/ids';
import { openSqliteStandardPluginStore } from '@keeco/plugin-platform';
import {
  mcpToolPrefixes,
  type McpRegistryContribution
} from '@keeco/plugins/composition/mcp-registry';
import { pluginTool } from '../lib/plugin-tools.mjs';
import { createMcpPluginExecutorResolver } from '@keeco/protocol-mcp';
import { SqliteDatabase } from '@keeco/storage/local';
import Fastify from 'fastify';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve, sep } from 'node:path';
import { createInterface } from 'node:readline';
import { customMcpSupply } from '../../apps/api/src/custom-mcp-connector.js';
import { startPersonalLocal } from '../../apps/api/src/local-entry.js';
import { localMcpListenerScan } from '../../apps/api/src/local-mcp-discovery.js';
import { createLocalSkillServices } from '../../apps/api/src/local-skills.js';
import {
  browsableMemoryLibraries,
  readMemoryLibrary,
  registerMemoryLibraryContent
} from '../../apps/api/src/memory-library-content.js';
import { openExperienceIds } from '../../apps/api/src/memory-library-experience-ids.js';
import { StandardMcpSession } from '../../apps/api/src/standard-mcp-session.js';
import { registerStandardPluginRoutes } from '../../apps/api/src/standard-plugin-import.js';
import {
  actor,
  harness,
  installPackage,
  invocationFor,
  principal
} from '../../tests/fixtures/mcp-installed/helpers.js';

interface MemoryLibraryRegistration {
  installationId: string;
  status: string;
  access: { sections: string[] };
  canBrowse: boolean;
}

const {
  detectLocalLinkeeMem,
  configureLinkeeMemPlugin,
  memoryRegistryContribution,
  linkeeMemConnection
} = await pluginTool<{
  detectLocalLinkeeMem(
    scan: ReturnType<typeof localMcpListenerScan>
  ): Promise<{ url: string; requiresAuthorization: boolean } | null>;
  configureLinkeeMemPlugin(
    key: string,
    name: string,
    url: string
  ): Parameters<typeof installPackage>[1];
  memoryRegistryContribution(
    server: undefined,
    browsable: (
      owner: Parameters<typeof browsableMemoryLibraries>[1]
    ) => ReturnType<typeof browsableMemoryLibraries>
  ): McpRegistryContribution;
  linkeeMemConnection: { serverName: string; profile: typeof defaultMcpProfile };
}>('memory.discovery');

async function verifyDesktopClient(root: string, url: string, token: string) {
  const key = randomBytes(32);
  const backend = await startPersonalLocal(
    configSchema.parse({
      identity: {
        mode: 'local-default',
        localOrigin: 'http://127.0.0.1',
        cookieName: 'isolated_memory'
      },
      personal: { dataRoot: join(root, 'desktop') },
      artifacts: { directory: join(root, 'desktop-attachments') },
      logging: { level: 'silent' }
    }),
    {
      admissionRuns: true,
      userTerminalHome: root,
      localMcpListeners: async () => [url],
      hostKey: {
        id: 'acceptance',
        state: async () => 'available',
        current: async () => ({ keyId: 'acceptance', key }),
        historical: async () => null,
        close: async () => {}
      }
    }
  );
  try {
    const boot = await backend.owners.bootstrap({ ip: '127.0.0.1', userAgent: 'isolated-memory' });
    const headers = {
      host: '127.0.0.1',
      origin: 'http://127.0.0.1',
      cookie: 'isolated_memory=' + boot.token
    };
    const api = '/api/v1/standard-plugins';
    const post = (url: string, payload: object) =>
      backend.app.inject({ method: 'POST', url, headers, payload });
    const install = await post(api + '/builtins/memory/install', {
      mcpServers: { linkeemem: { url } }
    });
    assert.equal(install.statusCode, 200, install.body);
    const { id, controlVersion, server } = install.json();
    assert.deepEqual(server, {
      state: 'client',
      endpoint: url,
      installationId: id,
      requiresAuthorization: true
    });
    const status = await backend.app.inject({ url: api + '/installations/' + id, headers });
    const revision = status.json().revision;
    const approved = await post('/api/v1/mcp/approvals', {
      installationId: id,
      componentId: 'mcp:linkeemem',
      packageDigest: revision.digest,
      expectedRevision: null,
      url,
      addresses: ['127.0.0.1'],
      allowPrivateNetwork: true,
      profile: defaultMcpProfile,
      headers: { Authorization: 'Bearer ' + token }
    });
    assert.equal(approved.statusCode, 201);
    const enabled = await post(api + '/installations/' + id + '/enable', {
      expectedControlVersion: controlVersion
    });
    assert.equal(enabled.statusCode, 200, enabled.body);
    const registered = await backend.app.inject({ url: api + '/mcp-registry', headers });
    const services = registered
      .json()
      .entries.filter((entry: { name: string }) => entry.name === 'LinkeeMem');
    assert.equal(services.length, 1);
    assert.equal(services[0].installationId, id);
    assert.equal(services[0].role, 'client');
    assert.equal(services[0].connected, true);
    const listeners = await backend.runtime.context.sqliteDatabase.query(
      'SELECT port FROM plugin_mcp_listener'
    );
    assert.equal(listeners.rows.length, 0);
  } finally {
    await backend.close();
  }
}

const [repository, python] = process.argv.slice(2);
assert(
  repository && python,
  'Usage: tsx scripts/acceptance/linkeemem-master.ts <upstream checkout> <venv python>'
);
const commit = '5fe9cd1b8f2edd722513d08365fa6a156e4630b3';
assert.equal(
  execFileSync('git', ['-C', repository, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(),
  commit
);
assert.equal(
  execFileSync('git', ['-C', repository, 'status', '--porcelain', '--', 'src/linkeemem'], {
    encoding: 'utf8'
  }).trim(),
  ''
);
const root = await mkdtemp(join(tmpdir(), 'keeco-linkeemem-acceptance-'));
// LinkeeMem can put SQL storage under a different tree with the same profile layout.
const sqlDir = join(root, 'elsewhere', 'storage', 'shared');
await mkdir(sqlDir, { recursive: true });
const token = randomBytes(32).toString('hex');
const host = await SqliteDatabase.open(join(root, 'host.sqlite'));
const artifacts = new ArtifactService(new InMemoryArtifactMetaStore(), new InMemoryBlobStore());
const h = harness({
  artifacts,
  platformStore: await openSqliteStandardPluginStore(host, async (tenantId) => ({
    kind: 'enterprise',
    id: tenantId
  }))
});
await SqliteRunStore.open(host);
h.owners['agent-skill'] = (await createLocalSkillServices(host, artifacts)).owner;
const embeddings = Fastify();
// Equal vectors make the source filter, not ranking quality, determine which document matches.
embeddings.post<{ Body: { input: string[] } }>('/v1/embeddings', (request) => ({
  data: request.body.input.map((_, index) => ({ index, embedding: [1, 0, 0, 0] }))
}));
const embeddingEndpoint = await embeddings.listen({ host: '127.0.0.1', port: 0 });
const server = spawn(
  resolve(python),
  [
    '-u',
    '-c',
    `
import json, os, socket, uvicorn
from pathlib import Path
from linkeemem.http_server import create_http_app
from linkeemem.server import build_app
app = build_app()
catalog = app.tool_definitions()
def catalog_view():
    subset = Path('test-catalog.json')
    if subset.is_file():
        granted = json.loads(subset.read_text())
        return [tool for tool in catalog if tool['name'] in granted]
    return catalog
app.tool_definitions = catalog_view
sock = socket.socket()
sock.bind(('127.0.0.1', 0))
class AcceptanceServer(uvicorn.Server):
    async def startup(self, sockets=None):
        await super().startup(sockets=sockets)
        print(json.dumps({'port': sock.getsockname()[1], 'names': [t['name'] for t in catalog]}), flush=True)
http = create_http_app(app, os.environ['LINKEE_MCP_TOKEN'], set())
AcceptanceServer(uvicorn.Config(http, log_level='error')).run(sockets=[sock])
`
  ],
  {
    cwd: root,
    env: {
      PATH: process.env.PATH,
      HOME: root,
      PYTHONPATH: join(resolve(repository), 'src'),
      PYTHONNOUSERSITE: '1',
      PYTHONDONTWRITEBYTECODE: '1',
      LINKEE_DATA_ROOT: join(root, 'memory'),
      LINKEE__DB__DSN: 'sqlite:///' + join(sqlDir, 'demo.db'),
      SKILL_EVOLUTION_DATA_DIR: join(root, 'evolution'),
      LINKEE_MCP_TOKEN: token,
      LINKEE__EMBEDDING__API_BASE: embeddingEndpoint + '/v1',
      LINKEE__EMBEDDING__DIMENSION: '4',
      LINKEE__EMBEDDING__API_KEY: 'isolated-test',
      ANONYMIZED_TELEMETRY: 'False'
    },
    stdio: ['ignore', 'pipe', 'inherit']
  }
);
const exited = once(server, 'close');
const lines = createInterface({ input: server.stdout });
const api = Fastify();
try {
  const ready = await Promise.race([
    once(lines, 'line', { signal: AbortSignal.timeout(30000) }).then(
      ([line]) => JSON.parse(line) as { port: number; names: string[] }
    ),
    exited.then(() => {
      throw new Error('LinkeeMem exited before serving its catalog');
    })
  ]);
  const url = 'http://127.0.0.1:' + ready.port + '/mcp';
  const detected = await detectLocalLinkeeMem(localMcpListenerScan(async () => [url]));
  assert(
    detected?.url === url && detected.requiresAuthorization,
    'Detect the upstream Bearer-protected MCP before offering to host memory'
  );
  await verifyDesktopClient(root, url, token);
  const supply = configureLinkeeMemPlugin(linkeeMemConnection.serverName, 'LinkeeMem', url);
  const { revision, row } = await installPackage(h, supply, {
    scopeKind: 'user',
    scopeId: actor.subjectId
  });
  const componentId = revision.components.find((c) => c.kind === 'mcp-server')!.id;
  assert(revision.components.some((c) => c.kind === 'agent-skill' && c.id === 'skill:linkeemem'));
  const session = new StandardMcpSession(
    h.service,
    h.owner,
    h.installedStore,
    createPluginTarget([], undefined, [createMcpPluginExecutorResolver(h.owner)]),
    principal.workspaceId
  );
  registerMemoryLibraryContent(
    api,
    session,
    () => actor,
    'http-session',
    await openExperienceIds(host)
  );
  registerStandardPluginRoutes(api, {
    service: h.service,
    mcpRegistry: {
      contributions: [
        memoryRegistryContribution(undefined, (owner) =>
          browsableMemoryLibraries(session, owner, 'http-session')
        )
      ]
    },
    resolveActor: () => actor,
    connectedMcp: () => h.owner.availableComponents(principal)
  });
  const experience = (payload: Record<string, unknown>) =>
    api.inject({
      method: 'POST',
      url: '/api/v1/standard-plugins/mcp-registrations/' + row.id + '/experience',
      payload
    });
  assert.equal((await experience({ action: 'list' })).statusCode, 403);
  const catalog = () => session.catalog({ tenantId: actor.tenantId, userId: actor.subjectId });
  assert.equal((await catalog())[0]?.sessionExecution, undefined);
  const approval = await h.owner.approve({
    principal,
    installationId: row.id,
    componentId,
    packageDigest: revision.digest,
    expectedRevision: null,
    url,
    addresses: ['127.0.0.1'],
    allowPrivateNetwork: true,
    profile: defaultMcpProfile,
    headers: { Authorization: 'Bearer ' + token }
  });
  const enabled = await h.service.enable(actor, row.id, row.controlVersion);
  assert.equal(enabled.observedState, 'active');
  const registry = await api.inject('/api/v1/standard-plugins/mcp-registry');
  assert.equal(registry.statusCode, 200);
  assert(
    registry
      .json()
      .entries.some(
        (entry: {
          installationId: string;
          componentId: string;
          management?: { serviceKey: string };
          connected?: boolean;
        }) =>
          entry.installationId === row.id &&
          entry.componentId === componentId &&
          entry.management?.serviceKey === 'keeco.memory' &&
          entry.connected
      )
  );
  const selection = (await catalog())[0]?.sessionExecution?.selection;
  assert(selection && 'installationId' in selection);
  const user = {
    tenantId: actor.tenantId,
    workspaceId: principal.workspaceId,
    subject: { kind: 'user' as const, id: actor.subjectId },
    source: 'http-session' as const,
    delegatedBy: null
  };
  const [tool] = await session.compose(user, selection);
  assert(tool);
  assert.deepEqual([...tool.operations].sort(), [...ready.names].sort());
  const registered: ToolDefinition[] = [];
  const sync = startMcpDshToolSync({
    toolPrefixes: mcpToolPrefixes,
    owner: h.owner,
    pollMs: 0,
    register: (definitions) => {
      registered.push(...definitions);
      return () => {};
    }
  });
  try {
    assert.deepEqual(
      registered.map((definition) => definition.executionPin?.operation).sort(),
      [...ready.names].sort()
    );
    assert.equal(new Set(registered.map((definition) => definition.name)).size, ready.names.length);
    assert(registered.every((definition) => /^[a-zA-Z0-9_-]{1,64}$/.test(definition.name)));
  } finally {
    sync.stop();
  }
  let serial = 0;
  const invoke = (name: string, args: Record<string, unknown>) =>
    h.owner.call(
      { ...invocationFor(enabled, revision, { callId: 'library-' + ++serial }), tool },
      componentId,
      name,
      args
    );
  const call = async (name: string, args: Record<string, unknown>) => {
    const { record } = await invoke(name, args);
    assert.equal(record.state, 'succeeded', JSON.stringify(record.result));
    assert(!JSON.stringify(record.result).includes(token));
    const result = record.result as { structuredContent: Record<string, unknown> };
    return result.structuredContent;
  };
  const browse = (read: Parameters<typeof readMemoryLibrary>[3]) =>
    readMemoryLibrary(session, actor, row.id, read, 'http-session');
  await assert.rejects(
    readMemoryLibrary(
      session,
      { ...actor, subjectId: 'other-owner' },
      row.id,
      { view: 'graph' },
      'http-session'
    )
  );
  const write = await call('operation_begin', { mode: 'write' });
  try {
    const graph = await call('graph_upsert_triples', {
      operation_id: write.operation_id,
      triples: [{ subject: 'Lantern', relation: 'illuminates', object: 'Harbour' }]
    });
    assert.equal((graph.results as { status: string }[])[0]?.status, 'stored');
  } finally {
    await call('operation_close', { operation_id: write.operation_id });
  }
  assert.deepEqual(await browse({ view: 'neighbors', entity: 'Lantern' }), {
    view: 'neighbors',
    entity: 'Lantern',
    truncated: false,
    edges: [{ source: 'Lantern', relation: 'illuminates', target: 'Harbour' }]
  });
  assert.deepEqual(await browse({ view: 'documents' }), { view: 'documents', items: [] });
  const profileDir = join(root, 'memory', 'data', 'profiles', 'shared');
  const indexFile = async (file: string, text: string) => {
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, text);
    const op = await call('operation_begin', { mode: 'write' });
    try {
      const receipt = await call('kb_add_file', {
        operation_id: op.operation_id,
        path: file,
        copy_to_profile: false
      });
      assert.equal((receipt.results as { status: string }[])[0]?.status, 'stored');
    } finally {
      await call('operation_close', { operation_id: op.operation_id });
    }
  };
  const assertScoped = async (source: string, text: string) => {
    const documents = await browse({ view: 'documents' });
    assert(documents.view === 'documents');
    const document = documents.items.find((item) => item.source === source);
    assert(document, 'Missing catalog entry: ' + source);
    const hits = await browse({ view: 'passages', query: 'Lantern inspection', source });
    assert.equal(hits.view, 'passages');
    assert(hits.view === 'passages');
    assert.deepEqual(
      hits.results.map((hit) => [hit.source, hit.text]),
      [[document.path, text]]
    );
  };
  const note = join('notes', 'probe.md');
  const upload = join('uploads', 'probe.md');
  const relative = join('notes', 'relative.md');
  await indexFile(join(profileDir, note), 'Lantern inspection: library note');
  // Same name and same profile suffix in an unrelated root, indexed but not in the catalog.
  await indexFile(
    join(root, 'elsewhere', 'data', 'profiles', 'shared', note),
    'Lantern inspection: outside'
  );
  const scopedRequest = (source: string, installationId = row.id) =>
    api.inject({
      method: 'POST',
      url: '/api/v1/standard-plugins/mcp-registrations/' + installationId + '/library-content',
      payload: { view: 'passages', query: 'Lantern inspection', source }
    });
  // No upload resolves the catalog root yet. The unrelated SQL store must not locate this note.
  const unlocated = await scopedRequest(note);
  assert.equal(unlocated.statusCode, 409, unlocated.body);
  assert.equal(unlocated.json().error.code, 'document_source_unavailable');

  const writeNotes = await call('operation_begin', { mode: 'write' });
  try {
    const addText = (source: string, text: string, persist: boolean) =>
      call('kb_add_text', { operation_id: writeNotes.operation_id, source, text, persist });
    await addText('relative.md', 'Lantern inspection: relative note', true);
    if (sep === '/') {
      await addText(String.raw`field\probe.md`, 'Lantern inspection: backslash filename', true);
      await addText(String.raw`notes\probe.md`, 'Lantern inspection: literal backslash', false);
    }
  } finally {
    await call('operation_close', { operation_id: writeNotes.operation_id });
  }
  await assertScoped(relative, 'Lantern inspection: relative note');
  if (sep === '/') {
    const all = await browse({ view: 'passages', query: 'Lantern inspection' });
    assert(
      all.view === 'passages' &&
        all.results.some((hit) => hit.source === String.raw`notes\probe.md`)
    );
    await assertScoped(String.raw`notes/field\probe.md`, 'Lantern inspection: backslash filename');
    const unlisted = await scopedRequest(String.raw`notes\probe.md`);
    assert.equal(unlisted.statusCode, 409, unlisted.body);
    assert.equal(unlisted.json().error.code, 'document_source_unavailable');
  }
  const shadow = await scopedRequest(note);
  assert.equal(shadow.statusCode, 409, shadow.body);
  // HTML is the only upload. Its own raw-file receipt can locate the note.
  const manual = join('uploads', 'manual.html');
  await indexFile(join(profileDir, manual), '<p>Lantern inspection: HTML manual</p>');
  await assertScoped(manual, 'Lantern inspection: HTML manual');
  await assertScoped(note, 'Lantern inspection: library note');
  // An unreadable catalog entry sorted before the HTML must not hide it.
  await writeFile(join(profileDir, 'uploads', '00-empty.bin'), '');
  await assertScoped(note, 'Lantern inspection: library note');
  await indexFile(join(profileDir, upload), 'Lantern inspection: library upload');
  // The cwd file is also indexed; neither its path nor its contents may win.
  await indexFile(join(root, upload), 'Lantern inspection: cwd shadow');
  await assertScoped(upload, 'Lantern inspection: library upload');
  await assertScoped(note, 'Lantern inspection: library note');
  // A valid connection alone does not imply a usable plugin view.
  const limitedTools = ['operation_begin', 'operation_close', 'db_query_sql'];
  for (const [key, tools, sections] of [
    ['sql-only', limitedTools, []],
    ['search-only', ['operation_begin', 'operation_close', 'kb_search'], []],
    [
      'document-reader',
      ['operation_begin', 'operation_close', 'kb_list_documents', 'kb_search'],
      ['passages']
    ],
    ['experience-reader', [...limitedTools, 'db_list_tables'], ['experiences']]
  ] as const) {
    await writeFile(join(root, 'test-catalog.json'), JSON.stringify(tools));
    const { supply } = customMcpSupply(actor, {
      integration: linkeeMemConnection.serverName,
      mcpServers: { [key]: { type: 'streamable-http', url } },
      idempotencyKey: key
    });
    const { row, revision } = await installPackage(h, supply, {
      delivery: key,
      install: key,
      scopeKind: 'user',
      scopeId: actor.subjectId
    });
    await h.owner.approve({
      principal,
      installationId: row.id,
      componentId,
      packageDigest: revision.digest,
      expectedRevision: null,
      url,
      addresses: ['127.0.0.1'],
      allowPrivateNetwork: true,
      profile: linkeeMemConnection.profile,
      headers: { Authorization: 'Bearer ' + token }
    });
    await h.service.enable(actor, row.id, row.controlVersion);
    const result = await api.inject({
      url: '/api/v1/standard-plugins/mcp-registrations?integration=linkeemem'
    });
    assert.equal(result.statusCode, 200, result.body);
    const connection = result
      .json<{ connections: MemoryLibraryRegistration[] }>()
      .connections.find((c) => c.installationId === row.id);
    assert.equal(connection?.status, 'active');
    assert.deepEqual(connection?.access.sections, sections);
    assert.equal(connection?.canBrowse, sections.length > 0);
    if (key === 'search-only' || key === 'document-reader') {
      const result = await scopedRequest(relative, row.id);
      if (key === 'search-only') {
        assert.equal(result.statusCode, 409, result.body);
      } else {
        assert.equal(result.statusCode, 200, result.body);
        assert.deepEqual(
          result.json().results.map((hit: { text: string }) => hit.text),
          ['Lantern inspection: relative note']
        );
        const absolute = await scopedRequest(note, row.id);
        assert.equal(absolute.statusCode, 409, absolute.body);
        assert.equal(absolute.json().error.code, 'document_source_unavailable');
      }
    }
  }
  await rm(join(root, 'test-catalog.json'));
  const saved = await call('memory_save', { content: 'isolated-lantern', kind: 'decision' });
  assert.equal(saved.kind, 'decision');
  const hits = await call('memory_recall', { query: 'lantern' });
  const recalled = (hits.results as { id: string; content: string }[]).find(
    (hit) => hit.content === 'isolated-lantern'
  );
  assert(recalled?.id);
  const memory = await browse({ view: 'memories', query: 'lantern' });
  assert(memory.view === 'memories' && memory.results.some((hit) => hit.id === recalled.id));

  const rollup = await call('memory_rollup', { query: 'lantern' });
  assert.equal(rollup.needsModel, true);
  await call('memory_forget', { id: recalled.id, hard: true });
  assert.doesNotMatch(
    JSON.stringify(await call('memory_recall', { query: 'lantern' })),
    /isolated-lantern/
  );
  const shortcut = await call('shortcut_create', { description: 'isolated shortcut' });
  assert.match(JSON.stringify(await call('shortcut_list', {})), /isolated shortcut/);
  await call('shortcut_delete', { id: shortcut.id });
  await call('evolution_status', {});
  const operation = await call('operation_begin', { mode: 'read', pin_workspace: false });
  const operationArgs = { operation_id: operation.operation_id };
  try {
    for (const name of ['db_list_tables', 'graph_schema', 'kb_list_documents', 'skill_list'])
      await call(name, operationArgs);
  } finally {
    await call('operation_close', operationArgs);
  }
  const entry = {
    title: 'Check an interview quote',
    context: 'When editing a transcript.',
    procedure: 'Compare the quote with the recording.'
  };
  const key = newEntityId();
  const create = { action: 'create', idempotencyKey: key, experience: entry };
  assert.equal((await experience({ ...create, id: key })).statusCode, 400);
  assert.equal(
    (await experience({ action: 'create', id: key, experience: entry })).statusCode,
    400
  );
  const response = await experience(create);
  assert.equal(response.statusCode, 200, response.body);
  const { id } = response.json<{ id: string }>();
  assert(isEntityId(id) && id !== key);
  assert.deepEqual((await experience(create)).json(), { id });
  assert.equal(
    (await experience({ ...create, experience: { ...entry, title: 'Changed' } })).statusCode,
    409
  );
  assert.equal((await experience({ action: 'detail', id: key })).statusCode, 404);
  assert.deepEqual((await experience({ action: 'list' })).json().items, [
    { id, title: entry.title, excerpt: entry.context, origin: 'manual' }
  ]);
  assert.deepEqual((await experience({ action: 'detail', id })).json(), { id, ...entry });
  const saveSkill = { action: 'saveSkill', id, name: 'check-interview-quote' };
  assert.deepEqual((await experience(saveSkill)).json(), { name: saveSkill.name });
  assert.deepEqual((await experience(saveSkill)).json(), { name: saveSkill.name });
  const manifest = (await experience({ action: 'skill', name: saveSkill.name })).json();
  assert.equal(manifest.experienceId, id);
  assert.ok(manifest.body.includes(entry.procedure));
  const stale = await scopedRequest(note);
  assert.equal(stale.statusCode, 409, stale.body);
  assert.equal(stale.json().error.code, 'library_index_rebuild_required');
  await h.owner.revokeApproval({
    principal,
    installationId: row.id,
    componentId,
    packageDigest: revision.digest,
    expectedRevision: approval.revision
  });
  assert.equal(
    (await catalog()).find((item) => item.sessionInstallation?.id === row.id)?.sessionExecution,
    undefined
  );
  assert.equal((await experience(saveSkill)).statusCode, 403);
  await assert.rejects(browse({ view: 'graph' }));
  await assert.rejects(invoke('memory_recall', { query: 'lantern' }));
  console.log(
    'Passed: %s master tools bound; note and upload searches isolated from same-name documents; partial grants show only usable views; experience retries and source-linked Skill verified; revocation fenced the session.',
    ready.names.length
  );
} finally {
  await api.close();
  await embeddings.close();
  lines.close();
  server.kill();
  await exited.catch(() => {});
  await h.owner.close();
  await host.close();
  await rm(root, { recursive: true, force: true });
}
