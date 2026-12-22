// Real workspace development host and calendar permission discovery, using isolated data.
// Does not request authorization or create calendar sources, meetings or notifications.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { _electron } from 'playwright';
import { installedCalendarStatus } from './system-calendar.mjs';

assert.equal(process.platform, 'darwin', 'Development calendar acceptance requires macOS');
const app = resolve('apps/desktop');
const evidence = resolve('.local/meeting-agenda-dev-calendar');
const root = await mkdtemp(join(tmpdir(), 'keeco-agenda-native-'));
const data = join(root, 'data');
const report = {
  passed: false,
  cleaned: false,
  checks: [],
  errors: [],
  limits: [
    'Development host only; no signed package, installation or real calendar authorization acceptance.',
    'No permission prompt, provider authorization, calendar source creation, meeting or recording.'
  ]
};
let host, backendPid;
const pause = (ms) => new Promise((done) => setTimeout(done, ms));
async function until(read, timeout = 60000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    const result = await read();
    if (result) return result;
    await pause(300);
  }
  return null;
}
await mkdir(evidence, { recursive: true });
try {
  const permission = spawnSync(join(app, 'dist/native/system-calendar'), [], {
    input: JSON.stringify({ action: 'status' }),
    encoding: 'utf8'
  });
  assert.equal(permission.status, 0);
  // Avoid listing real calendars on a host which is already authorized.
  assert.equal(JSON.parse(permission.stdout).permission, 'not-determined');
  host = await _electron.launch({
    executablePath: resolve('node_modules/electron/dist/Electron.app/Contents/MacOS/Electron'),
    args: [
      app,
      '--node-binary',
      process.execPath,
      `--user-data-dir=${join(root, 'browser')}`,
      '--data-root',
      data,
      '--no-tray',
      '--acceptance'
    ],
    env: { ...process.env, NODE_OPTIONS: '', ELECTRON_RUN_AS_NODE: '' },
    timeout: 60000
  });
  report.host = await until(async () => {
    const status = await readFile(join(data, 'run/desktop-status.json'), 'utf8')
      .then(JSON.parse)
      .catch(() => null);
    if (status?.backend.phase === 'failed') throw new Error('Isolated backend failed to start');
    return status?.backend.phase === 'ready' ? status : null;
  });
  assert.ok(report.host, 'Development backend did not become ready');
  backendPid = report.host.backend.pid;
  assert.equal(report.host.app.packaged, false);
  const origin = report.host.backend.origin;
  const config = await readFile(join(data, 'config.yaml'), 'utf8');
  assert.ok(config.includes('cookieName: keeco_desktop_acceptance') && config.includes(data));
  const page = await host.firstWindow();
  await page.waitForURL(`${origin}/**`);
  assert.ok(
    await until(() => page.evaluate(async () => (await fetch('/api/v1/me')).ok)),
    'Local account did not initialize'
  );
  report.checks.push('current_workspace_host_with_isolated_account_and_cookie');
  report.systemCalendar = await installedCalendarStatus(page);
  assert.equal(report.systemCalendar.permission, 'not-determined');
  await page.goto(origin + '/market/plugins?plugin=%40keeco%2Fplugins%2Fcalendar');
  await page.getByRole('button', { name: /^(查看系统日历|View system calendar)$/ }).click();
  await page
    .getByRole('dialog', { name: /^(系统日历|System Calendar)$/ })
    .getByRole('button', { name: /^(允许访问|Allow access)$/ })
    .waitFor();
  report.checks.push('real_workspace_helper_permission_and_authorization_entry_available');
  report.passed = true;
} catch (error) {
  report.errors.push(String(error.stack ?? error));
} finally {
  await host?.close().catch((error) => report.errors.push(String(error)));
  if (backendPid) {
    const stopped = await until(() => {
      try {
        process.kill(backendPid, 0);
        return false;
      } catch {
        return true;
      }
    }, 10000);
    if (!stopped) report.errors.push('Isolated backend remains running; retained temporary data');
  }
  await writeFile(
    join(evidence, 'backend.log'),
    await readFile(join(data, 'logs/backend.log'), 'utf8').catch(() => '')
  );
  const alive =
    backendPid &&
    (() => {
      try {
        process.kill(backendPid, 0);
        return true;
      } catch {
        return false;
      }
    })();
  if (!alive) {
    await rm(root, { recursive: true, force: true });
    const name = `KeeCo Acceptance ${createHash('sha256').update(data).digest('hex').slice(0, 16)} Safe Storage`;
    const cleanup = spawnSync('security', ['delete-generic-password', '-s', name], {
      encoding: 'utf8'
    });
    report.cleaned = cleanup.status === 0 || cleanup.status === 44;
  }
  report.passed &&= report.cleaned && report.errors.length === 0;
  await writeFile(join(evidence, 'report.json'), JSON.stringify(report, null, 2));
  console.log(JSON.stringify(report, null, 2));
  if (!report.passed) process.exitCode = 1;
}
