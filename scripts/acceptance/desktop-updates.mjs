#!/usr/bin/env node
// Real workspace or installed host + renderer; simulated update transport. Never runs an installer.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { copyFile, mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { electronBinary } from '../lib/electron-binary.mjs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { _electron, chromium } from 'playwright';
import {
  desktopCatalogUrl,
  desktopDownloadRoot,
  downloadPublisherSchema
} from '@keeco/contracts/download-publisher';
import {
  desktopLayout,
  ensureDesktopDirectories,
  prepareDesktopConfig
} from '../../apps/desktop/dist/config-bootstrap.js';

if (process.platform !== 'darwin')
  throw new Error('This isolated host smoke currently targets macOS.');
const args = process.argv.slice(2);
if (args.includes('--catalog-only') && !args.includes('--live-catalog'))
  throw new Error('--catalog-only requires --live-catalog');
const option = (name, fallback) => {
  const index = args.indexOf(name);
  if (index < 0) return fallback;
  if (!args[index + 1] || args[index + 1].startsWith('--')) throw new Error(`Missing ${name}`);
  return args[index + 1];
};
const installedPath = option('--app', null);
const installedApp = installedPath ? resolve(installedPath) : null;
const live = args.includes('--live-catalog');
const publisher = downloadPublisherSchema.parse({
  origin: live ? option('--publisher-origin', null) : 'https://publisher.invalid',
  channel: option('--channel', 'beta'),
  mobilePlatforms: []
});
const catalogUrl = desktopCatalogUrl(publisher);
const root = await mkdtemp(join(tmpdir(), 'keeco-updates-'));
const data = join(root, 'data');
const evidence = resolve(option('--evidence', '.local/desktop-updates-acceptance'));
const report = {
  isolated: true,
  simulatedUpdateTransport: !args.includes('--catalog-only'),
  installedUpdateAccepted: false,
  checks: [],
  cleaned: false
};
let host;
let browser;
let backendPid;
async function until(read) {
  const deadline = Date.now() + 60_000;
  while (Date.now() < deadline) {
    const result = await read();
    if (result) return result;
    await new Promise((done) => setTimeout(done, 200));
  }
  throw new Error('Isolated desktop update smoke timed out');
}
async function openApplicationMenu(page, origin) {
  await page.goto(origin);
  const close = page.getByRole('dialog').getByRole('button', { name: /关闭|close/i });
  await close.waitFor({ state: 'visible', timeout: 5000 }).catch(() => undefined);
  if (await close.isVisible()) await close.click();
  await page.getByRole('button', { name: '应用菜单', exact: true }).click();
  await page.getByRole('menuitem', { name: '应用程序', exact: true }).hover();
  return page.getByRole('menu', { name: '应用程序', exact: true });
}

