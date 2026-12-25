/* global document, requestAnimationFrame */
// Current-workspace desktop UI with disposable SQLite, attachments, cookie and keychain.
import { desktopOwner } from './desktop-owner.mjs';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { electronBinary } from '../lib/electron-binary.mjs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { _electron, chromium } from 'playwright';
import { allocateLoopbackPort } from '../../apps/desktop/dist/config-bootstrap.js';
import { verifySessionPermissionModes } from './session-permission-modes-ui.mjs';
const root = await mkdtemp(join(tmpdir(), 'keeco-application-'));
const data = join(root, 'data');
const evidence = resolve(process.env.APPLICATION_EVIDENCE ?? '.local/application-acceptance');
const installedApp = process.env.APPLICATION_APP_PATH
  ? resolve(process.env.APPLICATION_APP_PATH)
  : null;
if (installedApp)
  assert.equal(process.platform, 'darwin', 'Installed app acceptance requires a macOS .app');
const upstream = new URL(process.env.APPLICATION_UI_ORIGIN ?? 'http://127.0.0.1:5173');
assert.ok(upstream.protocol === 'http:' && upstream.hostname === '127.0.0.1');
const report = {
  isolated: true,
  installedPackage: installedApp !== null,
  checks: [],
  pageErrors: [],
  dialogs: [],
  passed: false,
  cleaned: false
};
let host, page, browser, mainWindow;
const networkDiagnostics = [];
const pathOnly = (value) => {
  try {
    const url = new URL(value);
    return `${url.origin}${url.pathname}`;
  } catch {
    return '<non-url>';
  }
};
const boundedDiagnostic = async (operation) => {
  let timer;
  try {
    return await Promise.race([
      operation(),
      new Promise((resolve) => {
        timer = setTimeout(() => resolve({ timeout: true }), 3000);
      })
    ]);
  } catch (error) {
    return { error: error.message };
  } finally {
    clearTimeout(timer);
  }
};
const withinRouteDeadline = async (operation, label) => {
  let timer;
  try {
    return await Promise.race([
      operation(),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(`Route deadline exceeded: ${label}`)), 60000);
      })
    ]);
  } finally {
    clearTimeout(timer);
  }
};
let closing = false;
report.teardownErrors = [];
const recordRuntimeError = (error) =>
  (closing ? report.teardownErrors : report.runtimeErrors).push(error);
const waitForPageContent = (current) =>
  current.waitForFunction(() => {
    const visible = (element) => element.getBoundingClientRect().height > 0;
    const pending = [...document.querySelectorAll('.ant-spin-spinning, .ant-skeleton')].some(
      visible
    );
    const opening = [...document.querySelectorAll('[role="status"]')].some(
      (element) =>
        visible(element) &&
        /^(正在(?:打开|加载|读取|获取)|Loading\b|Opening\b)/i.test(element.textContent.trim())
    );
    return !pending && !opening;
  });
