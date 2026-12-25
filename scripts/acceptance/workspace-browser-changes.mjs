/** Homepage → real Chromium and real Git, with isolated SQLite, profiles and repository. */
/* global document, innerWidth */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdtemp, mkdir, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createServer as httpServer } from 'node:http';
import { createServer } from 'node:net';
import { chromium } from 'playwright';
import { createServer as createViteServer } from 'vite';
import { configSchema } from '@keeco/config';
import { startPersonalLocal } from '../../apps/api/dist/local-entry.js';
import { openComputerTool, resumeWithTab } from './workspace-tabs.mjs';

const root = await realpath(await mkdtemp(join(tmpdir(), 'keeco-workspace-e2e-')));
const evidence = resolve(
  '.local/workspace-browser-changes',
  new Date().toISOString().replaceAll(':', '-')
);
await mkdir(evidence, { recursive: true });
const report = {
  isolated: true,
  realChromium: true,
  realGit: true,
  realModel: false,
  checks: [],
  errors: [],
  passed: false,
  cleaned: false
};
let host, browser, vite, page, context;
const resources = new Set();
const viewSockets = new Set();
let siteLoads = 0;
const savedValues = [];
const site = httpServer((req, res) => {
  if (req.method === 'POST' && req.url === '/saved') {
    let value = '';
    req.setEncoding('utf8');
    req.on('data', (chunk) => {
      value += chunk;
    });
    req.on('end', () => {
      savedValues.push(value);
      res.writeHead(200);
      res.end('saved');
    });
    return;
  }
  siteLoads++;
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
  res.end(`<!doctype html><html lang="zh-CN"><meta charset="utf-8"><title>验收 ${req.url === '/second' ? '第二页' : '第一页'}</title>
<style>body{font:24px sans-serif;padding:40px;min-height:1800px}input,button{font:inherit;padding:12px}</style>
<h1>浏览器真实操作</h1><label>笔记 <input aria-label="笔记"></label><button onclick="document.querySelector('output').textContent=document.querySelector('input').value;fetch('/saved',{method:'POST',body:document.querySelector('input').value})">保存</button><output></output><a href="/second">第二页</a></html>`);
});
await new Promise((r) => site.listen(0, '127.0.0.1', r));
const siteUrl = `http://127.0.0.1:${site.address().port}`;
const portProbe = createServer();
await new Promise((r) => portProbe.listen(0, '127.0.0.1', r));
const port = portProbe.address().port;
await new Promise((r) => portProbe.close(r));
const origin = `http://127.0.0.1:${port}`;
const project = join(root, 'project');
const git = (...args) =>
  execFileSync('git', args, {
    cwd: project,
    encoding: 'utf8',
    env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' }
  }).trim();
