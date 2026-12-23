// Real isolated persistence and browser navigation. No model calls or model substitutes.
/* global document, innerWidth */
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtemp, mkdir, rm, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createServer } from 'node:net';
import { chromium } from 'playwright';
import { newEntityId } from '@keeco/ids';
import { configSchema } from '@keeco/config';
import { startPersonalLocal } from '../../apps/api/dist/local-entry.js';
import { pluginTool } from '../lib/plugin-tools.mjs';
const { UnifiedDataStore, textDigest } = await pluginTool('data.navigation');

const root = await mkdtemp(join(tmpdir(), 'keeco-agent-product-ui-'));
const evidence = resolve(process.argv[2] || '.local/agent-product-browser');
await mkdir(evidence, { recursive: true });
const report = { passed: false, cleaned: false, modelCalls: 0, checks: [], pageErrors: [] };
let host, browser;
try {
  const socket = createServer();
  await new Promise((done) => socket.listen(0, '127.0.0.1', done));
  const port = socket.address().port;
  await new Promise((done) => socket.close(done));
  const origin = `http://127.0.0.1:${port}`;
  const key = randomBytes(32);
  host = await startPersonalLocal(
    configSchema.parse({
      server: { port },
      identity: {
        mode: 'local-default',
        localOrigin: origin,
        cookieName: `product_${process.pid}`
      },
      personal: { dataRoot: join(root, 'data') },
      artifacts: { directory: join(root, 'attachments') },
      logging: { level: 'silent' },
      dev: { ui: { upstream: 'http://127.0.0.1:5173' } }
    }),
    {
      admissionRuns: true,
      hostKey: {
        id: 'isolated-product',
        state: async () => 'available',
        current: async () => ({ keyId: 'isolated-product', key }),
        historical: async () => null,
        close: async () => {}
      }
    }
  );
  browser = await chromium.launch({ headless: true });
  const context = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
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
    assert.equal(response.status(), 200, `${path}: ${await response.text()}`);
    return response.json();
  };
  const me = await api('/api/v1/me');
  const skills = await api('/api/self/v1/skill');
  const builtin = skills.data.find((skill) => skill.canManage === false && skill.latestRevisionId);
  assert(builtin, 'System skill must expose its effective management permission');
  const sessionId = newEntityId();
  await host.runtime.context.personalLocalSessions.store.createSession({
    tenantId: me.tenantId,
    sessionId,
    workspaceId: 'default',
    ownerType: 'human',
    ownerId: me.id,
    title: '规划路径验收会议',
    now: new Date()
  });
  const started = await api(`/api/v1/sessions/${sessionId}/meeting`, { action: 'start' });
  await api(`/api/v1/sessions/${sessionId}/meeting`, {
    action: 'state',
    status: 'ended',
    durationMs: 0,
    captureId: started.meeting.captureId
  });
  const project = (
    await api('/api/v1/projects', {
      name: '会议筛选项目',
      description: '',
      commandKey: `meeting-filter-${process.pid}`
    })
  ).project;
  await api(`/api/v1/sessions/${sessionId}/project`, {
    projectId: project.id,
    expectedRevision: (
      await host.runtime.context.personalLocalSessions.store.getSession(
        { tenantId: me.tenantId },
        sessionId
      )
    ).revision
  });
  await host.runtime.context.sqliteDatabase.query(
    "UPDATE session_meetings SET body=json_set(body,'$.createdAt',?) WHERE session_id=?",
    ['2024-01-15T08:00:00.000Z', sessionId]
  );
  // More than one page, without any audio/model output: verify filters do not
  // accidentally inspect only the first page, and cursors neither skip nor repeat.
  for (let index = 0; index < 24; index++) {
    const id = newEntityId();
    await host.runtime.context.personalLocalSessions.store.createSession({
      tenantId: me.tenantId,
      sessionId: id,
      workspaceId: 'default',
      ownerType: 'human',
      ownerId: me.id,
      title: `分页会议 ${index + 1}`,
      now: new Date()
    });
    const capture = await api(`/api/v1/sessions/${id}/meeting`, { action: 'start' });
    await api(`/api/v1/sessions/${id}/meeting`, {
      action: 'state',
      status: 'ended',
      durationMs: 0,
      captureId: capture.meeting.captureId
    });
  }
  const firstPage = await api('/api/v1/meetings');
  assert.equal(firstPage.items.length, 20);
  const secondPage = await api(`/api/v1/meetings?after=${firstPage.nextCursor}`);
  assert.equal(secondPage.items.length, 5);
  assert.equal(
    new Set([...firstPage.items, ...secondPage.items].map((item) => item.sessionId)).size,
    25
  );
  const filtered = await api(`/api/v1/meetings?projectId=${project.id}`);
  assert.deepEqual(
    filtered.items.map((item) => item.sessionId),
    [sessionId]
  );
  assert.equal(filtered.nextCursor, undefined);
  assert.equal((await api('/api/v1/meetings?projectId=none')).items.length, 20);
  const dated = await api('/api/v1/meetings?from=2024-01-01T00:00:00Z&until=2024-02-01T00:00:00Z');
  assert.deepEqual(
    dated.items.map((item) => item.sessionId),
    [sessionId]
  );
  assert.equal(
    (await api('/api/v1/meetings?from=2024-01-01T00:00:00Z&until=2024-01-15T08:00:00Z')).items
      .length,
    0
  );
  assert.equal((await api(`/api/v1/meetings?projectId=${newEntityId()}`)).items.length, 0);
  assert.equal((await context.request.get(origin + '/api/v1/meetings?from=bad')).status(), 400);
  report.checks.push(
    'meeting-project-filter-after-first-page; time-boundaries; pagination-no-loss; invalid-filter-rejected'
  );
  const file = join(root, 'source.md');
  const text = 'This original stays intact after withdrawal.';
  await writeFile(file, text);
  const sources = await UnifiedDataStore.open(
    host.runtime.context.sqliteDatabase,
    { read: async () => readFile(file, 'utf8') },
    {},
    { authorize: async (inv) => assert.equal(inv.accountId, me.accountId) }
  );
  await sources.store(
    {
      accountId: me.accountId,
      sessionId,
      installationId: newEntityId(),
      operationId: newEntityId(),
      releaseDigest: 'acceptance-file-owner',
      signal: new AbortController().signal
    },
    {
      resource: { kind: 'keeco', owner: 'acceptance-file', entityId: newEntityId() },
      revision: '1',
      digest: textDigest(text),
      readMode: 'immutable'
    },
    'document',
    null,
    '路径验收资料.md'
  );
  const page = await context.newPage();
  page.setDefaultTimeout(25000);
  page.on('pageerror', (error) => report.pageErrors.push(error.message));
  await page.goto(origin);
  const composer = page.getByRole('textbox', { name: '消息输入', exact: true });
  await composer.fill('模型连接后保留这份草稿');
  assert.equal(await page.getByRole('dialog').count(), 0);
  await page.getByRole('button', { name: '连接模型', exact: true }).click();
  await page.getByRole('dialog', { name: '连接模型服务' }).waitFor();
  await page.keyboard.press('Escape');
  await page.getByRole('dialog').waitFor({ state: 'hidden' });
  assert.equal(await composer.inputValue(), '模型连接后保留这份草稿');
  report.checks.push('first-open-no-modal; inline-model-repair-preserves-draft');
  for (const width of [1440, 390]) {
    await page.setViewportSize({ width, height: 1000 });
    await page.goto(origin + `/market/skill?id=${builtin.id}`);
    await page.getByRole('heading', { name: builtin.name, exact: true }).waitFor();
    assert.equal(await page.getByRole('button', { name: '管理', exact: true }).count(), 0);
    assert.equal(await page.getByRole('article', { name: /文件内容/ }).count(), 0);
    const instructions = page.locator('summary').filter({ hasText: '指令内容' });
    await instructions.focus();
    await page.keyboard.press('Enter');
    await page.getByRole('article', { name: /文件内容/ }).waitFor();
    await page.screenshot({ path: join(evidence, `skill-${width}.png`) });
    assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1));
    report.checks.push(`builtin-no-management; instructions-keyboard-${width}`);
    await page.goto(origin + '/files/sources');
    await page.getByRole('button', { name: /路径验收资料.md/ }).waitFor();
    await page.getByRole('textbox', { name: '搜索已接入资料' }).fill('absent');
    await page.getByText('没有匹配的资料', { exact: true }).waitFor();
    await page.getByRole('textbox', { name: '搜索已接入资料' }).fill('');
    const row = page.getByRole('button', { name: /路径验收资料.md/ });
    await row.focus();
    await page.keyboard.press('Enter');
    await page.getByRole('dialog', { name: '路径验收资料.md' }).waitFor();
    await page.keyboard.press('Escape');
    await page.getByRole('dialog').waitFor({ state: 'hidden' });
    await page.screenshot({ path: join(evidence, `sources-${width}.png`) });
    assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1));
    // Transport faults only: no model or ASR responses are installed/replaced.
    const sourcesRoute = /\/api\/v1\/data\/sources(?:\?|$)/;
    let releaseRead;
    const readGate = new Promise((done) => {
      releaseRead = done;
    });
    await page.route(sourcesRoute, async (route) => {
      await readGate;
      await route.continue();
    });
    await page.reload({ waitUntil: 'domcontentloaded' });
    const loading = page.locator('.connected-data-page').getByRole('status');
    await loading.filter({ hasText: '读取中' }).waitFor();
    assert.equal(await loading.getAttribute('aria-busy'), 'true');
    assert.equal(await page.getByText('没有已接入资料', { exact: true }).count(), 0);
    releaseRead();
    await page.getByRole('button', { name: /路径验收资料.md/ }).waitFor();
    await page.unroute(sourcesRoute);
    await page.route(sourcesRoute, (route) =>
      route.fulfill({
        status: 503,
        contentType: 'application/json',
        body: JSON.stringify({
          error: { code: 'acceptance_read_unavailable', message: '服务暂不可用' }
        })
      })
    );
    await page.reload();
    // Shared GET recovery has a 30-second deadline; wait beyond that budget.
    await page.getByRole('heading', { name: '读取失败', exact: true }).waitFor({ timeout: 40000 });
    assert.equal(await page.getByText('没有已接入资料', { exact: true }).count(), 0);
    await page.screenshot({ path: join(evidence, `sources-failed-${width}.png`) });
    assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1));
    await page.unroute(sourcesRoute);
    await page
      .locator('.connected-data-page')
      .getByRole('button', { name: '重试', exact: true })
      .focus();
    await page.keyboard.press('Enter');
    await page.getByRole('button', { name: /路径验收资料.md/ }).waitFor();
    assert.equal(await page.getByRole('heading', { name: '读取失败', exact: true }).count(), 0);
    await page.route(sourcesRoute, (route) =>
      route.fulfill({
        status: 403,
        contentType: 'application/json',
        body: JSON.stringify({
          error: { code: 'source_access_revoked', message: '资料访问已撤销，请重新选择来源。' }
        })
      })
    );
    await page.reload();
    await page.getByText('资料访问已撤销，请重新选择来源。', { exact: true }).waitFor();
    assert.equal(await page.getByText('没有已接入资料', { exact: true }).count(), 0);
    await page.unroute(sourcesRoute);
    await page
      .locator('.connected-data-page')
      .getByRole('button', { name: '重试', exact: true })
      .click();
    await page.getByRole('button', { name: /路径验收资料.md/ }).waitFor();
    report.checks.push(`load-failure-empty-distinct; retry-keyboard-actual-source-${width}`);
    report.checks.push(`source-access-failure-reason-preserved-${width}`);
    await page.getByRole('tab', { name: '会议', exact: true }).click();
    await page.getByRole('combobox', { name: '筛选会议项目' }).click();
    await page.getByText('会议筛选项目', { exact: true }).last().click();
    await page.getByRole('link', { name: /规划路径验收会议/ }).waitFor();
    await page.getByText('已结束无语音', { exact: true }).waitFor();
    await page.getByLabel('开始日期', { exact: true }).fill('2024-01-01');
    await page.getByLabel('结束日期', { exact: true }).fill('2024-01-31');
    await page.waitForURL(
      (url) =>
        url.searchParams.get('from') === '2024-01-01' &&
        url.searchParams.get('until') === '2024-01-31'
    );
    await page.getByRole('link', { name: /规划路径验收会议/ }).waitFor();
    await page.reload();
    assert.equal(await page.getByLabel('开始日期', { exact: true }).inputValue(), '2024-01-01');
    const meetingLink = page.getByRole('link', { name: /规划路径验收会议/ });
    await meetingLink.focus();
    await page.keyboard.press('Enter');
    await page.waitForURL(`**/session/${sessionId}?meeting=1`);
    await page.goBack();
    await page.getByRole('link', { name: /规划路径验收会议/ }).waitFor();
    assert.equal(await page.getByLabel('结束日期', { exact: true }).inputValue(), '2024-01-31');
    assert.equal(new URL(page.url()).searchParams.get('projectId'), project.id);
    await page.screenshot({ path: join(evidence, `meetings-${width}.png`) });
    assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1));
    report.checks.push(
      `sources-search-keyboard; meetings-filter-keyboard-return-reload; no-overflow-${width}`
    );
  }
  await page.goto(origin + '/files/sources');
  await page.getByRole('button', { name: /路径验收资料.md/ }).click();
  await page.getByRole('button', { name: '移除资料', exact: true }).click();
  await page.getByRole('button', { name: '确认移除', exact: true }).click();
  await page.getByText('没有已接入资料', { exact: true }).waitFor();
  await page.reload();
  await page.getByText('没有已接入资料', { exact: true }).waitFor();
  assert.equal(await readFile(file, 'utf8'), text);
  report.checks.push('withdrawal-persists-with-original-retained');
  assert.deepEqual(report.pageErrors, []);
  report.passed = true;
} catch (error) {
  report.error = String(error.stack ?? error);
  process.exitCode = 1;
} finally {
  await browser?.close();
  await host?.close();
  await rm(root, { recursive: true, force: true });
  report.cleaned = true;
  await writeFile(join(evidence, 'report.json'), JSON.stringify(report, null, 2));
  console.log(JSON.stringify(report));
}
