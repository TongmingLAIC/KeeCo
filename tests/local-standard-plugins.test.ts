import { buildBrowserClient } from './helpers/build-browser-client.js';
import { configSchema } from '@keeco/config';
import { standardMcpPluginKey } from '@keeco/protocol-mcp';
import { randomBytes } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { startPersonalLocal as startColdPersonalLocal } from '../apps/api/src/local-entry.js';
import { startPersonalLocal } from './helpers/warm-personal-local.js';
import { loopbackPeer } from './fixtures/mcp-installed/helpers.js';
import { expectedToolApprovals } from './fixtures/expected-tool-approvals.js';
import { invokeNativePeerTool } from './helpers/native-peer-tool.js';

let inspectedPage: import('playwright').Page | undefined;
const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  const failures: unknown[] = [];
  try {
    if (inspectedPage && !inspectedPage.isClosed()) {
      await mkdir('.local/harness-system-audit', { recursive: true });
      await inspectedPage.screenshot({
        path: '.local/harness-system-audit/sqlite-mcp-browser-latest.png',
        fullPage: true
      });
      await writeFile(
        '.local/harness-system-audit/sqlite-mcp-browser-latest.txt',
        await inspectedPage.locator('body').innerText()
      );
    }
  } catch (error) {
    failures.push(error);
  } finally {
    inspectedPage = undefined;
    for (const close of cleanup.splice(0).reverse()) {
      try {
        await close();
      } catch (error) {
        failures.push(error);
      }
    }
  }
  if (failures.length) throw new AggregateError(failures, 'SQLite MCP test cleanup failed');
});

