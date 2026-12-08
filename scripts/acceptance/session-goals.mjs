/** Shared goal controls against an isolated owner database and real budget ledger. */
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { chromium } from 'playwright';
import { configSchema } from '@keeco/config';
import { newEntityId } from '@keeco/ids';
import { openSqliteBudgetReservations } from '@keeco/quota';
import { startPersonalLocal } from '../../apps/api/dist/local-entry.js';

const root = await mkdtemp(join(tmpdir(), 'keeco-goal-controls-'));
const evidence = resolve('.local/session-goals-acceptance');
await mkdir(evidence, { recursive: true });
const socket = createServer();
await new Promise((done) => socket.listen(0, '127.0.0.1', done));
const port = socket.address().port;
await new Promise((done) => socket.close(done));
const origin = `http://127.0.0.1:${port}`;
const report = {
  isolated: true,
  realModel: false,
  ledgerReceipts: 'explicit fixture',
  checks: [],
  passed: false,
  cleaned: false
};
let host, browser;
try {
  const key = randomBytes(32);
  host = await startPersonalLocal(
    configSchema.parse({
      server: { port },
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
        cookieName: 'isolated_goal_controls'
      },
      dev: { ui: { upstream: 'http://127.0.0.1:5173' } },
      logging: { level: 'error' }
    }),
    {
      admissionRuns: true,
      hostKey: {
        id: 'goal-controls',
        state: async () => 'available',
        current: async () => ({ keyId: 'goal-controls', key }),
        historical: async () => null,
        close: async () => {}
      }
    }
  );
  browser = await chromium.launch({ headless: true });
  const context = await browser.newContext({ viewport: { width: 1512, height: 982 } });
  const boot = await context.request.post(`${origin}/api/v1/auth/local-default`, {
    headers: {
      origin,
      'x-keeco-local-bootstrap': '1',
      'x-keeco-local-proof': host.issueLocalBootstrapProof()
    },
    data: {}
  });
  assert.equal(boot.status(), 200);
  const post = async (path, data, status = 200) => {
    const response = await context.request.post(`${origin}${path}`, { data });
    assert.equal(response.status(), status, await response.text());
    return response.json();
  };
  const draft = await post('/api/v1/session-drafts', {}, 201);
  const accepted = await post(
    '/api/v1/session-inputs',
    { submissionToken: draft.submissionToken, kind: 'context', text: '项目测试与回归检查' },
    200
  );
  const goalDraft = await post('/api/v1/session-drafts', {}, 201);
  const created = await post(
    `/api/v1/sessions/${accepted.sessionId}/goals`,
    {
      creationToken: goalDraft.submissionToken,
      draftId: goalDraft.draftId,
      objective: '修复项目测试并提交可审阅的变更。每次修改后验证相关用例，保留真实结果。',
      nextWake: new Date(Date.now() + 3_600_000).toISOString(),
      quota: { maxWakes: 5, maxElapsedMs: 7_200_000, maxTokens: 300_000 },
      continuationPolicy: { intervalMs: 600_000 }
    },
    201
  );
  const ledger = await openSqliteBudgetReservations(host.runtime.context.sqliteDatabase);
  const budget = {
    tenantId: created.goal.tenantId,
    bucket: `goal:${created.goal.id}:tokens`,
    limit: 300_000,
    amount: 60_000,
    windowMs: null
  };
  const first = newEntityId();
  await ledger.reserve({ ...budget, id: first });
  await ledger.settle(first, 40_000);
  await ledger.reserve({ ...budget, id: newEntityId() });
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', (error) => errors.push(String(error)));
  page.setDefaultTimeout(20_000);
  await page.goto(`${origin}/session/${accepted.sessionId}`, { waitUntil: 'domcontentloaded' });
  await page.getByRole('button', { name: '先看看工作台', exact: true }).click();
  await page.getByRole('button', { name: '会话操作', exact: true }).click();
  await page.getByRole('menuitem', { name: '目标与续行', exact: true }).click();
  await page.keyboard.press('Escape');
  const pane = page.getByRole('region', { name: '目标续行' });
  await pane.getByText('40,000', { exact: true }).waitFor();
  await pane.getByText('60,000', { exact: true }).waitFor();
  await pane.getByText('200,000', { exact: true }).waitFor();
  report.checks.push(
    'real authorized API and SQLite ledger render distinct charges, unknown holds and remaining capacity'
  );
  await pane.getByRole('button', { name: '暂停', exact: true }).click();
  await pane.getByText('已暂停', { exact: true }).waitFor();
  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.getByRole('button', { name: '会话操作', exact: true }).click();
  await page.getByRole('menuitem', { name: '目标与续行', exact: true }).click();
  await page.keyboard.press('Escape');
  await pane.getByText('已暂停', { exact: true }).waitFor();
  await pane.getByRole('button', { name: '继续', exact: true }).click();
  await pane.getByText('运行中', { exact: true }).waitFor();
  await pane.getByRole('button', { name: '停止目标', exact: true }).click();
  await pane.getByText('已停止', { exact: true }).waitFor();
  assert.equal(await pane.getByRole('button', { name: '继续', exact: true }).count(), 0);
  report.checks.push(
    'pause survives reload; authorized resume and stop persist without claiming completion'
  );
  await pane.getByLabel('目标内容', { exact: true }).fill('检查后续回归结果');
  await pane.getByLabel('模型 Token 上限（可选）', { exact: true }).fill('250000');
  await pane.getByRole('button', { name: '开启目标', exact: true }).click();
  await pane.locator('.sess-goal-card').getByText('检查后续回归结果', { exact: true }).waitFor();
  const result = await (
    await context.request.get(`${origin}/api/v1/sessions/${accepted.sessionId}/goals`)
  ).json();
  const added = result.goals.find((goal) => goal.objective === '检查后续回归结果');
  assert.equal(added.quota.maxTokens, 250000);
  // Stop the isolated test goal before leaving the page; no real model is configured.
  if (added.status === 'active')
    await post(`/api/v1/sessions/${accepted.sessionId}/goals/${added.id}/control`, {
      expectedRevision: added.revision,
      status: 'stopped'
    });
  await pane.getByRole('button', { name: '刷新状态', exact: true }).click();
  report.checks.push('form persists the selected Token cap using a backend-issued goal identity');
  await page.screenshot({ path: join(evidence, 'goals-desktop.png'), animations: 'disabled' });
  await page.setViewportSize({ width: 390, height: 844 });
  await pane.getByLabel('模型 Token 上限（可选）', { exact: true }).scrollIntoViewIfNeeded();
  const overflow = await page.evaluate(
    () => globalThis.document.documentElement.scrollWidth > globalThis.innerWidth
  );
  assert.equal(overflow, false);
  for (const input of await pane.locator('input, textarea').all()) {
    const bounds = await input.boundingBox();
    assert.ok(bounds && bounds.x >= 0 && bounds.x + bounds.width <= 391);
  }
  await page.screenshot({ path: join(evidence, 'goals-narrow.png'), animations: 'disabled' });
  report.checks.push(
    'budget fields and actions remain usable in the 390px workspace without horizontal overflow'
  );
  assert.deepEqual(errors, []);
  report.passed = true;
} catch (error) {
  report.error = error instanceof Error ? error.stack : String(error);
  const page = browser?.contexts()[0]?.pages()[0];
  if (page) {
    report.visibleText = (await page.locator('body').innerText()).slice(-6000);
    await page.screenshot({ path: join(evidence, 'failure.png') }).catch(() => {});
  }
  process.exitCode = 1;
} finally {
  await browser?.close();
  await host?.close();
  await rm(root, { recursive: true, force: true });
  report.cleaned = true;
  await writeFile(join(evidence, 'report.json'), JSON.stringify(report, null, 2));
  console.log(JSON.stringify(report, null, 2));
}
