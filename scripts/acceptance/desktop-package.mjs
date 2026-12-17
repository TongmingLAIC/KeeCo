#!/usr/bin/env node
// Real installed macOS app smoke. No dev entry, dev Node or shared database.
import { desktopOwner } from './desktop-owner.mjs';
import assert from 'node:assert/strict';
import yaml from 'js-yaml';
import { _electron } from 'playwright';
import { spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { createHash } from 'node:crypto';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';

const args = process.argv.slice(2);
const arg = (key) => args[args.indexOf(key) + 1];
if (!args.includes('--app') || !args.includes('--evidence') || process.platform !== 'darwin') {
  throw new Error(
    'Usage (macOS): node scripts/acceptance/desktop-package.mjs --app <installed.app> --evidence <dir> [--version <expected-version>] [--mas] [--design] [--recurrence] [--hold] [--hold-after-relaunch] [--review-timeout-ms <milliseconds>]'
  );
}
if (args.includes('--recurrence') && !args.includes('--design'))
  throw new Error('--recurrence requires --design to establish the test interface language.');
const app = resolve(arg('--app'));
const evidence = resolve(arg('--evidence'));
const desktopPackage = JSON.parse(
  await readFile(new URL('../../apps/desktop/package.json', import.meta.url), 'utf8')
);
const expectedVersion = args.includes('--version') ? arg('--version') : desktopPackage.version;
const reviewTimeout = args.includes('--review-timeout-ms')
  ? Number(arg('--review-timeout-ms'))
  : 15 * 60_000;
assert.ok(Number.isSafeInteger(reviewTimeout) && reviewTimeout > 0, 'Invalid review timeout');
const mas = args.includes('--mas');
if (mas) {
  const id = spawnSync(
    'plutil',
    ['-extract', 'CFBundleIdentifier', 'raw', '-o', '-', join(app, 'Contents/Info.plist')],
    { encoding: 'utf8' }
  );
  if (id.status !== 0 || id.stdout.trim() !== 'com.keeco.desktop')
    throw new Error('MAS acceptance requires the KeeCo desktop bundle ID.');
}
const launchRoot = await mkdtemp(join(tmpdir(), 'keeco-installed-'));
// Let macOS create/manage the sandbox container on first launch. Only the
// unique acceptance subdirectory is owned and cleaned by this test.
const root = mas
  ? join(
      homedir(),
      'Library/Containers/com.keeco.desktop/Data/Library/Caches',
      basename(launchRoot)
    )
  : launchRoot;
const data = join(root, 'data');
const executable = join(app, 'Contents/MacOS/KeeCo');
const report = {
  platform: process.platform,
  arch: process.arch,
  isolated: true,
  distribution: mas ? 'mas-development' : 'direct',
  checks: [],
  rendererErrors: [],
  consoleErrors: [],
  shutdownRendererErrors: [],
  shutdownConsoleErrors: [],
  shutdownRequestFailures: [],
  screenshots: [],
  cleaned: false
};
await mkdir(evidence, { recursive: true });
let desktop;
let child;
let backendPid;
let cookie;
let origin;
let stdout = '';
let markShutdown = () => {};
let reviewPage;
const reviewCaptures = new Set();
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
async function until(fn, timeout = 90000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    const value = await fn();
    if (value) return value;
    await sleep(300);
  }
  throw new Error('Installed app timed out');
}
async function stop() {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  markShutdown();
  const exit = once(child, 'exit');
  child.kill('SIGTERM');
  const outcome = await Promise.race([exit, sleep(25000).then(() => null)]);
  if (outcome === null) {
    child.kill('SIGKILL');
    if (backendPid) {
      try {
        process.kill(backendPid, 'SIGTERM');
      } catch {
        // The backend may already have exited with its host.
      }
    }
    throw new Error('Installed app did not drain on quit');
  }
  assert.equal(outcome[0], 0, `App exit was not clean: ${JSON.stringify(outcome)}`);
  if (backendPid) assert.throws(() => process.kill(backendPid, 0), 'Backend left behind on quit');
}
async function verifyQuit() {
  const flushedMessage = 'KeeCo acceptance saved the draft on quit';
  let flushed = false;
  reviewPage.on('console', (message) => {
    if (message.text() === flushedMessage) flushed = true;
  });
  await reviewPage.evaluate((marker) => {
    globalThis.addEventListener(
      'beforeunload',
      (event) => {
        globalThis.localStorage.setItem('keeco-acceptance-quit-draft', 'saved');
        console.info(marker);
        event.preventDefault();
        event.returnValue = '';
      },
      { once: true }
    );
  }, flushedMessage);

  // Observe the actual drain signal from the installed host to its own backend.
  await desktop.evaluate(({ BrowserWindow }, pid) => {
    const { ChildProcess } = process.getBuiltinModule('node:child_process');
    const renderers = BrowserWindow.getAllWindows().map((window) => window.webContents);
    const kill = ChildProcess.prototype.kill;
    ChildProcess.prototype.kill = function (signal) {
      if (this.pid === pid && signal === 'SIGTERM') {
        ChildProcess.prototype.kill = kill;
        try {
          const closed =
            BrowserWindow.getAllWindows().length === 0 &&
            renderers.every((contents) => contents.isDestroyed());
          process.stdout.write(`[desktop-acceptance] renderers_closed_before_drain ${closed}\n`);
        } catch (error) {
          process.stdout.write(`[desktop-acceptance] quit observer failed: ${error.message}\n`);
        }
      }
      return kill.call(this, signal);
    };
  }, backendPid);
  const logStart = stdout.length;
  await stop();
  assert.equal(flushed, true, 'The renderer must run its draft flush before quitting');
  assert.match(stdout.slice(logStart), /renderers_closed_before_drain true/);
}
async function boot() {
  await rm(join(data, 'run/desktop-status.json'), { force: true });
  desktop = await _electron.launch({
    executablePath: executable,
    args: [
      `--user-data-dir=${join(root, 'browser')}`,
      '--data-root',
      data,
      '--no-tray',
      '--acceptance'
    ],
    cwd: launchRoot,
    env: { ...process.env, NODE_PATH: '', NODE_OPTIONS: '', ELECTRON_RUN_AS_NODE: '' },
    timeout: 90_000
  });
  // Record requests canceled or rejected while the app is quitting.
  let shutdownStartedAt = null;
  markShutdown = () => {
    shutdownStartedAt = Date.now();
  };
  const observed = new WeakSet();
  const observe = (page) => {
    if (observed.has(page)) return;
    observed.add(page);
    page.on('pageerror', (error) => {
      (shutdownStartedAt !== null ? report.shutdownRendererErrors : report.rendererErrors).push(
        error.message
      );
    });
    page.on('requestfailed', (request) => {
      if (shutdownStartedAt === null) return;
      const url = new URL(request.url());
      report.shutdownRequestFailures.push({
        method: request.method(),
        path: url.pathname,
        resourceType: request.resourceType(),
        page: URL.parse(page.url())?.pathname,
        startedDuringShutdown: request.timing().startTime >= shutdownStartedAt,
        error: request.failure()?.errorText
      });
    });
    page.on('console', (message) => {
      if (message.type() === 'error')
        (shutdownStartedAt !== null ? report.shutdownConsoleErrors : report.consoleErrors).push(
          message.text()
        );
    });
  };
  desktop.on('window', observe);
  desktop.windows().forEach(observe);
  child = desktop.process();
  child.stdout.on('data', (buffer) => {
    stdout += buffer.toString();
  });
  child.stderr.on('data', (buffer) => {
    stdout += buffer.toString();
  });
  const status = await until(async () => {
    if (child.exitCode !== null || child.signalCode !== null)
      throw new Error(`App exited before ready: ${child.exitCode ?? child.signalCode}`);
    const value = await readFile(join(data, 'run/desktop-status.json'), 'utf8')
      .then(JSON.parse)
      .catch(() => null);
    if (value?.backend.phase === 'failed') throw new Error(JSON.stringify(value.backend.lastError));
    return value?.backend.phase === 'ready' ? value : null;
  });
  assert.equal(status.app.packaged, true);
  assert.equal(status.vault.state, 'available');
  assert.equal(status.app.version, expectedVersion);
  backendPid = status.backend.pid;
  origin = status.backend.origin;
  report.host = status;
  const config = await readFile(join(data, 'config.yaml'), 'utf8');
  const cookieName = yaml.load(config).identity.cookieName;
  assert.match(cookieName, /^keeco_desktop_acceptance_[0-9a-f]{16}$/);
  assert.ok(config.includes(data));
  assert.ok(config.includes('database: null'));
  for (const headers of [
    { origin: 'https://untrusted.example', 'x-keeco-local-bootstrap': '1' },
    { origin }
  ]) {
    const denied = await fetch(`${origin}/api/v1/auth/local-host`, {
      method: 'POST',
      headers: { ...headers, 'content-type': 'application/json' },
      body: '{}'
    });
    assert.equal(denied.status, 403);
    assert.equal(denied.headers.get('set-cookie'), null);
  }
  const response = await fetch(`${origin}/api/v1/auth/local-host`, {
    method: 'POST',
    headers: { origin, 'content-type': 'application/json', 'x-keeco-local-bootstrap': '1' },
    body: '{}'
  });
  assert.equal(response.status, 200);
  assert.match(response.headers.get('set-cookie') ?? '', /HttpOnly; SameSite=Strict/);
  const browserIdentity = await response.json();
  const ownerPage = await desktop.firstWindow();
  reviewPage = ownerPage;
  const { identity, cookie: ownerCookie } = await desktopOwner(ownerPage, origin, cookieName);
  assert.match(
    identity.ownerId,
    /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
  );
  assert.equal(browserIdentity.ownerId, identity.ownerId);
  cookie = ownerCookie.name + '=' + ownerCookie.value;
  const firstLaunch = !report.checks.includes('quit_drains_bundled_backend');
  const screenshot = firstLaunch ? 'first-launch.png' : 'relaunch.png';
  if (firstLaunch) {
    await ownerPage
      .getByRole('heading', { name: /^(Welcome to KeeCo|欢迎使用 KeeCo)$/ })
      .waitFor({ state: 'visible', timeout: 30_000 });
  } else {
    // Manual review may dismiss the guide before the next boot.
    await ownerPage.locator('h1').first().waitFor({ state: 'visible', timeout: 30_000 });
  }
  await ownerPage.screenshot({ path: join(evidence, screenshot), animations: 'disabled' });
  report.screenshots.push(screenshot);
  return identity.ownerId;
}
// Review captures read the current isolated renderer; navigation remains with the reviewer.
async function captureReview() {
  let capture;
  try {
    capture = JSON.parse(await readFile(join(evidence, 'capture.json'), 'utf8'));
  } catch (error) {
    if (error.code === 'ENOENT') return;
    throw error;
  }
  assert.match(capture.name, /^[a-z0-9-]{1,100}$/);
  if (reviewCaptures.has(capture.name)) return;
  const filename = `${capture.name}.png`;
  await reviewPage.screenshot({ path: join(evidence, filename), animations: 'disabled' });
  reviewCaptures.add(capture.name);
  report.screenshots.push(filename);
  await writeFile(
    join(evidence, 'capture-done.json'),
    JSON.stringify({ name: capture.name, filename })
  );
}
async function request(path, body) {
  const response = await fetch(origin + path, {
    method: body === undefined ? 'GET' : 'POST',
    headers: { origin, cookie, 'content-type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) })
  });
  assert.equal(response.status, 200, `${path}: ${await response.clone().text()}`);
  return response.json();
}
try {
  report.appAsarSha256 = createHash('sha256')
    .update(await readFile(join(app, 'Contents/Resources/app.asar')))
    .digest('hex');
  const ownerId = await boot();
  const design = args.includes('--design') ? await import('./desktop-design.mjs') : null;
  let designState, recurrenceState;
  const recurrence = args.includes('--recurrence')
    ? await import('./desktop-agenda-recurrence.mjs')
    : null;
  report.checks.push('installed_app_first_launch_os_keychain_sqlite_uuidv7_no_login');
  report.checks.push('same_origin_owner_bootstrap_and_cross_origin_header_rejection');
  const html = await fetch(origin).then((r) => r.text());
  assert.match(html, /\/assets\/[^"']+\.js/);
  assert.ok(!html.includes('/@vite/client'));
  const asset = html.match(/src="(\/assets\/[^"']+\.js)"/)[1];
  assert.equal((await fetch(origin + asset)).status, 200);
  report.checks.push('bundled_client_and_assets_served_without_vite');
  const me = await request('/api/v1/me');
  assert.equal(me.ownerId, ownerId);
  assert.equal(me.kind, 'local-owner');
  assert.equal('accountId' in me, false);
  assert.equal('displayName' in me, false);
  assert.deepEqual(me.accountLinks, []);
  assert.notEqual(me.deviceId, me.ownerId);
  report.readiness = await request('/health/ready');
  report.pluginCatalog = await request('/api/v1/session-plugins');
  report.checks.push('authenticated_plugin_catalog');
  const highlights = await request('/api/v1/highlights');
  assert.equal(highlights.total, 0);
  assert.deepEqual(highlights.highlights, []);
  const memory = await request('/api/v1/memory/scopes');
  assert.ok(memory.scopes.some((scope) => scope.kind === 'personal' && scope.id === ownerId));
  report.checks.push('local_owner_highlights_and_personal_memory_routes');
  if (design)
    designState = await design.firstLaunch({ page: reviewPage, origin, request, evidence, report });
  if (recurrence)
    recurrenceState = await recurrence.firstLaunch({
      page: reviewPage,
      origin,
      request,
      evidence,
      report
    });
  if (args.includes('--hold')) {
    await writeFile(
      join(evidence, 'visual-handoff.json'),
      JSON.stringify({ app, root, origin, pid: child.pid })
    );
    console.log(`READY_FOR_VISUAL_REVIEW: ${app}. Create ${join(evidence, 'continue')} when done.`);
    await until(async () => {
      await captureReview();
      return readFile(join(evidence, 'continue'))
        .then(() => true)
        .catch(() => false);
    }, reviewTimeout);
  }
  await verifyQuit();
  report.checks.push('quit_drains_bundled_backend');
  assert.equal(await boot(), ownerId);
  assert.equal((await request('/api/v1/me')).deviceId, me.deviceId);
  report.checks.push('relaunch_preserves_local_owner_and_device');
  if (design)
    await design.relaunch({
      page: reviewPage,
      origin,
      request,
      evidence,
      report,
      state: designState
    });
  if (recurrence)
    await recurrence.relaunch({
      page: reviewPage,
      origin,
      request,
      evidence,
      report,
      state: recurrenceState
    });
  if (args.includes('--hold-after-relaunch')) {
    await writeFile(
      join(evidence, 'relaunch-handoff.json'),
      JSON.stringify({ app, root, origin, pid: child.pid })
    );
    console.log(
      `READY_FOR_RELAUNCH_REVIEW: Create ${join(evidence, 'continue-relaunch')} when done.`
    );
    await until(async () => {
      await captureReview();
      return readFile(join(evidence, 'continue-relaunch'))
        .then(() => true)
        .catch(() => false);
    }, reviewTimeout);
  }
  await verifyQuit();
  report.checks.push('quit_flushes_drafts_and_closes_renderers_before_drain');
  assert.deepEqual(report.rendererErrors, []);
  assert.deepEqual(report.consoleErrors, []);
  report.checks.push('renderer_has_no_page_or_console_errors');
  assert.deepEqual(
    report.shutdownRequestFailures.filter(({ error }) => error === 'net::ERR_CONNECTION_REFUSED'),
    [],
    'Renderer requests reached the stopped backend during quit'
  );
  report.checks.push('quit_has_no_refused_renderer_requests');
} catch (error) {
  report.failure = error.stack;
  if (reviewPage && !reviewPage.isClosed()) {
    try {
      await reviewPage.screenshot({ path: join(evidence, 'failure.png'), animations: 'disabled' });
      report.screenshots.push('failure.png');
    } catch (captureError) {
      report.failureScreenshotError = captureError.message;
    }
  }
  process.exitCode = 1;
  console.error(error.message);
} finally {
  try {
    await stop();
  } catch (error) {
    report.shutdownFailure = error.message;
    process.exitCode = 1;
  }
  await writeFile(join(evidence, 'host.log'), stdout);
  const backendLog = await readFile(join(data, 'logs/backend.log'), 'utf8').catch(() => '');
  await writeFile(join(evidence, 'backend.log'), backendLog);
  await rm(root, { recursive: true, force: true });
  if (mas) await rm(launchRoot, { recursive: true, force: true });
  const keychainName = `KeeCo Acceptance ${createHash('sha256').update(data).digest('hex').slice(0, 16)}`;
  // Only the service owned by this disposable run, never KeeCo Safe Storage.
  const keychainCleanup = spawnSync(
    'security',
    ['delete-generic-password', '-s', `${keychainName} Safe Storage`],
    { encoding: 'utf8' }
  );
  report.keychainCleaned = keychainCleanup.status === 0 || keychainCleanup.status === 44;
  report.cleaned = !report.shutdownFailure && report.keychainCleaned;
  report.passed = !report.failure && report.cleaned;
  await writeFile(join(evidence, 'report.json'), JSON.stringify(report, null, 2));
  console.log(
    JSON.stringify({ checks: report.checks, cleaned: report.cleaned, failure: report.failure })
  );
}
