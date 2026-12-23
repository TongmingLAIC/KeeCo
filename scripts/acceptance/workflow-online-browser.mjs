// Shared production UI against an isolated online PostgreSQL API and real model gateway.
/* global document, innerWidth */
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { access, mkdir, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { chromium } from 'playwright';
import { acquireRuntimeAdmission, postgresEngine } from '@keeco/storage';
import { newEntityId } from '@keeco/ids';
import { PgRunStore } from '@keeco/agent-runtime';
import { pgSessionStore } from '@keeco/session';
import { accountWorld } from '../../tests/helpers/account-world.ts';
import {
  modelCallGraph,
  baseNode,
  edge,
  end,
  literal
} from '../../tests/helpers/graph-driver-fixtures.ts';
import { readWebWorkflowModel, registerWebWorkflowModel } from './web-workflow-model.mjs';
import { pluginTool } from '../lib/plugin-tools.mjs';
const { WorkflowAuthoringService, WorkflowLifecycleService, SqlAgentPlatformStore } =
  await pluginTool('workflow.authoring');

const evidence = resolve(process.argv[2] ?? '.local/workflow-online-browser');
await mkdir(evidence, { recursive: true });
const cleanup = [],
  failures = [];
const report = { passed: false, cleaned: false, realModel: false, checks: [], pageErrors: [] };
let provider, browser, page;
try {
  const modelConfig = await readWebWorkflowModel(process.argv[3]);
  await access(resolve('dist/client/index.html'));
  report.model = { id: modelConfig.modelId };
  const world = await accountWorld(cleanup, 'workflow_web', {
    secrets: { masterKey: randomBytes(32).toString('base64') },
    runtime: {
      authority: 'workflow-online-browser',
      workerId: 'workflow-online-browser',
      leaseTtlMs: 3000
    }
  });
  const admission = await acquireRuntimeAdmission(
    world.config.database,
    false,
    () => {
      process.exitCode = 1;
    },
    world.config.runtime.authority
  );
  // The API must close before its exclusive authority is released.
  cleanup.push(async () => {
    try {
      await world.app.close();
    } finally {
      await admission.release();
    }
  });
  const origin = await world.app.listen({ host: '127.0.0.1', port: 0 });
  browser = await chromium.launch({ headless: true });
  cleanup.push(() => browser.close());
  const context = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
  const api = async (path, body) => {
    const response =
      body === undefined
        ? await context.request.get(origin + path)
        : await context.request.post(origin + path, { headers: { origin }, data: body });
    assert(response.ok(), `${path}: ${response.status()} ${await response.text()}`);
    return response.json();
  };
  await api('/api/v1/auth/register', {
    email: 'workflow-web@example.test',
    password: 'Isolated-workflow-web-123'
  });
  const actor = await api('/api/v1/me');
  provider = await registerWebWorkflowModel(
    api,
    world.pool,
    actor,
    modelConfig,
    'workflow-web-real'
  );
  const { model } = provider;
  const spec = modelCallGraph(model.id, '请用一句中文回答计算结果。');
  spec.graph.nodes.push(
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
    { ...end(literal('审批超时')), id: 'timeout-end' }
  );
  spec.graph.controlEdges = [
    edge('start', 'approval'),
    edge('approval', 'model'),
    edge('approval', 'timeout-end', 'timeout'),
    edge('model', 'end')
  ];
  const platform = new SqlAgentPlatformStore(postgresEngine(world.pool, { detached: true }), {
    personalDataOwner: 'accountId'
  });
  const authoring = new WorkflowAuthoringService(platform),
    lifecycle = new WorkflowLifecycleService(platform);
  const { workflow } = await authoring.createWorkflow({
    tenantId: actor.tenantId,
    actor: actor.id,
    name: '在线计算流程',
    spec
  });
  const target = { tenantId: actor.tenantId, actor: actor.id, workflowId: workflow.id };
  const { candidate } = await lifecycle.createCandidate(target);
  await lifecycle.recordValidation({ ...target, candidateId: candidate.id });
  const admitted = await lifecycle.admitCandidate({ ...target, candidateId: candidate.id });
  const published = await lifecycle.publishRelease({
    ...target,
    revisionId: admitted.revision.id,
    channel: 'stable',
    environmentId: newEntityId()
  });
  page = await context.newPage();
  page.setDefaultTimeout(30000);
  page.on('pageerror', (error) => report.pageErrors.push(error.message));
  await page.goto(origin + '/market/workflows?view=catalog');
  await page.getByRole('link', { name: '查看在线计算流程', exact: true }).click();
  await page.getByRole('button', { name: '安装', exact: true }).click();
  await page.getByRole('button', { name: '开始任务', exact: true }).click();
  let dialog = page.getByRole('dialog');
  const prompt = '请计算 17 乘以 23。';
  await dialog.getByRole('textbox', { name: '本次请求', exact: true }).fill(prompt);
  await page.reload();
  await page.getByRole('button', { name: '开始任务', exact: true }).click();
  dialog = page.getByRole('dialog');
  assert.equal(
    await dialog.getByRole('textbox', { name: '本次请求', exact: true }).inputValue(),
    prompt
  );
  await dialog.screenshot({ path: join(evidence, 'online-launch.png'), animations: 'disabled' });
  const submit = async (currentDialog) => {
    const response = page.waitForResponse(
      (entry) =>
        entry.request().method() === 'POST' &&
        new URL(entry.url()).pathname === '/api/runtime/v1/executions'
    );
    await currentDialog.getByRole('button', { name: '在会话中运行', exact: true }).click();
    const accepted = await response;
    assert.equal(accepted.status(), 201, await accepted.text());
    const execution = await accepted.json();
    assert.equal(execution.runtimeRevisionId, published.runtimeRevision.id);
    await page.waitForURL(/\/session\/[^/]+$/);
    return execution;
  };
  const execution = await submit(dialog);
  const sessionId = new URL(page.url()).pathname.split('/').at(-1);
  await page.getByRole('button', { name: '通过', exact: true }).waitFor();
  assert.equal((await provider.receipts()).length, 0);
  await page.reload();
  await page.setViewportSize({ width: 390, height: 844 });
  await page.getByRole('button', { name: '通过', exact: true }).waitFor();
  await page.getByText('仅本次执行的此步骤', { exact: true }).waitFor();
  assert.equal(
    await page.getByText('工作流正在等待外部事件或人工决定', { exact: true }).count(),
    0
  );
  await page.screenshot({
    path: join(evidence, 'online-approval-narrow.png'),
    fullPage: true,
    animations: 'disabled'
  });
  await page.getByRole('button', { name: '通过', exact: true }).focus();
  await page.keyboard.press('Enter');
  await page.getByRole('button', { name: '确认通过', exact: true }).focus();
  await page.keyboard.press('Enter');
  await page.getByText(/391/).first().waitFor({ timeout: 180000 });
  const detail = await api(`/api/runtime/v1/executions/detail?executionID=${execution.id}`);
  assert.equal(detail.status, 'succeeded');
  assert.equal(detail.sessionId, sessionId);
  const session = await pgSessionStore(world.pool).getSession(
    { tenantId: actor.tenantId },
    sessionId
  );
  const calls = await new PgRunStore(world.pool).listCalls(session.mainRunId);
  assert.equal(
    calls.filter((call) => call.kind === 'model' && call.status === 'succeeded').length,
    1
  );
  const receipts = await provider.receipts();
  assert.equal(receipts.length, 1);
  assert.equal(receipts[0].status, 'succeeded');
  assert.equal(receipts[0].usage_status, 'succeeded');
  assert.ok(receipts[0].usage_id && Number(receipts[0].total_tokens) > 0);
  report.calls = receipts;
  report.realModel = true;
  assert.equal(await page.getByText(/391/).count(), 1, 'live result must appear exactly once');
  await page.reload();
  await page.getByText(/391/).first().waitFor();
  assert.equal(await page.getByText(/391/).count(), 1, 'restored result must appear exactly once');
  assert(
    !/^"/.test(await page.getByText(/391/).innerText()),
    'graph string must not expose JSON quotes'
  );
  assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1));
  await page.screenshot({
    path: join(evidence, 'online-result-narrow.png'),
    fullPage: true,
    animations: 'disabled'
  });
  report.checks.push(
    'Online PostgreSQL account browses and installs published workflow in shared UI; draft and pending approval survive refresh; actual approved model result and fixed runtime persist in same Session; 390px layout'
  );
  report.checks.push(
    'Live and restored graph result appear once without JSON quoting; keyboard approval retains step scope and confirmation without duplicate explanatory cards'
  );
  const nextRun = async (text) => {
    await page.goto(origin + `/market/workflows/detail?id=${workflow.id}`);
    await page.getByRole('button', { name: '开始任务', exact: true }).click();
    const next = page.getByRole('dialog');
    await next.getByRole('textbox', { name: '本次请求', exact: true }).fill(text);
    const started = await submit(next);
    await page.getByRole('button', { name: '通过', exact: true }).waitFor();
    return started;
  };
  const cancelled = await nextRun('取消这个计算任务');
  await page.getByRole('button', { name: '停止', exact: true }).click();
  await page.getByText('工作流已取消', { exact: true }).waitFor();
  assert.equal(
    (await api(`/api/runtime/v1/executions/detail?executionID=${cancelled.id}`)).status,
    'cancelled'
  );
  const rejected = await nextRun('拒绝这个计算任务');
  await page.getByRole('button', { name: '拒绝', exact: true }).click();
  await page.getByRole('button', { name: '确认拒绝', exact: true }).click();
  await page.getByText('审批已拒绝，工作流已停止', { exact: true }).waitFor();
  assert.equal(
    (await api(`/api/runtime/v1/executions/detail?executionID=${rejected.id}`)).status,
    'failed'
  );
  assert.equal(
    (await provider.receipts()).length,
    1,
    'cancelled and rejected tasks must not invoke model'
  );
  await page.screenshot({
    path: join(evidence, 'online-rejected-narrow.png'),
    fullPage: true,
    animations: 'disabled'
  });
  report.checks.push(
    'Shared online Session stop and explicit rejection reach authoritative terminal states without additional model calls'
  );
  assert.deepEqual(report.pageErrors, []);
  report.passed = true;
} catch (error) {
  failures.push(error);
  report.error = String(error?.stack ?? error);
  report.url = page?.url();
  await page?.screenshot({ path: join(evidence, 'failure.png'), fullPage: true }).catch(() => {});
} finally {
  try {
    report.calls = provider ? await provider.receipts() : [];
  } catch (error) {
    report.receiptError = String(error);
    failures.push(error);
  }
  const cleanupFailures = [];
  for (const close of cleanup.reverse()) {
    try {
      await close();
    } catch (error) {
      cleanupFailures.push(String(error));
      failures.push(error);
    }
  }
  report.cleaned = cleanupFailures.length === 0;
  if (cleanupFailures.length) report.cleanupFailures = cleanupFailures;
  if (failures.length) report.passed = false;
  await writeFile(join(evidence, 'report.json'), JSON.stringify(report, null, 2), { mode: 0o600 });
  console.log(JSON.stringify(report));
}
if (failures.length) process.exitCode = 1;
