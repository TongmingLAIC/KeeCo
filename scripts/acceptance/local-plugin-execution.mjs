import './reject-simulated-model-acceptance.mjs';
// Historical checks only: the scripted model protocol below is disabled.
// Every business record, attachment and credential lives under a disposable root.
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createServer } from 'node:http';
import { chromium } from 'playwright';
import { configSchema } from '@keeco/config';
import { newEntityId } from '@keeco/ids';
import { ProviderCredentialResolver } from '@keeco/model-gateway';
import { startPersonalLocal } from '../../apps/api/dist/local-entry.js';
import { checkLocalOffice } from './local-office-checks.mjs';
import { checkLocalRealtime } from './local-realtime-checks.mjs';
import { checkLocalProduct } from './local-product-checks.mjs';
import { checkLocalFiles } from './local-file-checks.mjs';

const root = await mkdtemp(join(tmpdir(), 'keeco-plugin-app-'));
const artifacts = resolve('.local/local-plugin-acceptance');
await mkdir(artifacts, { recursive: true });
const report = {
  isolated: true,
  provider: 'loopback protocol fixture (no cloud/model service)',
  checks: [],
  pageErrors: [],
  cleaned: false
};
const check = (name) => {
  report.checks.push(name);
  console.log(`PASS ${name}`);
};
const hosts = [];
let browser;
const seen = [];
let scenario;
const provider = createServer(async (req, res) => {
  try {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString());
    assert.equal(req.headers.authorization, 'Bearer isolated-test-key');
    seen.push(body);
    const step = scenario?.steps[0];
    const delta = step
      ? {
          role: 'assistant',
          tool_calls: [
            {
              index: 0,
              id: `fixture-call-${seen.length}`,
              type: 'function',
              function: {
                name: step.id.replaceAll('.', '_'),
                arguments: JSON.stringify(
                  typeof step.args === 'function' ? step.args(body) : (step.args ?? {})
                )
              }
            }
          ]
        }
      : { role: 'assistant', content: '本地工具任务已完成。' };
    if (step)
      assert.ok(
        body.tools?.some((t) => t.function?.name === step.id.replaceAll('.', '_')),
        `Tool not discovered: ${step.id}; available=${JSON.stringify(body.tools?.map((t) => t.function?.name))}`
      );
    if (step) scenario.steps.shift();
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    for (const choice of [
      { index: 0, delta, finish_reason: null },
      { index: 0, delta: {}, finish_reason: step ? 'tool_calls' : 'stop' }
    ])
      res.write(
        `data: ${JSON.stringify({ id: 'protocol-fixture', object: 'chat.completion.chunk', model: 'local-wire', choices: [choice] })}\n\n`
      );
    res.end('data: [DONE]\n\n');
  } catch (error) {
    report.fixtureError = String(error);
    res.writeHead(500);
    res.end(String(error));
  }
});
await new Promise((done) => provider.listen(0, '127.0.0.1', done));
const providerOrigin = `http://127.0.0.1:${provider.address().port}`;
let formSubmissions = 0;
const site = createServer(async (req, res) => {
  if (req.url === '/submit') {
    formSubmissions++;
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end('<h1>任务登记成功</h1><p>交付编号 LOCAL-42</p>');
    return;
  }
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
  res.end(
    '<h1>本地验收资料</h1><p>项目截止日期：2026-10-31</p><form action="/submit" method="post"><button>登记任务</button></form>'
  );
});
await new Promise((done) => site.listen(0, '127.0.0.1', done));
const siteOrigin = `http://127.0.0.1:${site.address().port}`;
const freePort = async () => {
  const s = createServer();
  await new Promise((done) => s.listen(0, '127.0.0.1', done));
  const port = s.address().port;
  await new Promise((done) => s.close(done));
  return port;
};
const request = async (host, path, data, options = {}) => {
  const res = await fetch(`${host.origin}${path}`, {
    method: data === undefined ? 'GET' : 'POST',
    headers: {
      origin: host.origin,
      cookie: host.cookie ?? '',
      'content-type': 'application/json',
      ...options.headers
    },
    ...(data === undefined ? {} : { body: JSON.stringify(data) })
  });
  const body = await res.json();
  assert.equal(res.status, options.status ?? 200, `${path}: ${JSON.stringify(body)}`);
  return body;
};
const boot = async (host) => {
  host.runtime = await startPersonalLocal(host.config, {
    admissionRuns: true,
    hostKey: host.vault,
    staticRoot: resolve('dist/client')
  });
  const res = await fetch(`${host.origin}/api/v1/auth/local-default`, {
    method: 'POST',
    headers: {
      origin: host.origin,
      'content-type': 'application/json',
      'x-keeco-local-bootstrap': '1',
      'x-keeco-local-proof': host.runtime.issueLocalBootstrapProof()
    },
    body: '{}'
  });
  assert.equal(res.status, 200, await res.clone().text());
  host.cookie = res.headers.get('set-cookie').split(';')[0];
  host.me = await request(host, '/api/v1/me');
};
const makeHost = async (name) => {
  const port = await freePort();
  const origin = `http://127.0.0.1:${port}`;
  const key = randomBytes(32);
  const host = {
    name,
    origin,
    vault: {
      id: name,
      state: async () => 'available',
      current: async () => ({ keyId: name, key }),
      historical: async () => null,
      close: async () => {}
    },
    config: configSchema.parse({
      browserUse: {
        launchRoot: join(root, 'browser'),
        headless: true,
        devServices: [
          { host: '127.0.0.1', port: site.address().port, label: 'isolated-acceptance' }
        ]
      },
      server: { port },
      identity: {
        mode: 'local-default',
        localOrigin: origin,
        cookieName: `acceptance_${name}_${randomBytes(6).toString('hex')}`
      },
      personal: { dataRoot: join(root, name) },
      artifacts: { directory: join(root, `${name}-attachments`) },
      logging: { level: 'warn' }
    })
  };
  hosts.push(host);
  await boot(host);
  return host;
};
const seedModel = async (host) => {
  const catalog = host.runtime.runtime.context.personalLocalModelCatalog.catalog;
  const providerId = newEntityId(),
    modelId = newEntityId(),
    tenantId = host.me.tenantId;
  await catalog.createProvider({
    id: providerId,
    tenantId,
    providerKey: 'local-wire',
    name: '隔离联调模型',
    baseUrl: providerOrigin,
    credentialRef: new ProviderCredentialResolver(await host.runtime.secrets.box()).seal(
      'isolated-test-key'
    ),
    rpmLimit: null,
    tpmLimit: null,
    spendLimitMicros: null,
    status: 'active',
    ownerUserId: null
  });
  await catalog.createModel({
    id: modelId,
    tenantId,
    providerId,
    ownerUserId: null,
    modelId: 'local-wire',
    legacyModelIds: [],
    upstreamModelId: 'local-wire',
    upstreamModelName: null,
    baseModelName: null,
    name: { zh: '隔离联调模型' },
    modelVendor: null,
    modelTypes: ['chat'],
    modelFeatures: [],
    protocolCapabilities: null,
    webSearchEnabled: false,
    contextLength: null,
    maxOutputTokens: null,
    modelSource: null,
    pricing: null,
    status: 'enabled'
  });
  await catalog.createManualRoute({
    tenantId,
    modelCatalogId: modelId,
    providerId,
    upstreamModelId: 'local-wire',
    priority: 100,
    weight: 100,
    complianceTags: [],
    protocolCapabilities: null,
    protocol: 'openai.chat',
    status: 'enabled'
  });
};
const until = async (name, fn, timeout = 20000) => {
  const end = Date.now() + timeout;
  let last;
  while (Date.now() < end) {
    last = await fn();
    if (last) return last;
    await new Promise((done) => setTimeout(done, 100));
  }
  throw new Error(`Timed out: ${name}; ${JSON.stringify(last)}`);
};
const settled = async (host, runId) =>
  until(`run ${runId}`, async () => {
    const run = await host.runtime.runs.store.getRun(runId);
    if (run?.status === 'failed') throw new Error(`Run failed: ${JSON.stringify(run)}`);
    return run?.status === 'succeeded' ? run : null;
  });