it('uses native installation, MCP approval and lifecycle on SQLite and resumes ownership after restart', async () => {
  const root = await mkdtemp(join(tmpdir(), 'keeco-standard-local-'));
  cleanup.push(() => rm(root, { recursive: true, force: true }));
  const peer = await loopbackPeer();
  cleanup.push(() => peer.close());
  let nextOperation = 'echo';
  let executionApprovals = expectedToolApprovals([]);
  const wireApprovalNames = new Map<string, string>();
  // Deterministic wire adapter exercises discovery, dispatch and approval
  // protocol only; this suite is not evidence of real model behavior.
  const modelRequests: unknown[] = [];
  const modelWire = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    const body = JSON.parse(Buffer.concat(chunks).toString());
    modelRequests.push({
      stream: body.stream === true,
      tools: body.tools?.map((tool: { function: { name: string } }) => tool.function.name),
      results: body.messages
        ?.filter((message: { role: string }) => message.role === 'tool')
        .slice(-2)
        .map((message: { tool_call_id?: string; content?: string }) => ({
          id: message.tool_call_id,
          content: message.content?.slice(0, 800)
        }))
    });
    const directTool = body.tools?.find(
      (t: {
        function: { description?: string; parameters?: { properties?: { value?: unknown } } };
      }) =>
        nextOperation === 'echo'
          ? t.function.description?.includes('Echo the value') &&
            t.function.parameters?.properties?.value
          : (t.function as { name?: string }).name?.endsWith('confirm')
    );
    const targetName = `mcp.local-echo.mcp:remote.${nextOperation}`;
    const loadedTarget = body.messages?.some(
      (m: { role: string; content?: string }) =>
        m.role === 'tool' && m.content?.includes(targetName)
    );
    const callTool = body.tools?.find(
      (t: { function: { name?: string } }) => t.function.name === 'tools_call'
    );
    const hasResult = body.messages?.some(
      (m: { role: string; tool_call_id?: string }) =>
        m.role === 'tool' && m.tool_call_id === `fixture-mcp-${nextOperation}`
    );
    const discovery = body.tools?.find(
      (t: { function: { name: string } }) => t.function.name === 'tools_load'
    );
    const chosen = !hasResult && (directTool ?? (loadedTarget ? callTool : undefined) ?? discovery);
    const toolCalls = chosen
      ? [
          {
            index: 0,
            id:
              directTool || chosen === callTool
                ? `fixture-mcp-${nextOperation}`
                : `fixture-discovery-${nextOperation}`,
            type: 'function',
            function: {
              name: chosen.function.name,
              arguments: JSON.stringify(
                directTool
                  ? nextOperation === 'echo'
                    ? { value: 'isolated echo result' }
                    : {}
                  : chosen === callTool
                    ? {
                        name: targetName,
                        arguments: nextOperation === 'echo' ? { value: 'isolated echo result' } : {}
                      }
                    : { query: nextOperation === 'echo' ? 'Echo the value' : 'confirm' }
              )
            }
          }
        ]
      : undefined;
    const call = toolCalls?.[0]?.function;
    const targetWireName = targetName.replace(/[^A-Za-z0-9_-]/g, '_');
    const callArguments = call ? (JSON.parse(call.arguments) as Record<string, unknown>) : null;
    const expectedName =
      call?.name === 'tools_call'
        ? wireApprovalNames.get(targetWireName)
        : call && wireApprovalNames.get(call.name);
    if (call && expectedName)
      executionApprovals.observe({
        name: expectedName,
        arguments: JSON.stringify(
          call.name === 'tools_call' ? (callArguments?.arguments ?? {}) : callArguments
        )
      });
    if (!body.stream) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          choices: [
            {
              message: {
                role: 'assistant',
                content: toolCalls ? null : '本地插件协议检查',
                ...(toolCalls ? { tool_calls: toolCalls } : {})
              },
              finish_reason: toolCalls ? 'tool_calls' : 'stop'
            }
          ],
          usage: { prompt_tokens: 5, completion_tokens: 3, total_tokens: 8 }
        })
      );
      return;
    }
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    const delta = toolCalls ? { tool_calls: toolCalls } : { content: 'MCP 协议检查已完成' };
    res.end(
      `data: ${JSON.stringify({ choices: [{ index: 0, delta, finish_reason: null }] })}\n\ndata: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: toolCalls ? 'tool_calls' : 'stop' }], usage: { prompt_tokens: 50, completion_tokens: 15, total_tokens: 65 } })}\n\ndata: [DONE]\n\n`
    );
  });
  await new Promise<void>((done) => modelWire.listen(0, '127.0.0.1', done));
  cleanup.push(async () => {
    modelWire.closeAllConnections();
    await new Promise<void>((done) => modelWire.close(() => done()));
  });
  const key = randomBytes(32);
  const socket = createServer();
  await new Promise<void>((done) => socket.listen(0, '127.0.0.1', done));
  const port = (socket.address() as { port: number }).port;
  await new Promise<void>((done) => socket.close(() => done()));
  const origin = `http://127.0.0.1:${port}`;
  const config = configSchema.parse({
    server: { port },
    mcp: { discovery: [{ name: 'Independent echo', url: peer.url }] },
    personal: {
      dataRoot: join(root, 'data'),
      externalAgents: {
        codex: null,
        claudeCode: null,
        opencode: null,
        zcode: null,
        workbuddy: null
      }
    },
    artifacts: { directory: join(root, 'attachments') },
    identity: {
      mode: 'local-default',
      localOrigin: origin,
      cookieName: `mcp_${randomBytes(6).toString('hex')}`
    },
    logging: { level: 'silent' }
  });
  const assets = join(root, 'client');
  buildBrowserClient(assets);
  const frameworkHome = join(root, 'home');
  await mkdir(join(frameworkHome, '.codex'), { recursive: true });
  await writeFile(
    join(frameworkHome, '.codex/config.toml'),
    '[mcp_servers.registry_check]\ncommand="ignored"\nargs=["hidden-argument"]\n'
  );
  const options = {
    userTerminalHome: frameworkHome,
    staticRoot: assets,
    localMcpListeners: async () => [peer.url],
    admissionRuns: true,
    hostKey: {
      id: 'isolated-mcp',
      state: async () => 'available' as const,
      current: async () => ({ keyId: 'isolated-mcp', key }),
      historical: async () => null,
      close: async () => {}
    }
  };
  let host = await startColdPersonalLocal(config, options);
  cleanup.push(() => host.close());
  const boot = await host.owners.bootstrap({ ip: '127.0.0.1', userAgent: 'isolated-mcp' });
  const headers = {
    host: `127.0.0.1:${port}`,
    origin,
    cookie: `${config.identity.cookieName}=${boot.token}`
  };
  const call = async (method: 'GET' | 'POST', url: string, payload?: unknown, expected = 200) => {
    const result = await host.app.inject({
      method,
      url,
      headers,
      ...(payload === undefined ? {} : { payload: payload as never })
    });
    expect(result.statusCode, result.body).toBe(expected);
    return result.json();
  };
  expect(
    (
      await host.app.inject({
        url: '/api/v1/mcp/approvals',
        headers: { host: headers.host, origin: headers.origin }
      })
    ).statusCode
  ).toBe(401);
  expect(await call('GET', '/api/v1/standard-plugins/capabilities')).toEqual({
    import: true,
    catalog: true
  });
  const registry = async () => (await call('GET', '/api/v1/standard-plugins/mcp-registry')).entries;
  expect(await registry()).not.toContainEqual(
    expect.objectContaining({ packageKey: '@keeco/plugins/todos' })
  );
  await call('GET', '/api/v1/personal-todos', undefined, 409);
  expect(await registry()).toEqual(
    expect.arrayContaining([
      { kind: 'discovered', role: 'client', name: 'Independent echo', url: peer.url },
      expect.objectContaining({
        kind: 'embedded',
        role: 'server-and-client',
        name: 'LinkeeMem',
        tools: ['memory.read', 'memory.write']
      })
    ])
  );
  const controls = '/api/v1/runtime-plugins/controls';
  const memoryKey = 'keeco.memory';
  const memoryControl = (await call('GET', controls)).entries.find(
    (entry: { key: string }) => entry.key === memoryKey
  );
  const stopped = await call('POST', controls, {
    key: memoryKey,
    expectedRevision: memoryControl.revision,
    enabled: false,
    idempotencyKey: 'registry-stop'
  });
  const externalOnly = await registry();
  expect(externalOnly).not.toContainEqual(expect.objectContaining({ serviceKey: memoryKey }));
  expect(externalOnly).toContainEqual({
    kind: 'discovered',
    role: 'client',
    name: 'Independent echo',
    url: peer.url
  });
  await call('POST', controls, {
    key: memoryKey,
    expectedRevision: stopped.revision,
    enabled: true,
    idempotencyKey: 'registry-start'
  });
  const files = [
    {
      path: 'plugin.json',
      contentBase64: Buffer.from(
        JSON.stringify({
          $schema: 'https://agent-plugins.org/schemas/1.0.0/plugin.schema.json',
          name: 'local-echo',
          version: '1.0.0'
        })
      ).toString('base64')
    },
    {
      path: 'mcp.json',
      contentBase64: Buffer.from(
        JSON.stringify({
          $schema: 'https://agent-plugins.org/schemas/1.0.0/mcp.schema.json',
          mcpServers: { remote: { type: 'streamable-http', url: peer.url } }
        })
      ).toString('base64')
    }
  ];
  const imported = await call('POST', '/api/v1/standard-plugins/imports', {
    idempotencyKey: 'local-import',
    files
  });
  const installedResponse = await host.app.inject({
    method: 'POST',
    url: '/api/v1/standard-plugins/installations',
    headers: { ...headers, 'idempotency-key': 'install-local' },
    payload: { packageId: imported.revision.packageId, idempotencyKey: 'install-local' }
  });
  expect(installedResponse.statusCode, installedResponse.body).toBe(200);
  const id = installedResponse.json().id as string;
  const connectedComponents = async () =>
    (await call('GET', '/api/v1/standard-plugins/installations?inventory=mcp')).find(
      (row: { installation: { id: string } }) => row.installation.id === id
    ).connectedComponentIds;
  expect(await connectedComponents()).toEqual([]);
  await call('GET', `/api/v1/standard-plugins/installations/${id}`);
  await call(
    'POST',
    '/api/v1/mcp/approvals',
    {
      installationId: id,
      componentId: 'mcp:remote',
      packageDigest: imported.revision.digest,
      expectedRevision: null,
      url: peer.url,
      addresses: ['127.0.0.1'],
      allowPrivateNetwork: true,
      tools: ['echo', 'confirm'],
      headers: { Authorization: 'Bearer isolated-secret' }
    },
    201
  );
  const approvals = await call('GET', '/api/v1/mcp/approvals');
  expect(JSON.stringify(approvals)).not.toContain('isolated-secret');
  const activate = () =>
    host.app.inject({
      method: 'POST',
      url: `/api/v1/standard-plugins/installations/${id}/enable`,
      headers: { ...headers, 'idempotency-key': 'local-enable' },
      payload: { expectedControlVersion: 1 }
    });
  const activated = await activate();
  expect(activated.statusCode, activated.body).toBe(200);
  expect(activated.json().observedState).toBe('active');
  expect(await connectedComponents()).toEqual(['mcp:remote']);
  const registered = await registry();
  expect(registered).toContainEqual(
    expect.objectContaining({
      kind: 'connection',
      role: 'client',
      installationId: id,
      componentId: 'mcp:remote',
      connected: true
    })
  );
  expect(registered).not.toContainEqual(
    expect.objectContaining({ kind: 'discovered', url: peer.url })
  );
  let snapshot = await call('GET', `/api/v1/standard-plugins/installations/${id}`);
  expect(snapshot.installation.observedState).toBe('active');
  let catalog = await call('GET', '/api/v1/session-plugins');
  expect(
    catalog.items.some(
      (item: { selection?: { installationId?: string } }) => item.selection?.installationId === id
    )
  ).toBe(true);
  const ownedBefore = peer.lists;
  await host.close();
  host = await startColdPersonalLocal(config, options);
  expect(peer.lists).toBeGreaterThan(ownedBefore);
  const installReplay = await host.app.inject({
    method: 'POST',
    url: '/api/v1/standard-plugins/installations',
    headers: { ...headers, 'idempotency-key': 'install-local' },
    payload: { packageId: imported.revision.packageId, idempotencyKey: 'install-local' }
  });
  expect(installReplay.statusCode, installReplay.body).toBe(200);
  expect(installReplay.json().id).toBe(id);
  catalog = await call('GET', '/api/v1/session-plugins');
  expect(
    catalog.items.some(
      (item: { selection?: { installationId?: string } }) => item.selection?.installationId === id
    )
  ).toBe(true);
  const selected = catalog.items.find(
    (item: { selection?: { installationId?: string } }) => item.selection?.installationId === id
  ).selection;
  expect(selected.operations).toEqual(
    ['echo', 'whoami', 'hang', 'error', 'confirm', 'unapproved'].map((name) => 'mcp:remote#' + name)
  );
  await call('POST', '/api/v1/session-plugins/compose', { plugins: [selected] });
  const endpoint = modelWire.address();
  if (!endpoint || typeof endpoint === 'string') throw new Error('model port missing');
  const provider = await call(
    'POST',
    '/api/v1/model-providers?scope=own',
    {
      providerKey: 'isolated-mcp',
      name: '隔离模型',
      baseUrl: `http://127.0.0.1:${endpoint.port}/v1`,
      apiKey: 'isolated-model-key'
    },
    201
  );
  const model = await call(
    'POST',
    '/api/v1/models?scope=own',
    {
      providerId: provider.data.id,
      modelId: 'mcp-model',
      name: '隔离模型',
      upstreamModelId: 'mcp-model',
      protocol: 'openai.chat'
    },
    201
  );
  await call('POST', '/api/self/v1/models/default', { defaultModelId: model.data.id });
  const permissions = await call('GET', '/api/v1/account/permission-activity');
  const prefix = `mcp.${imported.revision.packageKey}.`;
  const capabilities = permissions.capabilities.filter((c: { id: string }) =>
    c.id.startsWith(prefix)
  );
  expect(capabilities.map((entry: { id: string }) => entry.id).sort()).toEqual(
    selected.operations.map((operation: string) => prefix + operation.replace('#', '.')).sort()
  );
  const scriptedIds = capabilities
    .map((capability: { id: string }) => capability.id)
    .filter((id: string) => /[.](echo|confirm)$/.test(id));
  expect(scriptedIds).toHaveLength(2);
  for (const id of scriptedIds)
    wireApprovalNames.set(id.replace(/[^A-Za-z0-9_-]/g, '_'), id.replaceAll('.', '_'));
  executionApprovals = expectedToolApprovals(scriptedIds);
  const draft = await call('POST', '/api/v1/session-drafts', {}, 201);
  const submitted = await call(
    'POST',
    '/api/v1/session-inputs',
    {
      submissionToken: draft.submissionToken,
      kind: 'advance',
      text: '用插件 echo 返回 isolated echo result',
      plugins: [selected]
    },
    202
  );
  await expect
    .poll(
      async () => {
        const session = await call('GET', `/api/v1/sessions/${submitted.sessionId}`);
        const run = session.session.mainRunId
          ? await host.runs!.store.getRun(session.session.mainRunId)
          : null;
        if (run) await executionApprovals.answer(call, run.id);
        return run?.status === 'succeeded'
          ? run.status
          : JSON.stringify({
              status: run?.status,
              failure: run?.failure,
              requests: modelRequests.slice(-2)
            });
      },
      { timeout: 20_000 }
    )
    .toBe('succeeded');
  expect(peer.calls, JSON.stringify(modelRequests)).toEqual([
    { name: 'echo', arguments: { value: 'isolated echo result' } }
  ]);
  const activity = await call('GET', '/api/v1/standard-plugins/mcp-registry');
  expect(activity.outbound).toContainEqual(
    expect.objectContaining({ tool: 'echo', state: 'succeeded', runId: expect.any(String) })
  );
  expect(JSON.stringify(activity.outbound)).not.toContain('isolated echo result');
  const { chromium } = await import('playwright');
  const browser = await chromium.launch({ headless: true });
  cleanup.push(() => browser.close());
  const context = await browser.newContext();
  await context.addCookies([{ name: config.identity.cookieName, value: boot.token, url: origin }]);
  const page = await context.newPage();
  inspectedPage = page;
  page.setDefaultTimeout(10_000);
  await page.goto(origin + '/market/mcp');
  await page.getByRole('button', { name: '添加 MCP', exact: true }).click();
  await page.getByRole('menuitem', { name: '从本机客户端发现', exact: true }).click();
  await page.getByRole('textbox', { name: '搜索MCP' }).fill('Codex');
  await page.getByRole('button', { name: 'Codex · 授权并检测' }).click();
  await page
    .getByRole('listitem')
    .filter({ hasText: 'registry_check' })
    .getByText(/stdio/)
    .waitFor();
  expect(await page.locator('body').innerText()).not.toContain('hidden-argument');
  await page.getByRole('textbox', { name: '搜索MCP' }).fill('');
  await page.getByRole('button', { name: '返回目录', exact: true }).click();
  await page.getByText('尚未登记 MCP 服务', { exact: true }).waitFor();
  expect(await page.getByRole('listitem').filter({ hasText: 'LinkeeMem' }).count()).toBe(0);
  expect(await page.getByRole('listitem').filter({ hasText: '待办' }).count()).toBe(0);
  // Plugin-owned services keep their sharing controls inside the owning plugin.
  await page.goto(origin + '/market/plugins?plugin=linkeemem');
  await page.getByRole('button', { name: '启动服务端' }).click();
  await expect
    .poll(
      async () => (await call('GET', '/api/v1/standard-plugins/builtins/memory/server')).state,
      {
        timeout: 90_000
      }
    )
    .toBe('running');
  await page.getByRole('button', { name: /^管理共享/ }).click();
  await page.getByRole('checkbox', { name: '个人记忆 读取' }).check();
  await page.getByRole('button', { name: '仅授权' }).click();
  await page.getByRole('heading', { name: 'Codex 已获授权' }).waitFor();
  await page.getByRole('button', { name: '完成', exact: true }).click();
  await page.waitForURL((url) => url.searchParams.get('panel') === null);
  // Resolve the expiring MCP input while it is still fresh; unrelated plugin
  // management above can take long enough to outlive the input request.
  nextOperation = 'confirm';
  executionApprovals.reset();
  const confirmDraft = await call('POST', '/api/v1/session-drafts', {}, 201);
  const confirming = await call(
    'POST',
    '/api/v1/session-inputs',
    {
      submissionToken: confirmDraft.submissionToken,
      kind: 'advance',
      text: '用插件 confirm 确认',
      plugins: [selected]
    },
    202
  );
  await expect
    .poll(
      async () => {
        const session = await call('GET', `/api/v1/sessions/${confirming.sessionId}`);
        if (session.session.mainRunId)
          await executionApprovals.answer(call, session.session.mainRunId);
        return peer.calls.some((item) => item.name === 'confirm');
      },
      { timeout: 20_000 }
    )
    .toBe(true);
  await page.goto(`${origin}/session/${confirming.sessionId}`);
  await page.getByText('插件需要补充信息', { exact: true }).waitFor({ timeout: 30_000 });
  await page.getByRole('combobox', { name: 'answer', exact: true }).click();
  await page.getByText('yes', { exact: true }).last().click();
  await page.getByRole('button', { name: '提交补充信息', exact: true }).click();
  await expect
    .poll(
      async () => {
        const session = await call('GET', `/api/v1/sessions/${confirming.sessionId}`);
        const run = await host.runs!.store.getRun(session.session.mainRunId);
        if (run?.status === 'failed')
          return `failed (${run.failure?.code ?? 'unknown'}): ${run.failure?.message ?? 'no details'}`;
        return run?.status;
      },
      { timeout: 20_000 }
    )
    .toBe('succeeded');
  expect(peer.calls.map((c) => c.name)).toEqual(['echo', 'confirm', 'confirm']);
  await mkdir('.local/harness-system-audit', { recursive: true });
  await page.screenshot({
    path: '.local/harness-system-audit/sqlite-mcp-conversation-input.png',
    fullPage: true
  });
  inspectedPage = undefined;
  await browser.close();

  await host.close();
  host = await startColdPersonalLocal(config, options);
  expect(await registry()).toContainEqual(
    expect.objectContaining({
      kind: 'connection',
      installationId: id,
      componentId: 'mcp:remote',
      connected: true
    })
  );
  expect(peer.calls).toHaveLength(3);
  await call('POST', '/api/v1/session-plugins/compose', {
    plugins: [{ ...selected, controlVersion: selected.controlVersion + 1 }]
  });
  await call(
    'POST',
    '/api/v1/session-plugins/compose',
    {
      plugins: [
        { ...selected, versionPolicy: 'pinned', controlVersion: selected.controlVersion + 1 }
      ]
    },
    422
  );
  expect(modelRequests.length).toBeGreaterThan(1);
  await call('POST', '/api/v1/mcp/approvals/revoke', {
    installationId: id,
    componentId: 'mcp:remote',
    packageDigest: imported.revision.digest,
    expectedRevision: approvals.data[0].revision
  });
  catalog = await call('GET', '/api/v1/session-plugins');
  expect(
    catalog.items.find(
      (item: { cordisDocument?: { product: { packageKey: string } } }) =>
        item.cordisDocument?.product.packageKey === 'local-echo'
    )?.selection
  ).toBeUndefined();
  expect(peer.calls).toHaveLength(3);
  expect(await registry()).toContainEqual(
    expect.objectContaining({
      kind: 'connection',
      installationId: id,
      componentId: 'mcp:remote',
      connected: false
    })
  );
  expect(await connectedComponents()).toEqual([]);
  await call('POST', '/api/v1/session-plugins/compose', { plugins: [selected] }, 422);
  snapshot = await call('GET', `/api/v1/standard-plugins/installations/${id}`);
  await call('POST', `/api/v1/standard-plugins/installations/${id}/disable`, {
    expectedControlVersion: snapshot.installation.controlVersion
  });
  snapshot = await call('GET', `/api/v1/standard-plugins/installations/${id}`);
  const staleActivation = await activate();
  expect(staleActivation.statusCode, staleActivation.body).toBe(409);
  expect(
    (await call('GET', `/api/v1/standard-plugins/installations/${id}`)).installation
  ).toMatchObject({
    observedState: 'installed_disabled',
    controlVersion: snapshot.installation.controlVersion
  });
  const nextFiles = files.map((file) =>
    file.path === 'plugin.json'
      ? {
          ...file,
          contentBase64: Buffer.from(
            JSON.stringify({
              $schema: 'https://agent-plugins.org/schemas/1.0.0/plugin.schema.json',
              name: 'local-echo',
              version: '2.0.0'
            })
          ).toString('base64')
        }
      : file
  );
  const next = await call('POST', '/api/v1/standard-plugins/imports', {
    idempotencyKey: 'local-import-v2',
    expectedHeadDigest: imported.revision.digest,
    files: nextFiles
  });
  const stale = await host.app.inject({
    method: 'POST',
    url: `/api/v1/standard-plugins/installations/${id}/upgrade`,
    headers,
    payload: { expectedControlVersion: 1, targetPackageId: next.revision.packageId }
  });
  expect(stale.statusCode).toBe(409);
  snapshot = await call('POST', `/api/v1/standard-plugins/installations/${id}/upgrade`, {
    expectedControlVersion: snapshot.installation.controlVersion,
    targetPackageId: next.revision.packageId
  });
  expect(snapshot.id).toBe(id);
  snapshot = await call('GET', `/api/v1/standard-plugins/installations/${id}`);
  await call(
    'POST',
    '/api/v1/mcp/approvals',
    {
      installationId: id,
      componentId: 'mcp:remote',
      packageDigest: next.revision.digest,
      expectedRevision: null,
      url: peer.url,
      addresses: ['127.0.0.1'],
      allowPrivateNetwork: true,
      tools: ['echo'],
      headers: {},
      preserveCredentials: true
    },
    409
  );
  await call(
    'POST',
    '/api/v1/mcp/approvals',
    {
      installationId: id,
      componentId: 'mcp:remote',
      packageDigest: next.revision.digest,
      expectedRevision: null,
      url: peer.url,
      addresses: ['127.0.0.1'],
      allowPrivateNetwork: true,
      tools: ['echo'],
      headers: {}
    },
    201
  );
  snapshot = await call('POST', `/api/v1/standard-plugins/installations/${id}/enable`, {
    expectedControlVersion: snapshot.installation.controlVersion
  });
  expect(snapshot.observedState).toBe('active');
  await call('POST', '/api/v1/session-plugins/compose', { plugins: [selected] });
  await call(
    'POST',
    '/api/v1/session-plugins/compose',
    { plugins: [{ ...selected, versionPolicy: 'pinned' }] },
    422
  );
}, 300_000);

