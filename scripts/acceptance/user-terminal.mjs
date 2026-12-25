/** Real macOS PTY + current shared UI, independent SQLite/cookie/attachments/home/project. */
/* global document, innerWidth, window, localStorage, StorageEvent */
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtemp, mkdir, realpath, rm, writeFile, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createServer } from 'node:net';
import { chromium } from 'playwright';
import { createServer as createViteServer } from 'vite';
import { configSchema } from '@keeco/config';
import { startPersonalLocal } from '../../apps/api/dist/local-entry.js';
import { resumeWithTab } from './workspace-tabs.mjs';
const root = await realpath(await mkdtemp(join(tmpdir(), 'keeco-terminal-ui-')));
const evidence = resolve(
  '.local/user-terminal-acceptance',
  new Date().toISOString().replaceAll(':', '-')
);
await mkdir(evidence, { recursive: true });
const report = {
  isolated: true,
  nativePty: process.platform,
  desktopHandshake: 'explicit host capability test port',
  installedPackage: false,
  realModel: false,
  checks: [],
  errors: [],
  passed: false,
  cleaned: false
};
let host, browser, vite, page;
const ownedPids = new Set();
const server = createServer();
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const port = server.address().port;
await new Promise((r) => server.close(r));
const origin = `http://127.0.0.1:${port}`;
try {
  const project = join(root, 'project');
  await mkdir(project);
  await mkdir(join(project, 'server'));
  await mkdir(join(project, 'client'));
  await writeFile(join(project, 'server/index.ts'), 'export const server = true;\n');
  await writeFile(join(project, 'client/index.ts'), 'export const client = true;\n');
  // Vite must use this fixture's host, never the developer's personal config.
  const clientConfig = join(root, 'client.yaml');
  await writeFile(
    clientConfig,
    JSON.stringify({
      server: { host: '127.0.0.1', port },
      personal: { dataRoot: join(root, 'data') },
      identity: { localOrigin: origin }
    })
  );
  process.env.KEECO_DEV_API_CONFIG = clientConfig;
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
      identity: { mode: 'local-default', localOrigin: origin, cookieName: 'isolated_terminal' },
      personal: { dataRoot: join(root, 'data') },
      artifacts: { directory: join(root, 'attachments') },
      dev: { ui: { upstream: vite.resolvedUrls.local[0].replace(/\/$/, '') } },
      logging: { level: 'error' }
    }),
    {
      admissionRuns: true,
      userTerminalHome: root,
      hostKey: {
        id: 'terminal-test-host',
        state: async () => 'available',
        current: async () => ({ keyId: 'terminal-test-host', key }),
        historical: async () => null,
        close: async () => {},
        chooseProjectDirectory: async () => project,
        userTerminalsAvailable: async () => true
      }
    }
  );
  browser = await chromium.launch({ headless: true, channel: 'chrome' });
  const context = await browser.newContext({ viewport: { width: 1512, height: 982 } });
  await context.route('**/*', (route) => {
    const url = new URL(route.request().url());
    if (['http:', 'https:'].includes(url.protocol) && url.origin !== origin) {
      report.errors.push(`Blocked request outside isolated fixture: ${url.origin}`);
      return route.abort();
    }
    return route.continue();
  });
  const unauth = await context.request.get(origin + '/api/v1/user-terminals/environment');
  assert.equal(unauth.status(), 401);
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
    const res = await context.request.post(origin + path, { headers: { origin }, data });
    assert.equal(res.ok(), true, await res.text());
    return res.json();
  };
  const { selection } = await post('/api/v1/projects/local-folder/choose', {});
  const { project: record } = await post('/api/v1/projects/local-folder/create', {
    name: '终端隔离验收',
    description: '',
    commandKey: 'terminal-project',
    selectionToken: selection.token
  });
  const foreign = await context.request.post(origin + '/api/v1/user-terminals', {
    headers: { origin: 'https://untrusted.example' },
    data: { shell: '/bin/sh', requestKey: 'foreign' }
  });
  assert.equal(foreign.status(), 403);
  const arbitrary = await context.request.post(origin + '/api/v1/user-terminals', {
    headers: { origin },
    data: { shell: '/bin/sh', requestKey: 'arbitrary', cwd: '/', env: { PRIVATE_KEY: 'refused' } }
  });
  assert.equal(arbitrary.status(), 400);
  page = await context.newPage();
  page.on('pageerror', (e) => report.errors.push(String(e)));
  const dismissSetup = async (current = page) => {
    const welcome = current.getByRole('dialog', { name: '欢迎使用 KeeCo', exact: true });
    await welcome.waitFor({ state: 'visible', timeout: 3000 }).catch(() => {});
    if (await welcome.isVisible()) await current.keyboard.press('Escape');
  };
  const { project: unbound } = await post('/api/v1/projects', {
    name: '未关联文件夹的项目',
    description: '',
    commandKey: 'terminal-unbound-project'
  });
  const fallback = await context.request
    .get(origin + '/api/v1/user-terminals/environment?projectId=' + unbound.id)
    .then((r) => r.json());
  assert.equal(fallback.available, true);
  assert.equal(fallback.directory, root);
  report.checks.push('unbound project uses trusted personal directory');
  await page.goto(`${origin}/session?project=${record.id}&compose=1`, {
    waitUntil: 'domcontentloaded'
  });
  await dismissSetup();
  const { shells } = await context.request
    .get(origin + '/api/v1/user-terminals/environment?projectId=' + record.id)
    .then((r) => r.json());
  const info = await post('/api/v1/user-terminals', {
    projectId: record.id,
    shell: shells[0].path,
    requestKey: 'terminal-project'
  });
  assert.ok(info.id, JSON.stringify(info));
  const scope = `session:project:${record.id}`;
  await resumeWithTab(page, scope, {
    key: `resource:terminal:${info.id}`,
    kind: 'resource',
    provider: 'terminal',
    resourceId: info.id,
    title: info.title,
    version: 1
  });
  const panel = page.getByRole('region', { name: '终端工作区' });
  await panel.locator('.xterm-helper-textarea').waitFor();
  await panel.locator('.workspace-terminal-screen').click();
  await page.keyboard.type("printf 'SCREEN_%s\\n' OK; printf '终端输出\\n'; echo $$ > shell.pid");
  await page.keyboard.press('Enter');
  const read = () => post(`/api/v1/user-terminals/${info.id}`, { action: 'read' });
  const until = async (test) => {
    for (let i = 0; i < 100; i++) {
      if (await test()) return;
      await new Promise((r) => setTimeout(r, 100));
    }
    throw new Error('acceptance timeout');
  };
  await until(async () => (await read()).frame?.data.includes('SCREEN_OK'));
  await until(async () => {
    try {
      return !!(await readFile(join(project, 'shell.pid'), 'utf8')).trim();
    } catch {
      return false;
    }
  });
  ownedPids.add(Number((await readFile(join(project, 'shell.pid'), 'utf8')).trim()));
  assert.match((await read()).frame.data, /终端输出/);
  await panel.locator('.workspace-terminal-screen').click();
  await page.keyboard.type('cat server/ind');
  await page.keyboard.press('Tab');
  await page.keyboard.press('Enter');
  await until(async () => (await read()).frame?.data.includes('export const server = true;'));
  await page.keyboard.type('sleep 120');
  await page.keyboard.press('Enter');
  await page.keyboard.press('Control+c');
  await page.keyboard.type("printf 'INTERRUPT_%s\\n' OK");
  await page.keyboard.press('Enter');
  await until(async () => (await read()).frame?.data.includes('INTERRUPT_OK'));
  await page.keyboard.type('/usr/bin/vi -u NONE -N -n');
  await page.keyboard.press('Enter');
  await until(async () => (await read()).frame?.data.includes('[?1049h'));
  await page.keyboard.type('i全屏验收');
  await until(async () => (await read()).frame?.data.includes('全屏验收'));
  await page.keyboard.press('Escape');
  await page.keyboard.type(':q!');
  await page.keyboard.press('Enter');
  await until(async () => !(await read()).frame?.data.includes('[?1049h'));
  await page.keyboard.type("printf 'FULLSCREEN_%s\\n' OK");
  await page.keyboard.press('Enter');
  await until(async () => (await read()).frame?.data.includes('FULLSCREEN_OK'));
  await page.waitForFunction(() =>
    document.querySelector('.xterm-rows')?.textContent?.includes('FULLSCREEN_OK')
  );
  report.checks.push(
    'Tab completion, Ctrl+C foreground interruption and vi alternate-screen editing/exit'
  );
  if (process.argv.includes('--bilingual')) {
    const switchLanguage = async (language) =>
      page.evaluate((value) => {
        localStorage.setItem('tlaic.language', value);
        window.dispatchEvent(new StorageEvent('storage', { key: 'tlaic.language' }));
      }, language);
    const pidBefore = await readFile(join(project, 'shell.pid'), 'utf8');
    await switchLanguage('en-US');
    const englishPanel = page.getByRole('region', { name: 'Terminal workspace', exact: true });
    await englishPanel.waitFor();
    await englishPanel.getByRole('button', { name: 'Rename', exact: true }).waitFor();
    assert.match((await read()).frame.data, /终端输出/);
    assert.match((await read()).frame.data, /FULLSCREEN_OK/);
    assert.equal(await readFile(join(project, 'shell.pid'), 'utf8'), pidBefore);
    await page.screenshot({ path: join(evidence, 'terminal-en.png') });
    await switchLanguage('zh-CN');
    await panel.waitFor();
    await panel.getByRole('button', { name: '重命名', exact: true }).waitFor();
    report.checks.push(
      'Live terminal controls switch between Chinese and English; shell PID and original output remain unchanged'
    );
  }
  await page.screenshot({ path: join(evidence, 'terminal-wide.png') });
  await page.emulateMedia({ colorScheme: 'dark' });
  await page.waitForFunction(() => document.querySelector('.self-theme.theme-dark'));
  await page.screenshot({ path: join(evidence, 'terminal-dark.png') });
  await page.emulateMedia({ colorScheme: 'light' });
  report.checks.push(
    'real PTY keyboard input, Unicode output, authorized project startup directory, unauthenticated denial'
  );
  await panel.getByRole('button', { name: '重命名', exact: true }).click();
  await panel.getByRole('textbox', { name: '终端名称' }).fill('构建终端');
  await panel.getByRole('button', { name: '保存', exact: true }).click();
  await page.getByRole('tab', { name: '构建终端', exact: true }).waitFor();
  await page.getByRole('button', { name: '收起标签页', exact: true }).click();
  assert.equal((await read()).info.state, 'running');
  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.getByRole('button', { name: '恢复工作区', exact: true }).click();
  await page.getByRole('tab', { name: '构建终端', exact: true }).waitFor();
  assert.equal((await read()).info.id, info.id);
  assert.ok((await read()).frame.data.includes('SCREEN_OK'));
  report.checks.push(
    'renaming persists on host, hide and reload preserve original process and screen'
  );
  await panel.getByText(/本机 · 构建终端 · 运行中/).waitFor();
  // A second tab attaches read-only; taking control invalidates the original lease.
  const observer = await context.newPage();
  await observer.goto(`${origin}/session?project=${record.id}`, { waitUntil: 'domcontentloaded' });
  await dismissSetup(observer);
  await observer.getByRole('tab', { name: '构建终端', exact: true }).waitFor();
  await observer.getByRole('button', { name: '接管输入', exact: true }).waitFor();
  await observer.getByRole('button', { name: '接管输入', exact: true }).click();
  await panel.getByRole('button', { name: '接管输入', exact: true }).waitFor();
  await observer.close();
  await panel.getByRole('button', { name: '接管输入', exact: true }).click();
  report.checks.push(
    'second window is read-only until explicit takeover; old input controller revoked'
  );
  await context.setOffline(true);
  await panel.getByRole('alert').waitFor();
  await context.setOffline(false);
  await panel.getByRole('button', { name: '重新连接', exact: true }).click();
  await until(async () => !(await panel.getByRole('alert').count()));
  assert.equal((await read()).info.id, info.id);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.screenshot({ path: join(evidence, 'terminal-narrow.png') });
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1));
  report.checks.push(
    'disconnect disables input and explicit reconnect retains process; 390px layout'
  );
  await page.setViewportSize({ width: 1512, height: 982 });
  await panel.locator('.workspace-terminal-screen').click();
  await page.keyboard.type('sleep 120 & echo $! > child.pid');
  await page.keyboard.press('Enter');
  await until(async () => {
    try {
      return !!(await readFile(join(project, 'child.pid'), 'utf8')).trim();
    } catch {
      return false;
    }
  });
  const child = Number((await readFile(join(project, 'child.pid'), 'utf8')).trim());
  ownedPids.add(child);
  await page.getByRole('button', { name: '关闭标签页：构建终端', exact: true }).click();
  assert.equal((await read()).info.state, 'running');
  process.kill(child, 0);
  await page.keyboard.press('ControlOrMeta+Shift+T');
  await panel.getByRole('button', { name: '结束终端', exact: true }).click();
  await until(async () => (await read()).info.state === 'closed');
  assert.throws(() => process.kill(child, 0));
  await page.getByRole('button', { name: '关闭标签页：构建终端', exact: true }).click();
  report.checks.push(
    'closing a tab retains its process; explicit stop ends shell and background child'
  );
  await resumeWithTab(page, scope, {
    key: `project-files:${record.id}`,
    kind: 'project-files',
    projectId: record.id,
    title: '文件'
  });
  await page.getByRole('tab', { name: '文件', exact: true }).click();
  const rail = page.locator('.sess-tabs .file-navigation-rail');
  for (const path of ['server/index.ts', 'client/index.ts']) {
    await rail.getByRole('button', { name: '快速打开文件（Ctrl / ⌘ P）', exact: true }).click();
    const dialog = page.getByRole('dialog', { name: '快速打开文件', exact: true });
    await dialog.getByRole('combobox').fill(path);
    await dialog.getByRole('option').first().waitFor();
    await dialog.getByRole('combobox').press('Enter');
    await page.locator(`[data-tab-key$=":${path}"]`).waitFor();
  }
  await page.getByRole('tab', { name: 'server/index.ts', exact: true }).waitFor();
  const clientTab = page.getByRole('tab', { name: 'client/index.ts', exact: true });
  await clientTab.waitFor();
  await page.screenshot({ path: join(evidence, 'shared-tabs.png') });
  await clientTab.click({ button: 'right' });
  await page.getByRole('menuitem', { name: '重新打开已关闭的标签页', exact: true }).click();
  await panel.getByText(/本机 · 构建终端 · 已结束/).waitFor();
  assert.equal(
    (
      await context.request
        .get(origin + '/api/v1/user-terminals?projectId=' + record.id)
        .then((r) => r.json())
    ).terminals.length,
    0
  );
  report.checks.push(
    'shared file tabs disambiguate duplicate names; reopening closed terminal restores its record without spawning'
  );
  assert.deepEqual(report.errors, []);
  report.passed = true;
} catch (error) {
  report.errors.push(error.stack ?? String(error));
  if (page) {
    await page.screenshot({ path: join(evidence, 'failure.png') }).catch(() => {});
    await writeFile(
      join(evidence, 'failure.txt'),
      await page
        .locator('body')
        .innerText()
        .catch(() => '')
    );
  }
} finally {
  const cleanupErrors = [];
  await browser?.close().catch((e) => cleanupErrors.push(String(e)));
  await host?.close().catch((e) => cleanupErrors.push(String(e)));
  await vite?.close().catch((e) => cleanupErrors.push(String(e)));
  for (const pid of ownedPids) {
    try {
      process.kill(pid, 0);
      cleanupErrors.push(`Owned terminal process ${pid} remains`);
    } catch (e) {
      if (e.code !== 'ESRCH') cleanupErrors.push(String(e));
    }
  }
  await rm(root, { recursive: true, force: true });
  report.cleaned = cleanupErrors.length === 0;
  report.errors.push(...cleanupErrors);
  if (report.errors.length) report.passed = false;
  await writeFile(join(evidence, 'report.json'), JSON.stringify(report, null, 2));
  console.log(JSON.stringify({ evidence, ...report }, null, 2));
  if (!report.passed) process.exitCode = 1;
}
