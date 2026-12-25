/** Shared application UI on real isolated local HTTP APIs; no desktop bridge or model calls. */
/* global document, window, localStorage, StorageEvent, innerWidth */
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createServer } from 'node:net';
import { chromium } from 'playwright';
import { createServer as createViteServer } from 'vite';
import { configSchema } from '@keeco/config';
import { startPersonalLocal } from '../../apps/api/dist/local-entry.js';
import { resumeWithTab } from './workspace-tabs.mjs';
const root = await mkdtemp(join(tmpdir(), 'keeco-frontend-i18n-'));
const evidence = resolve(
  '.local/frontend-i18n/acceptance',
  new Date().toISOString().replaceAll(':', '-')
);
await mkdir(evidence, { recursive: true });
const report = {
  isolated: true,
  desktopBridge: false,
  onlineBackend: false,
  nativeMobile: false,
  realModel: false,
  checks: [],
  errors: [],
  passed: false,
  cleaned: false
};
let host, browser, vite, page;
const server = createServer();
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const port = server.address().port;
await new Promise((r) => server.close(r));
const origin = `http://127.0.0.1:${port}`;
try {
  vite = await createViteServer({
    root: resolve('src/client'),
    configFile: resolve('src/client/vite.config.ts'),
    cacheDir: join(root, 'vite'),
    logLevel: 'error',
    server: { host: '127.0.0.1', port: 0, hmr: false, watch: null }
  });
  await vite.listen();
  const key = randomBytes(32);
  host = await startPersonalLocal(
    configSchema.parse({
      server: { port },
      identity: {
        mode: 'local-default',
        localOrigin: origin,
        cookieName: 'isolated_frontend_i18n'
      },
      personal: { dataRoot: join(root, 'data') },
      artifacts: { directory: join(root, 'attachments') },
      dev: { ui: { upstream: vite.resolvedUrls.local[0].replace(/\/$/, '') } },
      logging: { level: 'error' }
    }),
    {
      admissionRuns: true,
      hostKey: {
        id: 'frontend-i18n-test',
        state: async () => 'available',
        current: async () => ({ keyId: 'frontend-i18n-test', key }),
        historical: async () => null,
        close: async () => {}
      }
    }
  );
  browser = await chromium.launch({ channel: 'chrome', headless: true });
  const context = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
  const auth = await context.request.post(origin + '/api/v1/auth/local-default', {
    headers: {
      origin,
      'x-keeco-local-bootstrap': '1',
      'x-keeco-local-proof': host.issueLocalBootstrapProof()
    },
    data: {}
  });
  assert.equal(auth.status(), 200);
  const post = async (path, data) => {
    const r = await context.request.post(origin + path, { headers: { origin }, data });
    assert.ok(r.ok(), await r.text());
    return r.json();
  };
  const { project } = await post('/api/v1/projects', {
    name: '保留用户项目名称',
    description: '',
    commandKey: 'isolated-i18n-project'
  });
  await post(`/api/v1/projects/${project.id}/files/write`, {
    path: '保存.txt',
    content: '用户文件原文 Keep content',
    expectedVersion: 0
  });
  page = await context.newPage();
  page.setDefaultTimeout(20000);
  page.on('pageerror', (e) => report.errors.push(String(e)));
  const switchLanguage = async (language) => {
    await page.evaluate((value) => {
      localStorage.setItem('tlaic.language', value);
      window.dispatchEvent(new StorageEvent('storage', { key: 'tlaic.language' }));
    }, language);
  };
  await page.goto(origin + '/session?project=' + project.id, { waitUntil: 'domcontentloaded' });
  const input = page.getByRole('textbox', { name: '消息输入', exact: true });
  await input.fill('保留草稿与选区 / Keep my draft');
  await input.evaluate((el) => {
    el.dataset.i18nIdentity = 'preserved';
    el.setSelectionRange(2, 6);
    el.focus();
  });
  await switchLanguage('en-US');
  const englishInput = page.getByRole('textbox', { name: 'Message input', exact: true });
  await englishInput.waitFor();
  assert.equal(await englishInput.inputValue(), '保留草稿与选区 / Keep my draft');
  assert.deepEqual(
    await englishInput.evaluate((el) => ({
      identity: el.dataset.i18nIdentity,
      start: el.selectionStart,
      end: el.selectionEnd,
      focused: document.activeElement === el
    })),
    { identity: 'preserved', start: 2, end: 6, focused: true }
  );
  await page.getByRole('button', { name: 'Open extensions menu', exact: true }).click();
  await page.getByRole('option', { name: /Plan/ }).waitFor();
  assert.equal(await page.getByRole('option', { name: /计划/ }).count(), 0);
  await page.keyboard.press('Escape');
  report.checks.push(
    'Live language switch preserves composer DOM, draft, focus and selection; real backend command names are English'
  );
  await switchLanguage('zh-CN');
  await resumeWithTab(page, `session:project:${project.id}`, {
    key: `project-files:${project.id}`,
    kind: 'project-files',
    projectId: project.id,
    title: '文件'
  });
  await page.getByRole('tab', { name: '文件', exact: true }).last().waitFor();
  const file = page.getByText('保存.txt', { exact: true });
  await file.first().dblclick();
  await page.getByRole('tab', { name: '保存.txt', exact: true }).waitFor();
  await switchLanguage('en-US');
  await page.getByRole('tab', { name: 'File', exact: true }).last().waitFor();
  await page.getByRole('tab', { name: '保存.txt', exact: true }).waitFor();
  await page.getByRole('tab', { name: '保存.txt', exact: true }).click({ button: 'right' });
  await page.getByRole('menuitem', { name: 'Close other tabs', exact: true }).waitFor();
  await page.keyboard.press('Escape');
  const content = await context.request
    .get(
      origin + `/api/v1/projects/${project.id}/files/entry?path=${encodeURIComponent('保存.txt')}`
    )
    .then((r) => r.json());
  assert.match(JSON.stringify(content), /用户文件原文 Keep content/);
  report.checks.push(
    'Existing fixed tabs and tab menus update; user filename and saved file content are unchanged'
  );
  for (const width of [1440, 768, 390]) {
    await page.setViewportSize({ width, height: 900 });
    await page.goto(origin + '/session?project=' + project.id, { waitUntil: 'domcontentloaded' });
    await page.getByRole('textbox', { name: 'Message input', exact: true }).waitFor();
    await page
      .getByRole('textbox', { name: 'Message input', exact: true })
      .fill('移动端草稿 Mobile draft');
    await page.getByRole('button', { name: 'Open extensions menu', exact: true }).click();
    await page.getByRole('option', { name: /Plan/ }).waitFor();
    const overflow = await page.evaluate(
      () => document.documentElement.scrollWidth > innerWidth + 1
    );
    assert.equal(overflow, false, `horizontal overflow at ${width}`);
    await page.screenshot({ path: join(evidence, `composer-en-${width}.png`) });
    await page.keyboard.press('Escape');
    await switchLanguage('zh-CN');
    await page.getByRole('textbox', { name: '消息输入', exact: true }).waitFor();
    assert.equal(
      await page.getByRole('textbox', { name: '消息输入', exact: true }).inputValue(),
      '移动端草稿 Mobile draft'
    );
    await switchLanguage('en-US');
    report.checks.push(
      `${width}px responsive Web: composer and command menu, language switch, draft retained, no page overflow`
    );
  }
  await page.goto(origin + '/market/skills');
  await page.getByText('Code development and verification', { exact: true }).waitFor();
  await page.screenshot({ path: join(evidence, 'store-en-mobile.png') });
  await page.goto(origin + '/settings');
  await page.getByRole('combobox', { name: 'Interface language', exact: true }).waitFor();
  await page.reload();
  await page.getByRole('combobox', { name: 'Interface language', exact: true }).waitFor();
  assert.equal(await page.evaluate(() => localStorage.getItem('tlaic.language')), 'en-US');
  report.checks.push(
    'English shared store and settings load on narrow Web; language survives reload'
  );
  assert.deepEqual(report.errors, []);
  report.passed = true;
} catch (error) {
  report.failure = String(error.stack || error);
  if (page) await page.screenshot({ path: join(evidence, 'failure.png') }).catch(() => {});
  process.exitCode = 1;
} finally {
  await browser?.close();
  await host?.close();
  await vite?.close();
  await rm(root, { recursive: true, force: true });
  report.cleaned = true;
  await writeFile(join(evidence, 'report.json'), JSON.stringify(report, null, 2));
  console.log(JSON.stringify({ ...report, evidence }));
}
