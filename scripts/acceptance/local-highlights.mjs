/** Workspace frontend + isolated SQLite; no daily data or cloud resources. */
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createServer } from 'node:net';
import { chromium } from 'playwright';
import { configSchema } from '@keeco/config';
import { newEntityId } from '@keeco/ids';
import { startPersonalLocal } from '../../apps/api/dist/local-entry.js';

const root = await mkdtemp(join(tmpdir(), 'keeco-highlights-browser-'));
const evidence = resolve('.local/highlights-local-acceptance');
await mkdir(evidence, { recursive: true });
const socket = createServer();
await new Promise((done) => socket.listen(0, '127.0.0.1', done));
const port = socket.address().port;
await new Promise((done) => socket.close(done));
const origin = `http://127.0.0.1:${port}`;
const key = randomBytes(32);
const report = { isolated: true, checks: [], passed: false, cleaned: false };
let host, browser, page;
try {
  host = await startPersonalLocal(
    configSchema.parse({
      server: { port },
      identity: {
        mode: 'local-default',
        localOrigin: origin,
        cookieName: `highlights_${randomBytes(6).toString('hex')}`
      },
      personal: { dataRoot: join(root, 'data') },
      artifacts: { directory: join(root, 'attachments') },
      dev: { ui: { upstream: 'http://127.0.0.1:5173' } },
      logging: { level: 'error' }
    }),
    {
      admissionRuns: true,
      hostKey: {
        id: 'highlights-browser',
        state: async () => 'available',
        current: async () => ({ keyId: 'highlights-browser', key }),
        historical: async () => null,
        close: async () => {}
      }
    }
  );
  browser = await chromium.launch({ headless: true, channel: 'chrome' });
  const context = await browser.newContext({ viewport: { width: 1512, height: 982 } });
  const auth = await context.request.post(`${origin}/api/v1/auth/local-default`, {
    headers: {
      origin,
      'x-keeco-local-bootstrap': '1',
      'x-keeco-local-proof': host.issueLocalBootstrapProof()
    },
    data: {}
  });
  assert.equal(auth.status(), 200);
  const post = async (path, data) => {
    const response = await context.request.post(origin + path, { headers: { origin }, data });
    assert.equal(response.ok(), true, await response.text());
    return response.json();
  };
  const { project } = await post('/api/v1/projects', {
    name: '灵玑',
    commandKey: 'highlight-browser-project'
  });
  page = await context.newPage();
  page.setDefaultTimeout(15000);
  const errors = [];
  page.on('pageerror', (error) => errors.push(String(error)));
  await page.goto(`${origin}/session?project=${project.id}&tab=highlights`, {
    waitUntil: 'networkidle'
  });
  const list = page.locator('.highlights-list');
  await list.getByText('还没有项目收藏').waitFor();
  assert.equal(await list.getByRole('combobox').count(), 0);
  assert.equal(await list.getByText('收藏夹加载失败。').count(), 0);
  await page.screenshot({ path: join(evidence, 'empty.png'), fullPage: true });
  report.checks.push('project empty state loads, both dropdowns absent');
  const me = await (await context.request.get(origin + '/api/v1/me')).json();
  const session = await host.runtime.context.personalLocalSessions.store.createSession({
    sessionId: newEntityId(),
    tenantId: me.tenantId,
    workspaceId: 'default',
    ownerType: 'human',
    ownerId: me.id,
    title: '项目讨论',
    now: new Date(),
    management: { commandKey: 'highlight-browser-session', projectId: project.id }
  });
  const itemId = newEntityId();
  await host.runtime.context.sqliteDatabase.query(
    'INSERT INTO session_items(id,session_id,tenant_id,kind,payload,updated_at) VALUES(?,?,?,?,?,?)',
    [
      itemId,
      session.id,
      me.tenantId,
      'user_message',
      JSON.stringify({ text: '优先完成个人使用闭环，再扩展企业资源。', inputSeq: 1 }),
      new Date().toISOString()
    ]
  );
  await post('/api/v1/highlights', {
    scope: { kind: 'session', sessionId: session.id },
    type: 'quote',
    source: { kind: 'session_item', sessionId: session.id, itemId },
    title: '个人优先的产品原则'
  });
  await page.reload({ waitUntil: 'networkidle' });
  await list.getByText('个人优先的产品原则', { exact: true }).waitFor();
  await list.getByRole('button', { name: '收藏操作：个人优先的产品原则' }).click();
  await page.getByText('仅对我隐藏', { exact: true }).click();
  await list.getByText('还没有项目收藏').waitFor();
  await list.getByRole('tab', { name: '已隐藏', exact: true }).click();
  await list.getByText('个人优先的产品原则', { exact: true }).waitFor();
  await list.getByRole('button', { name: '收藏操作：个人优先的产品原则' }).click();
  await page.getByText('恢复显示', { exact: true }).click();
  await list.getByText('暂无匹配的收藏').waitFor();
  await list.getByRole('tab', { name: '收藏', exact: true }).click();
  await list.getByText('个人优先的产品原则', { exact: true }).waitFor();
  await list.getByRole('button', { name: '收藏操作：个人优先的产品原则' }).click();
  await page.getByText('取消收藏', { exact: true }).click();
  await list.getByRole('tab', { name: '已取消', exact: true }).click();
  await list.getByText('个人优先的产品原则', { exact: true }).waitFor();
  await list.getByRole('button', { name: '收藏操作：个人优先的产品原则' }).click();
  await page.getByText('恢复收藏', { exact: true }).click();
  await list.getByText('暂无匹配的收藏').waitFor();
  await list.getByRole('tab', { name: '收藏', exact: true }).click();
  await list.getByText('个人优先的产品原则', { exact: true }).waitFor();
  report.checks.push('mark, hide, unhide, dismiss and restore through real API and UI');
  await list.getByRole('textbox', { name: '搜索收藏夹' }).fill('不存在的内容');
  await list.getByText('暂无匹配的收藏').waitFor();
  await list.getByRole('textbox', { name: '搜索收藏夹' }).fill('企业资源');
  await list.getByText('个人优先的产品原则', { exact: true }).waitFor();
  await list.getByRole('textbox', { name: '搜索收藏夹' }).fill('');
  await page.screenshot({ path: join(evidence, 'favorites.png'), fullPage: true });
  report.checks.push('search matches source text');
  await page.setViewportSize({ width: 390, height: 844 });
  await page.screenshot({ path: join(evidence, 'mobile.png'), fullPage: true });
  assert.equal(await list.getByRole('combobox').count(), 0);
  report.checks.push('narrow viewport retains shared text tabs');
  assert.deepEqual(errors, []);
  report.passed = true;
} catch (error) {
  if (page) {
    await page.screenshot({ path: join(evidence, 'failure.png'), fullPage: true });
    await writeFile(join(evidence, 'failure.txt'), await page.locator('body').innerText());
  }
  throw error;
} finally {
  await browser?.close();
  await host?.close();
  await rm(root, { recursive: true, force: true });
  report.cleaned = true;
  await writeFile(join(evidence, 'report.json'), JSON.stringify(report, null, 2));
}
console.log(JSON.stringify(report, null, 2));
