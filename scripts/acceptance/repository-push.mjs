/** Isolated browser and SQLite with actual temporary Git repositories; no real provider write. */
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, mkdir, realpath, rm, writeFile, readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { createServer } from 'node:net';
import { chromium } from 'playwright';
import { configSchema } from '@keeco/config';
import { startPersonalLocal } from '../../apps/api/dist/local-entry.js';
import { pluginTool } from '../lib/plugin-tools.mjs';
const { repositoryPushArguments } = await pluginTool('repository.push');
const root = await realpath(await mkdtemp(join(tmpdir(), 'keeco-push-browser-')));
const evidence = resolve('.local/repository-push-acceptance');
await mkdir(evidence, { recursive: true });
const work = join(root, 'project'),
  remote = join(root, 'remote.git');
const execute = promisify(execFile),
  key = randomBytes(32);
const socket = createServer();
await new Promise((resolve) => socket.listen(0, '127.0.0.1', resolve));
const port = socket.address().port;
await new Promise((resolve) => socket.close(resolve));
const origin = `http://127.0.0.1:${port}`;
const report = {
  isolated: true,
  realRemoteAuthentication: false,
  checks: [],
  passed: false,
  cleaned: false
};
let host,
  browser,
  page,
  sends = 0,
  lost = false;
