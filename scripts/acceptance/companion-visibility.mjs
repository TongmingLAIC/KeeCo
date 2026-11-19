import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFile, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { _electron } from 'playwright';
import { parse } from 'yaml';
import { desktopOwner } from './desktop-owner.mjs';

const evidence = resolve(process.argv[2] ?? '.local/companion-visibility');
await mkdir(evidence, { recursive: true, mode: 0o700 });
const root = await realpath(await mkdtemp(join(tmpdir(), 'keeco-companion-motion-')));
const profile = join(root, 'profile');
const data = join(root, 'data');
const report = { passed: false, checks: [], errors: [] };
let desktop;

async function until(read, description, timeout = 15000) {
  const end = Date.now() + timeout;
  do {
    const result = await read();
    if (result) return result;
    await sleep(100);
  } while (Date.now() < end);
  throw new Error(description);
}

try {
  await copyFile('apps/desktop/src/preload.cjs', 'apps/desktop/dist/preload.cjs');
  desktop = await _electron.launch({
    args: [
      '--user-data-dir=' + profile,
      resolve('apps/desktop'),
      '--data-root',
      data,
      '--node-binary',
      process.execPath,
      '--acceptance'
    ]
  });
  const main = await desktop.firstWindow();
  await main.waitForURL((url) => url.protocol === 'http:', { timeout: 60000 });
  const origin = new URL(main.url()).origin;
  const config = parse(await readFile(join(data, 'config.yaml'), 'utf8'));
  assert.match(config.identity.cookieName, /^keeco_desktop_acceptance_[0-9a-f]{16}$/);
  await desktopOwner(main, origin, config.identity.cookieName);
  assert.equal(
    await realpath(await desktop.evaluate(({ app }) => app.getPath('userData'))),
    profile
  );
  await until(
    async () => (await main.evaluate(() => globalThis.keecoHost.getStatus())).tray.enabled,
    'The native tray did not start'
  );
  const api = async (path, body) => {
    const client = main.context().request;
    const res =
      body === undefined
        ? await client.get(origin + path)
        : await client.post(origin + path, { data: body, headers: { origin } });
    assert.ok(res.ok(), path + ' returned ' + res.status());
    return res.json();
  };
  const { companion } = await api('/api/v1/personal-companion', {});
  const widget = await until(
    () => desktop.windows().find((page) => new URL(page.url()).pathname === '/companion-widget'),
    'The companion window did not open'
  );
  const host = await desktop.browserWindow(main);
  const floating = await desktop.browserWindow(widget);
  const mascot = widget.locator('.companion-character');
  const avatar = widget.locator('.companion-avatar');
  const card = widget.locator('.companion-signals');
  const state = (flag, value) =>
    widget.locator(`.companion-widget[data-${flag}="${value}"]`).waitFor();
  const animations = () =>
    widget.locator('.companion-widget').evaluate((el) =>
      el
        .getAnimations({ subtree: true })
        .filter((a) => a.playState === 'running')
        .map((a) => a.animationName ?? a.transitionProperty ?? a.constructor.name)
    );
  async function expectStill() {
    // Native startup and pointer changes can leave short CSS transitions in flight.
    // Check every running animation, including transitions, once they have settled.
    await until(async () => !(await animations()).length, 'Widget motion did not settle');
    for (let i = 0; i < 5; i++) {
      await sleep(150);
      assert.deepEqual(await animations(), []);
    }
  }
  async function expectLoop(name, duration) {
    await until(
      async () =>
        avatar.evaluate(
          (el, { name, duration }) => {
            const style = globalThis.getComputedStyle(el);
            return (
              style.animationName === name &&
              style.animationDuration === duration &&
              style.animationIterationCount === 'infinite' &&
              el.getAnimations().some((a) => a.playState === 'running')
            );
          },
          { name, duration }
        ),
      name + ' did not run'
    );
  }
  const quiet = async (paused) => {
    const path = '/api/v1/personal-companion/settings';
    const { record } = await api(path);
    record.settings.notifications.paused = paused;
    record.settings.notifications.quietHours = null;
    await api(path, { expectedRevision: record.revision, settings: record.settings });
    await state('quiet', paused);
  };
  const activate = async () => {
    await desktop.evaluate(({ app }) => {
      app.focus({ steal: true });
      app.emit('activate');
    });
    await host.evaluate((win) => {
      win.restore();
      win.show();
      win.focus();
    });
    await until(
      () => host.evaluate((win) => win.isVisible() && !win.isMinimized()),
      'The main window did not become visible'
    );
  };
  await widget.emulateMedia({ reducedMotion: 'no-preference' });
  await widget.reload();
  await mascot.waitFor();
  await quiet(false);
  await activate();
  await state('quiet', false);
  await widget.mouse.move(-10, -10);
  await widget.locator('.companion-character[data-activity="idle"]').waitFor();
  await expectLoop('companion-koala-idle', '4s');
  const image = widget.locator('.companion-avatar-image');
  await image.evaluate((image) => image.decode());
  assert.deepEqual(
    await image.evaluate((image) => [image.naturalWidth, image.naturalHeight]),
    [1254, 1254]
  );

  // Hold one running-session observation steady across native window transitions.
  // The real owner and session above keep the renderer scoped to its own companion.
  const runningPath = (url) => url.origin === origin && url.pathname.endsWith('/running-agents');
  await widget.route(runningPath, (route) =>
    route.fulfill({
      json: {
        observedAt: new Date().toISOString(),
        agents: [
          {
            key: 'keeco',
            name: 'KeeCo',
            scope: 'keeco',
            taskCount: 1,
            sessions: [{ sessionId: companion.sessionId, title: 'Acceptance', taskCount: 1 }]
          }
        ],
        originalApps: []
      }
    })
  );
  await widget.locator('.companion-character[data-working="true"]').waitFor();
  const working = async () => {
    await until(
      async () => (await animations()).includes('companion-koala-breathe'),
      'Working animation did not resume'
    );
    const keyframes = await widget
      .locator('.companion-ear-light-left')
      .evaluate((el) => el.getAnimations()[0]?.effect?.getKeyframes() ?? []);
    assert.ok(new Set(keyframes.map((frame) => frame.boxShadow)).size > 1);
  };
  await activate();
  await working();
  await widget.screenshot({ path: join(evidence, 'working.png') });
  await widget.emulateMedia({ reducedMotion: 'reduce' });
  await expectStill();
  await widget.emulateMedia({ reducedMotion: 'no-preference' });
  await working();
  await host.evaluate((win) => win.close());
  assert.equal(await host.evaluate((win) => win.isVisible()), false);
  assert.ok(await floating.evaluate((win) => win.isVisible()));
  await state('quiet', false);
  assert.equal(await mascot.getAttribute('data-working'), 'true');
  await working();
  await widget.screenshot({ path: join(evidence, 'tray.png') });
  await activate();
  await working();

  await quiet(true);
  await expectStill();
  report.checks.push(
    'Working animation continues when the main window closes to the tray. Quiet and reduced motion suspend it.'
  );
  await quiet(false);
  await widget.unroute(runningPath);
  await widget.locator('.companion-character[data-activity="idle"]').waitFor();
  await widget.mouse.move(-10, -10);
  await expectLoop('companion-koala-idle', '4s');
  await widget.screenshot({ path: join(evidence, 'idle.png') });
  await mascot.hover();
  await card.waitFor();
  await expectLoop('companion-koala-greet', '1.2s');
  assert.ok(await mascot.evaluate((el) => el.matches(':hover')));
  for (const width of [336, 320]) {
    await floating.evaluate((win, width) => win.setContentSize(width, 156), width);
    await widget.waitForFunction((width) => globalThis.innerWidth === width, width);
    await mascot.hover();
    await card.waitFor();
    await widget.screenshot({ path: join(evidence, 'hover-' + width + '.png') });
  }
  report.checks.push(
    'Visible idle and hover use the original repeating animations and PNG artwork.'
  );
  await main.goto(origin + '/settings/companion');
  const toggle = main.getByRole('switch', { name: '桌面浮窗' });
  await until(
    async () =>
      (await toggle.isEnabled()) && (await toggle.getAttribute('aria-checked')) === 'true',
    'Companion setting was not ready'
  );
  await toggle.click();
  await until(
    () => floating.evaluate((win) => !win.isVisible()),
    'Settings did not hide the companion'
  );
  assert.equal((await main.evaluate(() => globalThis.keecoHost.getCompanion())).enabled, false);
  await expectStill();
  await toggle.click();
  await until(
    () => floating.evaluate((win) => win.isVisible()),
    'Settings did not show the companion'
  );
  await widget.mouse.move(5, 150);
  await expectLoop('companion-koala-idle', '4s');
  report.checks.push(
    'The settings switch hides the companion and stops its animations. Showing it restores idle motion.'
  );
} catch (error) {
  report.errors.push(String(error.stack ?? error));
} finally {
  try {
    await desktop?.close();
    if (process.platform === 'darwin') {
      const suffix = createHash('sha256').update(data).digest('hex').slice(0, 16);
      const result = spawnSync('security', [
        'delete-generic-password',
        '-s',
        'KeeCo Acceptance ' + suffix + ' Safe Storage'
      ]);
      assert.ok([0, 44].includes(result.status), 'Could not remove the isolated keychain item');
    }
    await rm(root, { recursive: true, force: true });
  } catch (error) {
    report.errors.push(String(error));
  }
  report.passed = !report.errors.length;
  await writeFile(join(evidence, 'report.json'), JSON.stringify(report, null, 2));
  console.log(JSON.stringify(report, null, 2));
  if (!report.passed) process.exitCode = 1;
}
