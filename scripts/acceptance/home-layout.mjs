// UI and real persistence only; no model calls or model substitutes.
/* global document, window, innerWidth, localStorage, StorageEvent */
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
import { startPersonalLocal } from '../../apps/api/dist/local-entry.js';
const evidence = resolve('.local/home-layout');
await mkdir(evidence, { recursive: true });
// Keep shutdown supervision outside the host event loop: a synchronous disposer
// must not prevent removal of this run's isolated database and attachments.
if (!process.env.KEECO_HOME_LAYOUT_CHILD) {
  const child = fork(fileURLToPath(import.meta.url), [], {
    env: { ...process.env, KEECO_HOME_LAYOUT_CHILD: '1' },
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
  finished.report.cleaned = true;
  if (outcome.signal) finished.report.shutdownForced = outcome.signal;
  await writeFile(join(evidence, 'report.json'), JSON.stringify(finished.report, null, 2));
  console.log(JSON.stringify(finished.report));
  process.exit(finished.report.passed ? 0 : 1);
}
const root = await mkdtemp(join(tmpdir(), 'keeco-home-layout-'));
let host, browser, page;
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
        cookieName: `home_layout_${process.pid}`
      },
      personal: { dataRoot: join(root, 'data') },
      artifacts: { directory: join(root, 'attachments') },
      logging: { level: 'silent' },
      dev: { ui: { upstream: 'http://127.0.0.1:5173' } }
    }),
    {
      admissionRuns: true,
      hostKey: {
        id: 'home-layout',
        state: async () => 'available',
        current: async () => ({ keyId: 'home-layout', key }),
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
  page = await context.newPage();
  page.setDefaultTimeout(25000);
  page.on('pageerror', (error) => report.pageErrors.push(error.message));
  await page.goto(origin);
  await page.locator('.workspace-home').or(page.getByRole('dialog')).first().waitFor();
  if (await page.getByRole('dialog').isVisible()) {
    await page.keyboard.press('Escape');
    await page.getByRole('dialog').waitFor({ state: 'hidden' });
  }
  const composer = page.getByRole('textbox', { name: '消息输入', exact: true });
  await composer.waitFor();
  assert.equal(await page.getByRole('button', { name: '新增待办' }).count(), 0);
  assert.equal(await page.getByRole('button', { name: '添加飞书日历' }).count(), 0);
  await page.screenshot({ animations: 'disabled', path: join(evidence, 'empty.png') });
  const draft = '保留这段未发送的草稿';
  await composer.fill(draft);
  for (const width of [1200, 1000, 390, 320, 1600]) {
    await page.setViewportSize({ width, height: 900 });
    await page.waitForFunction(
      (compact) => Boolean(document.querySelector('.mobile-home-composer')) === compact,
      width < 768
    );
    await composer.scrollIntoViewIfNeeded();
    assert.equal(
      await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1),
      true
    );
    assert.equal(await composer.inputValue().catch(() => composer.textContent()), draft);
    await page.screenshot({ animations: 'disabled', path: join(evidence, `width-${width}.png`) });
  }
  report.checks.push(
    'home opens with a single composer and preserves its draft across desktop and mobile sizes'
  );
  await page.setViewportSize({ width: 1600, height: 1000 });
  await page.evaluate(() => {
    localStorage.setItem('tlaic.app.themeMode', 'dark');
    window.dispatchEvent(
      new StorageEvent('storage', { key: 'tlaic.app.themeMode', newValue: 'dark' })
    );
  });
  await page.screenshot({ animations: 'disabled', path: join(evidence, 'dark.png') });
  assert.deepEqual(report.pageErrors, []);
  report.passed = true;
} catch (error) {
  report.error = error.stack ?? String(error);
  console.error(report.error);
  await writeFile(join(evidence, 'report.json'), JSON.stringify(report, null, 2));
  await page?.screenshot({ path: join(evidence, 'failure.png') }).catch(() => {});
  process.exitCode = 1;
} finally {
  await browser?.close();
  process.send?.({ root, report });
  host?.app.server.closeAllConnections();
  await host?.close();
}
