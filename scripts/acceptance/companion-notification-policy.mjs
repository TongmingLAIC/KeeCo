// Real desktop host + workspace UI; isolated SQLite, profile, attachments and cookie.
// Notification policy needs no model: this test never installs or invokes a model.
import { desktopOwner } from './desktop-owner.mjs';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, writeFile, rm, copyFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { _electron } from 'playwright';
import { allocateLoopbackPort } from '../../apps/desktop/dist/config-bootstrap.js';
const root = await mkdtemp(join(tmpdir(), 'keeco-companion-policy-'));
const evidence = resolve(process.argv[2] ?? '.local/companion-policy-browser');
const report = {
  passed: false,
  cleaned: false,
  isolated: true,
  modelCalls: 0,
  checks: [],
  pageErrors: []
};
let desktop, main;
const port = await allocateLoopbackPort();
const origin = `http://127.0.0.1:${port}`;
const endpoint = '/api/v1/personal-companion/settings';
async function request(path, body) {
  const response =
    body === undefined
      ? await main.context().request.get(origin + path)
      : await main.context().request.post(origin + path, {
          headers: { origin },
          data: body
        });
  assert.ok(response.ok(), `${path}: ${response.status()} ${await response.text()}`);
  const json = await response.json();
  return json.data ?? json;
}
async function until(check, label) {
  for (let i = 0; i < 100; i++) {
    if (await check()) return;
    await new Promise((done) => setTimeout(done, 200));
  }
  throw new Error(label);
}
async function launch() {
  desktop = await _electron.launch({
    args: [
      `--user-data-dir=${join(root, 'browser')}`,
      resolve('apps/desktop'),
      '--data-root',
      join(root, 'data'),
      '--node-binary',
      process.execPath,
      '--no-tray',
      '--acceptance'
    ],
    timeout: 60000
  });
  main = await desktop.firstWindow();
  main.setDefaultTimeout(20000);
  main.on('pageerror', (error) => report.pageErrors.push(error.message));
  await main.waitForURL((url) => url.protocol === 'http:', { timeout: 60000 });
  await desktopOwner(main, origin, 'keeco_companion_policy_acceptance');
}
try {
  await mkdir(evidence, { recursive: true });
  await mkdir(join(root, 'data'), { recursive: true });
  await mkdir(join(root, 'browser'), { recursive: true });
  await copyFile('apps/desktop/src/preload.cjs', 'apps/desktop/dist/preload.cjs');
  await writeFile(
    join(root, 'browser/desktop-settings.json'),
    JSON.stringify({ v: 1, dataRoot: null, companion: { enabled: true, quiet: true } })
  );
  const config =
    (await readFile('apps/desktop/resources/config.desktop.yaml', 'utf8'))
      .replaceAll('{{port}}', String(port))
      .replaceAll('{{dataRoot}}', JSON.stringify(join(root, 'data')))
      .replace('cookieName: keeco_desktop', 'cookieName: keeco_companion_policy_acceptance') +
    '\ndev:\n  ui:\n    upstream: http://127.0.0.1:5173\n';
  await writeFile(join(root, 'data/config.yaml'), config);
  await launch();
  await until(
    async () => (await request(endpoint)).record.settings.notifications.paused === true,
    'legacy pause was not imported'
  );
  await until(
    async () =>
      JSON.parse(await readFile(join(root, 'browser/desktop-settings.json'), 'utf8')).companion
        .quiet === false,
    'legacy pause was not acknowledged'
  );
  const initial = (await request(endpoint)).record;
  report.checks.push('legacy_pause_imported_to_authenticated_account_and_host_flag_cleared');
  await main.goto(origin + '/settings/companion');
  const pause = main.getByRole('switch', { name: '暂停提醒', exact: true });
  await pause.waitFor();
  assert.equal(await pause.getAttribute('aria-checked'), 'true');
  assert.equal(await main.getByRole('switch', { name: '暂停本机提醒', exact: true }).count(), 0);
  await pause.focus();
  await main.keyboard.press('Space');
  await main.getByRole('button', { name: '保存', exact: true }).click();
  await main.getByText('已保存', { exact: true }).waitFor();
  assert.equal((await request(endpoint)).record.executionRevision, initial.executionRevision);
  report.checks.push('keyboard_resume_saved_once_without_execution_epoch_change');
  await main.setViewportSize({ width: 390, height: 844 });
  await pause.click();
  await main.getByRole('button', { name: '保存', exact: true }).click();
  await main.getByText('已保存', { exact: true }).waitFor();
  await pause.scrollIntoViewIfNeeded();
  await main.screenshot({ path: join(evidence, 'paused-390.png') });
  assert.ok(
    await main.evaluate(
      () => globalThis.document.documentElement.scrollWidth <= globalThis.innerWidth + 1
    )
  );
  await main.setViewportSize({ width: 1440, height: 1000 });
  await pause.scrollIntoViewIfNeeded();
  await main.screenshot({ path: join(evidence, 'paused-1440.png') });
  report.checks.push('shared_settings_390_and_1440_no_horizontal_overflow');
  await desktop.close();
  desktop = null;
  await launch();
  await main.goto(origin + '/settings/companion');
  assert.equal(
    await main.getByRole('switch', { name: '暂停提醒', exact: true }).getAttribute('aria-checked'),
    'true'
  );
  report.checks.push('account_pause_restored_after_full_host_and_backend_restart');
  // Verify schedule consumption through the same persisted account policy, no fake clock/model.
  const state = (await request(endpoint)).record;
  const minute = new Date().getUTCHours() * 60 + new Date().getUTCMinutes();
  const time = (n) =>
    `${String(Math.floor(((n + 1440) % 1440) / 60)).padStart(2, '0')}:${String((n + 1440) % 60).padStart(2, '0')}`;
  state.settings.notifications.paused = false;
  const outside = { start: time(minute + 60), end: time(minute + 90), timeZone: 'UTC' };
  state.settings.notifications.quietHours = outside;
  let scheduled = await request(endpoint, {
    expectedRevision: state.revision,
    settings: state.settings
  });
  scheduled.record.settings.notifications.quietHours = {
    start: time(minute - 10),
    end: time(minute + 10),
    timeZone: 'UTC'
  };
  scheduled = await request(endpoint, {
    expectedRevision: scheduled.record.revision,
    settings: scheduled.record.settings
  });
  scheduled.record.settings.notifications.quietHours = outside;
  await request(endpoint, {
    expectedRevision: scheduled.record.revision,
    settings: scheduled.record.settings
  });
  report.checks.push('account_schedule_persisted_inside_and_outside_quiet_hours');
  assert.deepEqual(report.pageErrors, []);
  report.passed = true;
} catch (error) {
  report.error = String(error.stack ?? error);
  if (main) await main.screenshot({ path: join(evidence, 'failure.png') }).catch(() => {});
  process.exitCode = 1;
} finally {
  await desktop?.close().catch(() => {});
  await rm(root, { recursive: true, force: true });
  report.cleaned = true;
  await writeFile(join(evidence, 'report.json'), JSON.stringify(report, null, 2));
  console.log(JSON.stringify(report, null, 2));
}