async function git(args, cwd = work) {
  try {
    return {
      exitCode: 0,
      text: (
        await execute('git', args, {
          cwd,
          timeout: 10000,
          env: {
            PATH: process.env.PATH,
            GIT_CONFIG_NOSYSTEM: '1',
            GIT_CONFIG_GLOBAL: '/dev/null',
            LC_ALL: 'C',
            GIT_AUTHOR_NAME: 'Fixture',
            GIT_AUTHOR_EMAIL: 'fixture@example.invalid',
            GIT_COMMITTER_NAME: 'Fixture',
            GIT_COMMITTER_EMAIL: 'fixture@example.invalid'
          }
        })
      ).stdout
    };
  } catch (error) {
    return { exitCode: error.code, text: error.stdout ?? '' };
  }
}
async function commit(text) {
  await writeFile(join(work, 'hello.ts'), `export const message = ${JSON.stringify(text)};\n`);
  assert.equal((await git(['add', '.'])).exitCode, 0);
  assert.equal((await git(['commit', '-qm', text])).exitCode, 0);
}
try {
  await mkdir(work);
  await git(['init', '-b', 'main']);
  await git(['init', '--bare', remote]);
  await commit('整理项目文件与保存行为');
  await commit('补充文件树展开状态回归');
  const repo = {
    id: 42,
    owner: { login: 'fixture-owner' },
    name: 'desktop-app',
    private: true,
    default_branch: 'main',
    description: '项目文件管理'
  };
  host = await startPersonalLocal(
    configSchema.parse({
      server: { port },
      identity: { mode: 'local-default', localOrigin: origin, cookieName: 'isolated_push_browser' },
      personal: { dataRoot: join(root, 'data') },
      artifacts: { directory: join(root, 'attachments') },
      dev: { ui: { upstream: 'http://127.0.0.1:5173' } },
      logging: { level: 'silent' }
    }),
    {
      admissionRuns: true,
      hostKey: {
        id: 'push-browser',
        state: async () => 'available',
        current: async () => ({ keyId: 'push-browser', key }),
        historical: async () => null,
        close: async () => {},
        chooseProjectDirectory: async () => work
      },
      repositoryHosting: {
        github: {
          transport: {
            get: async ({ url }) => {
              const path = new URL(url).pathname;
              if (path.includes('/branches/')) {
                const branch = decodeURIComponent(path.split('/branches/')[1]);
                const result = await git(['rev-parse', `refs/heads/${branch}`], remote);
                return {
                  status: result.exitCode === 0 ? 200 : 404,
                  json: { name: branch, commit: { sha: result.text.trim() } }
                };
              }
              return {
                status: 200,
                json:
                  path === '/user'
                    ? { id: 1, login: 'fixture-owner' }
                    : path === '/user/repos'
                      ? [repo]
                      : path.endsWith('/branches')
                        ? []
                        : repo
              };
            }
          }
        }
      },
      repositoryPushTransport: async (input) => ({
        fetch: async (branch) => {
          await input.validate();
          const response = await git([
            'fetch',
            '--no-tags',
            '--no-write-fetch-head',
            remote,
            `refs/heads/${branch}`
          ]);
          assert.equal(response.exitCode, 0);
          return (await git(['rev-parse', `refs/heads/${branch}`], remote)).text.trim();
        },
        head: async (branch) => {
          await input.validate();
          const value = await git([
            'ls-remote',
            '--exit-code',
            '--refs',
            remote,
            `refs/heads/${branch}`
          ]);
          if (value.exitCode === 2) return null;
          assert.equal(value.exitCode, 0);
          return value.text.trim().split('\t')[0];
        },
        send: async (input) => {
          sends++;
          const result = await git(
            repositoryPushArguments(input.commit, input.branch, input.expectedRemote, remote)
          );
          if (lost) throw new Error('fixture lost response');
          return result;
        },
        close: async () => {}
      })
    }
  );
  browser = await chromium.launch({ headless: true });
  const context = await browser.newContext({
    viewport: { width: 1440, height: 1000 },
    extraHTTPHeaders: { origin }
  });
  const request = context.request;
  assert.equal(
    (
      await request.post(`${origin}/api/v1/auth/local-default`, {
        data: {},
        headers: {
          'x-keeco-local-bootstrap': '1',
          'x-keeco-local-proof': host.issueLocalBootstrapProof()
        }
      })
    ).status(),
    200
  );
  const selected = (
    await (await request.post(`${origin}/api/v1/projects/local-folder/choose`, { data: {} })).json()
  ).selection;
  const created = await request.post(`${origin}/api/v1/projects/local-folder/create`, {
    data: { name: '文件管理', commandKey: 'push-browser-project', selectionToken: selected.token }
  });
  assert.equal(created.status(), 200);
  const projectId = (await created.json()).project.id;
  assert.equal(
    (
      await request.post(`${origin}/api/v1/connections`, {
        data: {
          connectorId: 'github',
          account: {
            accessToken: 'push-browser-fixture-token',
            operations: ['repositories', 'repository', 'branches']
          }
        }
      })
    ).status(),
    201
  );
  page = await context.newPage();
  page.setDefaultTimeout(15000);
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await page.goto(`${origin}/session?project=${projectId}`);
  await page.waitForLoadState('networkidle');
  const welcome = page.getByRole('heading', { name: '欢迎使用 KeeCo', exact: true });
  if (await welcome.isVisible()) await page.keyboard.press('Escape');
  await page
    .getByRole('tablist', { name: '项目内容' })
    .getByRole('tab', { name: '文件', exact: true })
    .click();
  const tree = page
    .locator('.sess-tabs .file-navigation-rail')
    .getByRole('tree', { name: '项目文件' });
  await tree.getByText('hello.ts', { exact: true }).click({ button: 'right' });
  await page.getByRole('menuitem', { name: '源代码管理', exact: true }).click();
  let linked = false;
  const openPush = async () => {
    await page.getByRole('button', { name: '在线代码仓库', exact: true }).click();
    const dialog = page.getByRole('dialog', { name: '代码仓库', exact: true });
    if (!linked) await dialog.getByText('fixture-owner/desktop-app', { exact: true }).click();
    else await dialog.getByText('已关联此项目', { exact: true }).waitFor();
    await dialog.getByRole('tab', { name: '推送项目', exact: true }).click();
    return dialog;
  };
  let dialog = await openPush();
  await dialog.getByRole('button', { name: '关联到此项目', exact: true }).click();
  await dialog.getByText('已关联此项目', { exact: true }).waitFor();
  linked = true;
  const savedLink = (await (await request.get(`${origin}/api/v1/projects/${projectId}`)).json())
    .project.repository;
  assert.equal(savedLink.externalId, '42');
  assert.equal(savedLink.branch, 'main');
  assert.equal(sends, 0);
  await page.keyboard.press('Escape');
  await dialog.waitFor({ state: 'hidden' });
  dialog = await openPush();
  await dialog.getByText('常用分支：main', { exact: true }).waitFor();
  await dialog.getByRole('button', { name: '管理关联', exact: true }).click();
  assert.equal(await dialog.getByRole('textbox', { name: '常用远端分支' }).inputValue(), 'main');
  await dialog.getByRole('button', { name: '收起', exact: true }).click();
  report.checks.push(
    'project repository association persists and reopens after provider identity verification without granting or sending a push'
  );
  await dialog.getByRole('button', { name: '审阅待推送提交', exact: true }).click();
  await dialog.getByRole('list', { name: '待推送提交' }).waitFor();
  assert.equal(
    await dialog.getByRole('button', { name: '确认推送', exact: true }).isDisabled(),
    true
  );
  assert.equal(sends, 0);
  await page.screenshot({ path: join(evidence, 'push-review.png'), animations: 'disabled' });
  await page.setViewportSize({ width: 390, height: 844 });
  assert.ok(
    await page.evaluate(
      () => globalThis.document.documentElement.scrollWidth <= globalThis.innerWidth + 1
    )
  );
  await page.screenshot({ path: join(evidence, 'push-review-mobile.png'), animations: 'disabled' });
  await page.setViewportSize({ width: 1440, height: 1000 });
  await page.emulateMedia({ colorScheme: 'dark' });
  await page.waitForFunction(() => globalThis.document.querySelector('.self-theme.theme-dark'));
  await page.screenshot({ path: join(evidence, 'push-review-dark.png'), animations: 'disabled' });
  await page.emulateMedia({ colorScheme: 'light' });
  await dialog.getByRole('checkbox', { name: '允许此连接推送代码' }).check();
  await dialog.getByRole('button', { name: '确认推送', exact: true }).click();
  await dialog.getByRole('button', { name: '重新审阅', exact: true }).waitFor();
  assert.equal(sends, 1);
  assert.equal(
    (await git(['rev-parse', 'main'], remote)).text,
    (await git(['rev-parse', 'HEAD'])).text
  );
  report.checks.push(
    'project Git tab reviews exact commits with separate write consent and pushes the reviewed commit once'
  );
  report.checks.push('shared dialog fits 390px and uses light/dark application themes');
  await dialog.getByRole('button', { name: '重新审阅', exact: true }).click();
  await commit('修复保存后的文件定位');
  await dialog.getByRole('button', { name: '审阅待推送提交', exact: true }).click();
  await dialog.getByRole('list', { name: '待推送提交' }).waitFor();
  lost = true;
  await dialog.getByRole('button', { name: '确认推送', exact: true }).click();
  await dialog.getByText('推送结果未确认', { exact: true }).waitFor();
  await page.keyboard.press('Escape');
  await dialog.waitFor({ state: 'hidden' });
  dialog = await openPush();
  await dialog.getByText('推送结果未确认', { exact: true }).waitFor();
  assert.equal(await dialog.getByRole('button', { name: '确认推送', exact: true }).count(), 0);
  await dialog.getByRole('button', { name: '刷新推送记录', exact: true }).click();
  assert.equal(sends, 2);
  await page.screenshot({ path: join(evidence, 'push-unconfirmed.png'), animations: 'disabled' });
  report.checks.push(
    'lost response persists an uncertain receipt; closing and reopening queries that receipt without resending'
  );
  await dialog.getByRole('button', { name: '核验当前推送', exact: true }).click();
  await dialog.getByRole('button', { name: '重新审阅', exact: true }).waitFor();
  await dialog
    .getByText(/核验时远端已指向目标提交/)
    .first()
    .waitFor();
  assert.equal(sends, 2);
  const observed = await host.runtime.context.sqliteDatabase.query(
    'SELECT record FROM repository_push_verifications'
  );
  assert.equal(observed.rows.length, 1);
  assert.equal(JSON.parse(observed.rows[0].record).matches, true);
  const original = await host.runtime.context.sqliteDatabase.query(
    "SELECT record FROM repository_push_submissions WHERE json_extract(record,'$.status')='unknown'"
  );
  assert.equal(original.rows.length, 1);
  await page.screenshot({ path: join(evidence, 'push-verified.png'), animations: 'disabled' });
  await dialog.getByRole('button', { name: '重新审阅', exact: true }).click();
  await dialog.getByRole('button', { name: '审阅待推送提交', exact: true }).click();
  await dialog.getByText('此提交已与远端同步。', { exact: true }).waitFor();
  assert.equal(sends, 2);
  report.checks.push(
    'remote verification observes the actual bare branch, retains the original uncertain write, and permits a fresh synchronized review without resending'
  );
  const local = (await git(['rev-parse', 'HEAD'])).text.trim();
  const author = join(root, 'remote-author');
  assert.equal((await git(['clone', '-b', 'main', remote, author], root)).exitCode, 0);
  await mkdir(join(author, 'docs'));
  await writeFile(join(author, 'docs/项目说明.md'), '# 项目说明\n新增远端文档。\n');
  await writeFile(join(author, 'hello.ts'), 'export const message = "远端实现";\n');
  assert.equal((await git(['add', '.'], author)).exitCode, 0);
  assert.equal((await git(['commit', '-qm', '补充远端项目说明'], author)).exitCode, 0);
  assert.equal((await git(['push', 'origin', 'main'], author)).exitCode, 0);
  const remoteAdvance = (await git(['rev-parse', 'HEAD'], author)).text.trim();
  await writeFile(join(work, 'hello.ts'), 'export const message = "暂存内容";\n');
  await git(['add', 'hello.ts']);
  const indexBeforeFetch = await readFile(join(work, '.git/index'));
  await writeFile(join(work, 'hello.ts'), 'export const message = "工作内容";\n');
  await dialog.getByRole('tab', { name: '获取更新', exact: true }).click();
  await dialog.getByRole('button', { name: '获取远端更新', exact: true }).click();
  await dialog.getByText(/项目独有 0 个提交，远端独有 1 个提交/).waitFor();
  await dialog.getByRole('list', { name: '远端独有提交' }).getByText('补充远端项目说明').waitFor();
  assert.equal((await git(['rev-parse', 'HEAD'])).text.trim(), local);
  assert.deepEqual(await readFile(join(work, '.git/index')), indexBeforeFetch);
  assert.equal(
    await readFile(join(work, 'hello.ts'), 'utf8'),
    'export const message = "工作内容";\n'
  );
  assert.equal(sends, 2);
  await page.screenshot({ path: join(evidence, 'fetch-updates.png'), animations: 'disabled' });
  await page.setViewportSize({ width: 390, height: 844 });
  assert.ok(
    await page.evaluate(
      () => globalThis.document.documentElement.scrollWidth <= globalThis.innerWidth + 1
    )
  );
  await page.screenshot({
    path: join(evidence, 'fetch-updates-mobile.png'),
    animations: 'disabled'
  });
  await page.setViewportSize({ width: 1440, height: 1000 });
  await page.emulateMedia({ colorScheme: 'dark' });
  await page.waitForFunction(() => globalThis.document.querySelector('.self-theme.theme-dark'));
  await page.screenshot({ path: join(evidence, 'fetch-updates-dark.png'), animations: 'disabled' });
  await page.emulateMedia({ colorScheme: 'light' });
  report.checks.push(
    'explicit fetch imports remote history and shows exact commit comparison while preserving working files, index and HEAD, with no remote write'
  );
  await dialog.getByRole('button', { name: '审阅文件变更', exact: true }).click();
  await dialog.waitFor({ state: 'hidden' });
  const comparison = page.getByRole('region', { name: '远端文件差异审阅' });
  await comparison.getByRole('heading', { name: '远端文件变更', exact: true }).waitFor();
  assert.ok(
    (await comparison.locator('.repository-review-heading').innerText()).includes(
      remoteAdvance.slice(0, 10)
    )
  );
  await comparison.getByRole('region', { name: 'Git 差异', exact: true }).waitFor();
  const changes = comparison.getByRole('tree', { name: '变更文件（2）' });
  await changes.getByText('hello.ts', { exact: true }).click();
  await comparison
    .locator('.repository-review-file-heading')
    .getByText('hello.ts', { exact: true })
    .waitFor();
  await comparison
    .getByText('export const message = "远端实现";', { exact: false })
    .first()
    .waitFor();
  assert.equal(await comparison.getByText('工作内容', { exact: false }).count(), 0);
  await page.screenshot({ path: join(evidence, 'comparison-files.png'), animations: 'disabled' });
  await page.reload();
  await page.getByRole('button', { name: '恢复工作区', exact: true }).click();
  await comparison.getByRole('region', { name: 'Git 差异', exact: true }).waitFor();
  await page.setViewportSize({ width: 390, height: 844 });
  await comparison.getByRole('button', { name: '浏览文件', exact: true }).click();
  const filesDrawer = page.getByRole('dialog', { name: '文件', exact: true });
  await filesDrawer.getByText('hello.ts', { exact: true }).click();
  await filesDrawer.waitFor({ state: 'hidden' });
  await comparison
    .locator('.repository-review-file-heading')
    .getByText('hello.ts', { exact: true })
    .waitFor();
  assert.ok(
    await page.evaluate(
      () => globalThis.document.documentElement.scrollWidth <= globalThis.innerWidth + 1
    )
  );
  await page.screenshot({
    path: join(evidence, 'comparison-files-mobile.png'),
    animations: 'disabled'
  });
  await page.setViewportSize({ width: 1440, height: 1000 });
  await page.emulateMedia({ colorScheme: 'dark' });
  await page.waitForFunction(() => globalThis.document.querySelector('.self-theme.theme-dark'));
  await page.screenshot({
    path: join(evidence, 'comparison-files-dark.png'),
    animations: 'disabled'
  });
  await page.emulateMedia({ colorScheme: 'light' });
  assert.equal((await git(['rev-parse', 'HEAD'])).text.trim(), local);
  assert.deepEqual(await readFile(join(work, '.git/index')), indexBeforeFetch);
  assert.equal(
    await readFile(join(work, 'hello.ts'), 'utf8'),
    'export const message = "工作内容";\n'
  );
  assert.equal(sends, 2);
  report.checks.push(
    'fetched files open in a persistent workspace tab, render real commit patches and a shared tree on desktop/mobile/dark without changing local files'
  );
  const history = page.getByRole('navigation', { name: '会话历史' });
  assert.ok(await history.getByRole('link', { name: '新会话', exact: true }).isVisible());
  assert.equal(await history.getByRole('tree', { name: '项目文件' }).count(), 0);
  report.checks.push(
    'global navigation remains the project/session list while file and Git work stay inside workspace tabs'
  );
  await comparison.getByRole('button', { name: '合入项目…', exact: true }).click();
  const integrate = page.getByRole('dialog', { name: '合入远端更新', exact: true });
  await integrate.getByText('请先提交或处理已有的工作文件与暂存修改。', { exact: true }).waitFor();
  assert.equal(await integrate.getByRole('button', { name: '确认合入', exact: true }).count(), 0);
  assert.equal(
    await readFile(join(work, 'hello.ts'), 'utf8'),
    'export const message = "工作内容";\n'
  );
  // These edits belong exclusively to this temporary acceptance repository.
  assert.equal((await git(['restore', '--staged', '--worktree', 'hello.ts'])).exitCode, 0);
  await integrate.getByRole('button', { name: '重新核对合入范围', exact: true }).click();
  await integrate
    .getByText('将项目分支快进到此远端提交，同时更新工作文件。', { exact: true })
    .waitFor();
  assert.equal(
    await integrate.getByRole('button', { name: '确认合入', exact: true }).isDisabled(),
    true
  );
  await integrate.getByRole('checkbox', { name: '允许此连接合入当前项目', exact: true }).check();
  await page.screenshot({ path: join(evidence, 'integrate-review.png'), animations: 'disabled' });
  await page.setViewportSize({ width: 390, height: 844 });
  assert.ok(
    await page.evaluate(
      () => globalThis.document.documentElement.scrollWidth <= globalThis.innerWidth + 1
    )
  );
  await page.screenshot({
    path: join(evidence, 'integrate-review-mobile.png'),
    animations: 'disabled'
  });
  await page.setViewportSize({ width: 1440, height: 1000 });
  await page.emulateMedia({ colorScheme: 'dark' });
  await page.waitForFunction(() => globalThis.document.querySelector('.self-theme.theme-dark'));
  await page.screenshot({
    path: join(evidence, 'integrate-review-dark.png'),
    animations: 'disabled'
  });
  await page.emulateMedia({ colorScheme: 'light' });
  await integrate.getByRole('button', { name: '确认合入', exact: true }).click();
  await integrate.getByText('已将项目分支快进到已审阅的远端提交。', { exact: true }).waitFor();
  assert.equal((await git(['rev-parse', 'HEAD'])).text.trim(), remoteAdvance);
  assert.equal(
    await readFile(join(work, 'hello.ts'), 'utf8'),
    'export const message = "远端实现";\n'
  );
  assert.equal(
    await readFile(join(work, 'docs/项目说明.md'), 'utf8'),
    '# 项目说明\n新增远端文档。\n'
  );
  assert.equal(sends, 2);
  await integrate.getByRole('button', { name: '查看源代码管理', exact: true }).click();
  await integrate.waitFor({ state: 'hidden' });
  await page.getByRole('button', { name: '在线代码仓库', exact: true }).waitFor();
  report.checks.push(
    'integration refuses existing work and index edits, then explicitly grants and confirms an exact fast-forward with actual file changes and no remote write'
  );

  assert.deepEqual(errors, []);
  report.passed = true;
} catch (error) {
  report.error = String(error.stack ?? error);
  await page?.screenshot({ path: join(evidence, 'failure.png') }).catch(() => {});
  throw error;
} finally {
  await browser?.close();
  await host?.close();
  await rm(root, { recursive: true, force: true });
  report.cleaned = true;
  await writeFile(join(evidence, 'report.json'), JSON.stringify(report, null, 2));
  console.log(JSON.stringify(report));
}
