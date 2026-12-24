// UI and real persistence only; no model calls or model substitutes.
/* global document, innerWidth */
import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { randomBytes } from 'node:crypto';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createServer } from 'node:net';
import { chromium } from 'playwright';
import { configSchema } from '@keeco/config';
import { newEntityId } from '@keeco/ids';
import {
  baseNode,
  definition,
  edge,
  start,
  end,
  ref
} from '../../tests/helpers/graph-driver-fixtures.ts';
import { startPersonalLocal } from '../../apps/api/dist/local-entry.js';
import { checkWorkflowPluginUi } from './workflow-plugin-ui-check.mjs';
import { pluginTool } from '../lib/plugin-tools.mjs';
const { WorkflowAuthoringService, openSqliteAgentPlatformStore } =
  await pluginTool('workflow.authoring');
const evidence = resolve(process.argv[2] ?? '.local/workflow-catalog');
await mkdir(evidence, { recursive: true });
// Keep shutdown supervision outside the host event loop: a synchronous disposer
// must not prevent removal of this run's isolated database and attachments.
if (!process.env.KEECO_WORKFLOW_CATALOG_UI_CHILD) {
  const child = fork(fileURLToPath(import.meta.url), process.argv.slice(2), {
    env: { ...process.env, KEECO_WORKFLOW_CATALOG_UI_CHILD: '1' },
    stdio: ['inherit', 'inherit', 'inherit', 'ipc']
  });
  let finished, teardownTimer;
  child.on('message', (message) => {
    finished = message;
    teardownTimer = setTimeout(() => child.kill('SIGTERM'), 10000);
  });
  const outcome = await new Promise((done) =>
    child.once('exit', (code, signal) => done({ code, signal }))
  );
  clearTimeout(teardownTimer);
  if (!finished) throw new Error('UI acceptance exited before reporting its result');
  await rm(finished.root, { recursive: true, force: true });
  await rm(join(evidence, 'history-entry.tsx'), { force: true });
  finished.report.cleaned = true;
  if (outcome.signal) finished.report.shutdownForced = outcome.signal;
  await writeFile(join(evidence, 'report.json'), JSON.stringify(finished.report, null, 2));
  console.log(JSON.stringify(finished.report));
  process.exit(finished.report.passed ? 0 : 1);
}
const root = await mkdtemp(join(tmpdir(), 'keeco-workflow-catalog-'));
let host, browser, page;
const pluginCleanup = [];
const report = { passed: false, cleaned: false, modelCalls: false, checks: [], pageErrors: [] };
try {
  const socket = createServer();
  await new Promise((done) => socket.listen(0, '127.0.0.1', done));
  const port = socket.address().port;
  await new Promise((done) => socket.close(done));
  const origin = `http://127.0.0.1:${port}`,
    key = randomBytes(32);
  host = await startPersonalLocal(
    configSchema.parse({
      server: { port },
      identity: {
        mode: 'local-default',
        localOrigin: origin,
        cookieName: `workflow_catalog_ui_${process.pid}`
      },
      personal: { dataRoot: join(root, 'data') },
      artifacts: { directory: join(root, 'attachments') },
      logging: { level: 'silent' },
      dev: { ui: { upstream: 'http://127.0.0.1:5173' } }
    }),
    {
      admissionRuns: true,
      hostKey: {
        id: 'workflow-catalog',
        state: async () => 'available',
        current: async () => ({ keyId: 'workflow-catalog', key }),
        historical: async () => null,
        close: async () => {}
      }
    }
  );
  browser = await chromium.launch({ headless: true });
  const context = await browser.newContext({ viewport: { width: 1600, height: 1000 } });
  const boot = await context.request.post(origin + '/api/v1/auth/local-default', {
    headers: {
      origin,
      'x-keeco-local-bootstrap': '1',
      'x-keeco-local-proof': host.issueLocalBootstrapProof()
    },
    data: {}
  });
  assert.equal(boot.status(), 200);
  const api = async (path, data) => {
    const response =
      data === undefined
        ? await context.request.get(origin + path)
        : await context.request.post(origin + path, { headers: { origin }, data });
    assert(
      [200, 201].includes(response.status()),
      `${path}: ${response.status()} ${await response.text()}`
    );
    return response.json();
  };
  const actor = await api('/api/v1/me');
  assert(
    !actor.unavailableFeatures.includes('workflowCatalog'),
    'assembled local workflow runtime must expose the authoring entry'
  );
  const store = await openSqliteAgentPlatformStore(host.runtime.context.sqliteDatabase);
  const service = new WorkflowAuthoringService(store);
  const created = await api('/api/v1/workflows', {
    name: '目录核对流程',
    spec: {
      apiVersion: 'workflow.tlaic.io/v1alpha1',
      kind: 'Workflow',
      metadata: {
        key: 'catalog-check',
        name: '目录核对流程',
        description: '核对目录资料',
        tags: ['catalog']
      },
      graph: { nodes: [{ id: 'extract', kind: 'tool', name: 'Extract' }], controlEdges: [] },
      triggerContract: { triggers: [{ id: 'manual', kind: 'manual' }] }
    }
  });
  const foreign = await service.createWorkflow({
    tenantId: actor.tenantId,
    actor: newEntityId(),
    name: '其他作者的流程'
  });
  const workflowId = created.id;
  const catalog = await api('/api/self/v1/workflows');
  assert(catalog.data.some((item) => item.id === workflowId));
  assert(!catalog.data.some((item) => item.id === foreign.workflow.id));
  const target = '?workflowId=' + workflowId;
  const approvers = await api('/api/v1/workflows/approvers');
  assert.deepEqual(
    approvers.members.map((member) => member.id),
    [actor.id]
  );
  const forbidden = await context.request.get(
    origin + '/api/v1/workflows/detail?workflowId=' + foreign.workflow.id
  );
  assert.equal(forbidden.status(), 404);
  const { candidate } = await api('/api/v1/workflows/candidates' + target, {});
  await api(
    '/api/v1/workflows/candidates/validations' + target + '&candidateId=' + candidate.id,
    {}
  );
  const { revision } = await api(
    '/api/v1/workflows/candidates/admission-decisions' + target + '&candidateId=' + candidate.id,
    {}
  );
  assert(revision);
  const publication = await api('/api/v1/workflows/releases' + target, {
    revisionId: revision.id,
    channel: 'stable',
    environmentId: newEntityId()
  });
  const snapshot = await api('/api/v1/workflows/debug-snapshots' + target, {});
  const compiled = await api(
    '/api/v1/workflows/debug-snapshots/runtime-revisions' +
      target +
      '&workflowAuthoringSnapshotId=' +
      snapshot.id,
    {}
  );
  const refused = await context.request.post(
    origin +
      '/api/v1/workflows/debug-runtime-revisions/executions' +
      target +
      '&workflowDebugRuntimeRevisionId=' +
      compiled.id,
    {
      headers: { origin },
      data: { payload: {} }
    }
  );
  assert.equal(refused.status(), 422);
  assert.equal((await refused.json()).error.code, 'agent_graph_unsupported');
  report.checks.push(
    'authenticated shared authoring HTTP create, validate, admit and publish; actual local owner approver; foreign resource denied; unsupported legacy graph refuses without accepting a task'
  );
  // personal-local does not expose the management shell; verify the actual component
  // against the authenticated local API without changing that product capability gate.
  const historyEntry = join(evidence, 'history-entry.tsx');
  await writeFile(
    historyEntry,
    `
    import React from 'react';
    import { createRoot } from 'react-dom/client';
    import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
    import { MemoryRouter } from 'react-router-dom';
    import { App } from 'antd';
    import '/components/basic/reset.css';
    import '/admin/styles.css';
    import '@keeco/plugins/libraries/console/client/styles.css';
    import { setupI18n } from '/shared/i18n.ts';
    import Page from '/@fs/${resolve('packages/plugins/src/modules/tenant-console/client/pages/tenant/agents/AgentObservabilityPage.tsx')}';
    await setupI18n('zh-CN');
    createRoot(document.getElementById('root')).render(<QueryClientProvider client={new QueryClient({defaultOptions:{queries:{retry:false}}})}><MemoryRouter><App><main className="admin-console-shell" style={{padding:16}}><Page /></main></App></MemoryRouter></QueryClientProvider>);
  `
  );
  await context.route('**/__workflow-history', (route) =>
    route.fulfill({
      contentType: 'text/html',
      body: `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><style>body{margin:0;font-family:system-ui}*{box-sizing:border-box}</style></head><body><div id="root"></div><script type="module">import RefreshRuntime from '/@react-refresh';RefreshRuntime.injectIntoGlobalHook(window);window.$RefreshReg$=()=>{};window.$RefreshSig$=()=>type=>type;window.__vite_plugin_react_preamble_installed__=true;</script><script type="module" src="/@fs/${historyEntry}"></script></body></html>`
    })
  );
  page = await context.newPage();
  page.setDefaultTimeout(45000);
  page.on('pageerror', (error) => report.pageErrors.push(error.message));
  if (!process.argv.includes('--plugin-only')) {
    await page.goto(origin + '/market/workflows/detail?id=' + workflowId);
    await page.getByRole('heading', { name: '目录核对流程', exact: true }).waitFor();
    await page.getByText('已发布', { exact: true }).waitFor();
    assert.equal(await page.getByRole('button', { name: '打开编排', exact: true }).count(), 1);
    await page.screenshot({
      path: join(evidence, 'published-desktop.png'),
      animations: 'disabled'
    });
    await api(
      '/api/v1/workflows/releases/revocations' + target + '&releaseId=' + publication.release.id,
      { reasonCode: 'withdrawn' }
    );
    await page.reload();
    await page.getByText('已撤销', { exact: true }).waitFor();
    assert.equal(await page.getByText('未发布', { exact: true }).count(), 0);
    for (const width of [390, 320]) {
      await page.setViewportSize({ width, height: 844 });
      assert.equal(
        await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
        true
      );
      await page.screenshot({
        path: join(evidence, 'revoked-' + width + '.png'),
        animations: 'disabled'
      });
    }
    report.checks.push(
      'actual local account HTTP catalog, own records only, real publication and revocation, direct shared detail reload and 390/320px; local workflow authoring entry follows the assembled host'
    );
    const route = (url) => url.pathname === '/api/self/v1/workflows';
    await context.route(route, (request) =>
      request.fulfill({
        status: 503,
        json: { error: { code: 'UNAVAILABLE', message: 'isolated workflow catalog read failure' } }
      })
    );
    await page.reload();
    await page.getByText('服务暂不可用，请稍后重试。', { exact: true }).waitFor();
    assert.equal(await page.getByText('没有找到该工作流', { exact: true }).count(), 0);
    await context.unroute(route);
    await page.getByRole('button', { name: '重试', exact: true }).click();
    await page.getByText('已撤销', { exact: true }).waitFor();
    report.checks.push(
      'failed catalog read remains an error; retry restores actual revoked state; no workflow execution or model calls'
    );
    await page.setViewportSize({ width: 1600, height: 1000 });
    const approvalWorkflow = await service.createWorkflow({
      tenantId: actor.tenantId,
      actor: actor.id,
      name: '审批记录流程',
      spec: definition(
        [
          start(),
          {
            ...baseNode('approval'),
            kind: 'HumanApproval',
            config: {
              humanApproval: {
                policyRef: 'named',
                approverUserIds: [actor.id],
                approvalMode: 'all',
                timeoutSeconds: 300
              }
            }
          },
          end(ref('start.value')),
          { ...end(), id: 'timeout-end' }
        ],
        [
          edge('start', 'approval'),
          edge('approval', 'end'),
          edge('approval', 'timeout-end', 'timeout')
        ]
      )
    });
    await page.goto(
      origin +
        '/market/workflows?view=catalog&keyword=' +
        encodeURIComponent('审批记录') +
        '&sort=name'
    );
    await page.getByText('审批记录流程', { exact: true }).first().click();
    await page.getByRole('button', { name: '打开编排', exact: true }).click();
    await page.getByRole('button', { name: '试运行', exact: true }).click();
    const debugInput = page.getByRole('textbox', { name: '调试消息', exact: true });
    await debugInput.fill('核对审批后的输出');
    await debugInput.press('Enter');
    await page.waitForURL((url) => url.searchParams.has('execution'));
    const executionId = new URL(page.url()).searchParams.get('execution');
    assert(executionId);
    await page.getByRole('button', { name: '通过', exact: true }).waitFor();
    await page.screenshot({
      path: join(evidence, 'approval-before-reload.png'),
      animations: 'disabled'
    });
    await page.getByRole('button', { name: '草稿已保存', exact: true }).waitFor();
    const waitingDetail = await api('/api/runtime/v1/executions/detail?executionID=' + executionId);
    assert.deepEqual(waitingDetail.attention, { approvals: 1, questions: 0, actionable: 1 });
    const waitingList = await api('/api/runtime/v1/executions');
    assert.deepEqual(
      waitingList.items.find((item) => item.id === executionId).attention,
      waitingDetail.attention
    );
    const attentionPage = await context.newPage();
    attentionPage.on('pageerror', (error) => report.pageErrors.push(String(error)));
    await attentionPage.goto(origin + '/__workflow-history');
    await attentionPage.getByText('等待我处理', { exact: true }).last().waitFor();
    const continueHref = await attentionPage
      .getByRole('link', { name: '继续调试', exact: true })
      .getAttribute('href');
    assert.equal(new URL(continueHref, origin).searchParams.get('execution'), executionId);
    await attentionPage.screenshot({
      path: join(evidence, 'waiting-for-my-approval.png'),
      animations: 'disabled'
    });
    // Follow the actual link target in the full application; the fixture router mounts only the overview.
    await attentionPage.goto(new URL(continueHref, origin).href);
    await attentionPage.getByRole('button', { name: '通过', exact: true }).waitFor();
    assert.equal(new URL(attentionPage.url()).searchParams.get('execution'), executionId);
    await attentionPage.close();

    await page.reload();
    await page.getByRole('button', { name: '通过', exact: true }).click();
    await page.getByRole('button', { name: '确认通过', exact: true }).click();
    await page.getByRole('log').getByText('核对审批后的输出', { exact: true }).waitFor();
    assert.equal(new URL(page.url()).searchParams.get('execution'), executionId);
    const detail = await api('/api/runtime/v1/executions/detail?executionID=' + executionId);
    assert.equal(detail.workflowId, approvalWorkflow.workflow.id);
    assert.equal(detail.status, 'succeeded');
    assert.deepEqual(detail.attention, { approvals: 0, questions: 0, actionable: 0 });
    await page.getByRole('link', { name: '查看会话', exact: true }).waitFor();
    await page.screenshot({ path: join(evidence, 'approval-result.png'), animations: 'disabled' });
    await page.getByRole('button', { name: '返回工作流管理', exact: true }).click();
    await page.waitForURL((url) => url.pathname === '/market/workflows');
    assert.equal(new URL(page.url()).searchParams.get('keyword'), '审批记录');
    assert.equal(new URL(page.url()).searchParams.get('sort'), 'name');
    report.checks.push(
      'actual approval attention in list/detail and overview, same execution link restores the full application and terminal clears attention; actual catalog/detail/editor/debug submission; reload retains the same execution and pending approval; decision resumes the actual graph, output and session link remain available; return preserves search and sort'
    );
    // Stored queue history fixtures only; no model/runner responses are fabricated.
    const historyIds = Array.from({ length: 125 }, () => newEntityId());
    const historyTime = new Date().toISOString();
    await host.runtime.context.sqliteDatabase.transaction(
      historyIds.map((id) => ({
        sql: `INSERT INTO workflow_executions (id,tenant_id,workflow_id,runtime_authority,runtime_revision_id,runtime_revision_digest,workflow_plan_digest,trigger_id,trigger_kind,created_by,input,status,failure_code,created_at,updated_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
        params: [
          id,
          actor.tenantId,
          approvalWorkflow.workflow.id,
          'debug',
          detail.runtimeRevisionId,
          detail.runtimeRevisionDigest,
          detail.workflowPlanDigest,
          'manual',
          'manual',
          actor.id,
          'null',
          'failed',
          'workflow_input_invalid',
          historyTime,
          historyTime
        ]
      }))
    );
    await page.goto(origin + '/__workflow-history');
    await page.getByRole('button', { name: '加载更多', exact: true }).waitFor();
    await page.getByText(historyIds.at(-1), { exact: true }).waitFor();
    const failLaterPage = async (route) => {
      const url = new URL(route.request().url());
      if (url.searchParams.has('cursor'))
        await route.fulfill({
          status: 503,
          contentType: 'application/json',
          body: JSON.stringify({
            error: { code: 'history_unavailable', message: 'Temporary history read failure' }
          })
        });
      else await route.continue();
    };
    await page.route('**/api/runtime/v1/executions?*', failLaterPage);
    await page.getByRole('button', { name: '加载更多', exact: true }).click();
    await page.getByText('运行概览加载失败', { exact: true }).waitFor({ timeout: 45000 });
    await page.getByText(historyIds.at(-1), { exact: true }).waitFor();
    await page.unroute('**/api/runtime/v1/executions?*', failLaterPage);
    await page.getByRole('button', { name: '重试', exact: true }).click();
    await page.getByRole('button', { name: '加载更多', exact: true }).waitFor({ state: 'hidden' });
    await page.getByTitle('13', { exact: true }).click();
    await page.getByText(historyIds[0], { exact: true }).waitFor();
    await page.screenshot({
      path: join(evidence, 'execution-history.png'),
      animations: 'disabled'
    });
    await page.setViewportSize({ width: 390, height: 844 });
    assert(
      await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1),
      'history page must not overflow the narrow viewport'
    );
    await page.screenshot({
      path: join(evidence, 'execution-history-narrow.png'),
      animations: 'disabled'
    });
    report.checks.push(
      '125 isolated stored history fixtures through the actual shared execution API and management page component (local management shell remains unavailable): load beyond first 100, later-page failure keeps existing rows, retry finishes pagination; no model or execution-success claim'
    );
  }
  await checkWorkflowPluginUi({
    root,
    evidence,
    host,
    page,
    api,
    origin,
    report,
    cleanup: pluginCleanup,
    transport: process.argv.includes('--stdio') ? 'stdio' : 'streamable-http'
  });
  assert.deepEqual(report.pageErrors, []);
  report.passed = true;
} catch (error) {
  report.failureUrl = page?.url();
  report.error = error.stack ?? String(error);
  console.error(report.error);
  await page?.screenshot({ path: join(evidence, 'failure.png') }).catch(() => {});
  process.exitCode = 1;
} finally {
  await browser?.close();
  process.send?.({ root, report });
  host?.app.server.closeAllConnections();
  await host?.close();
  for (const close of pluginCleanup.reverse()) await close();
}
