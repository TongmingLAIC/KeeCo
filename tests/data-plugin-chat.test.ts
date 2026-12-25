import { hostPluginBinding, setHostPluginEnabled } from './helpers/host-plugin.js';
import { createServer, type Server } from 'node:http';
import { randomBytes } from 'node:crypto';
import { mkdtemp, mkdir, rm, readFile, writeFile, realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { configSchema } from '@keeco/config';
import { newEntityId } from '@keeco/ids';
import { ProviderCredentialResolver } from '@keeco/model-gateway';
import type { PersonalLocalRuntime } from '../apps/api/src/local-entry.js';
import { startPersonalLocal } from './helpers/warm-personal-local.js';
import { DocxFormatEngine } from '../packages/office/src/docx-format.js';
import { pptxEngine } from '@keeco/plugins/documents';
import { dataChatSchemas } from '../packages/plugins/src/modules/data/chat.js';
import {
  DATA_APPLICATION_PERMISSIONS,
  encodeDataArchive,
  type DataApplicationPermission
} from '@keeco/plugins/data';
import type { DataPluginBinding } from '@keeco/plugins/data/host/plugin-binding';

// Deterministic provider transport below tests authorization, receipts and persistence only.
// It is not evidence of real model reasoning or real-model acceptance.

let runtime: PersonalLocalRuntime, root: string, server: Server;
let headers: Record<string, string>, tenantId: string, userId: string, ownerId: string;
let installationId: string; // Original data namespace, read from the actual App Store binding.
let dataBinding: DataPluginBinding;
let dataItemId: string;
let projectsItemId: string;
const key = randomBytes(32);
const wire: Record<string, unknown>[] = [];
const uploaded: string[] = [];
let statusOnly = false;
let methodOnly = false;
let restoreArgs: { artifactId: string; digest: string } | null = null;
let failDataModel = false;
let ingestOnlyArgs: Record<string, unknown> | null = null;
type ProtocolMessage = { role: string; content?: unknown; tool_call_id?: string };
type ProtocolSequence = {
  name: string;
  args: Record<string, unknown> | ((messages: ProtocolMessage[]) => Record<string, unknown>);
}[];
const protocolPlans = new Map<string, ProtocolSequence>();
let protocolTurn = 0;
const turnPrompt = '接入指定资料并计算已验收项目的金额，返回原文依据。';
const turnMarker = (message: ProtocolMessage) =>
  message.role === 'user' &&
  typeof message.content === 'string' &&
  message.content.startsWith(turnPrompt)
    ? message.content.slice(turnPrompt.length).match(/^\[protocol-turn:(\d+)\]$/)?.[1]
    : undefined;
const protocolTurnOf = (messages: ProtocolMessage[]) => {
  const tagged = messages.findLast((message) => turnMarker(message) !== undefined);
  return tagged && turnMarker(tagged);
};
const lastProtocolRequest = () =>
  wire.findLast(
    (request) =>
      request.stream &&
      protocolTurnOf(request.messages as ProtocolMessage[]) === String(protocolTurn)
  );
function parseProtocolResult({ content, tool_call_id }: ProtocolMessage) {
  if (typeof content !== 'string') throw new Error('Expected a textual tool result');
  const locator = `Receipt callId: ${JSON.stringify(tool_call_id)}`;
  return JSON.parse(
    tool_call_id && content.endsWith(locator) ? content.slice(0, -locator.length) : content
  );
}
const protocolResults = (messages: ProtocolMessage[]) =>
  messages
    .filter(
      (message) =>
        message.role === 'tool' &&
        typeof message.content === 'string' &&
        message.content.startsWith('{')
    )
    .map((message) => parseProtocolResult(message) as Record<string, unknown>);
const protocolErrors = () =>
  ((lastProtocolRequest()?.messages ?? []) as ProtocolMessage[])
    .filter(
      (message) =>
        message.role === 'tool' &&
        typeof message.content === 'string' &&
        message.content.startsWith('Error:')
    )
    .map((message) => message.content);
let projectReadSequence: ProtocolSequence | null = null;
const currentProtocolSequence = (): ProtocolSequence =>
  projectReadSequence ??
  (restoreArgs
    ? [{ name: 'data.workspace.restore', args: restoreArgs }]
    : methodOnly
      ? [{ name: 'data.methods.search', args: {} }]
      : ingestOnlyArgs
        ? [
            ...(ingestOnlyArgs.projectPath ? [{ name: 'workspace.files.list', args: {} }] : []),
            { name: 'data.ingest', args: ingestOnlyArgs },
            ...(ingestOnlyArgs.projectPath
              ? [{ name: 'data.query', args: { question: '首开的PPT主要内容有哪些？' } }]
              : [])
          ]
        : statusOnly
          ? [{ name: 'data.status', args: {} }]
          : [
              { name: 'data.status', args: {} },
              { name: 'data.ingest', args: {} },
              { name: 'data.ingest', args: {} },
              { name: 'data.query', args: { question: '已验收项目的应付金额合计是多少？' } }
            ]);
let uploadedSessionId: string;
let projectFolder: string;
const get = (url: string) => runtime.app.inject({ url, headers });
const post = (url: string, payload: object) =>
  runtime.app.inject({ method: 'POST', url, headers, payload });
const catalog = async () => (await get('/api/v1/session-plugins')).json().items;
async function originalToolResult(runId: string, tool: string) {
  const results = await runtime.runs!.store.listNativeToolResults!(runId);
  const result = results.find((row) => row.tool === tool);
  expect(result, `Missing original ${tool} receipt for ${runId}`).toBeDefined();
  const evidence = await runtime.runs!.store.readToolEvidence!(runId, result!.callId);
  expect(evidence?.result.content).toEqual(expect.any(String));
  return JSON.parse(evidence!.result.content) as Record<string, unknown>;
}
async function chooseProjectFolder() {
  const response = await post('/api/v1/projects/local-folder/choose', {});
  expect(response.statusCode, response.body).toBe(200);
  const selection = response.json().selection;
  expect(selection).toMatchObject({ token: expect.any(String) });
  return selection as { token: string };
}

type Permission = {
  id: string;
  enabled: boolean;
  settingsRevision: number;
  definitionDigest: string;
};
const dataSelection = {
  cordis: { sourceNamespace: 'keeco-data', packageKey: 'keeco-data' },
  operations: [...DATA_APPLICATION_PERMISSIONS]
};
const pluginInstallationIds = new Set<string>();
async function applicationPermissions(itemId: string): Promise<Permission[]> {
  const response = await get(`/api/v1/plugins/installations/${itemId}/permissions`);
  expect(response.statusCode, response.body).toBe(200);
  return response.json().capabilities;
}
async function preparedDataBinding(): Promise<DataPluginBinding> {
  const composed = await post('/api/v1/session-plugins/compose', { plugins: [dataSelection] });
  expect(composed.statusCode, composed.body).toBe(200);
  const config = composed.json().entries[0].config;
  expect(config.context).toBeUndefined();
  expect(config.dataPlugin).toMatchObject({
    installationId: dataItemId,
    packageKey: '@keeco/plugins/data'
  });
  return config.dataPlugin;
}

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), 'keeco-data-chat-'));
  projectFolder = await realpath(await mkdtemp(join(tmpdir(), 'keeco-data-project-')));
  server = createServer((req, res) => {
    if (
      req.method !== 'POST' ||
      !['/v1/chat/completions', '/v1/embeddings'].includes(req.url ?? '')
    ) {
      req.resume();
      res.writeHead(404).end();
      return;
    }
    const chunks: Buffer[] = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const body = JSON.parse(Buffer.concat(chunks).toString());
      wire.push(body);
      if (req.url?.endsWith('embeddings')) {
        res.setHeader('content-type', 'application/json');
        res.end(
          JSON.stringify({
            model: 'embedding',
            data: [{ index: 0, embedding: [1, 0] }],
            usage: { prompt_tokens: 4, total_tokens: 4 }
          })
        );
        return;
      }
      if (!body.stream && !body.messages[1].content.trim().startsWith('{')) {
        res.setHeader('content-type', 'application/json');
        res.end(
          JSON.stringify({
            choices: [{ message: { content: '资料汇总验收' }, finish_reason: 'stop' }],
            usage: { prompt_tokens: 5, completion_tokens: 4, total_tokens: 9 }
          })
        );
        return;
      }
      if (!body.stream && failDataModel) {
        res.writeHead(503, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'isolated model unavailable' } }));
        return;
      }
      if (!body.stream) {
        const input = JSON.parse(body.messages[1].content);
        const rows = input.catalog as {
          id: string;
          kind: string;
          columns: string[];
          name?: string;
        }[];
        const plan = input.plan
          ? { supported: true, issues: [] }
          : input.question.includes('首开')
            ? {
                findings: [
                  {
                    statement: '材料主题是首开项目主要内容。',
                    citations: [
                      {
                        source: rows.find((r) => r.name === '首开.pptx')!.id,
                        quote: '首开项目主要内容'
                      }
                    ]
                  }
                ],
                steps: [],
                outputs: [],
                ruleCitations: [],
                limitations: [],
                rationale: 'Read the selected project presentation.'
              }
            : {
                findings: [],
                rationale: 'Filter accepted projects, join invoices, then aggregate by currency.',
                limitations: [],
                ruleCitations: [
                  {
                    source: rows.find((r) => r.kind === 'document')!.id,
                    quote: 'Condition: status=accepted'
                  }
                ],
                steps: [
                  {
                    operation: 'filter',
                    id: 'accepted',
                    input: rows.find((r) => r.kind === 'graph')!.id,
                    conditions: [
                      { column: 'relation', operator: 'eq', value: 'status' },
                      { column: 'object', operator: 'eq', value: 'accepted' }
                    ]
                  },
                  {
                    operation: 'join',
                    id: 'invoices',
                    left: 'accepted',
                    right: rows.find((r) => r.columns?.includes('project'))!.id,
                    leftKey: 'subject',
                    rightKey: 'project',
                    rightPrefix: 'invoice.'
                  },
                  {
                    operation: 'join',
                    id: 'amounts',
                    left: 'invoices',
                    right: rows.find((r) => r.columns?.includes('amount'))!.id,
                    leftKey: 'invoice.invoice',
                    rightKey: 'invoice',
                    rightPrefix: 'payment.'
                  },
                  {
                    operation: 'aggregate',
                    id: 'totals',
                    input: 'amounts',
                    groupBy: ['payment.currency'],
                    metrics: [{ name: 'amount', operation: 'sum', column: 'payment.amount' }]
                  }
                ],
                outputs: ['totals']
              };
        res.setHeader('content-type', 'application/json');
        res.end(
          JSON.stringify({
            choices: [{ message: { content: JSON.stringify(plan) } }],
            usage: { prompt_tokens: 10, completion_tokens: 10, total_tokens: 20 }
          })
        );
        return;
      }
      const messages = body.messages as ProtocolMessage[];
      // Runtime context also has the provider's user role. Only a tagged
      // test input starts a new sequence for this turn.
      const marked = messages.findLastIndex((message) => turnMarker(message) !== undefined);
      const current = messages.slice(
        (marked >= 0 ? marked : messages.findLastIndex((message) => message.role === 'user')) + 1
      );
      const results = new Set(
        current.filter((message) => message.role === 'tool').map((message) => message.tool_call_id)
      );
      const turnKey = protocolTurnOf(messages);
      const callPrefix = `data-call-${turnKey ?? 'direct'}-`;
      const step = [...results].filter(
        (id) => id?.startsWith(callPrefix) && id.endsWith('-execute')
      ).length;
      const sequence = turnKey ? protocolPlans.get(turnKey) : currentProtocolSequence();
      if (!sequence) {
        res.writeHead(400, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'Unknown isolated protocol turn' } }));
        return;
      }
      const next = sequence[step];
      const discovered =
        !next ||
        body.tools?.some(
          (entry: { function: { name: string } }) =>
            entry.function.name === next.name.replaceAll('.', '_')
        );
      const unavailable = next && !discovered && results.has(`${callPrefix}${step}-discover`);
      const call = unavailable
        ? undefined
        : discovered
          ? sequence[step]
          : {
              name: 'tools.load',
              args: { names: [next!.name] }
            };
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      const event = (delta: unknown, finish_reason: string | null) =>
        res.write(
          `data: ${JSON.stringify({ id: 'chatcmpl-data', object: 'chat.completion.chunk', created: 1, model: 'chat', choices: [{ index: 0, delta, finish_reason }] })}\n\n`
        );
      if (call) {
        event(
          {
            role: 'assistant',
            tool_calls: [
              {
                index: 0,
                id: `${callPrefix}${step}-${discovered ? 'execute' : 'discover'}`,
                type: 'function',
                function: {
                  name: call.name.replaceAll('.', '_'),
                  arguments: JSON.stringify(
                    typeof call.args === 'function' ? call.args(current) : call.args
                  )
                }
              }
            ]
          },
          null
        );
        event({}, 'tool_calls');
      } else {
        // Echo the actual last tool result, not a hardcoded expected amount.
        const last = body.messages.filter((m: { role: string }) => m.role === 'tool').at(-1);
        event(
          { role: 'assistant', content: `数据处理结果：${last?.content ?? 'missing tool result'}` },
          null
        );
        event({}, 'stop');
      }
      res.end('data: [DONE]\n\n');
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('fixture_port');
  runtime = await startPersonalLocal(
    configSchema.parse({
      identity: {
        mode: 'local-default',
        localOrigin: 'http://127.0.0.1',
        cookieName: 'isolated_data_chat'
      },
      personal: { dataRoot: root },
      artifacts: { directory: join(root, 'attachments') },
      logging: { level: 'silent' }
    }),
    {
      admissionRuns: true,
      userTerminalHome: join(root, 'home'),
      hostKey: {
        id: 'isolated-data-vault',
        state: async () => 'available',
        current: async () => ({ keyId: 'fixture', key }),
        historical: async () => null,
        close: async () => {},
        chooseProjectDirectory: async () => projectFolder
      }
    }
  );
  const login = await runtime.owners.bootstrap({
    ip: '127.0.0.1',
    userAgent: 'isolated-data-chat'
  });
  headers = {
    host: '127.0.0.1',
    origin: 'http://127.0.0.1',
    cookie: `isolated_data_chat=${login.token}`
  };
  tenantId = login.owner.tenantId;
  userId = login.owner.userId;
  ownerId = login.owner.ownerId;
  await hostPluginBinding(runtime, 'data');
  const installed = (await get('/api/v1/standard-plugins/installations'))
    .json()
    .find(
      (row: { revision: { packageKey: string } }) =>
        row.revision.packageKey === '@keeco/plugins/data'
    );
  expect(installed).toBeTruthy();
  dataItemId = installed.installation.id;
  pluginInstallationIds.add(dataItemId);
  dataBinding = await preparedDataBinding();
  installationId = dataBinding.installationId;
  const initial = await applicationPermissions(dataItemId);
  expect(initial.map((item) => item.id).sort()).toEqual([...DATA_APPLICATION_PERMISSIONS].sort());
  expect(initial.every((item) => !item.enabled)).toBe(true);
  const dependencies = ['documents', 'sessions', 'projects'];
  for (const key of dependencies) await hostPluginBinding(runtime, key);
  const pluginRows = (await get('/api/v1/standard-plugins/installations')).json();
  // File access belongs to the host; only account-managed bundles have installations.
  expect((await get('/api/v1/files')).statusCode).toBe(200);
  for (const key of dependencies) {
    const row = pluginRows.find(
      (row: { revision: { packageKey: string } }) =>
        row.revision.packageKey === `@keeco/plugins/${key}`
    );
    expect(row, key).toBeTruthy();
    expect(row.installation.desiredState).toBe('enabled');
    pluginInstallationIds.add(row.installation.id);
    if (key === 'projects') projectsItemId = row.installation.id;
  }
  const generic = (await get('/api/v1/account/permission-activity')).json()
    .capabilities as Permission[];
  const discovery = generic.find((item) => item.id === 'tools.load');
  expect(discovery).toBeDefined();
  // tools.load is an existing Session-internal discovery protocol;
  // its owner rejects durable setting writes. It confers no data permission.
  const store = runtime.runtime.context.personalLocalModelCatalog.catalog;
  const providerId = newEntityId();
  await store.createProvider({
    id: providerId,
    tenantId,
    providerKey: 'data-fixture',
    name: 'Isolated provider',
    baseUrl: `http://127.0.0.1:${address.port}/v1`,
    credentialRef: new ProviderCredentialResolver(await runtime.secrets!.box()).seal(
      'isolated-key'
    ),
    rpmLimit: 100,
    tpmLimit: null,
    spendLimitMicros: null,
    status: 'active',
    ownerUserId: null
  });
  for (const type of ['chat', 'embedding']) {
    const id = newEntityId();
    await store.createModel({
      id,
      tenantId,
      providerId,
      ownerUserId: null,
      modelId: type,
      legacyModelIds: [],
      upstreamModelId: type,
      upstreamModelName: null,
      baseModelName: null,
      name: type,
      modelVendor: null,
      modelTypes: [type],
      modelFeatures: [],
      protocolCapabilities: null,
      webSearchEnabled: false,
      contextLength: null,
      maxOutputTokens: null,
      modelSource: null,
      pricing: null,
      status: 'enabled'
    });
    await store.createManualRoute({
      tenantId,
      modelCatalogId: id,
      providerId,
      upstreamModelId: type,
      priority: 100,
      weight: 100,
      complianceTags: [],
      protocolCapabilities: null,
      protocol: type === 'chat' ? 'openai.chat' : 'openai.embeddings',
      status: 'enabled'
    });
  }
  for (const name of ['terms.md', 'relations.csv', 'invoices.csv', 'amounts.csv']) {
    const content =
      name === 'terms.md'
        ? new DocxFormatEngine().create('Condition: status=accepted', '').document
        : await readFile(new URL(`./fixtures/data-plugin/${name}`, import.meta.url));
    const form = new FormData();
    form.append(
      'file',
      new Blob([new Uint8Array(content)], {
        type: name.endsWith('.csv')
          ? 'text/csv'
          : 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
      }),
      name === 'terms.md' ? 'terms.docx' : name
    );
    const request = new Request('http://127.0.0.1', { method: 'POST', body: form });
    const upload = await runtime.app.inject({
      method: 'POST',
      url: '/api/v1/agent-attachments',
      headers: { ...headers, 'content-type': request.headers.get('content-type')! },
      payload: Buffer.from(await request.arrayBuffer())
    });
    expect(upload.statusCode, upload.body).toBe(201);
    if (upload.json().status === 'failed')
      await runtime.runtime.context.office.extractAttachmentText(
        { tenantId, userId },
        upload.json().id
      );
    expect(upload.json().status, upload.body).toBe('ready');
    uploaded.push(upload.json().id);
  }
}, 60000);
afterAll(async () => {
  await runtime?.close();
  server?.closeAllConnections();
  if (server) await new Promise<void>((r) => server.close(() => r()));
  if (root) await rm(root, { recursive: true, force: true });
  if (projectFolder) await rm(projectFolder, { recursive: true, force: true });
});