try {
  await mkdir(data, { recursive: true });
  await mkdir(evidence, { recursive: true });
  const port = await allocateLoopbackPort();
  const origin = `http://127.0.0.1:${port}`;
  const config = (await readFile('apps/desktop/resources/config.desktop.yaml', 'utf8'))
    .replaceAll('{{port}}', String(port))
    .replaceAll('{{dataRoot}}', data)
    .replace('cookieName: keeco_desktop', 'cookieName: keeco_application_acceptance');
  await writeFile(
    join(data, 'config.yaml'),
    config + (installedApp ? '' : `\ndev:\n  ui:\n    upstream: ${upstream.origin}\n`),
    { mode: 0o600 }
  );
  const launch = () =>
    _electron.launch({
      executablePath: installedApp ? join(installedApp, 'Contents/MacOS/KeeCo') : electronBinary(),
      args: [
        ...(installedApp ? [] : [resolve('apps/desktop')]),
        `--user-data-dir=${join(root, 'browser')}`,
        '--data-root',
        data,
        ...(installedApp ? [] : ['--node-binary', process.execPath]),
        '--no-tray',
        '--acceptance',
        '--disable-backgrounding-occluded-windows',
        '--disable-renderer-backgrounding'
      ],
      env: { ...process.env, NODE_OPTIONS: '', ELECTRON_RUN_AS_NODE: '' },
      timeout: 60000
    });
  host = await launch();
  page = await host.firstWindow();
  mainWindow = await host.browserWindow(page);
  const hostOutput = [];
  for (const stream of [host.process().stdout, host.process().stderr])
    stream?.on('data', (chunk) => {
      hostOutput.push(chunk.toString());
      if (hostOutput.length > 100) hostOutput.shift();
    });
  report.hostOutput = hostOutput;
  await host.evaluate(({ BrowserWindow }) => {
    globalThis.__acceptanceNavigationEvents = [];
    globalThis.__acceptanceRendererExits = [];
    for (const window of BrowserWindow.getAllWindows()) {
      for (const event of [
        'did-start-loading',
        'did-stop-loading',
        'dom-ready',
        'did-finish-load',
        'did-fail-load',
        'render-process-gone',
        'unresponsive',
        'responsive'
      ]) {
        window.webContents.on(event, (_event, details) => {
          const events = globalThis.__acceptanceNavigationEvents;
          events.push({
            at: Date.now(),
            id: window.webContents.id,
            event,
            rendererPid: window.webContents.getOSProcessId(),
            ...(event === 'render-process-gone' ? { details } : {})
          });
          if (events.length > 80) events.shift();
          if (event === 'render-process-gone')
            globalThis.__acceptanceRendererExits.push({
              at: Date.now(),
              id: window.webContents.id,
              ...details
            });
        });
      }
    }
  });
  // Bind visibility and resizing to the identified main window.
  await mainWindow.evaluate((window) => window.showInactive());
  page.setDefaultTimeout(20000);
  page.on('pageerror', (error) => report.pageErrors.push(String(error)));
  await page.waitForURL((url) => url.origin === origin, { timeout: 60000 });
  if (installedApp) {
    const status = JSON.parse(await readFile(join(data, 'run/desktop-status.json'), 'utf8'));
    assert.equal(status.app.packaged, true);
    assert.equal(status.vault.state, 'available');
    assert.equal(status.backend.origin, origin);
    report.appAsarSha256 = createHash('sha256')
      .update(await readFile(join(installedApp, 'Contents/Resources/app.asar')))
      .digest('hex');
    const html = await fetch(origin).then((response) => response.text());
    assert.ok(!html.includes('/@vite/client'));
    assert.match(html, /\/assets\/[^"']+\.js/);
    report.checks.push('installed executable with bundled backend and static UI');
  }
  const routes = process.argv.includes('--navigation-diagnostic')
    ? Array(70).fill('/profile')
    : [
        '/',
        '/session',
        '/profile',
        '/profile/devices',
        '/profile/connections',
        '/profile/model-access',
        '/profile/api-keys',
        '/profile/downloads',
        '/profile/token',
        '/profile/billing',
        '/permission-control',
        '/settings',
        '/settings?section=about',
        '/files',
        '/knowledge',
        '/memory/personal',
        '/highlights',
        '/notifications',
        '/matters',
        '/matter',
        '/automations',
        '/market/agents',
        '/market/models',
        '/market/skills',
        '/market/plugins',
        '/market/workflows',
        '/market/genui',
        '/workspace',
        '/asset-conversion',
        '/device/authorize',
        '/enterprise/authorizations'
      ];
  report.routes = [];
  report.runtimeErrors = [];
  browser = await chromium.launch({ headless: true });
  const context = await browser.newContext({ viewport: { width: 1440, height: 960 } });
  const { identity, cookie } = await desktopOwner(page, origin, 'keeco_application_acceptance');
  await context.addCookies([cookie]);
  const web = await context.newPage();
  for (const [surface, current] of [
    ['desktop', page],
    ['local-web', web]
  ]) {
    if (process.argv.includes('--preparation-only')) break;
    if (process.argv.includes('--permission-modes-only')) break;
    if (surface !== 'desktop' && process.argv.includes('--navigation-diagnostic')) break;
    let route = '';
    current.on('crash', () => {
      (report.rendererCrashes ??= []).push({ surface, route, at: Date.now() });
    });
    const cdp = await current.context().newCDPSession(current);
    const pending = new Map();
    const sockets = new Map();
    const failures = [];
    const counts = { requested: 0, finished: 0, failed: 0, socketsCreated: 0, socketsClosed: 0 };
    cdp.on('Network.requestWillBeSent', (event) => {
      counts.requested++;
      pending.set(event.requestId, {
        path: pathOnly(event.request.url),
        type: event.type,
        at: Date.now(),
        response: false
      });
    });
    cdp.on('Network.responseReceived', (event) => {
      const request = pending.get(event.requestId);
      if (request)
        Object.assign(request, {
          response: true,
          status: event.response.status,
          protocol: event.response.protocol
        });
    });
    cdp.on('Network.loadingFinished', (event) => {
      counts.finished++;
      pending.delete(event.requestId);
    });
    cdp.on('Network.loadingFailed', (event) => {
      counts.failed++;
      failures.push({
        ...pending.get(event.requestId),
        error: event.errorText,
        canceled: event.canceled
      });
      if (failures.length > 30) failures.shift();
      pending.delete(event.requestId);
    });
    cdp.on('Network.webSocketCreated', (event) => {
      counts.socketsCreated++;
      sockets.set(event.requestId, { path: pathOnly(event.url), at: Date.now() });
    });
    cdp.on('Network.webSocketClosed', (event) => {
      counts.socketsClosed++;
      sockets.delete(event.requestId);
    });
    await cdp.send('Network.enable');
    await cdp.send('Performance.enable');
    networkDiagnostics.push(() => ({
      surface,
      route,
      counts,
      pending: [...pending.values()].slice(-100),
      sockets: [...sockets.values()],
      failures
    }));
    current.setDefaultTimeout(45000);
    current.on('dialog', async (dialog) => {
      report.dialogs.push({ surface, route, type: dialog.type(), message: dialog.message() });
      // Every navigation here intentionally leaves an isolated acceptance
      // page. A browser unload confirmation must not cancel that navigation.
      if (dialog.type() === 'beforeunload') await dialog.accept();
      else {
        recordRuntimeError({
          surface,
          route,
          kind: 'unexpected-dialog',
          message: dialog.message()
        });
        await dialog.dismiss();
      }
    });
    current.on('pageerror', (error) =>
      recordRuntimeError({ surface, route, kind: 'page', message: error.message })
    );
    current.on('console', (message) => {
      if (message.type() === 'error')
        recordRuntimeError({ surface, route, kind: 'console', message: message.text() });
    });
    current.on('response', (response) => {
      if (response.status() >= 400)
        recordRuntimeError({
          surface,
          route,
          kind: 'http',
          status: response.status(),
          path: new URL(response.url()).pathname
        });
    });
    for (const width of process.argv.includes('--quick') ? [1440] : [1440, 390]) {
      if (surface === 'desktop')
        await mainWindow.evaluate((window, width) => {
          window.setMinimumSize(360, 600);
          window.setSize(width, 960);
          window.showInactive();
        }, width);
      await current.setViewportSize({ width, height: 960 });
      for (route of routes) {
        await withinRouteDeadline(async () => {
          console.log(JSON.stringify({ surface, width, route }));
          // Conversation event streams intentionally stay open. Their connection count
          // cannot establish whether a route rendered successfully.
          await current.goto(origin + route, { waitUntil: 'domcontentloaded', timeout: 60000 });
          const onboarding = current.getByRole('button', { name: /先看看工作台/ });
          if (await onboarding.isVisible()) await onboarding.click();
          if (['/device/authorize', '/enterprise/authorizations'].includes(route))
            await current.getByRole('heading').first().waitFor({ state: 'visible' });
          else if (width < 720)
            await current.locator('.unified-workspace').waitFor({ state: 'visible' });
          else
            await current
              .getByRole('navigation', { name: '主导航', exact: true })
              .waitFor({ state: width < 720 ? 'attached' : 'visible' });
          await waitForPageContent(current);
          const framePresented = await boundedDiagnostic(() =>
            current.evaluate(
              () =>
                new Promise((resolve) =>
                  requestAnimationFrame(() => requestAnimationFrame(() => resolve(true)))
                )
            )
          );
          assert.equal(framePresented, true, `${surface} ${route}: visible frame did not present`);
          const text = await current.locator('body').innerText();
          assert.ok(
            !/Unexpected Application Error|Objects are not valid as a React child|Minified React error|页面发生错误|页面加载出错|视图暂不可用/.test(
              text
            ),
            `${surface} ${route}`
          );
          const size = await current.evaluate(() => ({
            width: globalThis.innerWidth,
            scroll: globalThis.document.documentElement.scrollWidth
          }));
          assert.equal(size.width, width, `${surface} viewport width`);
          report.routes.push({
            surface,
            route,
            width,
            finalPath: new URL(current.url()).pathname,
            available: !text.includes('当前入口不可用。'),
            contentSettled: true,
            ...size
          });
          if (report.routes.length % 5 === 0) {
            const metrics = await cdp.send('Performance.getMetrics');
            const memory = Object.fromEntries(
              metrics.metrics
                .filter(({ name }) =>
                  [
                    'JSHeapUsedSize',
                    'JSHeapTotalSize',
                    'Documents',
                    'Nodes',
                    'JSEventListeners'
                  ].includes(name)
                )
                .map(({ name, value }) => [name, value])
            );
            (report.navigationMemory ??= []).push({ routeCount: report.routes.length, ...memory });
            console.log(
              JSON.stringify({ diagnostic: 'memory', routeCount: report.routes.length, ...memory })
            );
          }
          if (
            process.argv.includes('--navigation-diagnostic') &&
            !process.argv.includes('--diagnostic-screenshots')
          )
            return;
          if (!route.startsWith('/tenant/') && !route.startsWith('/center/'))
            await current.screenshot({
              path: join(evidence, `${surface}-${width}-${route.replaceAll('/', '_')}.png`)
            });
        }, `${surface} ${width} ${route}`);
      }
      // Direct loads do not exercise retained surfaces or route-error recovery.
      if (width === 1440 && !process.argv.includes('--navigation-diagnostic')) {
        await current.goto(origin + '/', { waitUntil: 'domcontentloaded' });
        for (const [label, path] of [
          ['文件与资料', '/files'],
          ['自动化任务', '/automations'],
          ['会话', '/'],
          ['自动化任务', '/automations'],
          ['文件与资料', '/files'],
          ['会话', '/']
        ]) {
          route = path;
          await current
            .getByRole('navigation', { name: '主导航', exact: true })
            .getByRole('link', { name: label, exact: true })
            .click();
          await current.waitForURL((url) => url.pathname === path);
          await waitForPageContent(current);
          assert.equal(await current.getByText('页面加载出错', { exact: true }).count(), 0);
          assert.equal(await current.getByText('视图暂不可用', { exact: true }).count(), 0);
        }
        report.checks.push(`${surface}: repeated in-app navigation across retained pages`);
      }
    }
    report.checks.push(
      `${surface}: all ${routes.length} route contents settled at ${process.argv.includes('--quick') ? '1440px' : '1440px and 390px'}`
    );
  }
  if (process.argv.includes('--preparation-only')) {
    const { verifyNewConversationPreparation } =
      await import('./new-conversation-preparation-ui.ts');
    await web.goto(origin + '/settings');
    const skip = web.getByRole('button', { name: '先看看工作台', exact: true });
    if (await skip.isVisible()) await skip.click();
    await web.getByRole('heading', { name: '常规', exact: true }).waitFor();
    report.preparation = await verifyNewConversationPreparation(
      web,
      origin,
      identity.ownerId,
      evidence
    );
    report.coverage = 'new-conversation preparation only; full navigation scan was not run';
  }
  if (
    process.argv.includes('--permission-modes') ||
    process.argv.includes('--permission-modes-only')
  ) {
    await verifySessionPermissionModes(web, origin, evidence);
    report.checks.push(
      'local-web: session approval default persists, keyboard opens the picker, full access requires acknowledgement'
    );
  }
  assert.deepEqual(report.runtimeErrors, []);
  assert.deepEqual(report.pageErrors, []);
  report.passed = true;
} catch (error) {
  report.error = error.stack;
  report.networkDiagnostics = networkDiagnostics.map((snapshot) => snapshot());
  report.electronDiagnostics = await boundedDiagnostic(() =>
    host?.evaluate(({ BrowserWindow }) => ({
      events: globalThis.__acceptanceNavigationEvents,
      windows: BrowserWindow.getAllWindows().map((window) => ({
        id: window.webContents.id,
        destroyed: window.webContents.isDestroyed(),
        loading: window.webContents.isLoading(),
        loadingMainFrame: window.webContents.isLoadingMainFrame(),
        waitingForResponse: window.webContents.isWaitingForResponse(),
        rendererPid: window.webContents.getOSProcessId(),
        url: window.webContents.getURL().split('?')[0],
        visible: window.isVisible(),
        minimized: window.isMinimized(),
        bounds: window.getBounds()
      }))
    }))
  );
  await writeFile(
    join(evidence, 'navigation-diagnostics.json'),
    JSON.stringify(
      { network: report.networkDiagnostics, electron: report.electronDiagnostics },
      null,
      2
    )
  );
  await page?.screenshot({ path: join(evidence, 'failure.png'), timeout: 5000 }).catch(() => {});
  process.exitCode = 1;
} finally {
  closing = true;
  report.rendererLifecycle = await boundedDiagnostic(() =>
    host?.evaluate(({ BrowserWindow }) => ({
      exits: globalThis.__acceptanceRendererExits,
      windows: BrowserWindow.getAllWindows().map((window) => ({
        id: window.webContents.id,
        rendererPid: window.webContents.getOSProcessId(),
        loading: window.webContents.isLoading(),
        url: window.webContents.getURL().split('?')[0]
      }))
    }))
  );
  report.rendererRecoveries = (report.hostOutput ?? [])
    .flatMap((chunk) => chunk.split('\n'))
    .filter((line) => /\[desktop-host\] renderer_(missing_after_clean_exit|recovery)\b/.test(line));
  await browser?.close();
  await host?.close();
  const backendLog = await readFile(join(data, 'logs/backend.log'), 'utf8').catch(() => '');
  if (backendLog) await writeFile(join(evidence, 'backend.log'), backendLog);
  const hostStatus = await readFile(join(data, 'run/desktop-status.json'), 'utf8').catch(() => '');
  if (hostStatus) await writeFile(join(evidence, 'host-status.json'), hostStatus);
  await rm(root, { recursive: true, force: true });
  const name = `KeeCo Acceptance ${createHash('sha256').update(data).digest('hex').slice(0, 16)}`;
  const removed = spawnSync('security', ['delete-generic-password', '-s', `${name} Safe Storage`]);
  report.cleaned = removed.status === 0 || removed.status === 44;
  await writeFile(join(evidence, 'report.json'), JSON.stringify(report, null, 2));
  console.log(JSON.stringify(report));
}