try {
  await mkdir(evidence, { recursive: true });
  if (!installedApp)
    await copyFile('apps/desktop/src/preload.cjs', 'apps/desktop/dist/preload.cjs');
  const layout = desktopLayout(data, process.platform, tmpdir());
  await ensureDesktopDirectories(layout, process.platform);
  const template = installedApp
    ? join(installedApp, 'Contents/Resources/config.desktop.yaml')
    : resolve('apps/desktop/resources/config.desktop.yaml');
  await prepareDesktopConfig({
    layout,
    platform: process.platform,
    templateText:
      (await readFile(template, 'utf8')) +
      '\ndownloadPublisher: ' +
      JSON.stringify(publisher) +
      '\n'
  });
  host = await _electron.launch({
    executablePath: installedApp ? join(installedApp, 'Contents/MacOS/KeeCo') : electronBinary(),
    args: [
      ...(installedApp ? [] : [resolve('apps/desktop')]),
      `--user-data-dir=${join(root, 'browser')}`,
      '--data-root',
      data,
      ...(installedApp ? [] : ['--node-binary', process.execPath]),
      '--no-tray',
      '--acceptance'
    ],
    env: { ...process.env, NODE_OPTIONS: '', ELECTRON_RUN_AS_NODE: '' },
    timeout: 60_000
  });
  const page = await host.firstWindow();
  const status = await until(async () => {
    const value = await readFile(join(data, 'run/desktop-status.json'), 'utf8')
      .then(JSON.parse)
      .catch(() => null);
    if (value?.backend.phase === 'failed') throw new Error(value.backend.lastError?.code);
    return value?.backend.phase === 'ready' ? value : null;
  });
  backendPid = status.backend.pid;
  await page.waitForURL(/^http:\/\/127\.0\.0\.1:/);
  await page.waitForFunction(() => typeof globalThis.keecoHost?.getUpdate === 'function');
  assert.equal((await page.evaluate(() => globalThis.keecoHost.getUpdate())).phase, 'disabled');
  assert.equal((await page.evaluate(() => globalThis.keecoHost.installUpdate())).phase, 'disabled');
  report.checks.push('real_preload_acceptance_updates_disabled');

  // Routing mocks can bypass browser CSP. Exercise the real HTTPS catalog before
  // installing any interceptors when validating a release.
  if (args.includes('--live-catalog')) {
    browser = await chromium.launch({ headless: true });
    const web = await browser.newPage();
    const violations = [];
    await web.exposeFunction('recordCatalogCspViolation', (uri) => violations.push(uri));
    await web.addInitScript(() => {
      globalThis.document.addEventListener('securitypolicyviolation', (event) => {
        if (event.blockedURI.includes('/downloads/desktop/'))
          void globalThis.recordCatalogCspViolation(event.blockedURI);
      });
    });
    const menu = await openApplicationMenu(web, status.backend.origin);
    await menu.getByRole('menuitem', { name: /^下载 macOS Apple 芯片(?: · DMG)?$/ }).waitFor();
    const links = await menu
      .getByRole('menuitem', { name: /^下载 macOS / })
      .evaluateAll((elements) => elements.map((element) => element.getAttribute('href')));
    assert.ok(links.length >= 1);
    if (args.includes('--version')) {
      const expectedVersion = args[args.indexOf('--version') + 1];
      assert.ok(expectedVersion);
      assert.ok(links.every((url) => url.includes(`/v${expectedVersion}/`)));
    }
    report.liveDownloadLinks = links;
    assert.deepEqual(violations, []);
    await web.screenshot({ path: join(evidence, 'live-catalog.png') });
    report.checks.push('real_https_catalog_without_interception_csp_and_cors');
    await browser.close();
    browser = null;
  }

  if (!args.includes('--catalog-only')) {
    const catalog = {
      schemaVersion: 1,
      downloads: [
        {
          platform: 'darwin',
          arch: process.arch,
          version: '0.1.0-beta.999',
          url: `${desktopDownloadRoot(publisher)}v0.1.0-beta.999/KeeCo-0.1.0-beta.999-mac-${process.arch}.dmg`,
          bytes: 200 * 1024 * 1024,
          sha256: 'a'.repeat(64),
          acceptance: '隔离界面演示，未执行安装验收'
        }
      ]
    };
    await page.goto(`${status.backend.origin}/profile`);
    await page.locator('.profile-main-column').waitFor();
    assert.equal(await page.getByRole('link', { name: '下载应用', exact: true }).count(), 0);
    await page.goto(`${status.backend.origin}/profile/downloads`);
    await page.waitForURL('**/settings?section=about');
    await page.goto(`${status.backend.origin}/settings?section=about`);
    assert.equal(await page.getByRole('heading', { name: '下载应用', exact: true }).count(), 0);
    assert.equal(await page.getByRole('link', { name: '下载应用', exact: true }).count(), 0);
    await page.screenshot({ path: join(evidence, 'desktop-about.png') });
    report.checks.push('desktop_download_entry_hidden_and_route_redirected');
    const menuCheck = await host.evaluate(async ({ Menu, dialog }) => {
      const item = Menu.getApplicationMenu()?.getMenuItemById('check-update');
      if (!item?.enabled) throw new Error('Missing check-update menu');
      const original = dialog.showMessageBox;
      let captured;
      dialog.showMessageBox = async (...values) => {
        captured = values.at(-1);
        return { response: 0, checkboxChecked: false };
      };
      try {
        item.click();
        const end = Date.now() + 5000;
        while (!captured && Date.now() < end)
          await new Promise((resolve) => setTimeout(resolve, 20));
        if (!captured) throw new Error('Menu did not show result');
        return captured.message;
      } finally {
        dialog.showMessageBox = original;
      }
    });
    assert.equal(menuCheck, '开发环境使用工作区代码');
    report.checks.push('native_keeco_check_update_menu_reports_result');

    browser = await chromium.launch({ headless: true });
    const web = await browser.newPage({ viewport: { width: 1280, height: 800 } });
    await web.route(catalogUrl, (route) =>
      route.fulfill({
        status: 200,
        contentType: 'application/json',
        headers: { 'Access-Control-Allow-Origin': '*' },
        body: JSON.stringify(catalog)
      })
    );
    const menu = await openApplicationMenu(web, status.backend.origin);
    await menu
      .getByRole('menuitem', {
        name: process.arch === 'arm64' ? '下载 macOS Apple 芯片' : '下载 macOS Intel 芯片',
        exact: true
      })
      .waitFor();
    assert.equal(await web.evaluate(() => typeof globalThis.keecoHost), 'undefined');
    assert.equal(await web.getByRole('button', { name: '下载更新' }).count(), 0);
    await web.screenshot({ path: join(evidence, 'web-downloads.png') });
    report.checks.push('web_application_menu_download_without_host_or_update_button');
    await browser.close();
    browser = null;

    const manualResources = join(root, 'manual-resources');
    await mkdir(manualResources);
    await writeFile(
      join(manualResources, 'desktop-manual-publisher.json'),
      JSON.stringify(publisher)
    );
    // Exercise the installed-host configuration in the isolated process. Only the explicit
    // --live-catalog mode contacts a publisher. Never download or execute an installer.
    const manualState = await host.evaluate(
      async ({ app, ipcMain, BrowserWindow }, fixture) => {
        const load = process
          .getBuiltinModule('node:module')
          .createRequire(`${app.getAppPath()}/package.json`);
        const { createDesktopUpdates } = load('./dist/updates.js');
        const { DesktopUpdateController } = load('./dist/update-controller.js');
        const opened = [];
        const controller = await createDesktopUpdates({
          currentVersion: '0.0.0-beta',
          packaged: true,
          acceptance: false,
          resources: fixture.manualResources,
          changed: (state) => {
            for (const window of BrowserWindow.getAllWindows())
              window.webContents.send('keeco-host:update-changed', state);
          },
          prepareInstall: async () => {
            throw new Error('Manual flow must not install');
          },
          recoverInstall: async () => undefined,
          confirmDownloaded: async () => true,
          downloadInstaller:
            async ({ url }) =>
            async () => {
              opened.push(url);
            }
        });
        if (!fixture.live) {
          const check = controller.check.bind(controller);
          controller.check = async () => {
            const originalFetch = globalThis.fetch;
            globalThis.fetch = async (url, options) => {
              if (url !== fixture.catalogUrl) return originalFetch(url, options);
              return new Response(JSON.stringify(fixture.catalog));
            };
            try {
              return await check();
            } finally {
              globalThis.fetch = originalFetch;
            }
          };
        }
        const state = await controller.check();
        if (state.mode !== 'manual' || state.phase !== 'available')
          throw new Error(`Manual catalog check failed: ${JSON.stringify(state)}`);
        for (const action of ['get', 'check', 'download', 'install'])
          ipcMain.removeHandler(`keeco-host:${action}-update`);
        ipcMain.handle('keeco-host:get-update', () => controller.snapshot());
        ipcMain.handle('keeco-host:check-update', () => controller.check());
        ipcMain.handle('keeco-host:download-update', () => controller.download());
        ipcMain.handle('keeco-host:install-update', () => controller.install());
        globalThis.manualUpdateAcceptance = { controller, opened, DesktopUpdateController };
        return state;
      },
      { catalog, catalogUrl, manualResources, live }
    );
    report.manualUpdate = {
      ...manualState,
      currentVersionSimulated: true,
      transport: live ? 'real HTTPS' : 'isolated catalog fixture',
      installerExecuted: false
    };
    await page.goto(`${status.backend.origin}/`);
    const modelSetup = page.getByRole('dialog');
    await modelSetup.waitFor({ state: 'visible', timeout: 5000 }).catch(() => undefined);
    if (await modelSetup.isVisible())
      await modelSetup.getByRole('button', { name: /关闭|close/i }).click();
    const manualRail = page.getByRole('navigation', { name: '主导航' });
    await manualRail.getByRole('button', { name: '下载更新' }).click();
    await until(() => host.evaluate(() => globalThis.manualUpdateAcceptance.opened.length === 1));
    assert.equal(await manualRail.getByRole('button', { name: '重启更新' }).count(), 0);
    await page.screenshot({ path: join(evidence, 'manual-update-available.png') });
    const menuAvailable = await host.evaluate(async ({ Menu, dialog }) => {
      const { controller, opened, DesktopUpdateController } = globalThis.manualUpdateAcceptance;
      const check = DesktopUpdateController.prototype.check;
      const download = DesktopUpdateController.prototype.download;
      const show = dialog.showMessageBox;
      let captured;
      const checkSelected = controller.check.bind(controller);
      DesktopUpdateController.prototype.check = () => checkSelected();
      DesktopUpdateController.prototype.download = () => download.call(controller);
      dialog.showMessageBox = async (...values) => {
        captured = values.at(-1);
        return { response: 0, checkboxChecked: false };
      };
      try {
        Menu.getApplicationMenu().getMenuItemById('check-update').click();
        const end = Date.now() + 25000;
        while (opened.length < 2 && Date.now() < end)
          await new Promise((resolve) => setTimeout(resolve, 30));
        return { message: captured?.message, buttons: captured?.buttons, opened: [...opened] };
      } finally {
        DesktopUpdateController.prototype.check = check;
        DesktopUpdateController.prototype.download = download;
        dialog.showMessageBox = show;
        controller.stop();
      }
    });
    assert.equal(menuAvailable.message, `新版本 ${manualState.version} 已下载`);
    assert.deepEqual(menuAvailable.buttons, ['查看安装包', '稍后']);
    assert.equal(menuAvailable.opened.length, 2);
    assert.equal(menuAvailable.opened[0], menuAvailable.opened[1]);
    report.manualDownloadUrl = menuAvailable.opened[0];
    report.checks.push('manual_update_sidebar_and_native_menu_same_installer');

    // Swap only test-process IPC update handlers; the production controller remains disabled.
    await host.evaluate(({ ipcMain, BrowserWindow }) => {
      let state = {
        phase: 'available',
        currentVersion: '0.1.0-beta.2',
        version: '0.1.0-beta.999',
        percent: 0,
        error: null,
        retry: null
      };
      const publish = () => {
        for (const window of BrowserWindow.getAllWindows())
          window.webContents.send('keeco-host:update-changed', state);
      };
      for (const action of ['get', 'check', 'download', 'install'])
        ipcMain.removeHandler(`keeco-host:${action}-update`);
      ipcMain.handle('keeco-host:get-update', () => state);
      ipcMain.handle('keeco-host:check-update', () => state);
      ipcMain.handle('keeco-host:download-update', () => {
        state = { ...state, phase: 'downloading', percent: 43 };
        publish();
        setTimeout(() => {
          state = { ...state, phase: 'downloaded', percent: 100 };
          publish();
        }, 1400);
        return state;
      });
      ipcMain.handle('keeco-host:install-update', () => {
        state = { ...state, phase: 'installing' };
        publish();
        return state;
      });
      publish();
    });
    await page.goto(`${status.backend.origin}/`);
    // A fresh isolated profile can show the optional model setup. Dismiss it via UI;
    // never configure models or credentials to exercise an update button.
    const welcome = page.getByRole('dialog');
    await welcome.waitFor({ state: 'visible', timeout: 5000 }).catch(() => undefined);
    if (await welcome.isVisible())
      await welcome.getByRole('button', { name: /关闭|close/i }).click();
    const rail = page.getByRole('navigation', { name: '主导航' });
    await rail.getByRole('button', { name: '下载更新' }).waitFor();
    await page.screenshot({ path: join(evidence, 'available.png') });
    await rail.getByRole('button', { name: '下载更新' }).click();
    await rail.getByRole('button', { name: '下载中 43%' }).waitFor();
    assert.equal(await rail.getByRole('button', { name: '下载中 43%' }).isDisabled(), true);
    await rail.getByRole('button', { name: '重启更新' }).waitFor();
    await page.screenshot({ path: join(evidence, 'downloaded.png') });
    await rail.getByRole('button', { name: '重启更新' }).click();
    await rail.getByRole('button', { name: '正在重启…' }).waitFor();
    report.checks.push(
      'real_sidebar_click_progress_restart_action_via_preload_simulated_transport'
    );
    const content = await readFile(join(data, 'run/desktop-status.json'), 'utf8').then(JSON.parse);
    assert.equal(content.backend.pid, backendPid);
    report.checks.push('no_installer_executed_no_daily_database_used');
  }
} catch (error) {
  report.failure = error.stack;
  process.exitCode = 1;
} finally {
  try {
    await browser?.close();
    browser = null;
    await host?.close();
    host = null;
    if (backendPid)
      await until(async () => {
        try {
          process.kill(backendPid, 0);
          return false;
        } catch {
          return true;
        }
      });
    backendPid = null;
    await rm(root, { recursive: true, force: true });
    const name = `KeeCo Acceptance ${createHash('sha256').update(data).digest('hex').slice(0, 16)}`;
    const removed = spawnSync('security', [
      'delete-generic-password',
      '-s',
      `${name} Safe Storage`
    ]);
    report.cleaned = removed.status === 0 || removed.status === 44;
  } catch (error) {
    report.cleanupFailure = error.message;
    process.exitCode = 1;
  }
  await writeFile(join(evidence, 'report.json'), JSON.stringify(report, null, 2));
  console.log(JSON.stringify(report));
}
