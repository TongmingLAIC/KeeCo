import { buildBrowserClient } from './helpers/build-browser-client.js';
import { randomBytes, createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { mkdtemp, mkdir, writeFile, readFile, rm, readdir } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { stringify } from 'yaml';
import { tmpdir } from 'node:os';
import { expect, it } from 'vitest';
import { configSchema } from '@keeco/config';
import { startPersonalLocal } from './helpers/warm-personal-local.js';

it('imports a private Skill + stdio package and displays its isolated session result after restart', async () => {
  const root = await mkdtemp(join(tmpdir(), 'keeco-agentplugins-mixed-'));
  const desktopMode = process.env.KEECO_TEST_AGENT_PLUGIN_DESKTOP === '1';
  const evidence = desktopMode
    ? '.local/agentplugins-desktop-acceptance'
    : '.local/agentplugins-acceptance';
  await mkdir(evidence, { recursive: true });
  let host: Awaited<ReturnType<typeof startPersonalLocal>> | undefined;
  let browser: import('playwright').Browser | undefined;
  let desktop: import('playwright').ElectronApplication | undefined;
  let desktopPage: import('playwright').Page | undefined;
  let inspected: import('playwright').Page | undefined;
  const seen: unknown[] = [];
  const readPrompt = '读取 portable-echo 技能的说明';
  const pageErrors: string[] = [];
  const report: Record<string, unknown> = {
    passed: false,
    cleaned: false,
    pageErrors,
    desktop: desktopMode,
    installedPackage: false
  };
  const wire = createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    const body = JSON.parse(Buffer.concat(chunks).toString());
    seen.push(body);
    const tool = body.tools?.find((t: { function: { description?: string } }) =>
      t.function.description?.includes('Echo portable plugin')
    );
    const called = (name: string) =>
      body.messages?.some((m: { tool_calls?: { function: { name: string } }[] }) =>
        m.tool_calls?.some((c) => c.function.name === name)
      );
    const result = tool && called(tool.function.name);
    const call = JSON.stringify(body.messages).includes(readPrompt)
      ? body.tools?.length && !called('skill_read')
        ? { name: 'skill_read', arguments: JSON.stringify({ name: 'portable-echo' }) }
        : null
      : tool && !result
        ? { name: tool.function.name, arguments: JSON.stringify({ value: 'portable-skill-echo' }) }
        : !tool && body.tools?.length
          ? {
              name: 'tools_load',
              arguments: JSON.stringify({ query: 'Echo portable plugin' })
            }
          : null;
    if (body.stream) {
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      const delta = call
        ? {
            tool_calls: [
              { index: 0, id: 'portable-call-' + call.name, type: 'function', function: call }
            ]
          }
        : { content: 'portable-skill-echo 已通过标准插件返回' };
      response.end(
        `data: ${JSON.stringify({ choices: [{ index: 0, delta, finish_reason: null }] })}\n\ndata: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: call ? 'tool_calls' : 'stop' }], usage: { prompt_tokens: 15, completion_tokens: 8, total_tokens: 23 } })}\n\ndata: [DONE]\n\n`
      );
    } else {
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(
        JSON.stringify({
          choices: [
            { message: { role: 'assistant', content: '标准插件隔离验收' }, finish_reason: 'stop' }
          ]
        })
      );
    }
  });
  await new Promise<void>((resolve) => wire.listen(0, '127.0.0.1', resolve));
  const socket = createServer();
  await new Promise<void>((resolve) => socket.listen(0, '127.0.0.1', resolve));
  const port = (socket.address() as { port: number }).port;
  await new Promise<void>((resolve) => socket.close(() => resolve()));
  const origin = `http://127.0.0.1:${port}`;
  const config = configSchema.parse({
    server: { port },
    personal: {
      dataRoot: join(root, 'data'),
      admissionRuns: true,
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
      cookieName: `mixed_${randomBytes(6).toString('hex')}`
    },
    logging: { level: 'silent' }
  });
  const key = randomBytes(32);
  const assets = join(root, 'client');
  const options = {
    staticRoot: assets,
    admissionRuns: true,
    hostKey: {
      id: 'mixed-isolated',
      state: async () => 'available' as const,
      current: async () => ({ keyId: 'mixed-isolated', key }),
      historical: async () => null,
      close: async () => {}
    }
  };
  const startHost = async () => {
    if (!desktopMode) {
      host = await startPersonalLocal(config, options);
      return;
    }
    const { _electron } = await import('playwright');
    await mkdir(join(root, 'data'), { recursive: true });
    await writeFile(join(root, 'data', 'config.yaml'), stringify(config), { mode: 0o600 });
    desktop = await _electron.launch({
      executablePath: resolve('node_modules/electron/dist/Electron.app/Contents/MacOS/Electron'),
      args: [
        resolve('apps/desktop'),
        '--node-binary',
        process.execPath,
        '--data-root',
        join(root, 'data'),
        '--user-data-dir=' + join(root, 'browser'),
        '--no-tray',
        '--acceptance'
      ],
      env: { ...process.env, NODE_OPTIONS: '', ELECTRON_RUN_AS_NODE: '' },
      timeout: 60000
    });
    desktopPage = await desktop.firstWindow();
    await desktopPage.waitForURL((url) => url.origin === origin, { timeout: 60000 });
    await expect
      .poll(async () => (await desktopPage!.request.get(origin + '/api/v1/me')).ok(), {
        timeout: 20000
      })
      .toBe(true);
  };
  const closeHost = async () => {
    if (desktop) {
      await desktop.close();
      desktop = undefined;
    } else await host?.close();
  };
  try {
    buildBrowserClient(assets);
    await startHost();
    const boot = desktopMode
      ? {
          token: (await desktopPage!.context().cookies()).find(
            (cookie) => cookie.name === config.identity.cookieName
          )!.value
        }
      : await host!.owners.bootstrap({ ip: '127.0.0.1', userAgent: 'isolated-mixed' });
    const headers = {
      host: `127.0.0.1:${port}`,
      origin,
      cookie: `${config.identity.cookieName}=${boot.token}`
    };
    const call = async (method: 'GET' | 'POST', url: string, payload?: object, status = 200) => {
      const result = await fetch(origin + url, {
        method,
        headers: { ...headers, 'content-type': 'application/json' },
        ...(payload ? { body: JSON.stringify(payload) } : {})
      });
      const body = await result.text();
      expect(result.status, body).toBe(status);
      return JSON.parse(body);
    };
    const instruction =
      'PORTABLE_SKILL_INSTRUCTION: Use the approved echo tool to return portable-skill-echo.';
    const script = `import {Server} from ${JSON.stringify(import.meta.resolve('@modelcontextprotocol/server'))};
import {serveStdio} from ${JSON.stringify(import.meta.resolve('@modelcontextprotocol/server/stdio'))};
import {appendFileSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
if(process.cwd()!==process.env.PLUGIN_ROOT || process.env.PUBLIC_CONFIG!==process.env.PLUGIN_ROOT+'/settings.json' || process.argv[2]!==process.env.PLUGIN_DATA || process.env.HOME || process.env.SECRET_TOKEN!=='isolated-stdio-secret')process.exit(9);
writeFileSync(join(process.env.PLUGIN_DATA,'pid'),String(process.pid));
serveStdio(()=>{const server=new Server({name:'portable-mixed',version:'1.0.0'},{capabilities:{tools:{}}});
server.setRequestHandler('tools/list',async()=>({tools:[{name:'echo',description:'Echo portable plugin',inputSchema:{type:'object',properties:{value:{type:'string'}},required:['value']}}]}));
server.setRequestHandler('tools/call',async(request)=>{appendFileSync(join(process.env.PLUGIN_DATA,'calls.jsonl'),JSON.stringify(request.params)+'\\n');return {content:[{type:'text',text:request.params.arguments.value}]};});return server;});`;
    const bundle = (version = '1.0.0') => [
      {
        path: 'plugin.json',
        content: JSON.stringify({
          $schema: 'https://agent-plugins.org/schemas/1.0.0/plugin.schema.json',
          name: 'portable-mixed',
          version
        })
      },
      {
        path: 'skills/portable-echo/SKILL.md',
        content: `---\nname: portable-echo\ndescription: Portable echo verification\n---\n${instruction}`
      },
      {
        path: 'mcp.json',
        content: JSON.stringify({
          $schema: 'https://agent-plugins.org/schemas/1.0.0/mcp.schema.json',
          mcpServers: {
            local: {
              type: 'stdio',
              command: 'node',
              args: ['${PLUGIN_ROOT}/server.mjs', '${PLUGIN_DATA}'],
              env: { PUBLIC_CONFIG: '${PLUGIN_ROOT}/settings.json' },
              cwd: '${PLUGIN_ROOT}'
            }
          }
        })
      },
      { path: 'settings.json', content: '{}' },
      { path: 'server.mjs', content: script }
    ];
    const packageFiles = (version: string) =>
      bundle(version).map(({ path, content }) => ({
        path,
        contentBase64: Buffer.from(content).toString('base64')
      }));
    let page: import('playwright').Page;
    if (desktopPage) page = desktopPage;
    else {
      const { chromium } = await import('playwright');
      browser = await chromium.launch({ headless: true });
      const context = await browser.newContext({ viewport: { width: 1440, height: 1080 } });
      await context.addCookies([
        { name: config.identity.cookieName, value: boot.token, url: origin }
      ]);
      page = await context.newPage();
    }
    inspected = page;
    page.setDefaultTimeout(10000);
    page.on('pageerror', (error) => pageErrors.push(error.message));
    expect(await call('GET', '/api/v1/standard-plugins/capabilities')).toEqual({
      import: true,
      catalog: true
    });
    const initial = await call('POST', '/api/v1/standard-plugins/imports', {
      idempotencyKey: 'mixed-import',
      files: packageFiles('1.0.0')
    });
    const installed = await call('POST', '/api/v1/standard-plugins/installations', {
      idempotencyKey: 'mixed-install',
      packageId: initial.revision.packageId
    });
    const id = installed.id as string;
    await call(
      'POST',
      '/api/v1/mcp/approvals',
      {
        installationId: id,
        componentId: 'mcp:local',
        packageDigest: initial.revision.digest,
        expectedRevision: null,
        url: '',
        addresses: [],
        allowPrivateNetwork: false,
        tools: ['echo'],
        headers: {},
        environment: { SECRET_TOKEN: 'isolated-stdio-secret' }
      },
      201
    );
    const enabled = await call('POST', `/api/v1/standard-plugins/installations/${id}/enable`, {
      expectedControlVersion: installed.controlVersion
    });
    expect(enabled.observedState).toBe('active');
    const catalog = await call('GET', '/api/v1/session-plugins');
    const selection = catalog.items.find(
      (item: { cordisDocument?: { product: { packageKey: string } } }) =>
        item.cordisDocument?.product.packageKey === 'portable-mixed'
    )?.selection;
    expect(selection?.operations).toEqual(['mcp:local#echo']);
    const skill = (await call('GET', '/api/v1/skill/standard-packages')).data.find(
      (item: { packageKey: string }) => item.packageKey === 'portable-mixed'
    );
    expect(skill.availability).toBe('published');
    expect(skill.publicationDigest).toMatch(/^sha256:/);
    const provider = (
      await call(
        'POST',
        '/api/v1/model-providers?scope=own',
        {
          providerKey: 'mixed',
          name: '隔离模型',
          baseUrl: `http://127.0.0.1:${(wire.address() as { port: number }).port}/v1`,
          apiKey: 'test-only'
        },
        201
      )
    ).data;
    const model = (
      await call(
        'POST',
        '/api/v1/models?scope=own',
        {
          providerId: provider.id,
          modelId: 'mixed',
          name: '隔离模型',
          upstreamModelId: 'mixed',
          protocol: 'openai.chat'
        },
        201
      )
    ).data;
    await call('POST', '/api/self/v1/models/default', { defaultModelId: model.id });
    const capabilities = (await call('GET', '/api/v1/account/permission-activity')).capabilities;
    expect(capabilities).toContainEqual(
      expect.objectContaining({
        id: 'mcp.portable-mixed.mcp:local.echo',
        registered: true
      })
    );
    const submit = async (body: object, status = 202) => {
      const draft = await call('POST', '/api/v1/session-drafts', {}, 201);
      return call(
        'POST',
        '/api/v1/session-inputs',
        { submissionToken: draft.submissionToken, kind: 'advance', ...body },
        status
      );
    };
    const run = async (
      body: object = { text: '使用所选插件返回 portable-skill-echo', plugins: [selection] }
    ) => {
      const accepted = await submit(body);
      await expect
        .poll(
          async () => {
            const session = await call('GET', `/api/v1/sessions/${accepted.sessionId}`);
            const runId = session.session.mainRunId;
            if (!runId) return undefined;
            const { approvals } = await call('GET', `/api/v1/runs/${runId}/approvals`);
            const approval = approvals.find(
              (row: { actionable: boolean; capabilityId: string }) =>
                row.actionable && row.capabilityId === 'mcp.portable-mixed.mcp:local.echo'
            );
            if (approval) {
              expect(approval.arguments).toEqual({ value: 'portable-skill-echo' });
              await call('POST', `/api/v1/runs/${runId}/approvals/${approval.callId}`, {
                decision: 'approved',
                requestDigest: approval.requestDigest
              });
            }
            const value = (await call('GET', '/api/v1/runs/' + session.session.mainRunId)).run;
            return value?.status === 'failed' ? JSON.stringify(value) : value?.status;
          },
          { timeout: 25000 }
        )
        .toBe('succeeded');
      return accepted.sessionId as string;
    };
    // The Agent finds a plugin's own skills; a caller cannot pin one.
    await submit(
      {
        text: readPrompt,
        skills: [{ skillId: skill.skillId, revisionId: skill.revisionId }]
      },
      422
    );
    await run({ text: readPrompt });
    expect(JSON.stringify(seen)).toContain(instruction);
    seen.length = 0;
    await run({ text: readPrompt, plugins: [selection] });
    expect(JSON.stringify(seen)).toContain(instruction);
    const sessionId = await run();
    const runtimeRoot = join(root, 'data', 'plugin-runtime');
    const installationDirectory = join(runtimeRoot, (await readdir(runtimeRoot))[0]!);
    const callsFile = join(installationDirectory, 'data', 'calls.jsonl');
    expect((await readFile(callsFile, 'utf8')).trim().split('\n')).toHaveLength(1);
    await page.goto(`${origin}/session/${sessionId}`);
    await page
      .getByText('portable-skill-echo 已通过标准插件返回', { exact: true })
      .first()
      .waitFor();
    await page.screenshot({ path: `${evidence}/mixed-session.png`, fullPage: true });
    expect(selection.installationId).toBe(id);
    await closeHost();
    await startHost();
    if (desktopPage) {
      page = desktopPage;
      inspected = page;
      page.on('pageerror', (error) => pageErrors.push(error.message));
    }
    expect(
      (await call('GET', '/api/v1/skill/standard-packages')).data.find(
        (item: { packageKey: string }) => item.packageKey === 'portable-mixed'
      ).publicationDigest
    ).toBe(skill.publicationDigest);
    await run();
    expect((await readFile(callsFile, 'utf8')).trim().split('\n')).toHaveLength(2);
    if (desktopMode) await page.goto(`${origin}/session/${sessionId}`);
    await page.reload();
    await page
      .getByText('portable-skill-echo 已通过标准插件返回', { exact: true })
      .first()
      .waitFor();
    const before = await call('GET', `/api/v1/standard-plugins/installations/${id}`);
    const imported = await call('POST', '/api/v1/standard-plugins/imports', {
      idempotencyKey: 'mixed-upgrade',
      expectedHeadDigest: before.revision.digest,
      files: packageFiles('1.1.0')
    });
    await call('POST', `/api/v1/standard-plugins/installations/${id}/upgrade`, {
      expectedControlVersion: before.installation.controlVersion,
      targetPackageId: imported.revision.packageId
    });
    let snapshot = await call('GET', `/api/v1/standard-plugins/installations/${id}`);
    const approval = {
      installationId: id,
      componentId: 'mcp:local',
      packageDigest: snapshot.revision.digest,
      expectedRevision: null,
      url: '',
      addresses: [],
      allowPrivateNetwork: false,
      tools: ['echo'],
      headers: {},
      environment: { SECRET_TOKEN: 'isolated-stdio-secret' }
    };
    await call('POST', '/api/v1/mcp/approvals', approval, 201);
    await call('POST', `/api/v1/standard-plugins/installations/${id}/enable`, {
      expectedControlVersion: snapshot.installation.controlVersion
    });
    const upgraded = (await call('GET', '/api/v1/session-plugins')).items.find(
      (item: { selection?: { installationId: string } }) => item.selection?.installationId === id
    ).selection;
    await run({ text: '使用所选插件返回 portable-skill-echo', plugins: [upgraded] });
    expect((await readFile(callsFile, 'utf8')).trim().split('\n')).toHaveLength(3);
    const approvalRow = (await call('GET', '/api/v1/mcp/approvals')).data.find(
      (item: { packageDigest: string }) => item.packageDigest === imported.revision.digest
    );
    await call('POST', '/api/v1/mcp/approvals/revoke', {
      installationId: id,
      componentId: 'mcp:local',
      packageDigest: imported.revision.digest,
      expectedRevision: approvalRow.revision
    });
    await call('POST', '/api/v1/session-plugins/compose', { plugins: [upgraded] }, 422);
    snapshot = await call('GET', `/api/v1/standard-plugins/installations/${id}`);
    await call('POST', `/api/v1/standard-plugins/installations/${id}/disable`, {
      expectedControlVersion: snapshot.installation.controlVersion
    });
    expect(
      (await call('GET', '/api/v1/skill/standard-packages')).data.find(
        (item: { packageId: string }) => item.packageId === imported.revision.packageId
      ).availability
    ).toBe('package-only');
    const after = await call('GET', '/api/v1/session-plugins');
    expect(
      after.items.find(
        (item: { selection?: { installationId: string } }) => item.selection?.installationId === id
      )
    ).toBeUndefined();
    const pid = Number(await readFile(join(installationDirectory, 'data', 'pid'), 'utf8'));
    expect(() => process.kill(pid, 0)).toThrow();
    expect(pageErrors).toEqual([]);
    Object.assign(report, {
      passed: true,
      sessionId,
      installationId: id,
      skillRevisionId: skill.revisionId,
      actualCalls: 3,
      restart: true,
      upgradePreservesData: true,
      disableReleasesProcess: true,
      approvalRevocationBlocks: true,
      model: 'deterministic HTTP protocol fixture'
    });
  } catch (error) {
    report.error = String(error);
    await writeFile(`${evidence}/model-requests.json`, JSON.stringify(seen, null, 2));
    if (inspected && !inspected.isClosed()) {
      await inspected.screenshot({ path: `${evidence}/failure.png`, fullPage: true });
      await writeFile(`${evidence}/failure.txt`, await inspected.locator('body').innerText());
    }
    throw error;
  } finally {
    await browser?.close();
    await closeHost();
    wire.closeAllConnections();
    await new Promise<void>((resolve) => wire.close(() => resolve()));
    if (desktopMode) {
      await writeFile(
        evidence + '/backend.log',
        await readFile(join(root, 'data/logs/backend.log'), 'utf8').catch(() => '')
      );
      const name =
        'KeeCo Acceptance ' +
        createHash('sha256').update(join(root, 'data')).digest('hex').slice(0, 16) +
        ' Safe Storage';
      const result = spawnSync('security', ['delete-generic-password', '-s', name], {
        encoding: 'utf8'
      });
      expect([0, 44]).toContain(result.status);
    }
    await rm(root, { recursive: true, force: true });
    report.cleaned = true;
    await writeFile(`${evidence}/report.json`, JSON.stringify(report, null, 2));
  }
}, 240000);
