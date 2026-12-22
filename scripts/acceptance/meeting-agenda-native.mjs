// Real packaged host and OS notifications. No notification/media/provider substitutes.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { _electron } from 'playwright';
import { installedCalendarStatus } from './system-calendar.mjs';

const args = process.argv.slice(2);
const value = (key) => (args.includes(key) ? args[args.indexOf(key) + 1] : undefined);
assert.ok(
  value('--app') && value('--evidence') && process.platform === 'darwin',
  'Usage: node scripts/acceptance/meeting-agenda-native.mjs --app <KeeCo.app> --evidence <dir>'
);
const app = resolve(value('--app'));
const evidence = resolve(value('--evidence'));
const root = await mkdtemp(join(tmpdir(), 'keeco-agenda-native-'));
const data = join(root, 'data');
const report = {
  passed: false,
  cleaned: false,
  checks: [],
  errors: [],
  nativeNotificationAcknowledged: false,
  nativeClickOpenedCard: false,
  limits: [
    'Local packaged app, not DMG installation or publisher-signature acceptance.',
    'A native show receipt alone does not prove a visible banner. Click navigation is recorded separately.',
    'No calendar authorization, external meeting launch, microphone, system audio or provider data is requested.'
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
  report.appAsarSha256 = createHash('sha256')
    .update(await readFile(join(app, 'Contents/Resources/app.asar')))
    .digest('hex');
  host = await _electron.launch({
    executablePath: join(app, 'Contents/MacOS/KeeCo'),
    args: [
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
  assert.ok(report.host, 'Packaged backend did not become ready');
  backendPid = report.host.backend.pid;
  assert.equal(report.host.app.packaged, true);
  const origin = report.host.backend.origin;
  const config = await readFile(join(data, 'config.yaml'), 'utf8');
  assert.ok(config.includes('cookieName: keeco_desktop_acceptance') && config.includes(data));
  const page = await host.firstWindow();
  await page.waitForURL(`${origin}/**`);
  assert.ok(
    await until(() => page.evaluate(async () => (await fetch('/api/v1/me')).ok)),
    'Local account did not initialize'
  );
  report.checks.push('current_packaged_host_with_isolated_account_and_cookie');
  report.systemCalendar = await installedCalendarStatus(page);
  assert.notEqual(report.systemCalendar.permission, 'unavailable');
  report.checks.push('bundled_calendar_helper_reachable_through_real_host');
  const event = await page.evaluate(async () => {
    const command = async (body) => {
      const response = await fetch('/api/v1/meeting-agenda', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body)
      });
      if (!response.ok) throw new Error(`Agenda command returned ${response.status}`);
      return response.json();
    };
    const { source } = await command({
      action: 'create-source',
      provider: 'tencent-meeting',
      label: '独立通知验收'
    });
    const { event } = await command({
      action: 'create-event',
      sourceId: source.id,
      commandKey: 'native-notification-acceptance',
      event: {
        title: 'KeeCo 日程通知验收',
        text: 'https://meeting.tencent.com/s/isolatedAgendaNative',
        startsAt: new Date(Date.now() + 60000).toISOString(),
        endsAt: new Date(Date.now() + 3600000).toISOString()
      }
    });
    return { id: event.id };
  });
  await writeFile(
    join(evidence, 'handoff.json'),
    JSON.stringify({ app, pid: host.process().pid, origin, eventId: event.id })
  );
  console.log(
    'NATIVE_NOTIFICATION_READY: Click the “KeeCo 日程通知验收” OS notification within 60 seconds. No meeting will be opened automatically.'
  );
  const deadline = Date.now() + 60000;
  while (Date.now() < deadline) {
    const state = await page.evaluate(async (id) => {
      const response = await fetch('/api/v1/meeting-agenda');
      if (!response.ok) throw new Error(`Agenda snapshot returned ${response.status}`);
      const snapshot = await response.json();
      return {
        acknowledged: !!snapshot.events.find((event) => event.id === id)?.nativeReminderKey
      };
    }, event.id);
    report.nativeNotificationAcknowledged ||= state.acknowledged;
    if (await page.getByRole('dialog', { name: 'KeeCo 日程通知验收', exact: true }).isVisible()) {
      report.nativeClickOpenedCard = true;
      break;
    }
    await pause(500);
  }
  await page.screenshot({ path: join(evidence, 'native-host.png') });
  if (report.nativeNotificationAcknowledged)
    report.checks.push('real_os_show_receipt_persisted_by_plugin');
  if (report.nativeClickOpenedCard) report.checks.push('real_os_click_opened_plugin_card');
  report.passed = report.nativeNotificationAcknowledged && report.nativeClickOpenedCard;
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
