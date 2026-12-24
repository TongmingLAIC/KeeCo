// Actual shared UI, account API and isolated SQLite. No models or model substitutes.
/* global document, innerWidth */
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createServer } from 'node:net';
import { chromium } from 'playwright';
import { configSchema } from '@keeco/config';
import { newEntityId } from '@keeco/ids';
import {
  definition,
  start,
  end,
  edge,
  literal,
  baseNode
} from '../../tests/helpers/graph-driver-fixtures.ts';
import { startPersonalLocal } from '../../apps/api/dist/local-entry.js';
import { pluginTool } from '../lib/plugin-tools.mjs';
const { WorkflowAuthoringService, WorkflowLifecycleService, openSqliteAgentPlatformStore } =
  await pluginTool('workflow.authoring');

const root = await mkdtemp(join(tmpdir(), 'keeco-workflow-launch-ui-'));
const evidence = resolve(process.argv[2] ?? '.local/workflow-launch-browser');
await mkdir(evidence, { recursive: true });
const report = { passed: false, cleaned: false, modelCalls: false, checks: [], pageErrors: [] };
const failures = [];
let host, browser, page;
try {
  const socket = createServer();
  await new Promise((done) => socket.listen(0, '127.0.0.1', done));
  const port = socket.address().port;
  await new Promise((done) => socket.close(done));
  const origin = `http://127.0.0.1:${port}`,
    key = randomBytes(32),
    cookieName = `workflow_install_${process.pid}`;
  host = await startPersonalLocal(
    configSchema.parse({
      server: { port },
      identity: { mode: 'local-default', localOrigin: origin, cookieName },
      personal: { dataRoot: join(root, 'data') },
      artifacts: { directory: join(root, 'attachments') },
      logging: { level: 'silent' },
      dev: { ui: { upstream: 'http://127.0.0.1:5173' } }
    }),
    {
      admissionRuns: true,
      hostKey: {
        id: 'workflow-install',
        state: async () => 'available',
        current: async () => ({ keyId: 'workflow-install', key }),
        historical: async () => null,
        close: async () => {}
      }
    }
  );
  const login = await host.accounts.localDefault({
    ip: '127.0.0.1',
    userAgent: 'workflow-installation-ui'
  });
  browser = await chromium.launch({ headless: true });
  const context = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
  await context.addCookies([{ name: cookieName, value: login.login.token, url: origin }]);
  const api = async (path, body) => {
    const response =
      body === undefined
        ? await context.request.get(origin + path)
        : await context.request.post(origin + path, { headers: { origin }, data: body });
    assert(response.ok(), `${path}: ${response.status()} ${await response.text()}`);
    return response.json();
  };
  const actor = await api('/api/v1/me');
  const platform = await openSqliteAgentPlatformStore(host.runtime.context.sqliteDatabase);
  const authoring = new WorkflowAuthoringService(platform),
    lifecycle = new WorkflowLifecycleService(platform);
  const spec = (text) =>
    definition(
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
        end(literal(text)),
        { ...end(literal('超时')), id: 'timeout-end' }
      ],
      [
        edge('start', 'approval'),
        edge('approval', 'end'),
        edge('approval', 'timeout-end', 'timeout')
      ]
    );
  const { workflow } = await authoring.createWorkflow({
    tenantId: actor.tenantId,
    actor: actor.id,
    name: '版本验收流程',
    spec: spec('first')
  });
  const target = { tenantId: actor.tenantId, actor: actor.id, workflowId: workflow.id };
  const publish = async () => {
    const { candidate } = await lifecycle.createCandidate(target);
    await lifecycle.recordValidation({ ...target, candidateId: candidate.id });
    const admitted = await lifecycle.admitCandidate({ ...target, candidateId: candidate.id });
    return lifecycle.publishRelease({
      ...target,
      revisionId: admitted.revision.id,
      channel: 'stable',
      environmentId: newEntityId()
    });
  };
  const first = await publish();
  const installPath = '/api/self/v1/workflow-installations';
  const installed = await api(installPath, {
    workflowId: workflow.id,
    releaseId: first.release.id
  });
  page = await context.newPage();
  page.setDefaultTimeout(30000);
  page.on('pageerror', (error) => report.pageErrors.push(error.message));
  const detailUrl = origin + `/market/workflows/detail?id=${workflow.id}`;
  const openRun = async () => {
    await page.getByRole('button', { name: '开始任务', exact: true }).click();
    return page.getByRole('dialog');
  };
  await page.goto(detailUrl);
  let dialog = await openRun();
  await dialog.getByRole('textbox', { name: '本次请求', exact: true }).fill('保留未发送请求');
  await page.reload();
  dialog = await openRun();
  assert.equal(
    await dialog.getByRole('textbox', { name: '本次请求', exact: true }).inputValue(),
    '保留未发送请求'
  );
  await page.setViewportSize({ width: 390, height: 844 });
  assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1));
  await dialog
    .getByRole('textbox', { name: '本次请求', exact: true })
    .waitFor({ state: 'visible' });
  await dialog.screenshot({ path: join(evidence, 'run-draft-narrow.png'), animations: 'disabled' });

  // The server really accepts the POST, while the browser loses its response.
  // No API payload or execution fact is replaced.
  let accepted;
  let posts = 0;
  const interrupt = async (route) => {
    if (route.request().method() !== 'POST') return route.continue();
    posts++;
    const response = await route.fetch();
    assert.equal(response.status(), 201, await response.text());
    accepted = await response.json();
    await route.abort('failed');
  };
  await page.route('**/api/runtime/v1/executions', interrupt);
  await dialog.getByRole('button', { name: '在会话中运行', exact: true }).click();
  await dialog
    .getByText('启动结果尚未确认。重试会核对同一次请求，不会重复启动。', { exact: true })
    .waitFor();
  assert(accepted?.id);
  await page.unroute('**/api/runtime/v1/executions', interrupt);
  const draft = await authoring.getDraft(actor.tenantId, workflow.id);
  await authoring.saveDraft({ ...target, expectedVersion: draft.version, spec: spec('second') });
  const second = await publish();
  const updated = await api(`${installPath}/${installed.id}/update`, {
    expectedVersion: installed.version,
    releaseId: second.release.id
  });
  await api(`${installPath}/${installed.id}/remove`, { expectedVersion: updated.version });
  await page.reload();
  await page.getByRole('button', { name: '找回上次任务', exact: true }).click();
  await page.getByRole('dialog').getByRole('button', { name: '重试本次启动', exact: true }).click();
  await page.waitForURL(/\/session\/[^/]+$/);
  const originalSession = new URL(page.url()).pathname.split('/').at(-1);
  assert.equal(posts, 1);
  const original = await api(`/api/runtime/v1/executions/detail?executionID=${accepted.id}`);
  assert.equal(original.runtimeRevisionId, first.runtimeRevision.id);
  assert.equal(original.sessionId, originalSession);
  await page.getByRole('button', { name: '通过', exact: true }).waitFor();
  await page.reload();
  await page.getByRole('button', { name: '通过', exact: true }).click();
  await page.getByRole('button', { name: '确认通过', exact: true }).click();
  await page.getByText(/^"?first"?$/).waitFor();
  assert.equal(
    (await api(`/api/runtime/v1/executions/detail?executionID=${accepted.id}`)).status,
    'succeeded'
  );
  const visible = await api(`/api/v1/sessions/${originalSession}/items`);
  assert(
    visible.items.some(
      (item) => item.kind === 'agent_message' && JSON.stringify(item.payload).includes('first')
    )
  );
  await page.screenshot({ path: join(evidence, 'recovered-session-narrow.png'), fullPage: true });
  report.checks.push(
    'unsent draft survives reload; lost actual admission response recovered after update and removal; one execution with original version; shared Session approval survives reload and shows original result'
  );

  await page.goto(detailUrl);
  await page.getByRole('button', { name: '重新安装', exact: true }).click();
  dialog = await openRun();
  await dialog.getByRole('textbox', { name: '本次请求', exact: true }).fill('取消本次任务');
  const submitted = page.waitForResponse(
    (response) =>
      response.request().method() === 'POST' &&
      new URL(response.url()).pathname === '/api/runtime/v1/executions'
  );
  await dialog.getByRole('button', { name: '在会话中运行', exact: true }).click();
  const next = await (await submitted).json();
  assert.equal(next.runtimeRevisionId, second.runtimeRevision.id);
  await page.waitForURL(/\/session\/[^/]+$/);
  await page.getByRole('button', { name: '通过', exact: true }).waitFor();
  await page.getByRole('button', { name: '停止', exact: true }).click();
  await page
    .getByText(/工作流已取消/)
    .first()
    .waitFor();
  assert.equal(
    (await api(`/api/runtime/v1/executions/detail?executionID=${next.id}`)).status,
    'cancelled'
  );
  await page.screenshot({ path: join(evidence, 'cancelled-session.png'), fullPage: true });
  report.checks.push(
    'reinstalled explicit new version starts a separate Session; actual pending approval cancellation reaches cancelled state'
  );
  assert.deepEqual(report.pageErrors, []);
  report.passed = true;
} catch (error) {
  failures.push(error);
  report.error = String(error?.stack ?? error);
  report.url = page?.url();
  await page?.screenshot({ path: join(evidence, 'failure.png'), fullPage: true }).catch(() => {});
} finally {
  for (const close of [
    () => browser?.close(),
    () => host?.close(),
    () => rm(root, { recursive: true, force: true })
  ]) {
    try {
      await close();
    } catch (error) {
      failures.push(error);
    }
  }
  report.cleaned = failures.length === (report.error ? 1 : 0);
  if (failures.length) report.passed = false;
  await writeFile(join(evidence, 'report.json'), JSON.stringify(report, null, 2));
}
console.log(JSON.stringify(report));
if (failures.length)
  throw new AggregateError(failures, 'Workflow installation UI acceptance failed');