it('uses the SQLite host allowlist and sealed environment for a real stdio MCP child and disposes the catalog probe before revocation', async () => {
  const { readFile } = await import('node:fs/promises');
  const root = await mkdtemp(join(tmpdir(), 'keeco-mcp-stdio-local-'));
  cleanup.push(() => rm(root, { recursive: true, force: true }));
  const pidFile = join(root, 'child.pid');
  const entry = join(root, 'approved.mjs');
  await writeFile(
    entry,
    `import {writeFileSync} from 'node:fs';import {serveStdio} from ${JSON.stringify(import.meta.resolve('@modelcontextprotocol/server/stdio'))};import {fixtureServer} from ${JSON.stringify(new URL('./fixtures/mcp-host/server.mjs', import.meta.url).href)};if(process.env.MCP_TEST_STDIO!=='sealed-only'||process.env.HOME)process.exit(9);writeFileSync(${JSON.stringify(pidFile)},String(process.pid));serveStdio(()=>fixtureServer());`
  );
  const key = randomBytes(32);
  const config = configSchema.parse({
    personal: {
      dataRoot: join(root, 'data'),
      externalAgents: {
        codex: null,
        claudeCode: null,
        opencode: null,
        zcode: null,
        workbuddy: null
      }
    },
    artifacts: { directory: join(root, 'attachments') },
    identity: {
      mode: 'local-default',
      localOrigin: 'http://127.0.0.1',
      cookieName: `mcp_stdio_${randomBytes(6).toString('hex')}`
    },
    mcp: { executables: [{ id: 'isolated-stdio', entry: process.execPath, args: [entry] }] },
    logging: { level: 'silent' }
  });
  const host = await startPersonalLocal(config, {
    admissionRuns: true,
    hostKey: {
      id: 'stdio-test',
      state: async () => 'available' as const,
      current: async () => ({ keyId: 'stdio-test', key }),
      historical: async () => null,
      close: async () => {}
    }
  });
  cleanup.push(() => host.close());
  const boot = await host.owners.bootstrap({ ip: '127.0.0.1', userAgent: 'isolated-stdio' });
  const headers = {
    host: '127.0.0.1',
    origin: 'http://127.0.0.1',
    cookie: `${config.identity.cookieName}=${boot.token}`
  };
  const call = async (method: 'GET' | 'POST', url: string, payload?: unknown, status = 200) => {
    const result = await host.app.inject({
      method,
      url,
      headers,
      ...(payload === undefined ? {} : { payload: payload as never })
    });
    expect(result.statusCode, result.body).toBe(status);
    return result.json();
  };
  const files = [
    {
      path: 'plugin.json',
      contentBase64: Buffer.from(
        JSON.stringify({
          $schema: 'https://agent-plugins.org/schemas/1.0.0/plugin.schema.json',
          name: 'local-stdio',
          version: '1.0.0'
        })
      ).toString('base64')
    },
    {
      path: 'mcp.json',
      contentBase64: Buffer.from(
        JSON.stringify({
          $schema: 'https://agent-plugins.org/schemas/1.0.0/mcp.schema.json',
          mcpServers: {
            stdio: { type: 'stdio', command: 'isolated-stdio' }
          }
        })
      ).toString('base64')
    }
  ];
  const imported = await call('POST', '/api/v1/standard-plugins/imports', {
    idempotencyKey: 'stdio-import',
    files
  });
  const installed = await call('POST', '/api/v1/standard-plugins/installations', {
    packageId: imported.revision.packageId,
    idempotencyKey: 'stdio-install'
  });
  const id = installed.id;
  await call(
    'POST',
    '/api/v1/mcp/approvals',
    {
      installationId: id,
      componentId: 'mcp:stdio',
      packageDigest: imported.revision.digest,
      expectedRevision: null,
      url: '',
      addresses: [],
      allowPrivateNetwork: false,
      tools: ['echo/a:b.c'],
      headers: {},
      environment: { MCP_TEST_STDIO: 'sealed-only' }
    },
    201
  );
  const enabled = await call('POST', `/api/v1/standard-plugins/installations/${id}/enable`, {
    expectedControlVersion: installed.controlVersion
  });
  expect(enabled.observedState).toBe('active');
  const child = Number(await readFile(pidFile, 'utf8'));
  expect(Number.isInteger(child) && child > 0 && child !== process.pid).toBe(true);
  expect(() => process.kill(child, 0)).toThrow();
  const catalog = await call('GET', '/api/v1/session-plugins');
  const installedSelection = catalog.items.find(
    (item: { selection?: { installationId?: string } }) => item.selection?.installationId === id
  )?.selection;
  expect(installedSelection?.operations).toEqual(
    ['echo/a:b.c', 'confirm', 'progress', 'hang', 'error'].map((name) => 'mcp:stdio#' + name)
  );
  const creator = catalog.items.find(
    (item: { packageKey: string }) => item.packageKey === 'agent-creator'
  );
  const capability = 'agent_creator_catalog';
  let catalogRunId = '';
  await invokeNativePeerTool(
    { runtime: host, headers, plugins: [{ ...creator.selection, operations: [capability] }] },
    capability,
    {},
    (runId) => {
      catalogRunId = runId;
    }
  );
  const [receipt] = await host.runs!.store.listNativeToolResults!(catalogRunId, [capability]);
  expect(receipt?.value).toMatchObject({
    resources: {
      execution: {
        plugins: expect.arrayContaining([installedSelection]),
        tools: expect.arrayContaining([
          expect.objectContaining({
            id: `plugin.${standardMcpPluginKey(imported.revision.packageKey, 'mcp:stdio')}`
          })
        ])
      }
    }
  });
  await call('POST', '/api/v1/mcp/approvals/revoke', {
    installationId: id,
    componentId: 'mcp:stdio',
    packageDigest: imported.revision.digest,
    expectedRevision: 1
  });
  expect(() => process.kill(child, 0)).toThrow();
  const after = await call('GET', '/api/v1/session-plugins');
  expect(
    after.items.some(
      (item: { selection?: { installationId?: string } }) => item.selection?.installationId === id
    )
  ).toBe(false);
});