const lastTool = (body) => {
  const result = body.messages.filter((m) => m.role === 'tool').at(-1);
  assert.ok(result, 'model must receive tool evidence');
  const text =
    typeof result.content === 'string'
      ? result.content
      : result.content.map((b) => b.text ?? '').join('');
  try {
    return JSON.parse(text);
  } catch {
    return { text };
  }
};
const execute = async (
  host,
  steps,
  text = '请用项目工具完成任务。',
  projectId,
  documentReferences,
  rejectTool
) => {
  scenario = { steps: [...steps] };
  const draft = await request(host, '/api/v1/session-drafts', {}, { status: 201 });
  const accepted = await request(
    host,
    '/api/v1/session-inputs',
    {
      submissionToken: draft.submissionToken,
      kind: 'advance',
      text,
      executionOptions: { approvalMode: rejectTool ? 'always_ask' : 'full_access' },
      ...(documentReferences ? { documentReferences } : {}),
      ...(projectId ? { projectId } : {})
    },
    { status: 202 }
  );
  const sessionId = accepted.sessionId;
  const runId = await until(
    'tool run binding',
    async () => (await request(host, `/api/v1/sessions/${sessionId}`)).session.mainRunId
  );
  if (rejectTool) {
    const approval = await until(rejectTool + ' approval', async () => {
      const { approvals } = await request(host, `/api/v1/runs/${runId}/approvals`);
      return approvals.find((item) => item.actionable && item.capabilityId === rejectTool);
    });
    await request(host, `/api/v1/runs/${runId}/approvals/${encodeURIComponent(approval.callId)}`, {
      decision: 'rejected',
      requestDigest: approval.requestDigest
    });
  }
  const run = await settled(host, runId);
  assert.equal(scenario.steps.length, 0);
  return { sessionId, runId, run };
};
try {
  const host = await makeHost('tools');
  await seedModel(host);
  await checkLocalProduct({ host, request, check });
  await checkLocalFiles({ host, request, check });
  const initial = await request(host, '/api/v1/account/permission-activity');
  assert.ok(initial.capabilities.some((c) => c.id === 'project.create' && c.registered));
  check('local_plugin_catalog_contains_project_tools');
  const officeRestart = await checkLocalOffice({
    host,
    execute,
    lastTool,
    seen,
    request,
    check
  });
  const project = (
    await request(host, '/api/v1/projects', {
      name: '本地插件任务',
      description: '只用隔离数据',
      commandKey: 'plugin-project'
    })
  ).project;
  const doc = await request(
    host,
    '/api/v1/plugins/deployment%3Akeeco.office.office/tools/create',
    { input: { title: '项目要求', format: 'markdown' } },
    { headers: { 'idempotency-key': 'source-create' } }
  );
  assert.ok(doc.documentId, JSON.stringify(doc));
  await request(
    host,
    '/api/v1/plugins/deployment%3Akeeco.office.office/tools/transact',
    {
      input: {
        documentId: doc.documentId,
        commands: [
          {
            type: 'patchSourceRange',
            startCharacter: 0,
            endCharacter: 1,
            expectedText: '\n',
            replacement: '# 项目要求\n交付内容：登记任务，并保存交付编号。\n'
          }
        ]
      }
    },
    { headers: { 'idempotency-key': 'source-edit' } }
  );
  assert.ok(
    (await request(host, '/api/v1/files?type=document')).data.some((d) => d.id === doc.documentId)
  );
  check('existing_office_plugin_creates_durable_document_and_picker_discovers_it');
  let material;
  await execute(
    host,
    [
      {
        id: 'tools.load',
        args: {
          names: [
            'project.materials.add',
            'project.materials.list',
            'session.resource.read',
            'workspace.files.write'
          ]
        }
      },
      { id: 'project.materials.add', args: { projectId: project.id, documentId: doc.documentId } },
      {
        id: 'project.materials.list',
        args: (body) => {
          material = lastTool(body).material;
          assert.ok(material?.id, JSON.stringify(lastTool(body)));
          return { projectId: project.id };
        }
      },
      { id: 'session.resource.read', args: { materialId: 'placeholder' } },
      {
        id: 'workspace.files.write',
        args: (body) => {
          assert.match(lastTool(body).text, /登记任务/);
          return { path: 'requirements.md', content: lastTool(body).text, expectedVersion: 0 };
        }
      }
    ].map((step) =>
      step.id === 'session.resource.read'
        ? { ...step, args: () => ({ materialId: material.id }) }
        : step
    ),
    '读取项目资料并保存到项目文件。',
    project.id
  );
  const file = await request(
    host,
    `/api/v1/projects/${project.id}/files/entry?path=requirements.md`
  );
  assert.match(file.text, /登记任务/);
  check('agent_adds_lists_reads_pinned_material_and_writes_project_file');
  await execute(
    host,
    [
      {
        id: 'tools.load',
        args: {
          names: [
            'workspace.files.read',
            'workspace.files.edit',
            'workspace.files.search',
            'workspace.files.list',
            'workspace.files.write',
            'workspace.files.remove'
          ]
        }
      },
      { id: 'workspace.files.read', args: { path: 'requirements.md' } },
      {
        id: 'workspace.files.edit',
        args: (body) => ({
          path: 'requirements.md',
          oldString: '交付内容',
          newString: '验收目标',
          expectedVersion: lastTool(body).file.version
        })
      },
      {
        id: 'workspace.files.search',
        args: (body) => {
          assert.equal(lastTool(body).replacements, 1);
          return { query: '验收目标' };
        }
      },
      {
        id: 'workspace.files.list',
        args: (body) => {
          assert.ok(lastTool(body).hits.length);
          return {};
        }
      },
      {
        id: 'workspace.files.write',
        args: { path: 'temporary.txt', content: '临时文件', expectedVersion: 0 }
      },
      {
        id: 'workspace.files.remove',
        args: (body) => ({ path: 'temporary.txt', expectedVersion: lastTool(body).file.version })
      }
    ],
    '修改项目文件、搜索并清理临时文件。',
    project.id
  );
  assert.equal(lastTool(seen.at(-1)).lifecycle, 'deleted');
  await request(
    host,
    `/api/v1/projects/${project.id}/files/write`,
    { path: 'requirements.md', content: '陈旧覆盖', expectedVersion: 1 },
    { status: 409 }
  );
  await request(
    host,
    `/api/v1/projects/${project.id}/files/write`,
    { path: '../outside.txt', content: '越界', expectedVersion: 0 },
    { status: 400 }
  );
  check('file_tools_edit_search_list_remove_and_preserve_version_path_boundaries');
  let observation;
  await execute(
    host,
    [
      {
        id: 'tools.load',
        args: {
          names: [
            'browser.open',
            'browser.act',
            'browser.read',
            'browser.observe',
            'browser.close',
            'workspace.files.write'
          ]
        }
      },
      { id: 'browser.open', args: { url: siteOrigin } },
      {
        id: 'browser.act',
        args: (body) => {
          const result = lastTool(body);
          assert.equal(result.opened, true, JSON.stringify(result));
          observation = result.observation;
          const nodes = observation.parts.flatMap((p) => p.nodes ?? []);
          const node = nodes.find((n) => JSON.stringify(n).includes('登记任务'));
          assert.ok(node, JSON.stringify(observation));
          return {
            action: {
              kind: 'activate',
              target: {
                observationId: observation.observationId,
                revision: observation.revision,
                targetRef: node.ref
              }
            }
          };
        }
      },
      {
        id: 'browser.read',
        args: (body) => {
          assert.ok(!lastTool(body).error, JSON.stringify(lastTool(body)));
          return {};
        }
      },
      {
        id: 'workspace.files.write',
        args: (body) => {
          assert.match(lastTool(body).text, /LOCAL-42/);
          return { path: 'delivery.md', content: lastTool(body).text, expectedVersion: 0 };
        }
      },
      {
        id: 'browser.close',
        args: (body) => {
          assert.ok(lastTool(body).file, JSON.stringify(lastTool(body)));
          return {};
        }
      }
    ],
    '按资料要求在本地网页登记任务，并保存交付编号。',
    project.id
  );
  assert.equal(formSubmissions, 1);
  assert.equal(lastTool(seen.at(-1)).closed, true, JSON.stringify(lastTool(seen.at(-1))));
  assert.match(
    (await request(host, `/api/v1/projects/${project.id}/files/entry?path=delivery.md`)).text,
    /LOCAL-42/
  );
  check('real_chromium_tool_click_changes_local_site_and_result_is_saved_to_project');
  await execute(
    host,
    [
      { id: 'tools.load', args: { names: ['browser.open'] } },
      { id: 'browser.open', args: { url: siteOrigin } }
    ],
    '保留一个浏览器连接以验证重启恢复。',
    project.id
  );
  const restartResource = lastTool(seen.at(-1)).resourceId;
  assert.ok(restartResource);
  await checkLocalRealtime({ host, resourceId: restartResource, request, until, check });
  assert.equal(formSubmissions, 2);
  await execute(
    host,
    [
      { id: 'tools.load', args: { names: ['workspace.files.write'] } },
      {
        id: 'workspace.files.write',
        args: { path: 'denied.txt', content: '禁止', expectedVersion: 0 }
      }
    ],
    '校验拒绝文件写入审批。',
    project.id,
    undefined,
    'workspace.files.write'
  );
  assert.match(JSON.stringify(lastTool(seen.at(-1))), /denied|允许|授权|permission/i);
  await request(host, `/api/v1/projects/${project.id}/files/entry?path=denied.txt`, undefined, {
    status: 404
  });
  check('rejected_session_approval_blocks_real_write');
  await execute(
    host,
    [
      { id: 'tools.load', args: { names: ['browser.open'] } },
      {
        id: 'browser.open',
        args: { url: siteOrigin }
      }
    ],
    '校验拒绝打开浏览器的审批。',
    project.id,
    undefined,
    'browser.open'
  );
  assert.match(JSON.stringify(lastTool(seen.at(-1))), /denied|允许|授权|permission/i);
  assert.equal(formSubmissions, 2);
  check('rejected_session_approval_blocks_new_browser_resource');
  const foreign = await makeHost('other');
  await request(foreign, `/api/v1/projects/${project.id}/files`, undefined, { status: 403 });
  assert.equal((await request(foreign, '/api/v1/files?type=document')).data.length, 0);
  check('foreign_owner_cannot_discover_documents_or_project_files');
  await host.runtime.close();
  host.runtime = null;
  await boot(host);
  await officeRestart();
  assert.match(
    (await request(host, `/api/v1/projects/${project.id}/files/entry?path=delivery.md`)).text,
    /LOCAL-42/
  );
  assert.equal(
    (await request(host, `/api/v1/projects/${project.id}/materials`)).materials[0].id,
    material.id
  );
  assert.ok(
    (await request(host, '/api/v1/files?type=document')).data.some((d) => d.id === doc.documentId)
  );
  const interaction = JSON.parse(
    String(
      (
        await host.runtime.runtime.context.sqliteDatabase.query(
          'SELECT state FROM interaction_state WHERE id=1'
        )
      ).rows[0].state
    )
  );
  const stoppedResource = interaction.resources.find(([id]) => id === restartResource)?.[1];
  assert.equal(stoppedResource.status, 'unavailable');
  assert.equal(stoppedResource.statusReason, 'local_host_restarted');
  assert.equal(formSubmissions, 2);
  check('restart_fences_old_browser_without_replaying_web_effects');
  check('restart_preserves_documents_materials_and_files');
  const afterRestart = await execute(
    host,
    [
      {
        id: 'tools.load',
        args: { names: ['session.resource.read', 'workspace.files.read'] }
      },
      { id: 'session.resource.read', args: { materialId: material.id } },
      {
        id: 'workspace.files.read',
        args: (body) => {
          assert.match(lastTool(body).text, /登记任务/);
          return { path: 'delivery.md' };
        }
      }
    ],
    '重启后读取资料和交付文件。',
    project.id
  );
  assert.match(lastTool(seen.at(-1)).text, /LOCAL-42/);
  check('agent_reads_durable_material_and_file_after_restart');
  await execute(
    host,
    [
      { id: 'tools.load', args: { names: ['project.sessions.search'] } },
      { id: 'project.sessions.search', args: { query: '重启后读取', limit: 10 } }
    ],
    '检索同项目之前的资料任务。',
    project.id
  );
  assert.ok(
    lastTool(seen.at(-1)).hits.some(
      (hit) => hit.sessionId === afterRestart.sessionId && hit.excerpt.includes('重启后读取')
    )
  );
  check('project_search_reads_owned_message_facts');
  browser = await chromium.launch({ headless: true });
  const page = await browser.newPage({ viewport: { width: 1600, height: 1000 } });
  page.on('pageerror', (e) => report.pageErrors.push(e.message));
  page.on('response', async (r) => {
    if (r.url().includes('/api/') && r.status() >= 400) {
      (report.responses ??= []).push({
        url: r.url(),
        status: r.status(),
        body: await r.text().catch(() => '')
      });
    }
  });
  await page.goto(`${host.origin}/session/${afterRestart.sessionId}`, {
    waitUntil: 'domcontentloaded'
  });
  await page.getByText('本地工具任务已完成。', { exact: false }).first().waitFor();
  await page.getByRole('button', { name: '选择执行权限' }).click();
  await page.getByRole('menuitemradio', { name: /变更前确认/ }).click();
  scenario = {
    steps: [
      { id: 'tools.load', args: { names: ['workspace.files.write'] } },
      {
        id: 'workspace.files.write',
        args: { path: 'ui-delivery.txt', content: '由会话页面发起并实际保存', expectedVersion: 0 }
      }
    ]
  };
  const sent = page.waitForResponse(
    (r) => r.url().endsWith('/api/v1/session-inputs') && r.request().method() === 'POST'
  );
  await page
    .getByRole('textbox')
    .first()
    .fill('请把“由会话页面发起并实际保存”写入项目文件 ui-delivery.txt。');
  await page.getByRole('button', { name: '发送', exact: true }).click();
  const submitted = await sent;
  assert.equal(submitted.status(), 202, await submitted.text());
  const uiRun = await until('UI tool run', async () => {
    const id = (await request(host, `/api/v1/sessions/${afterRestart.sessionId}`)).session
      .mainRunId;
    return id && id !== afterRestart.runId ? id : null;
  });
  await page.getByRole('button', { name: '仅本次允许', exact: true }).click();
  await settled(host, uiRun);
  assert.equal(
    (await request(host, `/api/v1/projects/${project.id}/files/entry?path=ui-delivery.txt`)).text,
    '由会话页面发起并实际保存'
  );
  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.getByText('本地工具任务已完成。', { exact: false }).first().waitFor();
  await page.getByText('本地工具任务已完成。', { exact: false }).nth(1).waitFor();
  await until(
    'UI task settled',
    async () => !(await page.getByRole('button', { name: '停止', exact: true }).count())
  );
  check('browser_submits_followup_and_agent_writes_real_project_file');
  await page.screenshot({
    path: join(artifacts, 'completed-local-plugin-task.png'),
    fullPage: true
  });
  await page.goto(`${host.origin}/permission-control?session=${afterRestart.sessionId}`);
  await page
    .getByRole('tabpanel', { name: '记录', exact: true })
    .getByText('已允许', { exact: false })
    .first()
    .waitFor();
  await page.screenshot({ path: join(artifacts, 'plugin-permission-records.png'), fullPage: true });
  assert.deepEqual(report.pageErrors, []);
  check('browser_renders_task_result_and_approval_records');
} catch (error) {
  report.failure = String(error);
  process.exitCode = 1;
  console.error(error);
  if (browser)
    for (const context of browser.contexts())
      for (const page of context.pages())
        await page.screenshot({ path: join(artifacts, 'failure.png'), fullPage: true });
  for (const host of hosts)
    if (host.runtime)
      console.error(
        host.name,
        JSON.stringify(
          (
            await host.runtime.runtime.context.sqliteDatabase.query(
              'SELECT id,status,blocked_reason FROM session_inputs ORDER BY created_at DESC LIMIT 3'
            )
          ).rows
        )
      );
  for (const host of hosts)
    if (host.runtime) {
      const db = host.runtime.runtime.context.sqliteDatabase;
      for (const table of ['agent_call_correlations', 'session_events'])
        await writeFile(
          join(artifacts, host.name + '-' + table + '.json'),
          JSON.stringify((await db.query('SELECT * FROM ' + table)).rows, null, 2)
        );
    }
  await writeFile(join(artifacts, 'fixture-requests.json'), JSON.stringify(seen, null, 2));
} finally {
  await browser?.close();
  for (const host of hosts) await host.runtime?.close().catch((e) => console.error(e));
  await new Promise((done) => provider.close(done));
  await new Promise((done) => site.close(done));
  await rm(root, { recursive: true, force: true });
  report.cleaned = true;
  report.modelRequests = seen.length;
  await writeFile(join(artifacts, 'report.json'), JSON.stringify(report, null, 2));
}
