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
  literal
} from '../../tests/helpers/graph-driver-fixtures.ts';
import { startPersonalLocal } from '../../apps/api/dist/local-entry.js';
import { pluginTool } from '../lib/plugin-tools.mjs';
const { WorkflowAuthoringService, WorkflowLifecycleService, openSqliteAgentPlatformStore } =
  await pluginTool('workflow.authoring');

const root = await mkdtemp(join(tmpdir(), 'keeco-workflow-install-ui-'));
const evidence = resolve(process.argv[2] ?? '.local/workflow-installation-browser');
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
  const spec = (text) => definition([start(), end(literal(text))], [edge('start', 'end')]);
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
  page = await context.newPage();
  page.setDefaultTimeout(30000);
  page.on('pageerror', (error) => report.pageErrors.push(error.message));
  const installPath = '/api/self/v1/workflow-installations';
  const readInstallation = async () =>
    (await api(`${installPath}?includeRemoved=true`)).data.find(
      (row) => row.workflowId === workflow.id
    );
  const action = async (button, suffix, status = 200) => {
    const response = page.waitForResponse(
      (response) =>
        response.request().method() === 'POST' && new URL(response.url()).pathname.endsWith(suffix)
    );
    await page.getByRole('button', { name: button, exact: true }).click();
    const result = await response;
    assert.equal(result.status(), status, await result.text());
    return result.json();
  };
  await page.goto(origin + '/market/workflows');
  await page.getByText('尚未安装工作流', { exact: true }).waitFor();
  await page.getByRole('tab', { name: '浏览', exact: true }).click();
  await page.getByRole('searchbox', { name: '搜索工作流', exact: true }).fill('版本验收');
  await page.getByRole('link', { name: '查看版本验收流程', exact: true }).click();
  const installed = await action('安装', '/workflow-installations', 201);
  assert.equal(installed.accountId, actor.accountId);
  assert.equal(installed.releaseId, first.release.id);
  await page.getByRole('button', { name: '移除安装', exact: true }).waitFor();
  await page.reload();
  await page.getByRole('button', { name: '移除安装', exact: true }).waitFor();
  await page.getByRole('button', { name: '返回目录', exact: true }).click();
  assert.equal(new URL(page.url()).searchParams.get('keyword'), '版本验收');
  assert.equal(new URL(page.url()).searchParams.get('view'), 'catalog');
  await page.getByRole('tab', { name: '已安装', exact: true }).click();
  await page.getByRole('link', { name: '查看版本验收流程', exact: true }).waitFor();
  report.checks.push(
    'default installed empty state; browse, search, install, reload and return preserve view and keyword; installed row comes from the actual account record'
  );

  const draft = await authoring.getDraft(actor.tenantId, workflow.id);
  await authoring.saveDraft({ ...target, expectedVersion: draft.version, spec: spec('second') });
  const second = await publish();
  await page.goto(origin + `/market/workflows/detail?id=${workflow.id}`);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.getByRole('button', { name: '更新安装', exact: true }).click({ trial: true });
  assert(
    await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1),
    'update notice overflows narrow viewport'
  );
  await page.screenshot({ path: join(evidence, 'update-narrow.png'), fullPage: true });
  const updated = await action('更新安装', '/update');
  assert.equal(updated.id, installed.id);
  assert.equal(updated.releaseId, second.release.id);
  assert.equal(updated.version, 2);
  await page.getByRole('button', { name: '更新安装', exact: true }).waitFor({ state: 'hidden' });
  await page.setViewportSize({ width: 1440, height: 1000 });
  await page.screenshot({ path: join(evidence, 'installed-desktop.png'), fullPage: true });
  await page.setViewportSize({ width: 390, height: 844 });
  const removeResponse = page.waitForResponse(
    (response) =>
      response.request().method() === 'POST' && new URL(response.url()).pathname.endsWith('/remove')
  );
  await page.getByRole('button', { name: '移除安装', exact: true }).focus();
  await page.keyboard.press('Enter');
  assert.equal((await removeResponse).status(), 200);
  await page.getByRole('button', { name: '重新安装', exact: true }).waitFor();
  assert.equal((await readInstallation()).status, 'removed');
  const restored = await action('重新安装', '/update');
  assert.equal(restored.id, installed.id);
  assert.equal(restored.version, 4);
  await page.getByRole('button', { name: '移除安装', exact: true }).waitFor();
  await page.getByRole('button', { name: '移除安装', exact: true }).click({ trial: true });
  assert.equal(
    await page.getByRole('button', { name: '移除安装', exact: true }).isDisabled(),
    false
  );
  await page.screenshot({
    path: join(evidence, 'installed-narrow.png'),
    fullPage: true,
    animations: 'disabled'
  });
  assert(
    await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1),
    'narrow viewport overflow'
  );
  report.checks.push(
    'actual second publication update; 390px keyboard removal and reinstall preserve installation ID and explicit version'
  );

  // Another real client changes the version after this page read it.
  await api(`${installPath}/${installed.id}/update`, {
    expectedVersion: restored.version,
    releaseId: second.release.id
  });
  const conflict = await action('移除安装', '/remove', 409);
  assert.equal(conflict.error.code, 'workflow_installation_conflict');
  await page.getByText('安装状态已变化，请核对当前状态后重试。', { exact: true }).waitFor();
  await action('移除安装', '/remove');
  await page.getByRole('button', { name: '重新安装', exact: true }).waitFor();
  await action('重新安装', '/update');
  await page.getByRole('button', { name: '移除安装', exact: true }).waitFor();
  const failRead = async (route) =>
    route.request().method() === 'GET' ? route.abort('failed') : route.continue();
  await page.route('**/api/self/v1/workflow-installations?*', failRead);
  await action('移除安装', '/remove');
  await page
    .getByText('安装状态读取失败，请刷新后重试。', { exact: true })
    .waitFor({ timeout: 90000 });
  await page.getByRole('status').filter({ hasText: '上次读取为已安装' }).waitFor();
  await page.screenshot({
    path: join(evidence, 'read-failure-narrow.png'),
    fullPage: true,
    animations: 'disabled'
  });
  assert.equal(
    await page.getByRole('button', { name: '移除安装', exact: true }).isDisabled(),
    true
  );
  await page.unroute('**/api/self/v1/workflow-installations?*', failRead);
  await page.getByRole('button', { name: '刷新安装状态', exact: true }).click();
  await page.getByRole('button', { name: '重新安装', exact: true }).waitFor();
  assert.equal((await readInstallation()).status, 'removed');
  report.checks.push(
    'real CAS conflict refreshes observed version; interrupted reads preserve cached state, disable mutation, and recover to actual removed status'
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