it('keeps independent automatic protocol requests from consuming another turn step', async () => {
  expect(
    protocolTurnOf([
      { role: 'user', content: `${turnPrompt}[protocol-turn:2]` },
      {
        role: 'user',
        content: `Current runtime context. Previous input: ${turnPrompt}[protocol-turn:1]`
      }
    ])
  ).toBe('2');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('fixture_port');
  const prior = statusOnly;
  statusOnly = true;
  try {
    const request = async (text: string) => {
      const response = await fetch(`http://127.0.0.1:${address.port}/v1/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          stream: true,
          messages: [{ role: 'user', content: text }],
          tools: [{ function: { name: 'data_status' } }]
        })
      });
      expect(response.status).toBe(200);
      return response.text();
    };
    expect(await request('isolated protocol turn one')).toContain('"name":"data_status"');
    expect(await request('isolated protocol turn two')).toContain('"name":"data_status"');
  } finally {
    statusOnly = prior;
    wire.length = 0;
  }
});

it('prepares all data storage before activating the Bundle', async () => {
  const installed = (await get('/api/v1/standard-plugins/installations'))
    .json()
    .find(
      (row: { installation: { id: string } }) => row.installation.id === dataBinding.installationId
    );
  expect(installed.installation.observedState).toBe('active');
  for (const table of [
    'data_publication_heads',
    'data_publications',
    'data_publication_builds',
    'data_publication_readers',
    'data_publication_exports',
    'data_chunk_vectors',
    'data_collections',
    'data_directories'
  ]) {
    const columns = (
      await runtime.runtime.context.sqliteDatabase.query(`PRAGMA table_info(${table})`)
    ).rows.map((row) => String(row.name));
    expect(columns, `${table} must be ready before the first user operation`).toContain('owner_id');
    expect(columns).not.toContain('account_id');
  }
});

async function appliedPlugins(runId: string) {
  const database = runtime.runtime.context.sqliteDatabase;
  // The session projects plugin adoption before run.settled, after the run can already be terminal.
  await expect
    .poll(
      async () => {
        const result = await database.query(
          "SELECT 1 FROM session_events WHERE source_kind='run' AND source_id=? AND type='run.settled'",
          [runId]
        );
        return result.rows.length;
      },
      { timeout: 10_000 }
    )
    .toBe(1);
  const { rows } = await database.query(
    "SELECT payload FROM session_events WHERE source_kind='run' AND source_id=? AND type='plugin.applied' ORDER BY seq",
    [runId]
  );
  return rows.map((row) => JSON.parse(String(JSON.parse(String(row.payload)).detail)).pluginId);
}

it('can inspect the tool catalog without loading a session plugin', async () => {
  statusOnly = true;
  projectReadSequence = [{ name: 'tools.load', args: { overview: true } }];
  try {
    const run = await turn(false);
    expect(run.status, JSON.stringify(run.failure)).toBe('succeeded');
    expect(await originalToolResult(run.id, 'tools.load')).toHaveProperty('modules');
    expect(await appliedPlugins(run.id)).toEqual([]);
    expect(JSON.stringify(lastProtocolRequest()?.messages)).not.toContain(
      '仅分析用户提供或明确指定的资料'
    );
  } finally {
    statusOnly = false;
    projectReadSequence = null;
  }
});

it('loads DataMind only after discovering a data tool in an ordinary chat', async () => {
  statusOnly = true;
  try {
    const run = await turn(false);
    expect(run.status, JSON.stringify(run.failure)).toBe('succeeded');
    expect(
      run
        .binding!.tools.filter((t) => t.capability.startsWith('data.'))
        .map((t) => t.capability)
        .sort()
    ).toEqual(Object.keys(dataChatSchemas).sort());
    expect(JSON.stringify(lastProtocolRequest())).toContain('installationId');
    const requests = wire.filter(
      (request) =>
        request.stream &&
        protocolTurnOf(request.messages as ProtocolMessage[]) === String(protocolTurn)
    );
    const toolsOf = (request: Record<string, unknown>) =>
      (request.tools as { function: { name: string } }[]).map((item) => item.function.name);
    expect(toolsOf(requests[0]!)).not.toContain('data_status');
    expect(JSON.stringify(requests[0]!.messages)).not.toContain('仅分析用户提供或明确指定的资料');
    expect(toolsOf(requests[1]!)).toContain('data_status');
    expect(toolsOf(requests[1]!)).not.toContain('data_ingest');
    expect(JSON.stringify(requests[1]!.messages)).toContain('仅分析用户提供或明确指定的资料');
    expect(await originalToolResult(run.id, 'tools.load')).toMatchObject({
      loadedTools: ['data.status'],
      loadedPluginCapabilities: ['data.status']
    });
    expect(await appliedPlugins(run.id)).toEqual(['@keeco/plugins/data']);
  } finally {
    statusOnly = false;
  }
});

it('uses the prepared native application without legacy installation and seals through the existing session API', async () => {
  const [first, second] = await Promise.all([catalog(), catalog()]);
  const item = first.find((row: { packageKey: string }) => row.packageKey === 'keeco-data');
  expect(item).toMatchObject({
    selectable: true,
    defaultForSession: true
  });
  expect(second.find((row: { packageKey: string }) => row.packageKey === 'keeco-data')).toEqual(
    item
  );
  expect(item.lifecycle).toBeUndefined();
  expect(await preparedDataBinding()).toEqual(dataBinding);
  expect(
    (
      await runtime.runtime.context.sqliteDatabase.query(
        "SELECT id FROM plugin_packages WHERE package_key = 'keeco-data'"
      )
    ).rows
  ).toEqual([]);
  const ready = (await catalog()).find(
    (row: { packageKey: string }) => row.packageKey === 'keeco-data'
  );
  expect(ready.selectable).toBe(true);
  expect([...ready.selection.operations].sort()).toEqual(Object.keys(dataChatSchemas).sort());
  expect(
    (
      await post('/api/v1/session-plugins/compose', {
        plugins: [{ ...ready.selection, operations: ['toString'] }]
      })
    ).statusCode
  ).toBe(422);
  expect(
    (await post('/api/v1/session-plugins/compose', { plugins: [ready.selection] })).statusCode
  ).toBe(200);
  expect(
    (
      await post('/api/v1/session-plugins/compose', {
        plugins: [{ ...ready.selection, config: { accountId: newEntityId() } }]
      })
    ).statusCode
  ).toBe(422);
});

async function turn(
  selected = true,
  existingSessionId?: string,
  timeoutMs = 15000,
  projectId?: string,
  selectedOperations?: readonly DataApplicationPermission[]
) {
  const turnKey = String(++protocolTurn);
  protocolPlans.set(
    turnKey,
    currentProtocolSequence().map((call) => ({
      name: call.name,
      args: typeof call.args === 'function' ? call.args : structuredClone(call.args)
    }))
  );
  const item = selected
    ? (await catalog()).find((row: { packageKey: string }) => row.packageKey === 'keeco-data')
    : undefined;
  const draft = await post('/api/v1/session-drafts', {});
  const previousRunId = existingSessionId
    ? (await get(`/api/v1/sessions/${existingSessionId}`)).json().session.mainRunId
    : null;
  const response = await post('/api/v1/session-inputs', {
    submissionToken: draft.json().submissionToken,
    ...(existingSessionId ? { sessionId: existingSessionId } : {}),
    ...(projectId ? { projectId } : {}),
    kind: 'advance',
    text: `${turnPrompt}[protocol-turn:${turnKey}]`,
    ...(!statusOnly ? { attachmentVersionIds: uploaded } : {}),
    plugins: selected
      ? [{ ...item.selection, ...(selectedOperations && { operations: selectedOperations }) }]
      : [],
    modelId: 'chat',
    executionOptions: {
      approvalMode: 'full_access',
      ...(selectedOperations && { initialTools: selectedOperations })
    }
  });
  expect(response.statusCode, response.body).toBeLessThan(300);
  const sessionId = response.json().sessionId;
  const deadline = Date.now() + timeoutMs;
  let observedRunId: string | undefined;
  while (Date.now() < deadline) {
    if (!observedRunId) {
      const detail = await get(`/api/v1/sessions/${sessionId}`);
      expect(detail.statusCode, detail.body).toBe(200);
      const session = detail.json().session;
      if (session.mainRunId && session.mainRunId !== previousRunId)
        observedRunId = session.mainRunId;
    }
    if (observedRunId) {
      // Observe this admitted turn without repeatedly loading the complete
      // Session detail and history into the same SQLite worker as execution.
      const status = (
        await runtime.runtime.context.sqliteDatabase.query(
          'SELECT status FROM agent_runs WHERE id=?',
          [observedRunId]
        )
      ).rows[0]?.status;
      if (['succeeded', 'failed', 'canceled'].includes(String(status))) {
        const last = await runtime.runs!.store.getRun(observedRunId);
        if (!last) throw new Error('Terminal run disappeared');
        const detail = await get(`/api/v1/sessions/${sessionId}`);
        expect(detail.statusCode, detail.body).toBe(200);
        expect(detail.json().session.mainRunId).toBe(last.id);
        return last;
      }
    }
    await new Promise((r) => setTimeout(r, 30));
  }
  const last = observedRunId ? await runtime.runs!.store.getRun(observedRunId) : undefined;
  const failure = new Error(
    `chat did not settle: ${JSON.stringify({
      runId: last?.id,
      status: last?.status,
      failure: last?.failure,
      usage: last?.usage,
      nativeEvents: last
        ? (
            await runtime.runtime.context.sqliteDatabase.query(
              `SELECT e.seq, json_extract(e.event,'$.type') AS type,
          json_extract(e.event,'$.data.error') AS error,
          json_extract(e.event,'$.data.reason') AS reason
          FROM agent_session_events e JOIN agent_session_mappings m ON m.runtime_session_id=e.runtime_session_id
          WHERE m.run_id=? ORDER BY e.seq DESC LIMIT 12`,
              [last.id]
            )
          ).rows
        : [],
      calls: last
        ? (await runtime.runs!.store.listCalls(last.id)).map((call) => ({
            kind: call.kind,
            capability: call.capabilityId,
            status: call.status,
            error: call.error
          }))
        : [],
      nativeTools: last
        ? (await runtime.runs!.store.listNativeToolResults?.(last.id))?.map((call) => ({
            tool: call.tool,
            callId: call.callId
          }))
        : [],
      nativeDispatches: last
        ? (
            await runtime.runtime.context.sqliteDatabase.query(
              `SELECT kind, provider_or_tool, dispatch_state,
          json_extract(receipt, '$.outcome') AS outcome,
          json_extract(receipt, '$.error') AS error
          FROM agent_call_correlations WHERE run_id = ?`,
              [last.id]
            )
          ).rows
        : [],
      recent: wire.slice(-5).map((request) => ({
        model: request.model,
        stream: request.stream,
        messages: ((request.messages ?? []) as { role: string; content?: unknown }[])
          .filter((message) => message.role === 'tool' || message.role === 'assistant')
          .slice(-3)
      }))
    })}`
  );
  // A timed-out observation must not leave this protocol provider executing
  // against counters that the next test will reset. Stop through the same
  // Session control authority as a user, preserving its revision fence.
  try {
    if (!last || !['succeeded', 'failed', 'canceled'].includes(last.status)) {
      const detail = await get('/api/v1/sessions/' + sessionId);
      expect(detail.statusCode, detail.body).toBe(200);
      const session = detail.json().session;
      if (last) expect(session.mainRunId).toBe(last.id);
      const stop = await post('/api/v1/sessions/' + sessionId + '/controls', {
        action: 'stop',
        controlToken: 'data-test-timeout:' + sessionId,
        expectedControlRevision: session.controlRevision
      });
      expect(stop.statusCode, stop.body).toBe(202);
      expect(stop.json().ok).toBe(true);
      const runId = last?.id ?? session.mainRunId;
      await expect
        .poll(
          async () => {
            if (!runId) return true;
            const current = await runtime.runs!.store.getRun(runId);
            return !!current && ['succeeded', 'failed', 'canceled'].includes(current.status);
          },
          { timeout: 5000 }
        )
        .toBe(true);
    }
  } catch (cleanupError) {
    throw new AggregateError([failure, cleanupError], 'data_test_timeout_cleanup_failed', {
      cause: cleanupError
    });
  }
  throw failure;
}
it('stops its original run after an observation timeout before another protocol turn', async () => {
  const prior = statusOnly;
  statusOnly = true;
  try {
    await expect(turn(false, undefined, 1)).rejects.toThrow('chat did not settle:');
    const active = await runtime.runtime.context.sqliteDatabase.query(
      "SELECT id FROM agent_runs WHERE status IN ('queued','running')"
    );
    expect(active.rows).toEqual([]);
    const next = await turn(false);
    expect(next.status, JSON.stringify(next.failure)).toBe('succeeded');
  } finally {
    statusOnly = prior;
  }
});
it('uploads files through the real API and ingests with empty arguments, automatic types, replay and original evidence', async () => {
  // This end-to-end case parses and rechecks DOCX plus three CSV attachments.
  // Allow the full-host authorization and evidence pipeline to finish under suite load;
  // keep the terminal-state and original-receipt assertions below unchanged.
  const priorTraceIds = new Set(
    (
      await runtime.runtime.context.sqliteDatabase.query('SELECT request_id FROM data_model_traces')
    ).rows.map((row) => String(row.request_id))
  );
  const requestStart = wire.length;
  const run = await turn(false, undefined, 120000);
  uploadedSessionId = run.input.sessionContext!.sessionId;
  expect(run.status, JSON.stringify(run.failure)).toBe('succeeded');
  const exposed = wire
    .filter((r) => r.stream)
    .flatMap((r) =>
      ((r.tools as { function: { name: string } }[]) ?? []).map((t) => t.function.name)
    );
  expect(exposed).toContain('data_query');
  const toolText = JSON.stringify(
    (lastProtocolRequest()?.messages as { role: string }[]).filter((m) => m.role === 'tool')
  );
  expect(toolText).toContain('0.30');
  expect(toolText).toContain('rechecked');
  expect(toolText).toContain('model-reviewed');
  expect(toolText).toContain('replayed\\":true');
  expect(toolText).toContain('artifact');
  expect(toolText).toContain('office-inspect-v2');
  const lastTool = (lastProtocolRequest()!.messages as ProtocolMessage[])
    .filter((message) => message.role === 'tool')
    .at(-1)!;
  expect(lastTool.tool_call_id).toBeTruthy();
  const evidence = await runtime.runs!.store.readToolEvidence!(run.id, lastTool.tool_call_id!);
  expect(evidence?.tool).toBe('data.query');
  const result = parseProtocolResult(lastTool);
  expect(result.dataSourceEvidence).toMatchObject({
    version: 'keeco-data-source-evidence-v1',
    coverage: 'sources',
    invocation: { operationId: run.id, installationId }
  });
  expect(result.dataSourceEvidence.sources.length).toBeGreaterThan(0);
  expect(JSON.parse(evidence!.result.content).dataSourceEvidence).toEqual(
    result.dataSourceEvidence
  );

  expect(
    (await runtime.runtime.context.sqliteDatabase.query('SELECT * FROM data_heads')).rows
  ).toHaveLength(4);
  await expect
    .poll(async () => (await get(`/api/v1/sessions/${uploadedSessionId}`)).json().session.title)
    .toBe('资料汇总验收');
  const traces = (
    await runtime.runtime.context.sqliteDatabase.query('SELECT record FROM data_model_traces')
  ).rows
    .map((r) => JSON.parse(String(r.record)))
    .filter((trace) => !priorTraceIds.has(trace.requestId));
  const requests = wire.slice(requestStart);
  expect(traces).toHaveLength(requests.length);
  expect(traces.every((r) => r.status === 'succeeded')).toBe(true);
  const dataTraces = traces.filter(
    (trace) =>
      !trace.streaming &&
      trace.requestSummary.operation === 'inference' &&
      trace.requestSummary.contextPack?.strategyVersion !== 'ad-hoc-full-v1'
  );
  expect(dataTraces).toHaveLength(2); // Original query planning and review requests.
  for (const trace of dataTraces)
    expect(trace).toMatchObject({
      streaming: false,
      responseSummary: { usageReported: true },
      promptTokens: 10,
      completionTokens: 10,
      totalTokens: 20
    });
  // Title generation uses the existing ad-hoc trace format, which records tokens
  // without the native transport's usageReported field.
  const titleTraces = traces.filter(
    (trace) => trace.requestSummary.contextPack?.strategyVersion === 'ad-hoc-full-v1'
  );
  expect(titleTraces).toHaveLength(1);
  expect(titleTraces[0]).toMatchObject({
    streaming: false,
    promptTokens: 5,
    completionTokens: 4,
    totalTokens: 9
  });
  const streamingTraces = traces.filter((trace) => trace.streaming);
  expect(streamingTraces).toHaveLength(requests.filter((request) => request.stream).length);
  for (const trace of streamingTraces)
    expect(trace).toMatchObject({ promptTokens: 0, completionTokens: 0, totalTokens: 0 });
  expect(traces.reduce((sum, trace) => sum + trace.totalTokens, 0)).toBe(49);
}, 150000);
it('preserves query failure and explicitly prevents treating unverified arithmetic as DataMind success', async () => {
  expect(uploadedSessionId, 'the original uploaded Session must have settled').toBeTruthy();
  const requestStart = wire.length;
  failDataModel = true;
  statusOnly = false;
  try {
    // The previous accepted turn populated this Session. Exercise only the failing query.
    projectReadSequence = [{ name: 'data.query', args: { question: '已验收项目的金额是多少？' } }];
    const run = await turn(false, uploadedSessionId, 240_000);
    expect(run.input.sessionContext?.sessionId).toBe(uploadedSessionId);
    expect(run.status).toBe('succeeded'); // The outer fixture echoes the tool failure, not a successful query.
    const queryRequests = wire.slice(requestStart).flatMap((request) => {
      if (request.stream || !Array.isArray(request.messages)) return [];
      const content = request.messages[1]?.content;
      return typeof content === 'string' && content.trim().startsWith('{') ? [content] : [];
    });
    expect(
      queryRequests.length,
      'the failing query must reach its governed transport'
    ).toBeGreaterThan(0);
    for (const content of queryRequests) expect(JSON.parse(content).catalog).toHaveLength(4);
    const messages = lastProtocolRequest()!.messages as {
      role: string;
      content: string;
    }[];
    const result = messages.filter((m) => m.role === 'tool').at(-1)!.content;
    expect(result).toContain('Error:');
    expect(result).toContain('DataMind 查询未完成');
    expect(result).toContain('不得将自行计算或附件预览作为成功核验');
  } finally {
    projectReadSequence = null;
    failDataModel = false;
  }
}, 270_000);
it('reuses an uploaded file by filename in the next chat turn without uploading or supplying IDs', async () => {
  expect(uploadedSessionId, 'the original uploaded Session must have settled').toBeTruthy();
  statusOnly = true;
  ingestOnlyArgs = { filename: 'terms.docx' };
  try {
    const run = await turn(true, uploadedSessionId, 240_000);
    expect(run.input.sessionContext?.sessionId).toBe(uploadedSessionId);
    expect(run.status, JSON.stringify(run.failure)).toBe('succeeded');
    const failureNotice = run.input
      .sessionContext!.sections.filter(
        (section) => section.role === 'notice' && section.text.startsWith('{')
      )
      .flatMap((section) => {
        try {
          return [JSON.parse(section.text)];
        } catch {
          return [];
        }
      })
      .find((notice) => notice?.tool === 'data.query' && notice.outcome === 'failed');
    expect(failureNotice).toEqual({
      tool: 'data.query',
      outcome: 'failed',
      callId: expect.any(String)
    });
    const messages = lastProtocolRequest()!.messages as ProtocolMessage[];
    const result = parseProtocolResult(messages.filter((m) => m.role === 'tool').at(-1)!);
    expect(result).toMatchObject({
      status: 'ready',
      files: [{ name: 'terms.docx', replayed: true }]
    });
    expect(
      (await runtime.runtime.context.sqliteDatabase.query('SELECT * FROM data_heads')).rows
    ).toHaveLength(4);
  } finally {
    ingestOnlyArgs = null;
  }
}, 270_000);
it('does not discover uploaded files from another chat merely by guessing their filename', async () => {
  statusOnly = true;
  ingestOnlyArgs = { filename: 'terms.docx' };
  try {
    const run = await turn();
    expect(run.status).toBe('succeeded');
    const messages = lastProtocolRequest()!.messages as ProtocolMessage[];
    const lastTool = messages.filter((m) => m.role === 'tool').at(-1)!;
    expect(lastTool.content).not.toMatch(/^Error:/);
    const result = parseProtocolResult(lastTool);
    expect(result.status).toBe('needs_input');
    expect(result.files).toBeUndefined();
    expect(result.message).toContain('没有可用的工作区');
    expect(result.message).not.toContain('请先调用 workspace.files.list');
  } finally {
    ingestOnlyArgs = null;
  }
});
it('ingests a real project PPTX without attachments and includes project context on the model wire', async () => {
  await writeFile(
    join(projectFolder, '首开.pptx'),
    pptxEngine.create('首开项目主要内容', '').document
  );
  const selection = await chooseProjectFolder();
  const created = await post('/api/v1/projects/local-folder/create', {
    name: '外部交流',
    commandKey: 'project-ppt',
    selectionToken: selection.token
  });
  expect(created.statusCode, created.body).toBe(200);
  const priorStatusOnly = statusOnly;
  statusOnly = true;
  try {
    // Capture the actual visible sources rather than depending on a preceding
    // test having already ingested the four uploaded attachments.
    ingestOnlyArgs = null;
    const baseline = await turn();
    expect(baseline.status, JSON.stringify(baseline.failure)).toBe('succeeded');
    const baselineStatus = await originalToolResult(baseline.id, 'data.status');
    expect(Array.isArray(baselineStatus.sources)).toBe(true);
    ingestOnlyArgs = { projectPath: '首开.pptx' };
    const run = await turn(true, undefined, 60_000, created.json().project.id);
    const receipts =
      run.status === 'succeeded' ? [] : await runtime.runs!.store.listNativeToolResults!(run.id);
    expect(run.status, JSON.stringify({ failure: run.failure, receipts })).toBe('succeeded');
    const messages = lastProtocolRequest()!.messages as ProtocolMessage[];
    expect(JSON.stringify(messages)).toContain('keeco.project-context.v1');
    expect(JSON.stringify(messages)).toContain('workspace.files.list');
    const toolMessages = messages.filter((m) => m.role === 'tool');
    expect(
      toolMessages.filter((m) => typeof m.content === 'string' && m.content.startsWith('Error:'))
    ).toEqual([]);
    const result = toolMessages.map(parseProtocolResult).find((value) => value.status === 'ready');
    expect(result).toMatchObject({
      status: 'ready',
      files: [
        {
          name: '首开.pptx',
          source: {
            resource: { owner: 'project-file' },
            extraction: { parserVersion: 'office-inspect-v2' }
          }
        }
      ]
    });
    const stored = (
      await runtime.runtime.context.sqliteDatabase.query(
        "SELECT c.text FROM data_generations g JOIN data_generation_content c ON c.generation_id=g.id WHERE json_extract(g.representation,'$.source.resource.owner')='project-file'"
      )
    ).rows;
    expect(stored).toHaveLength(1);
    expect(String(stored[0]!.text)).toContain('首开项目主要内容');
    const answer = parseProtocolResult(toolMessages.at(-1)!);
    expect(answer).toMatchObject({
      status: 'supported',
      sources: [expect.objectContaining({ quote: '首开项目主要内容' })]
    });
    expect(JSON.stringify(answer.findings)).toContain('首开项目主要内容');
    ingestOnlyArgs = null;
    const unrelated = await turn();
    expect(unrelated.status, JSON.stringify(unrelated.failure)).toBe('succeeded');
    const status = await originalToolResult(unrelated.id, 'data.status');
    expect(status.sources).toEqual(baselineStatus.sources);
    expect(JSON.stringify(status)).not.toContain('首开.pptx');
  } finally {
    ingestOnlyArgs = null;
    statusOnly = priorStatusOnly;
  }
}, 110_000);

it('consumes the declared project source page through the native Session and original receipt', async () => {
  const path = 'source-page.txt';
  await writeFile(join(projectFolder, path), 'Original source page content.');
  const selection = await chooseProjectFolder();
  const created = await post('/api/v1/projects/local-folder/create', {
    name: 'Source page',
    commandKey: 'project-source-page',
    selectionToken: selection.token
  });
  expect(created.statusCode, created.body).toBe(200);
  const prior = statusOnly;
  statusOnly = true;
  projectReadSequence = [
    { name: 'data.ingest', args: { projectPath: path } },
    { name: 'data.sources', args: { limit: 1 } }
  ];
  try {
    const run = await turn(true, undefined, 60000, created.json().project.id);
    expect(run.status, JSON.stringify(run.failure)).toBe('succeeded');
    const result = (await runtime.runs!.store.listNativeToolResults!(run.id)).find(
      (row) => row.tool === 'data.sources'
    );
    const calls = await runtime.runs!.store.listCalls(run.id);
    expect(
      result,
      JSON.stringify({
        calls: calls.map((call) => ({ capability: call.capabilityId, error: call.error })),
        errors: protocolErrors()
      })
    ).toBeDefined();
    const receipt = await runtime.runs!.store.readToolEvidence!(run.id, result!.callId);
    expect(JSON.parse(receipt!.arguments!.content)).toMatchObject({ limit: 1 });
    expect(JSON.parse(receipt!.result.content)).toMatchObject({
      items: [expect.objectContaining({ name: path })],
      total: 1,
      dataSourceEvidence: {
        coverage: 'sources',
        sources: [
          {
            source: { resource: { kind: 'keeco', owner: 'project-file' } }
          }
        ]
      }
    });
    expect(calls.filter((call) => call.error)).toEqual([]);
  } finally {
    projectReadSequence = null;
    statusOnly = prior;
  }
}, 90000);

it('binds Data ingestion and its declared reads to the selected session folder', async () => {
  const path = 'chosen-workspace.txt';
  const missing = 'only-in-linked-project.txt';
  const project = projectFolder;
  const selected = await realpath(await mkdtemp(join(tmpdir(), 'keeco-data-chosen-')));
  await writeFile(join(selected, path), 'Selected session content.');
  await writeFile(join(project, path), 'Linked project content.');
  await writeFile(join(project, missing), 'Project fallback must stay private.');
  const pick = await chooseProjectFolder();
  const created = await post('/api/v1/projects/local-folder/create', {
    name: 'Workspace precedence',
    commandKey: 'workspace-data-precedence',
    selectionToken: pick.token
  });
  expect(created.statusCode, created.body).toBe(200);
  const session = await runtime.runtime.context.personalLocalSessions.store.createSession({
    sessionId: newEntityId(),
    tenantId,
    workspaceId: 'default',
    ownerType: 'human',
    ownerId: userId,
    title: 'Selected Data folder',
    now: new Date(),
    management: { commandKey: 'workspace-data-session', projectId: created.json().project.id }
  });
  const prior = statusOnly;
  try {
    projectFolder = selected;
    const choice = await post('/api/v1/session-folders/choose', {});
    expect(choice.statusCode, choice.body).toBe(200);
    const bound = await post('/api/v1/sessions/' + session.id + '/coding-folder', {
      selectionToken: choice.json().selection.token
    });
    expect(bound.statusCode, bound.body).toBe(200);
    projectFolder = project;
    await setHostPluginEnabled(runtime, projectsItemId, false);
    statusOnly = true;
    projectReadSequence = [
      { name: 'data.ingest', args: { projectPath: path } },
      { name: 'data.sources', args: { limit: 1 } },
      { name: 'data.ingest', args: { projectPath: missing } }
    ];
    const run = await turn(true, session.id, 90000);
    const receipts = await runtime.runs!.store.listNativeToolResults!(run.id);
    expect(run.status, JSON.stringify(run.failure)).toBe('succeeded');
    const ready = receipts.filter((row) => row.tool === 'data.ingest');
    expect(
      ready.map((row) => row.arguments.projectPath),
      JSON.stringify(protocolErrors())
    ).toEqual([path]);
    const declarations = await runtime.runtime.context.sqliteDatabase.query(
      'SELECT record_json FROM capability_call_declarations WHERE run_id=? AND call_id IN (?,?)',
      [run.id, ready[0]!.callId, receipts.find((row) => row.tool === 'data.sources')!.callId]
    );
    expect(declarations.rows).toHaveLength(2);
    for (const row of declarations.rows)
      expect(JSON.parse(String(row.record_json)).dependencies).toEqual([
        expect.objectContaining({
          capability: 'workspace.files.read',
          scope: expect.objectContaining({
            workspace: { rootId: bound.json().folder.id, revision: 1 }
          })
        })
      ]);
    const sources = await originalToolResult(run.id, 'data.sources');
    expect(sources.items).toEqual([expect.objectContaining({ name: path })]);
    const content = await runtime.runtime.context.sqliteDatabase.query(
      'SELECT text FROM data_generation_content WHERE generation_id=?',
      [(ready[0]!.value as { files: { generationId: string }[] }).files[0]!.generationId]
    );
    expect(content.rows[0]?.text).toBe('Selected session content.');
    const last = (lastProtocolRequest()?.messages as ProtocolMessage[])
      .filter((message) => message.role === 'tool')
      .at(-1);
    expect(last?.tool_call_id).toBe(`data-call-${protocolTurn}-2-execute`);
    expect(last?.content).toContain('Error: 文件不存在。');
  } finally {
    projectFolder = project;
    statusOnly = prior;
    projectReadSequence = null;
    await setHostPluginEnabled(runtime, projectsItemId, true);
    await rm(selected, { recursive: true, force: true });
  }
}, 120000);

it('preserves project build receipts across native prepare freeze and publish', async () => {
  const path = 'build-source.txt';
  await writeFile(join(projectFolder, path), 'Original project build content.');
  const selection = await chooseProjectFolder();
  const created = await post('/api/v1/projects/local-folder/create', {
    name: 'Build source',
    commandKey: 'project-build-source',
    selectionToken: selection.token
  });
  expect(created.statusCode, created.body).toBe(200);
  // Arguments use only original tool results actually delivered on this protocol wire.
  const buildArgs = (messages: ProtocolMessage[]) => ({
    buildId: protocolResults(messages).find((value) => typeof value.buildId === 'string')?.buildId
  });
  const prior = statusOnly;
  statusOnly = true;
  projectReadSequence = [
    {
      name: 'tools.load',
      args: { names: ['data.workspace.prepare', 'data.build.freeze', 'data.workspace.publish'] }
    },
    { name: 'data.ingest', args: { projectPath: path } },
    {
      name: 'data.workspace.prepare',
      args: (messages) => {
        const files = protocolResults(messages).find((value) => Array.isArray(value.files))
          ?.files as { generationId: string }[] | undefined;
        return { generationIds: files?.map((file) => file.generationId) };
      }
    },
    { name: 'data.build.freeze', args: buildArgs },
    { name: 'data.workspace.publish', args: buildArgs }
  ];
  try {
    const run = await turn(true, undefined, 120000, created.json().project.id);
    const calls = await runtime.runs!.store.listCalls(run.id);
    const evidence = await runtime.runs!.store.listNativeToolResults!(run.id);
    expect(
      run.status,
      JSON.stringify({ failure: run.failure, completedTools: evidence.map((row) => row.tool) })
    ).toBe('succeeded');
    expect(
      evidence.map((row) => row.tool),
      JSON.stringify({
        calls: calls.map((call) => ({ capability: call.capabilityId, error: call.error })),
        errors: protocolErrors()
      })
    ).toEqual(expect.arrayContaining(projectReadSequence.map((item) => item.name)));
    expect(calls.filter((call) => call.error)).toEqual([]);
    const published = evidence.find((row) => row.tool === 'data.workspace.publish')!;
    const receipt = await runtime.runs!.store.readToolEvidence!(run.id, published.callId);
    expect(JSON.parse(receipt!.result.content)).toMatchObject({
      sources: [expect.any(String)],
      dataSourceEvidence: { coverage: 'sources' }
    });
  } finally {
    projectReadSequence = null;
    statusOnly = prior;
  }
}, 150000);

it('retains original graph source receipts after native graph retraction', async () => {
  const path = 'graph-source.txt';
  await writeFile(join(projectFolder, path), 'Original graph source.');
  const selection = await chooseProjectFolder();
  const created = await post('/api/v1/projects/local-folder/create', {
    name: 'Graph source',
    commandKey: 'project-graph-source',
    selectionToken: selection.token
  });
  expect(created.statusCode, created.body).toBe(200);
  const prior = statusOnly;
  statusOnly = true;
  projectReadSequence = [
    { name: 'tools.load', args: { names: ['data.graph.replace', 'data.graph.forget'] } },
    { name: 'data.ingest', args: { projectPath: path } },
    {
      name: 'data.graph.replace',
      args: (messages) => {
        const files = protocolResults(messages).find((value) => Array.isArray(value.files))
          ?.files as { generationId: string }[] | undefined;
        return { generationId: files?.[0]?.generationId, triples: [], truncated: false };
      }
    },
    {
      name: 'data.graph.forget',
      args: (messages) => ({
        generationId: protocolResults(messages).find(
          (value) => typeof value.generationId === 'string'
        )?.generationId
      })
    }
  ];
  try {
    const run = await turn(true, undefined, 120000, created.json().project.id);
    const evidence = await runtime.runs!.store.listNativeToolResults!(run.id);
    expect(
      run.status,
      JSON.stringify({ failure: run.failure, completedTools: evidence.map((row) => row.tool) })
    ).toBe('succeeded');
    expect(
      evidence.map((row) => row.tool),
      JSON.stringify(protocolErrors())
    ).toEqual(expect.arrayContaining(projectReadSequence.map((item) => item.name)));
    expect(protocolErrors()).toEqual([]);
    const retracted = evidence.find((row) => row.tool === 'data.graph.forget')!;
    const receipt = await runtime.runs!.store.readToolEvidence!(run.id, retracted.callId);
    expect(JSON.parse(receipt!.result.content)).toMatchObject({
      retracted: true,
      originalDeleted: false,
      publishedRevisionsChanged: false,
      dataSourceEvidence: {
        coverage: 'sources',
        sources: [{ source: { resource: { owner: 'project-file' } } }]
      }
    });
  } finally {
    projectReadSequence = null;
    statusOnly = prior;
  }
}, 150000);

it('keeps every exported data operation available with historical settings unset', async () => {
  const result = await post(`/api/v1/plugins/installations/${dataItemId}/permissions/batch`, {
    enabled: false,
    items: []
  });
  expect(result.statusCode).toBe(410);
  statusOnly = true;
  const run = await turn(false);
  expect(run.status, JSON.stringify(run.failure)).toBe('succeeded');
  expect(
    run
      .binding!.tools.filter((tool) => tool.capability.startsWith('data.'))
      .map((tool) => tool.capability)
      .sort()
  ).toEqual([...DATA_APPLICATION_PERMISSIONS].sort());
});

it('preserves native binding, original references across a real host restart', async () => {
  expect(uploadedSessionId).toBeTruthy();
  const sourceRows = await runtime.runtime.context.sqliteDatabase.query(
    'SELECT source_key FROM data_session_sources WHERE owner_id=? AND session_id=? ORDER BY source_key',
    [ownerId, uploadedSessionId!]
  );
  expect(sourceRows.rows).toHaveLength(4);
  await runtime.close();
  runtime = await startPersonalLocal(
    configSchema.parse({
      identity: {
        mode: 'local-default',
        localOrigin: 'http://127.0.0.1',
        cookieName: 'isolated_data_chat'
      },
      personal: { dataRoot: root },
      artifacts: { directory: join(root, 'attachments') },
      logging: { level: 'silent' }
    }),
    {
      admissionRuns: true,
      userTerminalHome: join(root, 'home'),
      hostKey: {
        id: 'isolated-data-vault',
        state: async () => 'available',
        current: async () => ({ keyId: 'fixture', key }),
        historical: async () => null,
        close: async () => {},
        chooseProjectDirectory: async () => projectFolder
      }
    }
  );
  const login = await runtime.owners.bootstrap({
    ip: '127.0.0.1',
    userAgent: 'isolated-data-chat-restart'
  });
  headers = {
    host: '127.0.0.1',
    origin: 'http://127.0.0.1',
    cookie: `isolated_data_chat=${login.token}`
  };
  expect(login.owner.userId).toBe(userId);
  expect(login.owner.tenantId).toBe(tenantId);
  expect(login.owner.ownerId).toBe(ownerId);
  expect((await runtime.owners.current())?.ownerId).toBe(ownerId);
  const recoveredBinding = await preparedDataBinding();
  expect(recoveredBinding.installationId).toBe(dataBinding.installationId);
  expect(recoveredBinding.packageId).toBe(dataBinding.packageId);
  expect(recoveredBinding.resourceId).toBe(dataBinding.resourceId);
  dataBinding = recoveredBinding;
  expect((await applicationPermissions(dataItemId)).every((item) => !item.enabled)).toBe(true);
  const items = await catalog();
  expect(
    items.find((row: { packageKey: string }) => row.packageKey === 'keeco-data').selectable
  ).toBe(true);
  const db = runtime.runtime.context.sqliteDatabase;
  expect((await db.query('SELECT * FROM trusted_service_runs WHERE closed=0')).rows).toHaveLength(
    0
  );
  expect(
    (
      await db.query(
        'SELECT source_key FROM data_session_sources WHERE owner_id=? AND session_id=? ORDER BY source_key',
        [ownerId, uploadedSessionId!]
      )
    ).rows
  ).toEqual(sourceRows.rows);
  statusOnly = true;
  const run = await turn(true, uploadedSessionId, 240_000);
  expect(run.status, JSON.stringify(run.failure)).toBe('succeeded');
  const last = lastProtocolRequest()?.messages as ProtocolMessage[];
  const result = parseProtocolResult(last.filter((m) => m.role === 'tool').at(-1)!);
  expect(result.installationId).toBe(installationId);
  expect(result.sources).toHaveLength(4);
}, 270_000);

it('rejects unauthenticated and forged plugin lifecycle changes', async () => {
  const controlPath = `/api/v1/standard-plugins/installations/${dataBinding.installationId}`;
  const payload = { expectedControlVersion: dataBinding.controlVersion };
  const unauthenticated = await runtime.app.inject({
    method: 'POST',
    url: controlPath + '/disable',
    headers: { host: '127.0.0.1', origin: 'http://127.0.0.1' },
    payload
  });
  expect(unauthenticated.statusCode, unauthenticated.body).toBe(401);
  const unknown = newEntityId();
  expect((await get(`/api/v1/plugins/installations/${unknown}/permissions`)).statusCode).toBe(403);
  const missing = await post(`/api/v1/standard-plugins/installations/${unknown}/disable`, payload);
  expect(missing.statusCode, missing.body).toBe(403);
  const forgedOwner = await post(controlPath + '/disable', {
    ...payload,
    accountId: newEntityId()
  });
  expect(forgedOwner.statusCode, forgedOwner.body).toBe(400);
  expect(await preparedDataBinding()).toEqual(dataBinding);
});

it('retires every legacy lifecycle write without replacing data scope or resetting denial', async () => {
  for (const action of ['install', 'enable', 'disable']) {
    const response = await post('/api/v1/session-plugins/lifecycle', {
      packageKey: 'keeco-data',
      action,
      controlVersion: null
    });
    expect(response.statusCode, response.body).toBe(404);
  }
  expect(await preparedDataBinding()).toEqual(dataBinding);
  const item = (await catalog()).find(
    (row: { packageKey: string }) => row.packageKey === 'keeco-data'
  );
  expect(item.selectable).toBe(true);
  expect(item.lifecycle).toBeUndefined();
  const installations = (await get('/api/v1/standard-plugins/installations')).json();
  expect(
    installations
      .filter(
        (row: { revision: { packageKey: string } }) =>
          row.revision.packageKey === '@keeco/plugins/data'
      )
      .map((row: { installation: { id: string } }) => row.installation.id)
  ).toEqual([dataBinding.installationId]);
  expect(
    (await applicationPermissions(dataItemId)).find((item) => item.id === 'data.status')?.enabled
  ).toBe(false);
});

it('consumes original method-search evidence with omitted schema defaults on the native path', async () => {
  const prior = statusOnly;
  statusOnly = true;
  methodOnly = true;
  try {
    const run = await turn(false);
    expect(run.status, JSON.stringify(run.failure)).toBe('succeeded');
    const result = (await runtime.runs!.store.listNativeToolResults!(run.id)).find(
      (row) => row.tool === 'data.methods.search'
    );
    expect(
      result,
      JSON.stringify({
        native: (
          await runtime.runtime.context.sqliteDatabase.query(
            "SELECT provider_or_tool,dispatch_state,json_extract(receipt,'$.error') AS error FROM agent_call_correlations WHERE run_id=?",
            [run.id]
          )
        ).rows,
        toolMessages: lastProtocolRequest()?.messages
      })
    ).toBeDefined();
    const receipt = await runtime.runs!.store.readToolEvidence!(run.id, result!.callId);
    expect(JSON.parse(receipt!.arguments!.content)).toEqual({});
    expect(JSON.parse(receipt!.result.content)).toMatchObject({
      items: [],
      total: 0,
      nextOffset: null,
      dataSourceEvidence: {
        version: 'keeco-data-source-evidence-v2',
        coverage: 'owner-result',
        sources: []
      }
    });
    const messages = lastProtocolRequest()!.messages;
    expect(JSON.stringify(messages)).toContain('keeco-data-source-evidence-v2');
  } finally {
    methodOnly = false;
    statusOnly = prior;
  }
});

it('restores an actual archive through the native Session and preserves its source in the model input', async () => {
  const content = JSON.stringify({ format: 'keeco-data-bundle', version: 1, sources: [] });
  const upload = await runtime.app.inject({
    method: 'POST',
    url: '/api/v1/artifacts',
    headers: {
      ...headers,
      'content-type': 'application/octet-stream',
      'x-artifact-name': 'archive.json',
      'x-artifact-media-type': 'application/json'
    },
    payload: Buffer.from(content)
  });
  expect(upload.statusCode, upload.body).toBe(201);
  const artifact = upload.json();
  const prior = statusOnly;
  statusOnly = true;
  restoreArgs = { artifactId: artifact.artifactId, digest: artifact.digest };
  try {
    await setHostPluginEnabled(runtime, projectsItemId, false);
    const run = await turn(false);
    expect(run.status, JSON.stringify(run.failure)).toBe('succeeded');
    const result = (await runtime.runs!.store.listNativeToolResults!(run.id)).find(
      (row) => row.tool === 'data.workspace.restore'
    );
    expect(result, JSON.stringify(lastProtocolRequest()?.messages)).toBeDefined();
    const receipt = await runtime.runs!.store.readToolEvidence!(run.id, result!.callId);
    expect(JSON.parse(receipt!.arguments!.content)).toEqual(restoreArgs);
    const declaration = (
      await runtime.runtime.context.sqliteDatabase.query(
        'SELECT record_json FROM capability_call_declarations WHERE run_id=? AND call_id=?',
        [run.id, result!.callId]
      )
    ).rows[0]!;
    expect(JSON.parse(String(declaration.record_json))).toMatchObject({
      capability: 'data.workspace.restore',
      dependencySourceDigest: expect.any(String)
    });
    expect(JSON.parse(String(declaration.record_json)).dependencies ?? []).toEqual([]);
    expect(JSON.parse(receipt!.result.content)).toMatchObject({
      state: 'frozen',
      generationIds: [],
      dataSourceEvidence: {
        coverage: 'sources',
        sources: [
          {
            source: {
              resource: { kind: 'keeco', owner: 'data-archive', entityId: artifact.artifactId },
              digest: artifact.digest
            }
          }
        ]
      }
    });
    expect(JSON.stringify(lastProtocolRequest()?.messages)).toContain('data-archive');
  } finally {
    restoreArgs = null;
    statusOnly = prior;
    await setHostPluginEnabled(runtime, projectsItemId, true);
  }
});

it('restores an actual project archive and consumes the original receipt after new generations are allocated', async () => {
  const path = 'restore-source.txt';
  await writeFile(join(projectFolder, path), 'Original project archive content.');
  const selection = await chooseProjectFolder();
  const created = await post('/api/v1/projects/local-folder/create', {
    name: 'Restore source',
    commandKey: 'project-restore-source',
    selectionToken: selection.token
  });
  expect(created.statusCode, created.body).toBe(200);
  const prior = statusOnly;
  statusOnly = true;
  projectReadSequence = [{ name: 'data.ingest', args: { projectPath: path } }];
  try {
    const ingested = await turn(true, undefined, 25000, created.json().project.id);
    expect(ingested.status, JSON.stringify(ingested.failure)).toBe('succeeded');
    const ingest = (await runtime.runs!.store.listNativeToolResults!(ingested.id)).find(
      (row) => row.tool === 'data.ingest'
    );
    expect(ingest, JSON.stringify(protocolErrors())).toBeDefined();
    const input = await runtime.runs!.store.readToolEvidence!(ingested.id, ingest!.callId);
    const originalId = JSON.parse(input!.result.content).files[0].generationId;
    const original = (
      await runtime.runtime.context.sqliteDatabase.query(
        'SELECT g.representation,c.text FROM data_generations g JOIN data_generation_content c ON c.generation_id=g.id WHERE g.id=?',
        [originalId]
      )
    ).rows[0]!;
    const representation = {
      ...JSON.parse(String(original.representation)),
      text: String(original.text),
      columns: [],
      rows: [],
      vector: []
    };
    const upload = await runtime.app.inject({
      method: 'POST',
      url: '/api/v1/artifacts',
      headers: {
        ...headers,
        'content-type': 'application/octet-stream',
        'x-artifact-name': 'project-archive.json',
        'x-artifact-media-type': 'application/json'
      },
      payload: Buffer.from(encodeDataArchive([representation]))
    });
    expect(upload.statusCode, upload.body).toBe(201);
    const artifact = upload.json();
    const args = { artifactId: artifact.artifactId, digest: artifact.digest };
    projectReadSequence = [{ name: 'data.workspace.restore', args }];
    const restored = await turn(
      true,
      ingested.input.sessionContext!.sessionId,
      120000,
      created.json().project.id
    );
    const results = await runtime.runs!.store.listNativeToolResults!(restored.id);
    expect(
      restored.status,
      JSON.stringify({
        failure: restored.failure,
        errors: protocolErrors(),
        completedTools: results.map((row) => row.tool)
      })
    ).toBe('succeeded');
    const result = results.find((row) => row.tool === 'data.workspace.restore');
    expect(result, JSON.stringify(protocolErrors())).toBeDefined();
    const receipt = await runtime.runs!.store.readToolEvidence!(restored.id, result!.callId);
    const output = JSON.parse(receipt!.result.content);
    expect(output.state).toBe('frozen');
    expect(output.generationIds).toHaveLength(1);
    expect(output.generationIds).not.toContain(originalId);
    expect(output.dataSourceEvidence.sources).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          source: expect.objectContaining({
            resource: { kind: 'keeco', owner: 'data-archive', entityId: artifact.artifactId }
          })
        }),
        expect.objectContaining({ source: representation.source })
      ])
    );
    expect(protocolErrors()).toEqual([]);
    expect(JSON.stringify(lastProtocolRequest()?.messages)).toContain(artifact.artifactId);
  } finally {
    projectReadSequence = null;
    statusOnly = prior;
  }
}, 180000);

it('previews an actual project directory through the native Session with directory and file dependencies', async () => {
  await mkdir(join(projectFolder, 'sync-preview', 'empty'), { recursive: true });
  await writeFile(join(projectFolder, 'sync-preview', 'source.md'), 'Directory preview source.');
  await writeFile(join(projectFolder, 'sync-preview', 'skip.bin'), Buffer.from([0, 1, 2]));
  const selection = await chooseProjectFolder();
  const created = await post('/api/v1/projects/local-folder/create', {
    name: 'Directory preview',
    commandKey: 'project-directory-preview',
    selectionToken: selection.token
  });
  expect(created.statusCode, created.body).toBe(200);
  const prior = statusOnly;
  statusOnly = true;
  projectReadSequence = [
    { name: 'data.directory.sync', args: { projectPath: 'sync-preview', recursive: true } }
  ];
  try {
    const run = await turn(true, undefined, 120000, created.json().project.id);
    const results = await runtime.runs!.store.listNativeToolResults!(run.id);
    expect(
      run.status,
      JSON.stringify({
        failure: run.failure,
        errors: protocolErrors(),
        completedTools: results.map((row) => row.tool)
      })
    ).toBe('succeeded');
    const result = results.find((row) => row.tool === 'data.directory.sync');
    expect(result, JSON.stringify(protocolErrors())).toBeDefined();
    const receipt = await runtime.runs!.store.readToolEvidence!(run.id, result!.callId);
    expect(JSON.parse(receipt!.result.content)).toMatchObject({
      dryRun: true,
      sourceCount: 1,
      changes: { added: ['sync-preview/source.md'], removed: [] },
      skipped: ['sync-preview/skip.bin']
    });
    const row = (
      await runtime.runtime.context.sqliteDatabase.query(
        'SELECT record_json FROM capability_call_declarations WHERE run_id=? AND call_id=?',
        [run.id, result!.callId]
      )
    ).rows[0]!;
    const declaration = JSON.parse(String(row.record_json));
    expect(declaration.dependencySourceDigest).toEqual(expect.any(String));
    expect(
      declaration.dependencies.map((dependency: { capability: string }) => dependency.capability)
    ).toEqual(['workspace.files.list', 'workspace.files.list', 'workspace.files.read']);
    expect(protocolErrors()).toEqual([]);
  } finally {
    projectReadSequence = null;
    statusOnly = prior;
  }
}, 150000);

it('retains directory receipts across successive native directory revisions', async () => {
  await mkdir(join(projectFolder, 'sync-revisions', 'empty'), { recursive: true });
  await writeFile(
    join(projectFolder, 'sync-revisions', 'source.md'),
    'Directory revisions source.'
  );
  await writeFile(join(projectFolder, 'sync-revisions', 'skip.bin'), Buffer.from([0, 1, 2]));
  const selection = await chooseProjectFolder();
  const created = await post('/api/v1/projects/local-folder/create', {
    name: 'Directory revisions',
    commandKey: 'project-directory-revisions',
    selectionToken: selection.token
  });
  expect(created.statusCode, created.body).toBe(200);
  const prior = statusOnly;
  statusOnly = true;
  projectReadSequence = [
    {
      name: 'data.directory.sync',
      args: { projectPath: 'sync-revisions', recursive: true, dryRun: false }
    },
    {
      name: 'data.directory.sync',
      args: { projectPath: 'sync-revisions', recursive: true, dryRun: false }
    }
  ];
  try {
    const run = await turn(true, undefined, 240_000, created.json().project.id, [
      'data.directory.sync'
    ]);
    const results = await runtime.runs!.store.listNativeToolResults!(run.id);
    expect(
      run.status,
      JSON.stringify({
        failure: run.failure,
        errors: protocolErrors(),
        completedTools: results.map((row) => row.tool)
      })
    ).toBe('succeeded');
    // The ledger lists settled receipts newest first. Check each original call in execution order.
    const syncs = results.filter((row) => row.tool === 'data.directory.sync').reverse();
    expect(syncs).toHaveLength(2);
    const secondReceipt = await runtime.runs!.store.readToolEvidence!(run.id, syncs[1]!.callId);
    expect(JSON.parse(secondReceipt!.result.content)).toMatchObject({
      changes: { added: [], unchanged: ['sync-revisions/source.md'] },
      dataSourceEvidence: { directory: { before: { revision: 1 }, after: { revision: 2 } } }
    });
    const receipt = await runtime.runs!.store.readToolEvidence!(run.id, syncs[0]!.callId);
    expect(JSON.parse(receipt!.result.content)).toMatchObject({
      dryRun: false,
      state: 'frozen',
      dataSourceEvidence: {
        version: 'keeco-data-source-evidence-v3',
        coverage: 'directory',
        directory: { before: { revision: 0 }, after: { revision: 1 } }
      },
      sourceCount: 1,
      changes: { added: ['sync-revisions/source.md'], removed: [] },
      skipped: ['sync-revisions/skip.bin']
    });
    for (const call of syncs) {
      const row = (
        await runtime.runtime.context.sqliteDatabase.query(
          'SELECT record_json FROM capability_call_declarations WHERE run_id=? AND call_id=?',
          [run.id, call.callId]
        )
      ).rows[0]!;
      const declaration = JSON.parse(String(row.record_json));
      expect(declaration.dependencySourceDigest).toEqual(expect.any(String));
      expect(
        declaration.dependencies.map((dependency: { capability: string }) => dependency.capability)
      ).toEqual(['workspace.files.list', 'workspace.files.list', 'workspace.files.read']);
    }
    expect(protocolErrors()).toEqual([]);
  } finally {
    projectReadSequence = null;
    statusOnly = prior;
  }
}, 270_000);
