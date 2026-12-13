#!/usr/bin/env node
// Development-host smoke with disposable SQLite, attachments, cookies and keychain identity.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { copyFile, mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { electronBinary } from '../lib/electron-binary.mjs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { resolvePersonalDataRoot, SqliteDatabase } from '@keeco/storage/local';
import { _electron } from 'playwright';

if (process.platform !== 'darwin')
  throw new Error('This smoke currently targets macOS development hosts.');
const root = await mkdtemp(join(tmpdir(), 'keeco-recovery-'));
const data = join(root, 'data');
const evidence = resolve('.local/desktop-recovery');
const report = { isolated: true, installedPackage: false, checks: [], cleaned: false };
let host;
let backendPid;
let otherOwner;
const pause = (ms) => new Promise((done) => setTimeout(done, ms));
async function until(read) {
  const end = Date.now() + 60_000;
  while (Date.now() < end) {
    const value = await read();
    if (value) return value;
    await pause(200);
  }
  throw new Error('Desktop recovery smoke timed out');
}
async function launch(nodeBinary = process.execPath, entry) {
  host = await _electron.launch({
    executablePath: electronBinary(),
    args: [
      resolve('apps/desktop'),
      `--user-data-dir=${join(root, 'browser')}`,
      '--data-root',
      data,
      '--node-binary',
      nodeBinary,
      ...(entry ? ['--backend-entry', entry] : []),
      '--no-tray',
      '--acceptance'
    ],
    env: { ...process.env, NODE_OPTIONS: '', ELECTRON_RUN_AS_NODE: '' },
    timeout: 60_000
  });
  return host.firstWindow();
}
async function close() {
  if (!host) return;
  await host.close();
  host = undefined;
  if (backendPid) {
    await until(async () => {
      try {
        process.kill(backendPid, 0);
        return false;
      } catch {
        return true;
      }
    });
    backendPid = undefined;
  }
}
try {
  await mkdir(evidence, { recursive: true });
  await copyFile('apps/desktop/src/preload.cjs', 'apps/desktop/dist/preload.cjs');
  await mkdir(join(root, 'browser'), { recursive: true });
  await writeFile(
    join(root, 'browser', 'desktop-settings.json'),
    JSON.stringify({ v: 1, dataRoot: null, language: 'zh-CN' })
  );
  await mkdir(join(data, 'logs'), { recursive: true });
  await writeFile(join(data, 'logs', 'backend.log'), 'earlier-launch-only\n');
  const entry = join(root, 'startup.mjs');
  await writeFile(
    entry,
    `process.send({type:'local-startup',stage:'local-data'});
    console.error('Error: startup interrupted\\n  at openWorkspace (local-entry.js)');
    console.log('token=private-fixture-value'); process.exitCode = 1;`
  );
  const page = await launch(process.execPath, entry);
  page.setDefaultTimeout(12_000);
  await page.getByRole('heading', { name: '工作区未能打开' }).waitFor();
  assert.equal(await page.evaluate(() => typeof globalThis.keecoHost), 'undefined');
  const progress = page.getByRole('complementary', { name: '启动进度' });
  const states = () =>
    progress.getByRole('listitem').evaluateAll((rows) => rows.map((row) => row.dataset.state));
  assert.deepEqual(await states(), ['done', 'failed', 'pending']);
  assert.equal(await progress.locator('[data-state=failed] small').innerText(), '打开本机资料');
  assert.match(
    await progress.locator('[data-state=failed] time').innerText(),
    /^\d{2}:\d{2}:\d{2}$/
  );
  assert.equal(await progress.locator('[data-state=pending] time').innerText(), '');
  assert.equal(await page.locator('details').getAttribute('open'), null);
  await page.screenshot({ path: join(evidence, '01-startup-failed.png'), scale: 'css' });
  // Observe explicit sharing actions without replacing the pasteboard or opening an external site.
  await host.evaluate(({ clipboard, shell }) => {
    clipboard.writeText = (text) => {
      globalThis.copiedForAcceptance = text;
    };
    shell.openExternal = async (url) => {
      globalThis.openedForAcceptance = url;
    };
  });
  const viewLog = page.getByRole('button', { name: '查看本次启动日志' });
  await viewLog.click();
  const popup = page.getByRole('dialog', { name: '本次启动日志' });
  await popup.waitFor();
  const firstLog = await popup.locator('pre').innerText();
  assert.match(firstLog, /startup interrupted/);
  assert.doesNotMatch(firstLog, /earlier-launch-only|private-fixture-value/);
  assert.ok(!page.url().includes('interrupted'));
  const searchLog = popup.getByRole('searchbox', { name: '查找日志内容' });
  await page.keyboard.press('Meta+f');
  assert.ok(await searchLog.evaluate((el) => el === globalThis.document.activeElement));
  await searchLog.fill('BACKEND');
  await popup.getByText('1 / 2', { exact: true }).waitFor();
  await searchLog.press('Enter');
  await popup.getByText('2 / 2', { exact: true }).waitFor();
  await page.screenshot({ path: join(evidence, '02-current-startup-log.png'), scale: 'css' });
  await popup.getByRole('button', { name: '上一个匹配' }).click();
  await popup.getByText('1 / 2', { exact: true }).waitFor();
  await searchLog.fill('earlier-launch-only');
  await popup.getByText('未找到', { exact: true }).waitFor();
  await popup.getByRole('button', { name: '复制日志' }).click();
  await popup.getByText('已复制本次启动日志。').waitFor();
  assert.equal(await host.evaluate(() => globalThis.copiedForAcceptance), firstLog);
  await page.keyboard.press('Escape');
  await popup.waitFor({ state: 'hidden' });
  assert.ok(await viewLog.evaluate((button) => button === globalThis.document.activeElement));
  await page.getByRole('button', { name: '复制诊断信息' }).click();
  await page.getByText('已复制，可以粘贴到问题反馈中。').waitFor();
  const summary = await host.evaluate(() => globalThis.copiedForAcceptance);
  assert.match(summary, /backend_exited/);
  assert.doesNotMatch(summary, /interrupted|token=/);
  report.checks.push('failure_opens_attempt_log_and_copies_separate_diagnostics');
  await page.locator('summary').click();
  await page.getByRole('button', { name: '查找相同问题' }).click();
  await page.getByText('正在浏览器中查找相关问题。').waitFor();
  const search = new URL(await host.evaluate(() => globalThis.openedForAcceptance));
  assert.equal(search.origin + search.pathname, 'https://github.com/TongmingLAIC/KeeCo/issues');
  assert.equal(search.searchParams.get('q'), 'is:issue "backend_exited"');
  await page.getByRole('button', { name: '复制诊断并前往 GitHub 反馈' }).click();
  await page.getByText('请将已复制的诊断信息粘贴到反馈表单的「实际结果与影响」中。').waitFor();
  assert.equal(await host.evaluate(() => globalThis.copiedForAcceptance), summary);
  assert.equal(
    await host.evaluate(() => globalThis.openedForAcceptance),
    'https://github.com/TongmingLAIC/KeeCo/issues/new?template=bug_report.yml'
  );
  report.checks.push('help_search_carries_only_error_code_and_report_copies_summary');
  await page.emulateMedia({ colorScheme: 'dark', reducedMotion: 'reduce' });
  await host.evaluate(({ BrowserWindow }) =>
    BrowserWindow.getAllWindows()[0].webContents.setZoomFactor(2)
  );
  await page.waitForFunction(() => globalThis.matchMedia('(max-width: 760px)').matches);
  assert.ok(
    await page.evaluate(
      () => globalThis.document.documentElement.scrollWidth <= globalThis.innerWidth
    )
  );
  await viewLog.click();
  assert.equal(await searchLog.inputValue(), '');
  assert.ok(
    await popup.evaluate((el) => el.getBoundingClientRect().width <= globalThis.innerWidth)
  );
  await popup.getByRole('button', { name: '关闭' }).click();
  await host.evaluate(({ BrowserWindow }) =>
    BrowserWindow.getAllWindows()[0].webContents.setZoomFactor(1)
  );
  await page.emulateMedia({ colorScheme: null, reducedMotion: null });
  report.checks.push('log_search_navigation_and_narrow_dark_window');

  await page.getByRole('button', { name: '重试启动' }).click();
  await progress.getByText('第 2 次启动').waitFor();
  await page
    .locator('[data-startup-recovery] .actions .primary')
    .filter({ hasText: '复制诊断信息' })
    .waitFor();
  assert.ok((await page.locator('details').getAttribute('open')) !== null);
  report.checks.push('unresolved_retry_opens_help_and_prioritizes_diagnostics');

  const realEntry = resolve('apps/api/dist/local-entry.js');
  await writeFile(
    entry,
    `process.argv[1] = ${JSON.stringify(realEntry)}; await import(${JSON.stringify(pathToFileURL(realEntry).href)});`
  );
  otherOwner = await SqliteDatabase.open(resolvePersonalDataRoot(data).databaseFile);
  await page.getByRole('button', { name: '重试启动' }).click();
  await page.getByRole('heading', { name: '工作区正被占用' }).waitFor();
  assert.ok((await page.locator('details').getAttribute('open')) !== null);
  assert.deepEqual(await states(), ['done', 'failed', 'pending']);
  assert.equal(await progress.locator('[data-state=failed] small').innerText(), '打开本机资料');
  await viewLog.click();
  await popup.waitFor();
  assert.match(await popup.locator('pre').innerText(), /local_data_in_use/);
  assert.doesNotMatch(
    await popup.locator('pre').innerText(),
    /earlier-launch-only|startup interrupted/
  );
  await popup.getByRole('button', { name: '关闭' }).click();
  await popup.waitFor({ state: 'hidden' });
  await page.screenshot({ path: join(evidence, '03-retry-failed.png'), scale: 'css' });
  report.checks.push('retry_shows_confirmed_cause_and_only_its_own_log');

  await otherOwner.close();
  otherOwner = undefined;
  await page.getByRole('button', { name: '重试启动' }).click();
  await page.getByRole('heading', { name: '正在重新打开工作区' }).waitFor();
  await progress.locator('li[data-state=working]').filter({ hasText: '启动本地服务' }).waitFor();
  assert.deepEqual(await states(), ['done', 'working', 'pending']);
  await page.screenshot({ path: join(evidence, '04-retrying.png'), scale: 'css' });
  const status = await until(async () => {
    const value = await readFile(join(data, 'run/desktop-status.json'), 'utf8')
      .then(JSON.parse)
      .catch(() => null);
    if (value?.backend.phase === 'failed' && value.backend.lastError?.code !== 'local_data_in_use')
      throw new Error(value.backend.lastError?.code);
    return value?.backend.phase === 'ready' ? value : null;
  });
  backendPid = status.backend.pid;
  assert.equal(status.app.packaged, false);
  await page.waitForURL(/^http:\/\/127\.0\.0\.1:/);
  await page.waitForLoadState('domcontentloaded');
  await page.waitForFunction(
    () =>
      globalThis.document.querySelectorAll('button').length > 0 &&
      globalThis.document.body.innerText.length > 80
  );
  await page.evaluate(() =>
    globalThis.localStorage.setItem('keeco-recovery-acceptance', 'retained')
  );
  report.checks.push('isolated_current_workspace_host_started');
  await host.evaluate(
    ({ BrowserWindow }) =>
      new Promise((resolve, reject) => {
        const contents = BrowserWindow.getAllWindows()[0].webContents;
        const timeout = setTimeout(
          () => reject(new Error('Renderer did not reload after crash')),
          15_000
        );
        contents.once('did-finish-load', () => {
          clearTimeout(timeout);
          resolve(true);
        });
        contents.forcefullyCrashRenderer();
      })
  );
  await until(() =>
    host.evaluate(({ BrowserWindow }) =>
      BrowserWindow.getAllWindows()[0].webContents.executeJavaScript(
        "document.querySelectorAll('button').length > 0 && document.body.innerText.length > 80"
      )
    )
  );
  // A crashed CDP Page handle stays invalid even after Electron replaces its
  // renderer. Inspect the recovered native webContents, not that stale handle.
  const recoveredPage = await host.evaluate(async ({ BrowserWindow }) => {
    const contents = BrowserWindow.getAllWindows()[0].webContents;
    return {
      retained: await contents.executeJavaScript(
        "localStorage.getItem('keeco-recovery-acceptance')"
      ),
      screenshot: (await contents.capturePage()).toPNG().toString('base64')
    };
  });
  assert.equal(recoveredPage.retained, 'retained');
  const recovered = JSON.parse(await readFile(join(data, 'run/desktop-status.json'), 'utf8'));
  assert.equal(recovered.backend.pid, backendPid);
  await writeFile(join(evidence, 'recovered.png'), Buffer.from(recoveredPage.screenshot, 'base64'));
  report.checks.push('real_renderer_crash_reloads_same_backend_and_preserves_browser_storage');
  await close();
  report.checks.push('shutdown_drains_isolated_backend');

  const failure = await launch(join(root, 'missing-node'));
  await failure.getByText('缺少本地运行组件', { exact: false }).waitFor();
  await failure.locator('summary').click();
  assert.ok((await failure.locator('body').innerText()).includes('desktop_node_runtime_missing'));
  await failure.getByRole('button', { name: '查看本次启动日志' }).click();
  const earlyLog = await failure.getByRole('dialog').locator('pre').innerText();
  assert.match(earlyLog, /desktop_node_runtime_missing/);
  assert.doesNotMatch(earlyLog, /earlier-launch-only|local_data_in_use|startup interrupted/);
  assert.equal(await failure.evaluate(() => typeof globalThis.keecoHost), 'undefined');
  await failure.screenshot({ path: join(evidence, 'startup-failure.png') });
  report.checks.push('missing_runtime_has_safe_specific_diagnostic_without_preload');
  await failure.getByRole('dialog').getByRole('button', { name: '关闭' }).click();
  const configPath = join(data, 'config.yaml');
  const validConfig = await readFile(configPath, 'utf8');
  await writeFile(configPath, 'server: {}\n');
  await failure.getByRole('button', { name: '重试启动' }).click();
  await failure.getByRole('heading', { name: '无法读取启动配置' }).waitFor();
  assert.equal(
    await failure.locator('[data-startup-track] li').first().getAttribute('data-state'),
    'failed'
  );
  await host.evaluate(({ shell }) => {
    shell.showItemInFolder = (path) => {
      globalThis.revealedForAcceptance = path;
    };
  });
  await failure.getByRole('button', { name: '定位配置文件' }).click();
  await failure.getByText('请在文件管理器中查看配置文件。').waitFor();
  assert.equal(await host.evaluate(() => globalThis.revealedForAcceptance), configPath);
  await writeFile(configPath, validConfig);
  await failure.getByRole('button', { name: '重试启动' }).click();
  await failure.getByRole('heading', { name: '缺少本地运行组件' }).waitFor();
  report.checks.push('configuration_action_locates_the_file_and_retry_rereads_it');
} catch (error) {
  report.failure = error.stack;
  process.exitCode = 1;
} finally {
  await otherOwner?.close();
  try {
    await close();
  } catch (error) {
    report.shutdownFailure = error.message;
    process.exitCode = 1;
  }
  if (!host && !backendPid) {
    await rm(root, { recursive: true, force: true });
    const name = `KeeCo Acceptance ${createHash('sha256').update(data).digest('hex').slice(0, 16)}`;
    const removed = spawnSync('security', [
      'delete-generic-password',
      '-s',
      `${name} Safe Storage`
    ]);
    report.keychainCleaned = removed.status === 0 || removed.status === 44;
    report.cleaned = report.keychainCleaned;
  }
  await writeFile(join(evidence, 'report.json'), JSON.stringify(report, null, 2));
  console.log(JSON.stringify(report));
}
