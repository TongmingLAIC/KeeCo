/** Shared browser UI + isolated PostgreSQL and real container Git; no public remote writes. */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import dns from 'node:dns/promises';
import { syncBuiltinESMExports } from 'node:module';
import { cp, mkdir, realpath, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { chromium } from 'playwright';
import { createServer as createViteServer } from 'vite';
import { configSchema, loadConfig } from '@keeco/config';
import { createPool, migrate } from '@keeco/storage';
import { ContainerRepositoryGitRuntime, ProjectWorkspaceManager } from '@keeco/execution-plane';
import { buildApp } from '../../apps/api/dist/app.js';
import { boundedTestDatabase, dropTestSchema } from '../../tests/helpers/bounded-test-database.ts';
import { mkDockerMountableDir } from '../../tests/helpers/docker-mountable.ts';
import { pluginTool } from '../lib/plugin-tools.mjs';
const { NativeRepositoryPushTransport } = await pluginTool('repository.push');

const root = await realpath(mkDockerMountableDir('repository-browser'));
const evidence = resolve('.local/repository-server-acceptance');
await mkdir(evidence, { recursive: true });
const schema = `repository_browser_${randomBytes(8).toString('hex')}`;
const report = {
  isolated: true,
  database: 'postgres',
  realContainers: true,
  realRemoteAuthentication: false,
  checks: [],
  uiErrors: [],
  requests: [],
  passed: false,
  cleaned: false
};
const originalLookup = dns.lookup;
const originalWithGit = ProjectWorkspaceManager.prototype.withGit;
// Only this disposable process uses the deterministic provider DNS fixture.
dns.lookup = (hostname, options) =>
  hostname === 'github.com'
    ? Promise.resolve([{ address: '8.8.8.8', family: 4 }])
    : originalLookup(hostname, options);
syncBuiltinESMExports();
let app,
  pool,
  browser,
  page,
  vite,
  origin,
  sends = 0;
const workspaceRoot = join(root, 'workspaces'),
  remotePath = join(root, 'remote.git'),
  controls = join(root, 'controls');
const gitEnv = {
  PATH: process.env.PATH,
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_AUTHOR_NAME: 'Acceptance',
  GIT_AUTHOR_EMAIL: 'test@example.invalid',
  GIT_COMMITTER_NAME: 'Acceptance',
  GIT_COMMITTER_EMAIL: 'test@example.invalid'
};
const remoteGit = (args, input) =>
  execFileSync('git', [`--git-dir=${remotePath}`, ...args], {
    env: gitEnv,
    encoding: 'utf8',
    ...(input === undefined ? {} : { input })
  }).trim();
try {
  const loaded = await loadConfig('.local/test-database.yaml');
  assert.ok(loaded.database, 'Dedicated test database required');
  const database = boundedTestDatabase(loaded.database, schema);
  pool = createPool(database, () => {});
  await migrate(pool, resolve('migrations'), schema);
  await mkdir(workspaceRoot);
  await mkdir(controls);
  remoteGit(['init', '--bare', '-b', 'main']);
  vite = await createViteServer({
    root: resolve('src/client'),
    configFile: resolve('src/client/vite.config.ts'),
    cacheDir: join(root, 'vite-cache'),
    logLevel: 'error',
    server: { host: '127.0.0.1', port: 0, hmr: false, watch: null }
  });
  await vite.listen();
  const repo = {
    id: 42,
    owner: { login: 'fixture-owner' },
    name: 'project-app',
    private: true,
    default_branch: 'main',
    description: '项目文件与更新'
  };
  const host = await buildApp(
    configSchema.parse({
      database,
      projects: { workspacesDirectory: workspaceRoot },
      artifacts: { directory: join(root, 'attachments') },
      identity: { cookieName: schema },
      secrets: { masterKey: randomBytes(32).toString('base64') },
      dev: { ui: { upstream: `http://127.0.0.1:${vite.httpServer.address().port}` } },
      logging: { level: 'silent' }
    }),
    {
      repositoryHosting: {
        github: {
          transport: {
            get: async ({ url }) => {
              const path = new URL(url).pathname;
              if (path.includes('/branches/')) {
                const branch = decodeURIComponent(path.split('/branches/')[1]);
                try {
                  return {
                    status: 200,
                    json: {
                      name: branch,
                      commit: { sha: remoteGit(['rev-parse', `refs/heads/${branch}`]) }
                    }
                  };
                } catch {
                  return { status: 404 };
                }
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
      repositoryPushTransport: async (input) => {
        const container = await ContainerRepositoryGitRuntime.create({
          temporaryRoot: controls,
          objectDirectory: join(input.source.gitDir, 'objects')
        });
        let control;
        const remote = await NativeRepositoryPushTransport.open(input, {
          temporaryDirectory: async () => {
            control = await container.temporaryDirectory();
            await cp(remotePath, join(control, 'remote.git'), { recursive: true });
            return control;
          },
          run: (command) =>
            container.run({
              ...command,
              args: [
                '-c',
                'protocol.file.allow=always',
                ...command.args.map((arg) =>
                  arg === 'https://github.com/fixture-owner/project-app.git'
                    ? join(control, 'remote.git')
                    : arg
                )
              ]
            })
        });
        return {
          head: (branch) => remote.head(branch),
          fetch: (branch) => remote.fetch(branch),
          send: async (command) => {
            sends++;
            return remote.send(command);
          },
          close: async () => {
            try {
              await cp(join(control, 'remote.git'), remotePath, { recursive: true, force: true });
            } finally {
              await remote.close();
            }
          }
        };
      }
    }
  );
  app = host.app;
  origin = await app.listen({ port: 0, host: '127.0.0.1' });
  browser = await chromium.launch({ headless: true });
  const context = await browser.newContext({
    viewport: { width: 1440, height: 1000 },
    extraHTTPHeaders: { origin }
  });
  const request = context.request;
  const post = async (path, data, status = 200) => {
    const response = await request.post(`${origin}${path}`, { data });
    assert.equal(response.status(), status, `${path}: ${await response.text()}`);
    return response.json();
  };
  await post(
    '/api/v1/auth/register',
    { email: 'repository-browser@example.test', password: 'Isolated-browser-password-123' },
    201
  );
  const { project } = await post('/api/v1/projects', {
    name: '文件与版本管理',
    commandKey: 'repository-browser'
  });
  const projectId = project.id;
  await post(`/api/v1/projects/${projectId}/files/write`, {
    path: 'hello.ts',
    content: 'export const message = "项目初始内容";\n',
    expectedVersion: 0
  });
  const user = (
    await pool.query('SELECT id,tenant_id FROM identity_users WHERE email=$1', [
      'repository-browser@example.test'
    ])
  ).rows[0];
  const actor = { tenantId: user.tenant_id, userId: user.id };
  const manager = ProjectWorkspaceManager.forPostgres(pool, { directory: workspaceRoot });
  const initial = await manager.withGit(actor, projectId, (source) =>
    source.run(['rev-parse', 'HEAD'])
  );
  assert.equal(initial.value.exitCode, 0);
  const localHead = initial.value.text.trim();
  await post(
    '/api/v1/connections',
    {
      connectorId: 'github',
      account: {
        accessToken: 'isolated-repository-browser-token',
        operations: ['repositories', 'repository', 'branches']
      }
    },
    201
  );
  page = await context.newPage();
  page.setDefaultTimeout(45000);
  page.on('pageerror', (error) => report.uiErrors.push(error.message));
  page.on('response', (response) => {
    if (/^\/api\/v1\/(repositories|connections)/.test(new URL(response.url()).pathname))
      report.requests.push({ path: new URL(response.url()).pathname, status: response.status() });
  });
  await page.goto(`${origin}/session?project=${projectId}`, { waitUntil: 'networkidle' });
  const welcome = page.getByRole('heading', { name: '欢迎使用 KeeCo', exact: true });
  if (await welcome.isVisible()) await page.keyboard.press('Escape');
  await page
    .getByRole('tablist', { name: '项目内容' })
    .getByRole('tab', { name: '文件', exact: true })
    .click();
  const tree = page
    .locator('.sess-tabs .file-navigation-rail')
    .getByRole('tree', { name: '项目文件' });
  await tree.getByText('hello.ts', { exact: true }).dblclick();
  await page.getByRole('tab', { name: 'hello.ts', exact: true }).waitFor();
  await tree.getByText('hello.ts', { exact: true }).click({ button: 'right' });
  await page.getByRole('menuitem', { name: '源代码管理', exact: true }).click();
  await page.getByRole('button', { name: '在线代码仓库', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: '代码仓库', exact: true });
  await dialog.getByText('fixture-owner/project-app', { exact: true }).click();
  await dialog.getByRole('tab', { name: '推送项目', exact: true }).click();
  await dialog.getByRole('button', { name: '关联到此项目', exact: true }).click();
  await dialog.getByText('已关联此项目', { exact: true }).waitFor();
  await dialog.getByRole('button', { name: '审阅待推送提交', exact: true }).click();
  await dialog.getByRole('list', { name: '待推送提交' }).waitFor();
  assert.equal(
    await dialog.getByRole('button', { name: '确认推送', exact: true }).isDisabled(),
    true
  );
  assert.equal(sends, 0);
  await page.screenshot({ path: join(evidence, 'push-review.png'), animations: 'disabled' });
  await dialog.getByRole('checkbox', { name: '允许此连接推送代码' }).check();
  await dialog.getByRole('button', { name: '确认推送', exact: true }).click();
  await dialog.getByRole('button', { name: '重新审阅', exact: true }).waitFor();
  assert.equal(remoteGit(['rev-parse', 'main']), localHead);
  assert.equal(sends, 1);
  report.checks.push(
    'server project opens shared file and Git tabs, links a repository, reviews and explicitly authorizes one real container push'
  );

  const blob = remoteGit(
    ['hash-object', '-w', '--stdin'],
    'export const message = "远端更新内容";\n'
  );
  const note = remoteGit(['hash-object', '-w', '--stdin'], '# 项目说明\n远端新增的文件。\n');
  const docsTree = remoteGit(['mktree'], `100644 blob ${note}\t项目说明.md\n`);
  const gitignore = remoteGit(['rev-parse', `${localHead}:.gitignore`]);
  const updatedTree = remoteGit(
    ['mktree'],
    `100644 blob ${gitignore}\t.gitignore\n040000 tree ${docsTree}\tdocs\n100644 blob ${blob}\thello.ts\n`
  );
  const remoteHead = remoteGit([
    'commit-tree',
    updatedTree,
    '-p',
    localHead,
    '-m',
    '补充项目说明与实现'
  ]);
  remoteGit(['update-ref', 'refs/heads/main', remoteHead, localHead]);
  await dialog.getByRole('tab', { name: '获取更新', exact: true }).click();
  await dialog.getByRole('button', { name: '获取远端更新', exact: true }).click();
  await dialog
    .getByRole('list', { name: '远端独有提交' })
    .getByText('补充项目说明与实现', { exact: true })
    .waitFor();
  await dialog.getByRole('button', { name: '审阅文件变更', exact: true }).click();
  await dialog.waitFor({ state: 'hidden' });
  const comparison = page.getByRole('region', { name: '远端文件差异审阅' });
  const changes = comparison.getByRole('tree', { name: '变更文件（2）' });
  await changes.getByText('hello.ts', { exact: true }).click();
  await comparison
    .getByText('export const message = "远端更新内容";', { exact: false })
    .first()
    .waitFor();
  const beforeMerge = await request.get(
    `${origin}/api/v1/projects/${projectId}/files/entry?path=hello.ts`
  );
  assert.equal((await beforeMerge.json()).text, 'export const message = "项目初始内容";\n');
  await page.screenshot({ path: join(evidence, 'comparison.png'), animations: 'disabled' });
  const history = page.getByRole('navigation', { name: '会话历史' });
  assert.ok(await history.getByRole('link', { name: '新会话', exact: true }).isVisible());
  assert.equal(await history.getByRole('tree', { name: '项目文件' }).count(), 0);
  report.checks.push(
    'fetch preserves project content and opens actual commit differences in a workspace tab while global project/session navigation remains visible'
  );
  await page.setViewportSize({ width: 390, height: 844 });
  await comparison.getByRole('button', { name: '浏览文件', exact: true }).click();
  const drawer = page.getByRole('dialog', { name: '文件', exact: true });
  await drawer.getByText('hello.ts', { exact: true }).click();
  await drawer.waitFor({ state: 'hidden' });
  assert.ok(
    await page.evaluate(
      () => globalThis.document.documentElement.scrollWidth <= globalThis.innerWidth + 1
    )
  );
  await page.screenshot({ path: join(evidence, 'comparison-mobile.png'), animations: 'disabled' });
  await page.setViewportSize({ width: 1440, height: 1000 });
  await page.emulateMedia({ colorScheme: 'dark' });
  await page.waitForFunction(() => globalThis.document.querySelector('.self-theme.theme-dark'));
  await page.screenshot({ path: join(evidence, 'comparison-dark.png'), animations: 'disabled' });
  await page.emulateMedia({ colorScheme: 'light' });
  report.checks.push(
    'shared comparison tree and diff fit 390px and follow the application dark theme'
  );
  await comparison.getByRole('button', { name: '合入项目…', exact: true }).click();
  const integrate = page.getByRole('dialog', { name: '合入远端更新', exact: true });
  await integrate.getByRole('checkbox', { name: '允许此连接合入当前项目', exact: true }).check();
  await page.screenshot({ path: join(evidence, 'integrate.png'), animations: 'disabled' });
  await integrate.getByRole('button', { name: '确认合入', exact: true }).click();
  await integrate.getByText('已将项目分支快进到已审阅的远端提交。', { exact: true }).waitFor();
  const saved = await request.get(
    `${origin}/api/v1/projects/${projectId}/files/entry?path=hello.ts`
  );
  assert.equal((await saved.json()).text, 'export const message = "远端更新内容";\n');
  assert.equal(sends, 1);
  await integrate.getByRole('button', { name: '查看源代码管理', exact: true }).click();
  await integrate.waitFor({ state: 'hidden' });
  await page.getByRole('tab', { name: 'hello.ts', exact: true }).click();
  await page
    .getByText('export const message = "远端更新内容";', { exact: false })
    .first()
    .waitFor();
  await page.screenshot({ path: join(evidence, 'updated-editor.png'), animations: 'disabled' });
  report.checks.push(
    'explicitly confirmed integration updates PostgreSQL files and refreshes the already-open editor without another remote write'
  );

  const conflictText = 'export const message = "另一端保存的内容";\n';
  const browserText = 'export const message = "我刚刚保存的内容";\n';
  const conflictBlob = remoteGit(['hash-object', '-w', '--stdin'], conflictText);
  const conflictTree = remoteGit(
    ['mktree'],
    `100644 blob ${gitignore}\t.gitignore\n040000 tree ${docsTree}\tdocs\n100644 blob ${conflictBlob}\thello.ts\n`
  );
  const conflictHead = remoteGit([
    'commit-tree',
    conflictTree,
    '-p',
    remoteHead,
    '-m',
    '并发编辑核对'
  ]);
  remoteGit(['update-ref', 'refs/heads/main', conflictHead, remoteHead]);
  await tree.getByText('hello.ts', { exact: true }).click({ button: 'right' });
  await page.getByRole('menuitem', { name: '源代码管理', exact: true }).click();
  await page.getByRole('button', { name: '在线代码仓库', exact: true }).click();
  await dialog.getByText('已关联此项目', { exact: true }).waitFor();
  await dialog.getByRole('tab', { name: '获取更新', exact: true }).click();
  await dialog.getByRole('button', { name: '获取远端更新', exact: true }).click();
  await dialog
    .getByRole('list', { name: '远端独有提交' })
    .getByText('并发编辑核对', { exact: true })
    .waitFor();
  await dialog.getByRole('button', { name: '审阅文件变更', exact: true }).click();
  await dialog.waitFor({ state: 'hidden' });
  await comparison.getByRole('button', { name: '合入项目…', exact: true }).click();
  await integrate.getByRole('checkbox', { name: '允许此连接合入当前项目', exact: true }).check();
  const current = await (
    await request.get(`${origin}/api/v1/projects/${projectId}/files/entry?path=hello.ts`)
  ).json();
  let interleaved = false;
  // The interleaving is a deterministic test hook; both writes use the real
  // container and file API, including the real optimistic version check.
  ProjectWorkspaceManager.prototype.withGit = function (subject, id, work, signal) {
    return originalWithGit.call(
      this,
      subject,
      id,
      (source) =>
        work({
          ...source,
          run: async (...args) => {
            const result = await source.run(...args);
            if (
              id === projectId &&
              args[0].includes('merge') &&
              result.exitCode === 0 &&
              !interleaved
            ) {
              await post(`/api/v1/projects/${projectId}/files/write`, {
                path: 'hello.ts',
                content: browserText,
                expectedVersion: current.file.version
              });
              interleaved = true;
            }
            return result;
          }
        }),
      signal
    );
  };
  await integrate.getByRole('button', { name: '确认合入', exact: true }).click();
  await integrate.getByText(/部分文件尚未同步到项目/).waitFor();
  assert.ok(interleaved);
  assert.equal(await integrate.getByRole('button', { name: '确认合入', exact: true }).count(), 0);
  ProjectWorkspaceManager.prototype.withGit = originalWithGit;
  await page.screenshot({
    path: join(evidence, 'integration-needs-review.png'),
    animations: 'disabled'
  });
  await integrate.getByRole('button', { name: '查看源代码管理', exact: true }).click();
  await integrate.waitFor({ state: 'hidden' });
  await page.getByRole('button', { name: '同步冲突', exact: true }).click();
  const recovery = page.getByRole('dialog', { name: '同步冲突', exact: true });
  await recovery
    .getByRole('tree', { name: '未同步结果' })
    .getByText('hello.ts', { exact: true })
    .click();
  await recovery.getByText('我刚刚保存的内容', { exact: false }).first().waitFor();
  await recovery.getByText('另一端保存的内容', { exact: false }).first().waitFor();
  await page.screenshot({ path: join(evidence, 'sync-conflict.png'), animations: 'disabled' });
  await recovery.getByRole('button', { name: '另存副本', exact: true }).click();
  await recovery.getByRole('textbox', { name: '副本路径', exact: true }).fill('hello.remote.ts');
  await recovery.getByRole('button', { name: '确认另存', exact: true }).click();
  await recovery.getByText('同步冲突已处理，可以继续执行。', { exact: true }).waitFor();
  const kept = await (
    await request.get(`${origin}/api/v1/projects/${projectId}/files/entry?path=hello.ts`)
  ).json();
  const copy = await (
    await request.get(`${origin}/api/v1/projects/${projectId}/files/entry?path=hello.remote.ts`)
  ).json();
  assert.equal(kept.text, browserText);
  assert.equal(copy.text, conflictText);
  assert.equal(sends, 1);
  report.checks.push(
    'a concurrent save produces an uncertain integration, links to real conflict review, and saves the incoming version as a copy while keeping the user version'
  );
  assert.deepEqual(report.uiErrors, []);
  assert.ok(
    report.requests.every((item) => item.status === 200),
    JSON.stringify(report.requests)
  );
  report.passed = true;
} catch (error) {
  report.error = String(error.stack ?? error);
  await page?.screenshot({ path: join(evidence, 'failure.png') }).catch(() => {});
  throw error;
} finally {
  try {
    await browser?.close();
  } finally {
    try {
      try {
        await app?.close();
      } finally {
        await vite?.close();
      }
    } finally {
      try {
        if (pool) await dropTestSchema(pool, schema);
      } finally {
        await pool?.end();
        await rm(root, { recursive: true, force: true });
        dns.lookup = originalLookup;
        syncBuiltinESMExports();
        ProjectWorkspaceManager.prototype.withGit = originalWithGit;
        report.cleaned = true;
        await writeFile(join(evidence, 'report.json'), JSON.stringify(report, null, 2));
        console.log(JSON.stringify(report));
      }
    }
  }
}