async function until(test, message) {
  for (let i = 0; i < 120; i++) {
    if (await test()) return;
    await new Promise((r) => setTimeout(r, 100));
  }
  throw Error(message);
}
async function request(path, data) {
  const r = await context.request.fetch(origin + path, {
    method: data === undefined ? 'GET' : 'POST',
    headers: { origin },
    ...(data === undefined ? {} : { data })
  });
  assert.ok(r.ok(), `${path}: ${r.status()} ${await r.text()}`);
  return r.json();
}
async function step(name, fn) {
  await fn();
  report.checks.push(name);
  console.log(`PASS ${name}`);
}
async function startPage(projectId) {
  await page.goto(`${origin}/session?project=${projectId}&compose=1`, {
    waitUntil: 'domcontentloaded'
  });
  const welcome = page.getByRole('dialog', { name: '欢迎使用 KeeCo', exact: true });
  await welcome.waitFor({ state: 'visible', timeout: 3000 }).catch(() => {});
  if (await welcome.isVisible()) await page.keyboard.press('Escape');
}
async function screenshot(name) {
  await page.screenshot({ path: join(evidence, name + '.png') });
}
try {
  await mkdir(project);
  git('init', '-b', 'main');
  git('config', 'user.name', 'KeeCo Acceptance');
  git('config', 'user.email', 'acceptance@example.test');
  await writeFile(join(project, 'alpha.txt'), 'baseline alpha\n');
  await writeFile(join(project, 'beta.txt'), 'baseline beta\n');
  git('add', '.');
  git('commit', '-m', 'isolated baseline');
  await writeFile(join(project, 'alpha.txt'), 'staged alpha\n');
  git('add', 'alpha.txt');
  await writeFile(join(project, 'alpha.txt'), 'working alpha\n');
  await writeFile(join(project, 'beta.txt'), 'working beta\n');
  await writeFile(join(project, 'new.txt'), 'untracked content\n');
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
      identity: { mode: 'local-default', localOrigin: origin, cookieName: 'isolated_workspace' },
      personal: { dataRoot: join(root, 'data') },
      artifacts: { directory: join(root, 'attachments') },
      dev: { ui: { upstream: vite.resolvedUrls.local[0].replace(/\/$/, '') } },
      browserUse: {
        launchRoot: join(root, 'browser'),
        headless: true,
        devServices: [
          { host: '127.0.0.1', port: site.address().port, label: 'isolated acceptance site' }
        ]
      },
      logging: { level: 'error' }
    }),
    {
      admissionRuns: true,
      userTerminalHome: root,
      hostKey: {
        id: 'workspace-test-host',
        state: async () => 'available',
        current: async () => ({ keyId: 'workspace-test-host', key }),
        historical: async () => null,
        close: async () => {},
        chooseProjectDirectory: async () => project,
        userTerminalsAvailable: async () => true
      }
    }
  );
  host.app.server.on('upgrade', (req, socket) => {
    if (!req.url?.startsWith('/api/v1/interactions/view')) return;
    viewSockets.add(socket);
    socket.once('close', () => viewSockets.delete(socket));
  });
  browser = await chromium.launch({ headless: true, channel: 'chrome' });
  context = await browser.newContext({ viewport: { width: 1512, height: 982 } });
  await context.route('**/*', (route) => {
    const url = new URL(route.request().url());
    if (['http:', 'https:'].includes(url.protocol) && url.origin !== origin) {
      report.errors.push(`Outside fixture: ${url.origin}`);
      return route.abort();
    }
    return route.continue();
  });
  const auth = await context.request.post(origin + '/api/v1/auth/local-default', {
    headers: {
      origin,
      'x-keeco-local-bootstrap': '1',
      'x-keeco-local-proof': host.issueLocalBootstrapProof()
    },
    data: {}
  });
  assert.equal(auth.status(), 200);
  const { selection } = await request('/api/v1/projects/local-folder/choose', {});
  const { project: record } = await request('/api/v1/projects/local-folder/create', {
    name: '浏览器与变更验收',
    description: '',
    commandKey: 'workspace-project',
    selectionToken: selection.token
  });
  page = await context.newPage();
  page.setDefaultTimeout(15000);
  page.on('pageerror', (e) => report.errors.push(String(e)));
  await startPage(record.id);
  try {
    let resource;
    const surface = page.getByRole('region', { name: '浏览器窗口', exact: true });
    const frame = surface.getByRole('img', { name: '网页实时画面' });
    const readyFrame = () =>
      until(
        async () =>
          (await frame.isVisible()) &&
          (await frame.evaluate(
            (img) => img.complete && img.naturalWidth > 0 && img.tabIndex === 0
          )),
        'fresh controllable browser frame'
      );
    const nav = () => request(`/api/v1/interactions/${resource.resourceId}/navigation`);
    const observe = () =>
      request(`/api/v1/interactions/${resource.resourceId}/observe?modes=dom,image`);
    const clickRemote = async (name) => {
      await readyFrame();
      const observed = await observe();
      const target = observed.parts
        .flatMap((p) => (p.mode === 'dom' ? p.nodes : []))
        .find((n) => n.name === name);
      assert.ok(target?.box, `remote target ${name}`);
      const image = observed.parts.find((p) => p.mode === 'image');
      const box = await frame.boundingBox();
      const action = page.waitForResponse(
        (r) => r.url().endsWith('/action') && r.request().method() === 'POST'
      );
      await frame.click({
        position: {
          x: ((target.box.x + target.box.width / 2) * box.width) / image.transform.logicalWidth,
          y: ((target.box.y + target.box.height / 2) * box.height) / image.transform.logicalHeight
        }
      });
      assert.equal((await (await action).json()).receipt?.execution, 'completed');
    };
    await step(
      'browser: homepage launches real Chromium with live frame and page title',
      async () => {
        await resumeWithTab(page, `session:project:${record.id}`, {
          key: 'browser',
          kind: 'browser',
          title: '浏览器'
        });
        const url = page.getByRole('textbox', { name: '浏览器地址', exact: true });
        await url.fill('http://127.0.0.1:1/not-allowed');
        const denied = page.waitForResponse(
          (r) => r.url().endsWith('/interactions/resources') && r.request().method() === 'POST'
        );
        await page.getByRole('button', { name: '打开网页', exact: true }).click();
        assert.equal((await denied).status(), 409);
        await page
          .locator('.sess-side-content [role="alert"]')
          .filter({ hasText: '无法打开此网页' })
          .waitFor();
        assert.equal(await url.inputValue(), 'http://127.0.0.1:1/not-allowed');
        await url.fill(siteUrl + '/first');
        const launched = page.waitForResponse(
          (r) => r.url().endsWith('/interactions/resources') && r.request().method() === 'POST'
        );
        await page.getByRole('button', { name: '打开网页', exact: true }).click();
        const response = await launched;
        resource = await response.json();
        assert.equal(response.status(), 201, JSON.stringify(resource));
        resources.add(resource.resourceId);
        await readyFrame();
        await page.getByRole('tab', { name: '验收 第一页', exact: true }).waitFor();
      }
    );
    await step('browser: address, real back/forward and reload', async () => {
      const address = page.getByRole('textbox', { name: '浏览器地址' });
      await address.fill(siteUrl + '/second');
      await address.press('Enter');
      await until(async () => (await nav()).url === siteUrl + '/second', 'address navigation');
      for (const [label, path] of [
        ['后退', '/first'],
        ['前进', '/second']
      ]) {
        await surface.getByRole('button', { name: label, exact: true }).click();
        await until(async () => (await nav()).url === siteUrl + path, label);
      }
      const before = siteLoads;
      await surface.getByRole('button', { name: '刷新', exact: true }).click();
      await until(async () => siteLoads > before, 'real page reload');
      await readyFrame();
    });
    await step(
      'browser: canvas click, Chinese keyboard input and submit affect actual page',
      async () => {
        await clickRemote('笔记');
        const action = page.waitForResponse(
          (r) => r.url().endsWith('/action') && r.request().method() === 'POST'
        );
        await page.keyboard.insertText('标签页真实中文输入');
        assert.equal((await (await action).json()).receipt?.execution, 'completed');
        await clickRemote('保存');
        await until(
          async () => savedValues.includes('标签页真实中文输入'),
          'actual form submission reached site'
        );
        await until(
          async () => JSON.stringify(await observe()).includes('标签页真实中文输入'),
          'actual DOM input'
        );
        await screenshot('browser-wide');
      }
    );
    await step(
      'browser: dropped real WebSocket retains a read-only frame and reconnects the same resource',
      async () => {
        assert.ok(viewSockets.size > 0);
        const previous = await frame.getAttribute('src');
        for (const socket of viewSockets) socket.destroy();
        await until(
          async () => (await frame.getAttribute('tabindex')) === '-1',
          'stale frame disables input'
        );
        assert.equal(await frame.getAttribute('src'), previous);
        await readyFrame();
        assert.equal((await nav()).url, siteUrl + '/second');
        await clickRemote('笔记');
      }
    );
    await step(
      'browser: release and takeover, tab switching and closed-view recovery retain resource',
      async () => {
        await surface.getByRole('button', { name: '更多操作', exact: true }).click();
        await page.getByRole('menuitem', { name: '结束接管', exact: true }).click();
        await surface.getByRole('button', { name: '接管', exact: true }).click();
        await readyFrame();
        await openComputerTool(page);
        await page.getByRole('tab', { name: '验收 第二页', exact: true }).click();
        await readyFrame();
        await page.getByRole('button', { name: '关闭标签页：验收 第二页', exact: true }).click();
        assert.equal(
          (await request(`/api/v1/interactions/${resource.resourceId}/state`)).controlMode,
          'human'
        );
        await page.getByRole('tab', { name: '电脑操作', exact: true }).click({ button: 'right' });
        await page.getByRole('menuitem', { name: '重新打开已关闭的标签页', exact: true }).click();
        await readyFrame();
        await page.reload({ waitUntil: 'domcontentloaded' });
        const welcome = page.getByRole('dialog', { name: '欢迎使用 KeeCo', exact: true });
        await welcome.waitFor({ state: 'visible', timeout: 1500 }).catch(() => {});
        if (await welcome.isVisible()) await page.keyboard.press('Escape');
        await readyFrame();
        assert.ok((await frame.getAttribute('src')).includes(resource.resourceId));
        assert.equal((await nav()).url, siteUrl + '/second');
        await page.setViewportSize({ width: 390, height: 844 });
        await clickRemote('保存');
        await until(async () => savedValues.length >= 2, 'narrow-screen pointer reaches page');
        await screenshot('browser-narrow');
        assert.ok(
          await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1)
        );
        await page.setViewportSize({ width: 1512, height: 982 });
        await surface.getByRole('button', { name: '更多操作', exact: true }).click();
        const stopResponse = page.waitForResponse(
          (r) => r.url().endsWith('/stop') && r.request().method() === 'POST'
        );
        await page.getByRole('menuitem', { name: '停止浏览器', exact: true }).click();
        assert.equal((await (await stopResponse).json()).stopConfirmed, true);
        await until(async () => !(await frame.count()), 'stopped browser must clear frame');
        resources.delete(resource.resourceId);
      }
    );
  } catch (e) {
    report.errors.push(`browser: ${e.stack}`);
    await screenshot('browser-failure');
  }
  try {
    await resumeWithTab(page, `session:project:${record.id}`, {
      key: `git:${record.id}`,
      kind: 'git',
      projectId: record.id,
      title: '项目变更'
    });
    const changes = page.locator('.workspace-git:visible');
    const tree = page.getByRole('tree', { name: 'Git 变更文件' });
    const choose = async (group, path) => {
      const item = tree.getByRole('treeitem', { name: `${group}: ${path}`, exact: true });
      await item.getByText(path, { exact: true }).click();
    };
    const patchText = async () =>
      changes.locator('.project-diff').evaluate((node) => {
        const text = (element) =>
          [...element.childNodes]
            .map((n) =>
              n.nodeType === 3 ? n.textContent : n.nodeType === 1 ? text(n.shadowRoot ?? n) : ''
            )
            .join('');
        return text(node);
      });
    await step('changes: homepage opens real staged, unstaged and untracked changes', async () => {
      await tree.waitFor();
      await choose('已暂存', 'alpha.txt');
      await until(
        async () => (await patchText()).includes('staged alpha'),
        'staged patch rendered'
      );
      assert.ok(!(await patchText()).includes('working alpha'));
      await choose('未暂存', 'alpha.txt');
      await until(
        async () => (await patchText()).includes('working alpha'),
        'unstaged patch rendered'
      );
      await changes.getByRole('button', { name: '并排查看', exact: true }).click();
      assert.equal(await changes.locator('.project-diff').getAttribute('data-layout'), 'split');
      await changes.getByRole('button', { name: '自动换行', exact: true }).click();
      await choose('未跟踪', 'new.txt');
      await until(
        async () => (await patchText()).includes('untracked content'),
        'untracked patch rendered'
      );
      assert.equal(await changes.locator('.project-diff').getAttribute('data-layout'), 'split');
      assert.equal(
        await changes
          .getByRole('button', { name: '自动换行', exact: true })
          .getAttribute('aria-pressed'),
        'true'
      );
      await screenshot('changes-wide');
    });
    await step(
      'changes: stage/unstage buttons modify actual Git index without other files',
      async () => {
        await tree.getByRole('treeitem', { name: '未暂存: beta.txt', exact: true }).hover();
        await tree.getByRole('button', { name: '暂存文件：beta.txt', exact: true }).click();
        await until(async () => git('show', ':beta.txt') === 'working beta', 'beta staged');
        assert.equal(git('show', ':alpha.txt'), 'staged alpha');
        await tree.getByRole('treeitem', { name: '已暂存: beta.txt', exact: true }).hover();
        await tree.getByRole('button', { name: '取消暂存文件：beta.txt', exact: true }).click();
        await until(async () => git('show', ':beta.txt') === 'baseline beta', 'beta unstaged');
        await choose('已暂存', 'alpha.txt');
      }
    );
    await step(
      'changes: returning refreshes external edits, preserves selection and opens working file',
      async () => {
        await openComputerTool(page);
        await writeFile(join(project, 'beta.txt'), 'external beta\n');
        await page.getByRole('tab', { name: '项目变更', exact: true }).click();
        await until(async () => (await patchText()).includes('staged alpha'), 'selection retained');
        await choose('未暂存', 'beta.txt');
        await until(
          async () => (await patchText()).includes('external beta'),
          'external change refreshed'
        );
        await tree
          .getByRole('treeitem', { name: '未暂存: beta.txt', exact: true })
          .click({ button: 'right' });
        await page.getByRole('menuitem', { name: '打开文件', exact: true }).click();
        await page.getByRole('tab', { name: 'beta.txt', exact: true }).waitFor();
        await page.getByRole('tab', { name: '项目变更', exact: true }).click();
      }
    );
    await step('changes: unavailable repository is actionable and refresh recovers', async () => {
      await rename(join(project, '.git'), join(project, '.git-away'));
      try {
        await page.getByRole('button', { name: '刷新 Git', exact: true }).click();
        await changes.getByRole('alert').first().waitFor();
        assert.equal(await changes.getByText('工作区干净', { exact: true }).count(), 0);
      } finally {
        await rename(join(project, '.git-away'), join(project, '.git'));
      }
      await page.getByRole('button', { name: '刷新 Git', exact: true }).click();
      await tree.waitFor();
      await choose('已暂存', 'alpha.txt');
      await until(async () => (await patchText()).includes('staged alpha'), 'Git failure recovery');
    });
    await step(
      'changes: reviewed commit preserves unstaged work and history reads actual commit',
      async () => {
        await page.getByRole('button', { name: '提交', exact: true }).click();
        const dialog = page.getByRole('dialog', { name: '提交到 main', exact: true });
        await dialog
          .getByRole('textbox', { name: '提交说明', exact: true })
          .fill('验收：仅提交已暂存内容');
        await dialog.getByRole('button', { name: '提交已暂存内容', exact: true }).click();
        await until(
          async () => git('log', '-1', '--format=%s') === '验收：仅提交已暂存内容',
          'real commit'
        );
        assert.equal(git('show', 'HEAD:alpha.txt'), 'staged alpha');
        assert.equal(git('show', 'HEAD:beta.txt'), 'baseline beta');
        assert.ok(git('diff', '--', 'alpha.txt').includes('working alpha'));
        await page.getByRole('button', { name: '提交历史', exact: true }).click();
        await changes.getByText(/验收：仅提交已暂存内容/).waitFor();
        await page.getByRole('button', { name: '查看差异', exact: true }).click();
        await page.setViewportSize({ width: 390, height: 844 });
        await screenshot('changes-narrow');
        assert.ok(
          await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1)
        );
      }
    );
  } catch (e) {
    report.errors.push(`changes: ${e.stack}`);
    await screenshot('changes-failure');
    await writeFile(join(evidence, 'changes-failure.txt'), await page.locator('body').innerText());
  }
  report.passed = report.errors.length === 0;
} catch (e) {
  report.errors.push(String(e.stack));
} finally {
  for (const id of resources)
    await request(`/api/v1/interactions/${id}/stop`, { reason: 'acceptance_cleanup' }).catch((e) =>
      report.errors.push(String(e))
    );
  await browser?.close();
  await host?.close();
  await vite?.close();
  site.closeAllConnections();
  await new Promise((r) => site.close(r));
  await rm(root, { recursive: true, force: true });
  report.cleaned = true;
  report.passed = report.passed && report.errors.length === 0;
  await writeFile(join(evidence, 'report.json'), JSON.stringify(report, null, 2));
  console.log(JSON.stringify({ evidence, ...report }, null, 2));
  if (!report.passed) process.exitCode = 1;
}
