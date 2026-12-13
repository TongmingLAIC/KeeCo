/** Current workspace UI + isolated SQLite. Native chooser is an explicit test port. */
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import {
  mkdtemp,
  mkdir,
  rm,
  writeFile,
  readFile,
  realpath,
  rename,
  readdir
} from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { chromium } from 'playwright';
import { createServer as createViteServer } from 'vite';
import { configSchema } from '@keeco/config';
import { startPersonalLocal } from '../../apps/api/dist/local-entry.js';

const root = await realpath(await mkdtemp(join(tmpdir(), 'keeco-folder-browser-')));
const evidence = resolve('.local/file-explorer-acceptance');
await mkdir(evidence, { recursive: true });
const socket = createServer();
await new Promise((done) => socket.listen(0, '127.0.0.1', done));
const port = socket.address().port;
await new Promise((done) => socket.close(done));
const origin = `http://127.0.0.1:${port}`;
const key = randomBytes(32);
const report = {
  isolated: true,
  nativeChooser: 'deterministic host port',
  realModel: false,
  checks: [],
  pageErrors: [],
  passed: false,
  cleaned: false
};
let host, browser, vite;
let uiUpstream = 'http://127.0.0.1:5173';
try {
  if (process.argv.includes('--isolated-ui')) {
    vite = await createViteServer({
      root: resolve('src/client'),
      configFile: resolve('src/client/vite.config.ts'),
      cacheDir: join(root, 'vite-cache'),
      logLevel: 'error',
      server: { host: '127.0.0.1', port: 0, hmr: false, watch: null }
    });
    await vite.listen();
    uiUpstream = `http://127.0.0.1:${vite.httpServer.address().port}`;
    report.ui = 'current workspace source, private Vite without HMR';
  }
  const repository = join(root, '编程项目');
  await mkdir(repository);
  const git = (...args) => promisify(execFile)('git', args, { cwd: repository });
  await git('init', '-b', 'main');
  await writeFile(join(repository, 'hello.txt'), 'before\n');
  await git('add', 'hello.txt');
  await git(
    '-c',
    'user.name=Acceptance',
    '-c',
    'user.email=test@example.invalid',
    'commit',
    '-m',
    'initial'
  );
  await writeFile(join(repository, 'hello.txt'), 'after\n');
  await writeFile(join(repository, 'new-code.ts'), 'export const answer = 42;\n');
  await git('add', 'new-code.ts');
  await mkdir(join(repository, 'src', 'components'), { recursive: true });
  await writeFile(
    join(repository, 'src', 'components', 'App.tsx'),
    'export const App = () => <main>Hello</main>;\n'
  );
  host = await startPersonalLocal(
    configSchema.parse({
      server: { port },
      identity: {
        mode: 'local-default',
        localOrigin: origin,
        cookieName: `folder_${randomBytes(6).toString('hex')}`
      },
      personal: { dataRoot: join(root, 'data') },
      artifacts: { directory: join(root, 'attachments') },
      dev: { ui: { upstream: uiUpstream } },
      logging: { level: 'error' }
    }),
    {
      admissionRuns: true,
      hostKey: {
        id: 'folder-browser',
        state: async () => 'available',
        current: async () => ({ keyId: 'folder-browser', key }),
        historical: async () => null,
        close: async () => {},
        chooseProjectDirectory: async () => repository
      }
    }
  );
  browser = await chromium.launch({ headless: true });
  const context = await browser.newContext({ viewport: { width: 1512, height: 982 } });
  const auth = await context.request.post(`${origin}/api/v1/auth/local-default`, {
    headers: {
      origin,
      'x-keeco-local-bootstrap': '1',
      'x-keeco-local-proof': host.issueLocalBootstrapProof()
    },
    data: {}
  });
  assert.equal(auth.status(), 200);
  let requestSequence = 0;
  const post = async (path, data) => {
    const response = await context.request.post(`${origin}${path}`, {
      data,
      headers: { 'idempotency-key': `file-explorer-${++requestSequence}` }
    });
    assert.equal(response.status(), 200, `${path}: ${await response.text()}`);
    return response.json();
  };
  const op = (data) => post('/api/v1/files/operations', data);
  const planning = await op({ action: 'create-folder', parentId: null, name: '产品策划' });
  const proposal = await op({ action: 'create-folder', parentId: planning.id, name: '方案与预算' });
  const archive = await op({ action: 'create-folder', parentId: null, name: '归档' });
  await op({ action: 'create-file', parentId: null, name: '会议记录.md' });
  for (const [format, title] of [
    ['docx', '产品方案'],
    ['xlsx', '预算测算'],
    ['pptx', '项目汇报']
  ]) {
    const created = await post(
      '/api/self/v1/plugins/deployment%3Akeeco.office.office/tools/create',
      { input: { format, title } }
    );
    assert.ok(created.documentId, JSON.stringify(created));
    await post('/api/v1/files/placement', {
      kind: 'document',
      id: created.documentId,
      parentId: proposal.id,
      name: `${title}.${format}`
    });
  }
  const page = await context.newPage();
  page.setDefaultTimeout(15000);
  const errors = report.pageErrors;
  report.uiWarnings = [];
  page.on('console', (message) => {
    if (message.type() === 'error' || message.type() === 'warning')
      report.uiWarnings.push({ text: message.text(), location: message.location() });
  });
  report.treeRequests = [];
  page.on('response', async (response) => {
    if (
      /\/projects\/[^/]+\/(files(?:\/(?:node|move|directories|remove-node|copy-to-project))?|workspace)([?]|$)/.test(
        response.url()
      )
    )
      report.treeRequests.push({
        path: new URL(response.url()).pathname,
        status: response.status(),
        ...(response.status() >= 400 ? { error: await response.text().catch(() => '') } : {})
      });
  });
  page.on('pageerror', (error) => errors.push(error.stack || String(error)));
  await page.goto(`${origin}/files`, { waitUntil: 'domcontentloaded' });
  const files = page.getByRole('list', { name: '文件列表' });
  const file = (name) => files.getByRole('button', { name, exact: true });
  const artifactsTab = page.getByRole('tab', { name: '产物', exact: true });
  const breadcrumbs = page.getByRole('navigation', { name: '文件夹路径' });
  const openProposal = async (list) => {
    await list.getByRole('button', { name: '产品策划', exact: true }).click();
    await list.getByRole('button', { name: '方案与预算', exact: true }).click();
  };
  await openProposal(files);
  assert.equal(await page.getByRole('complementary', { name: '文件资源管理器' }).count(), 0);
  await file('产品方案.docx').click();
  await page.getByRole('tab', { name: '产品方案.docx', exact: true }).waitFor();
  await page.locator('.office-word-pages:visible').waitFor();
  await page.locator('.office-word-pages:visible').getByText('产品方案', { exact: true }).waitFor();
  await page.screenshot({ path: join(evidence, 'office-editor.png') });
  await artifactsTab.click();
  assert.equal(
    await breadcrumbs
      .getByRole('button', { name: '方案与预算', exact: true })
      .getAttribute('aria-current'),
    'page'
  );
  report.checks.push(
    'a real Word document opens from the file list and its tab returns to the same folder'
  );
  await file('预算测算.xlsx').click();
  await page.getByRole('tab', { name: '预算测算.xlsx', exact: true }).waitFor();
  await page.locator('.office-sheet-tabs:visible').first().waitFor();
  await artifactsTab.click();
  await files.getByRole('checkbox', { name: '选择 预算测算.xlsx' }).check();
  await file('预算测算.xlsx').press('F2');
  const renameDialog = page.getByRole('dialog', { name: '重命名' });
  await renameDialog.getByRole('textbox', { name: '名称' }).fill('预算测算-修订.xlsx');
  await renameDialog.getByRole('button', { name: /保\s*存/ }).click();
  await file('预算测算-修订.xlsx').waitFor();
  await page.getByRole('tab', { name: '预算测算-修订.xlsx', exact: true }).click();
  await page.locator('.office-sheet-tabs:visible').first().waitFor();
  await page.screenshot({
    path: join(evidence, 'office-tabs-renamed.png'),
    animations: 'disabled'
  });
  report.checks.push(
    'F2 rename updates the authoritative file and existing editor tab from the list'
  );
  await artifactsTab.click();
  await file('产品方案.docx').click({ button: 'right' });
  await page.getByRole('menuitem', { name: '复制', exact: true }).click();
  await breadcrumbs.getByRole('button', { name: '产物', exact: true }).click();
  await file('归档').click();
  await page.getByRole('button', { name: '粘贴', exact: true }).click();
  await page.waitForFunction(async (id) => {
    const response = await fetch(`/api/v1/files?parentId=${id}`);
    return (await response.json()).data.some((entry) => entry.name === '产品方案.docx');
  }, archive.id);
  report.checks.push(
    'file context menus target the selected file and persist a copy into the chosen folder'
  );
  await breadcrumbs.getByRole('button', { name: '产物', exact: true }).click();
  await file('会议记录.md').dragTo(file('归档'));
  await page.waitForFunction(async (id) => {
    const response = await fetch(`/api/v1/files?parentId=${id}`);
    return (await response.json()).data.some((entry) => entry.name === '会议记录.md');
  }, archive.id);
  report.checks.push(
    'dragging a file into another folder persists the move through the file catalog'
  );
  await page.setViewportSize({ width: 390, height: 844 });
  await openProposal(files);
  await file('产品方案.docx').waitFor();
  assert.ok(
    await page.evaluate(
      () => globalThis.document.documentElement.scrollWidth <= globalThis.innerWidth + 1
    )
  );
  await page.screenshot({
    path: join(evidence, 'mobile-file-list.png'),
    animations: 'disabled'
  });
  report.checks.push('compact screen navigates nested folders without horizontal overflow');
  const phoneContext = await browser.newContext({
    viewport: { width: 390, height: 844 },
    isMobile: true,
    hasTouch: true,
    storageState: await page.context().storageState()
  });
  const phone = await phoneContext.newPage();
  phone.on('pageerror', (error) => errors.push(error.stack || String(error)));
  await phone.goto(origin + '/files', { waitUntil: 'domcontentloaded' });
  const phoneFiles = phone.getByRole('list', { name: '文件列表' });
  await openProposal(phoneFiles);
  await phoneFiles.getByRole('button', { name: '产品方案.docx', exact: true }).waitFor();
  assert.equal(await phone.getByRole('button', { name: '新建', exact: true }).count(), 0);
  await phoneFiles.getByRole('button', { name: '产品方案.docx', exact: true }).click();
  const reader = phone.locator('.office-readonly-preview:visible');
  await reader.getByText('只读', { exact: true }).waitFor();
  await reader.locator('.office-readonly-content').waitFor();
  assert.equal(await reader.locator('[contenteditable="true"], textarea').count(), 0);
  assert.equal(await reader.getByRole('button', { name: '保存', exact: true }).count(), 0);
  await phone.screenshot({ path: join(evidence, 'phone-document-readonly.png') });
  await phoneContext.close();
  report.checks.push(
    'touch phone opens a real Word document through the read-only owner API; editing, save and file creation controls are absent'
  );
  await page.setViewportSize({ width: 1512, height: 982 });
  await page.goto(origin, { waitUntil: 'domcontentloaded' });
  await page.getByRole('button', { name: '选择项目', exact: true }).click();
  await page
    .locator('.sess-project-picker:visible')
    .getByRole('button', { name: '新建项目', exact: true })
    .click();
  await page.getByRole('button', { name: '从本地文件夹创建', exact: true }).click();
  await page.getByText(repository, { exact: true }).waitFor();
  await page.getByRole('dialog').locator('button').filter({ hasText: '创建并使用' }).click();
  await page.waitForURL(/project=/);
  await page.getByRole('tab', { name: '文件', exact: true }).click();
  const history = page.getByRole('navigation', { name: '会话历史' });
  assert.ok(await history.getByRole('link', { name: '新会话', exact: true }).isVisible());
  assert.equal(await history.getByRole('tree', { name: '项目文件' }).count(), 0);
  await page.getByRole('tab', { name: / · 文件$/ }).waitFor();
  const projectTree = page
    .locator('.sess-tabs .file-navigation-rail')
    .getByRole('tree', { name: '项目文件' });
  await page.waitForFunction(async () => {
    const id = new globalThis.URLSearchParams(globalThis.location.search).get('project');
    const response = await fetch(`/api/v1/projects/${id}/files/changes`);
    return response.ok && (await response.json()).state === 'watching';
  });
  await writeFile(join(repository, 'external.ts'), 'export const external = true;\n');
  await projectTree.getByText('external.ts', { exact: true }).waitFor();
  await rename(join(repository, 'external.ts'), join(repository, 'renamed-external.ts'));
  await projectTree.getByText('renamed-external.ts', { exact: true }).waitFor();
  await projectTree.getByText('external.ts', { exact: true }).waitFor({ state: 'hidden' });
  await rm(join(repository, 'renamed-external.ts'));
  await projectTree.getByText('renamed-external.ts', { exact: true }).waitFor({ state: 'hidden' });
  report.checks.push(
    'external filesystem create, rename and delete refresh the open directory tree without an in-app operation or manual refresh'
  );

  await page
    .locator('.sess-tabs .file-navigation-rail')
    .getByRole('button', { name: '快速打开文件（Ctrl / ⌘ P）', exact: true })
    .click();
  const quickOpen = page.getByRole('dialog', { name: '快速打开文件', exact: true });
  await quickOpen.getByRole('combobox').fill('s/c/Ap');
  await quickOpen.getByRole('option').filter({ hasText: 'App.tsx' }).waitFor();
  await quickOpen.evaluate(async (element) => {
    await Promise.all(
      element
        .getAnimations({ subtree: true })
        .map((animation) => animation.finished.catch(() => {}))
    );
  });
  await page.screenshot({ path: join(evidence, 'project-quick-open.png') });
  await quickOpen.getByRole('combobox').press('Enter');
  await page.getByRole('tab', { name: 'App.tsx', exact: true }).waitFor();
  // Close the fixed quick-open tab before continuing the separate preview lifecycle checks.
  await page
    .locator('[data-tab-key$=":src/components/App.tsx"]')
    .getByRole('button', { name: /关闭/ })
    .click();
  await page.keyboard.press('ControlOrMeta+p');
  await quickOpen.waitFor();
  await quickOpen.getByRole('combobox').press('Escape');
  report.checks.push(
    'quick open searches unopened nested directories with fuzzy paths, opens the existing editor and supports keyboard invocation'
  );
  // Quick open reveals ancestors; reset before testing manual expansion separately.
  await page
    .locator('.sess-tabs .file-navigation-rail')
    .getByRole('button', { name: '折叠全部文件夹', exact: true })
    .click();
  await projectTree.getByText('src', { exact: true }).click();
  await projectTree.getByText('components', { exact: true }).click();
  await projectTree.getByText('App.tsx', { exact: true }).click();
  await projectTree.press('Space');
  await page.locator('.workspace-file-editor:visible .monaco-editor').waitFor();
  await page.getByRole('tab', { name: 'App.tsx', exact: true }).waitFor();
  const composerBox = await page.locator('.agent-input-composer:visible').boundingBox();
  assert.ok(
    composerBox && composerBox.y + composerBox.height >= 932,
    'the composer stays at the bottom while browsing files'
  );
  assert.ok(await history.getByRole('link', { name: '新会话', exact: true }).isVisible());
  // Real virtual scrolling must survive data refresh, while explicit reveal can return to the editor.
  await mkdir(join(repository, 'navigation'));
  await Promise.all(
    Array.from({ length: 80 }, (_, index) =>
      writeFile(
        join(repository, 'navigation', `entry-${String(index).padStart(3, '0')}.ts`),
        'export {};\n'
      )
    )
  );
  const rail = page.locator('.sess-tabs .file-navigation-rail');
  await projectTree.getByText('navigation', { exact: true }).waitFor();
  await projectTree.getByText('navigation', { exact: true }).click();
  const holder = projectTree.locator('.ant-tree-list-holder');
  await projectTree.getByText('entry-000.ts', { exact: true }).waitFor();
  await holder.evaluate((element) => {
    element.scrollTop = 1000;
    element.dispatchEvent(new globalThis.Event('scroll'));
  });
  await page.waitForFunction(
    () =>
      globalThis.document.querySelector('.sess-tabs .file-navigation-rail .ant-tree-list-holder')
        ?.scrollTop > 900
  );
  const scrollBeforeRefresh = await holder.evaluate((element) => element.scrollTop);
  await Promise.all([
    page.waitForResponse(
      (response) => response.url().includes('/files?prefix=navigation') && response.status() === 200
    ),
    rail.getByRole('button', { name: '刷新项目文件', exact: true }).click()
  ]);
  await page.waitForFunction(
    () =>
      globalThis.document
        .querySelector('.sess-tabs .file-navigation-rail .file-navigator')
        ?.getAttribute('aria-busy') === 'false'
  );
  assert.equal(await holder.evaluate((element) => element.scrollTop), scrollBeforeRefresh);
  await rail.getByRole('button', { name: '定位当前文件', exact: true }).click();
  await projectTree.getByRole('treeitem', { name: 'App.tsx', exact: true }).waitFor();
  await page.reload();
  // Session visits retain tabs but intentionally start with the conversation visible.
  await page.getByRole('tab', { name: '文件', exact: true }).click();
  await projectTree.waitFor();
  await projectTree.focus();
  await projectTree.press('Home');
  await projectTree.getByRole('treeitem', { name: 'navigation', exact: true }).waitFor();
  await page.waitForFunction(
    () =>
      globalThis.document
        .querySelector('[data-file-key="navigation"]')
        ?.getAttribute('aria-expanded') === 'true'
  );
  await rm(join(repository, 'navigation'), { recursive: true });
  await projectTree.getByRole('treeitem', { name: 'App.tsx', exact: true }).waitFor();
  await projectTree.getByText('App.tsx', { exact: true }).click();
  await projectTree.press('Space');
  await page.getByRole('tab', { name: 'App.tsx', exact: true }).waitFor();
  report.checks.push(
    'virtual tree refresh preserves manual scroll; explicit reveal locates the editor; project expansions survive page reload through authorized directory reads'
  );
  await page.screenshot({ path: join(evidence, 'project-tree-and-editor.png') });
  const rowGeometry = await projectTree
    .getByRole('treeitem', { name: 'App.tsx', exact: true })
    .evaluate((row) => {
      const icon = row.querySelector('.file-type-icon').getBoundingClientRect();
      const title = row.querySelector('.file-navigator-title').getBoundingClientRect();
      return { iconCenter: icon.top + icon.height / 2, titleCenter: title.top + title.height / 2 };
    });
  assert.ok(
    Math.abs(rowGeometry.iconCenter - rowGeometry.titleCenter) <= 1,
    'file icons and names share the row center'
  );
  await page
    .locator('.sess-tabs .file-navigation-rail')
    .getByRole('button', { name: '折叠全部文件夹', exact: true })
    .click();
  await projectTree.focus();
  await projectTree.press('F2');
  assert.equal(await page.getByRole('textbox', { name: '新名称' }).inputValue(), 'src');
  await page.getByRole('dialog').getByRole('button', { name: '取消', exact: true }).click();
  await page.getByRole('dialog').waitFor({ state: 'hidden' });
  assert.equal(await page.getByRole('tab', { name: 'App.tsx', exact: true }).count(), 1);
  assert.equal(
    await readFile(join(repository, 'src/components/App.tsx'), 'utf8'),
    'export const App = () => <main>Hello</main>;\n'
  );
  await projectTree.getByText('src', { exact: true }).click();
  await projectTree.getByText('components', { exact: true }).click();
  await projectTree.getByText('App.tsx', { exact: true }).click();
  await projectTree.press('Space');
  report.checks.push(
    'collapsing folders moves keyboard commands to the visible ancestor while preserving the open file and editor tab'
  );
  await projectTree.getByRole('treeitem', { name: 'App.tsx', exact: true }).hover();
  await projectTree.getByRole('button', { name: '文件操作：App.tsx', exact: true }).click();
  await page.getByRole('menuitem', { name: '重命名', exact: true }).waitFor();
  await page.getByRole('menuitem', { name: '删除文件', exact: true }).waitFor();
  assert.equal(await page.getByRole('tab', { name: 'App.tsx', exact: true }).count(), 1);
  await page.screenshot({
    path: join(evidence, 'project-file-actions.png'),
    animations: 'disabled'
  });
  await page.keyboard.press('Escape');
  await page.getByRole('menuitem', { name: '重命名', exact: true }).waitFor({ state: 'hidden' });
  const projectSplitter = page
    .locator('.sess-tabs')
    .getByRole('separator', { name: '调整文件树宽度', exact: true });
  await projectSplitter.focus();
  await projectSplitter.press('Home');
  const headerGeometry = await page
    .locator('.sess-tabs .file-navigator-header')
    .evaluate((header) => {
      const title = header.querySelector(':scope > span').getBoundingClientRect();
      const buttons = [...header.querySelectorAll('button')].map((button) =>
        button.getBoundingClientRect()
      );
      const bounds = header.getBoundingClientRect();
      return {
        titleVisible: title.width > 0,
        buttonsFit: buttons.every(
          (button) =>
            button.left >= bounds.left &&
            button.right <= bounds.right &&
            button.top >= bounds.top &&
            button.bottom <= bounds.bottom
        ),
        titleSeparate: buttons.every(
          (button) =>
            title.right <= button.left || title.bottom <= button.top || button.bottom <= title.top
        )
      };
    });
  report.compactToolbar = headerGeometry;
  assert.deepEqual(headerGeometry, { titleVisible: true, buttonsFit: true, titleSeparate: true });
  await page.screenshot({ path: join(evidence, 'project-tree-compact-width.png') });
  await projectSplitter.dblclick();
  await page.emulateMedia({ colorScheme: 'dark' });
  await page.waitForFunction(() => globalThis.document.querySelector('.self-theme.theme-dark'));
  await page.screenshot({ path: join(evidence, 'project-tree-dark.png'), animations: 'disabled' });
  await page.emulateMedia({ colorScheme: 'light' });
  report.checks.push(
    'file actions use the selected row without opening extra tabs; the toolbar fits a 200px tree and the same tree renders in dark mode'
  );
  await projectTree.getByText('hello.txt', { exact: true }).click();
  await projectTree.press('Space');
  await page.getByRole('tab', { name: 'hello.txt', exact: true }).waitFor();
  assert.equal(await page.getByRole('tab', { name: 'App.tsx', exact: true }).count(), 0);
  await page.getByRole('tab', { name: 'hello.txt', exact: true }).dblclick();
  await projectTree.getByText('App.tsx', { exact: true }).click();
  await projectTree.press('Space');
  assert.equal(await page.getByRole('tab', { name: 'hello.txt', exact: true }).count(), 1);
  await page.locator('.workspace-file-editor:visible .monaco-editor').click();
  await page.keyboard.press('ControlOrMeta+A');
  await page.keyboard.type('export const App = () => <main>Unsaved</main>;');
  await page
    .locator('[data-tab-key][data-dirty="true"]')
    .filter({ has: page.getByRole('tab', { name: /^App\.tsx/ }) })
    .waitFor();
  await projectTree.getByText('new-code.ts', { exact: true }).click();
  await projectTree.press('Space');
  assert.equal(await page.getByRole('tab', { name: /^App\.tsx/ }).count(), 1);
  report.checks.push('editing a preview retains its unsaved tab when another file is opened');
  const fileBrowser = page.locator('.sess-tabs .file-navigation-rail');
  await fileBrowser.getByRole('button', { name: '新建文件', exact: true }).click();
  await page.getByRole('textbox', { name: '新文件名称' }).fill('hello.txt');
  await page.getByRole('dialog').getByRole('button', { name: '创建', exact: true }).click();
  await page.getByRole('dialog').getByRole('alert').waitFor();
  assert.equal(await readFile(join(repository, 'hello.txt'), 'utf8'), 'after\n');
  await page.getByRole('textbox', { name: '新文件名称' }).fill('src/generated.ts');
  await page.getByRole('dialog').getByRole('button', { name: '创建', exact: true }).click();
  await page.getByRole('dialog').waitFor({ state: 'hidden' });
  await projectTree.getByText('generated.ts', { exact: true }).waitFor();
  await page.getByRole('tab', { name: 'generated.ts', exact: true }).waitFor();
  assert.equal(await readFile(join(repository, 'src/generated.ts'), 'utf8'), '');
  await page.locator('.workspace-file-editor:visible .monaco-editor').waitFor();
  await projectTree.focus();
  await projectTree.press('Delete');
  await page.getByRole('dialog').getByRole('button', { name: '删除', exact: true }).click();
  await page.getByRole('dialog').waitFor({ state: 'hidden' });
  await projectTree.getByText('generated.ts', { exact: true }).waitFor({ state: 'hidden' });
  assert.equal(await page.getByRole('tab', { name: 'generated.ts', exact: true }).count(), 0);
  await assert.rejects(readFile(join(repository, 'src/generated.ts'), 'utf8'), { code: 'ENOENT' });
  assert.equal(await page.getByRole('tab', { name: /^App\.tsx/ }).count(), 1);
  report.checks.push(
    'project file creation rejects overwrites; confirmed deletion removes the real file and its tab while retaining unrelated unsaved edits'
  );
  assert.ok(await page.locator('.agent-input-composer:visible').isVisible());
  report.checks.push(
    'project tree stays inside workspace tabs; the global sidebar retains project/session navigation through file opens, edits and mutations'
  );
  // Rename a folder containing an unsaved editor, then drag it and save at the new path.
  await projectTree.getByText('src', { exact: true }).click({ button: 'right' });
  await page.getByRole('menuitem', { name: '新建文件夹', exact: true }).click();
  await page.getByRole('textbox', { name: '文件夹名称' }).fill('archive');
  await page.getByRole('dialog').getByRole('button', { name: '创建', exact: true }).click();
  await page.getByRole('dialog').waitFor({ state: 'hidden' });
  await projectTree.getByText('archive', { exact: true }).waitFor();
  await projectTree.getByText('components', { exact: true }).click({ button: 'right' });
  await page.getByRole('menuitem', { name: '重命名', exact: true }).click();
  await page.getByRole('textbox', { name: '新名称' }).fill('ui');
  await page.getByRole('dialog').getByRole('button', { name: '重命名', exact: true }).click();
  await page.getByRole('dialog').waitFor({ state: 'hidden' });
  await projectTree.getByText('ui', { exact: true }).waitFor();
  await page.getByRole('tab', { name: /^App\.tsx/ }).click();
  await page
    .locator('.workspace-file-editor:visible .monaco-editor')
    .getByText('Unsaved', { exact: false })
    .waitFor();
  assert.equal(
    await readFile(join(repository, 'src/ui/App.tsx'), 'utf8'),
    'export const App = () => <main>Hello</main>;\n'
  );
  await page.waitForFunction(
    () =>
      globalThis.document.querySelector('.sess-tabs .file-navigator')?.getAttribute('aria-busy') ===
      'false'
  );
  await page.waitForLoadState('networkidle');
  await page.evaluate(() => {
    globalThis.__fileDragEvents = [];
    for (const kind of ['dragstart', 'dragover', 'drop', 'dragend']) {
      globalThis.document.addEventListener(
        kind,
        (event) => {
          queueMicrotask(() =>
            globalThis.__fileDragEvents.push({
              kind,
              prevented: event.defaultPrevented,
              target: event.target.closest('[data-file-key]')?.dataset.fileKey,
              busy: globalThis.document
                .querySelector('.sess-tabs .file-navigator')
                ?.getAttribute('aria-busy')
            })
          );
        },
        true
      );
    }
  });
  await projectTree
    .getByText('ui', { exact: true })
    .dragTo(projectTree.getByText('archive', { exact: true }));
  report.folderDrag = await page.evaluate(() => globalThis.__fileDragEvents);

  await page.waitForFunction(() =>
    [...globalThis.document.querySelectorAll('[data-tab-key]')].some((element) =>
      element.getAttribute('data-tab-key').endsWith(':src/archive/ui/App.tsx')
    )
  );
  await page.getByRole('tab', { name: /^App\.tsx/ }).click();
  await page
    .locator('.workspace-file-editor:visible .monaco-editor')
    .getByText('Unsaved', { exact: false })
    .waitFor();
  await page.getByRole('button', { name: '保存', exact: true }).click();
  await page.waitForFunction(
    () =>
      !globalThis.document.querySelector(
        '[data-tab-key$=":src/archive/ui/App.tsx"][data-dirty="true"]'
      )
  );
  assert.equal(
    await readFile(join(repository, 'src/archive/ui/App.tsx'), 'utf8'),
    'export const App = () => <main>Unsaved</main>;'
  );
  await page.screenshot({ path: join(evidence, 'project-folder-move-and-editor.png') });
  report.checks.push(
    'folder create, rename and drag move update real paths and preserve an unsaved editor; save writes only the new path'
  );
  // Cut/paste the directory with a new unsaved editor draft, using the same move authority.
  await page.locator('.workspace-file-editor:visible .monaco-editor').click();
  await page.keyboard.press('ControlOrMeta+A');
  await page.keyboard.type('export const App = () => <main>Clipboard draft</main>;');
  await page.locator('[data-tab-key$=":src/archive/ui/App.tsx"][data-dirty="true"]').waitFor();
  await projectTree.locator('[data-file-key="src/archive/ui"]').click({ button: 'right' });
  await page.getByRole('menuitem', { name: /剪切/ }).click();
  await page.getByText('已剪切 ui', { exact: true }).waitFor();
  assert.equal(
    await projectTree.locator('[data-file-key="src/archive/ui"]').getAttribute('data-file-cut'),
    'true'
  );
  await page.getByRole('menu').waitFor({ state: 'hidden' });
  await page.screenshot({ path: join(evidence, 'project-cut-folder.png'), animations: 'disabled' });
  await page.emulateMedia({ colorScheme: 'dark' });
  await page.screenshot({
    path: join(evidence, 'project-cut-folder-dark.png'),
    animations: 'disabled'
  });
  await page.emulateMedia({ colorScheme: 'light' });
  await projectTree.focus();
  await projectTree.press('Escape');
  await page.getByText('已剪切 ui', { exact: true }).waitFor({ state: 'hidden' });
  assert.equal(
    await readFile(join(repository, 'src/archive/ui/App.tsx'), 'utf8'),
    'export const App = () => <main>Unsaved</main>;'
  );
  await projectTree.press('ControlOrMeta+X');
  await page.getByText('已剪切 ui', { exact: true }).waitFor();
  await projectTree.locator('[data-file-key="src"]').click({ button: 'right' });
  await page.getByRole('menuitem', { name: /粘贴/ }).click();
  await page.waitForFunction(() =>
    [...globalThis.document.querySelectorAll('[data-tab-key]')].some((element) =>
      element.getAttribute('data-tab-key').endsWith(':src/ui/App.tsx')
    )
  );
  await page.getByText('已剪切 ui', { exact: true }).waitFor({ state: 'hidden' });
  await page
    .locator('.workspace-file-editor:visible .monaco-editor')
    .getByText('Clipboard draft', { exact: false })
    .waitFor();
  await page.getByRole('button', { name: '保存', exact: true }).click();
  await page.waitForFunction(
    () => !globalThis.document.querySelector('[data-tab-key$=":src/ui/App.tsx"][data-dirty="true"]')
  );
  assert.equal(
    await readFile(join(repository, 'src/ui/App.tsx'), 'utf8'),
    'export const App = () => <main>Clipboard draft</main>;'
  );
  await assert.rejects(readFile(join(repository, 'src/archive/ui/App.tsx'), 'utf8'), {
    code: 'ENOENT'
  });
  report.checks.push(
    'directory cut/paste supports keyboard, context menu and Escape; preserves the unsaved tab, clears cut state, and saves only at the moved path'
  );
  // Copy the saved directory while its original editor has a distinct unsaved draft.
  await mkdir(join(repository, 'src/ui/empty'));
  await page.locator('.workspace-file-editor:visible .monaco-editor').click();
  await page.keyboard.press('ControlOrMeta+A');
  await page.keyboard.type('export const App = () => <main>Original unsaved copy</main>;');
  await page.locator('[data-tab-key$=":src/ui/App.tsx"][data-dirty="true"]').waitFor();
  await projectTree.locator('[data-file-key="src/ui"]').click({ button: 'right' });
  await page.getByRole('menuitem', { name: '复制', exact: true }).click();
  await page.getByText('已复制 ui（已保存内容）', { exact: true }).waitFor();
  await projectTree.locator('[data-file-key="src/archive"]').click({ button: 'right' });
  await page.getByRole('menuitem', { name: /粘贴/ }).click();
  await projectTree.locator('[data-file-key="src/archive/ui"]').waitFor();
  assert.equal(
    await readFile(join(repository, 'src/archive/ui/App.tsx'), 'utf8'),
    'export const App = () => <main>Clipboard draft</main>;'
  );
  assert.equal(
    await readFile(join(repository, 'src/ui/App.tsx'), 'utf8'),
    'export const App = () => <main>Clipboard draft</main>;'
  );
  assert.deepEqual(await readdir(join(repository, 'src/archive/ui/empty')), []);
  await page
    .locator('.workspace-file-editor:visible .monaco-editor')
    .getByText('Original unsaved copy', { exact: false })
    .waitFor();
  assert.equal(
    await page.locator('[data-tab-key$=":src/ui/App.tsx"][data-dirty="true"]').count(),
    1
  );
  await page.screenshot({
    path: join(evidence, 'project-copy-folder.png'),
    animations: 'disabled'
  });
  report.checks.push(
    'project directory copy preserves saved bytes and empty directories while leaving the source editor draft and tab untouched'
  );
  await projectTree.locator('[data-file-key="src/ui/App.tsx"]').click();
  await projectTree.press('ControlOrMeta+C');
  await page.getByText('已复制 App.tsx（已保存内容）', { exact: true }).waitFor();
  await projectTree.press('ControlOrMeta+V');
  await page.getByRole('textbox', { name: '副本名称' }).fill('Backup.tsx');
  await page.getByRole('dialog').getByRole('button', { name: '复制', exact: true }).click();
  await page.getByRole('dialog').waitFor({ state: 'hidden' });
  await projectTree.locator('[data-file-key="src/ui/Backup.tsx"]').waitFor();
  assert.equal(
    await readFile(join(repository, 'src/ui/Backup.tsx'), 'utf8'),
    'export const App = () => <main>Clipboard draft</main>;'
  );
  await projectTree.press('Escape');
  await page
    .getByText('已复制 App.tsx（已保存内容）', { exact: true })
    .waitFor({ state: 'hidden' });
  await projectTree.locator('[data-file-key="src/ui/Backup.tsx"]').click({ button: 'right' });
  await page.getByRole('menuitem', { name: '删除文件', exact: true }).click();
  await page.getByRole('dialog').getByRole('button', { name: '删除', exact: true }).click();
  await page.getByRole('dialog').waitFor({ state: 'hidden' });
  await projectTree.locator('[data-file-key="src/ui/Backup.tsx"]').waitFor({ state: 'hidden' });
  await rm(join(repository, 'src/ui/empty'), { recursive: true });
  report.checks.push(
    'same-directory keyboard paste names a separate file and Escape clears copy state; copy never saves or moves the original draft'
  );
  // Return the fixture to its original structure for the separate Git review checks.
  // Tab paths update before asynchronous directory refresh finishes. Target the moved row,
  // not the identically named exiting row at src/archive/ui.
  await projectTree.locator('[data-file-key="src/ui"]').click({ button: 'right' });
  await page.getByRole('menuitem', { name: '重命名', exact: true }).click();
  await page.getByRole('textbox', { name: '新名称' }).fill('components');
  await page.getByRole('dialog').getByRole('button', { name: '重命名', exact: true }).click();
  await page.getByRole('dialog').waitFor({ state: 'hidden' });
  await projectTree.getByText('archive', { exact: true }).click({ button: 'right' });
  await page.getByRole('menuitem', { name: '删除文件夹', exact: true }).click();
  await page.getByRole('dialog').getByRole('button', { name: '删除', exact: true }).click();
  await page.getByRole('dialog').waitFor({ state: 'hidden' });
  await projectTree.getByText('archive', { exact: true }).waitFor({ state: 'hidden' });
  await writeFile(
    join(repository, 'src/components/App.tsx'),
    'export const App = () => <main>Hello</main>;\n'
  );
  await projectTree.getByText('hello.txt', { exact: true }).click({ button: 'right' });
  await page.getByRole('menuitem', { name: '源代码管理', exact: true }).click();
  const changesTree = page.getByRole('tree', { name: 'Git 变更文件' });
  await changesTree
    .getByRole('treeitem', { name: '未跟踪: src', exact: true })
    .getByText('src', { exact: true })
    .click();
  await changesTree
    .getByRole('treeitem', { name: '未跟踪: src/components', exact: true })
    .getByText('components', { exact: true })
    .click();
  await changesTree
    .getByRole('treeitem', { name: '未跟踪: src/components/App.tsx', exact: true })
    .getByText('App.tsx', { exact: true })
    .click();
  await page
    .locator('.project-diff')
    .getByText('export const App = () => <main>Hello</main>;', { exact: false })
    .waitFor();
  await page.locator('.project-diff [data-diff-type]').waitFor();
  await changesTree
    .getByRole('treeitem', { name: '已暂存: new-code.ts', exact: true })
    .getByText('new-code.ts', { exact: true })
    .click();
  await page
    .locator('.project-diff')
    .getByText('export const answer = 42;', { exact: false })
    .waitFor();
  await page.locator('.project-diff [data-diff-type]').waitFor();
  await page.getByRole('button', { name: '刷新Git 变更文件', exact: true }).click();
  await page
    .locator('.project-diff')
    .getByText('export const answer = 42;', { exact: false })
    .waitFor();
  await changesTree
    .getByRole('treeitem', { name: '未跟踪: src/components/App.tsx', exact: true })
    .waitFor();
  await changesTree
    .getByRole('treeitem', { name: '未暂存: hello.txt', exact: true })
    .getByText('hello.txt', { exact: true })
    .click();
  await page.locator('.project-diff').getByText('after', { exact: false }).waitFor();
  await writeFile(join(repository, 'hello.txt'), 'external change\n');
  await page.locator('.project-diff').getByText('external change', { exact: false }).waitFor();
  await writeFile(join(repository, 'hello.txt'), 'after\n');
  await page
    .locator('.project-diff')
    .getByText('external change', { exact: false })
    .waitFor({ state: 'hidden' });
  await page.locator('.project-diff').getByText('after', { exact: false }).waitFor();
  report.checks.push(
    'an external file edit refreshes the currently selected Git diff without a manual refresh'
  );
  await page.getByRole('button', { name: '并排查看', exact: true }).click();
  await page.locator('.project-diff[data-layout="split"] [data-diff-type="split"]').waitFor();
  await page.screenshot({ path: join(evidence, 'project-changes-tree.png') });
  report.checks.push(
    'Git review separates staged, unstaged and untracked directory trees, reads the matching real diff and preserves expanded branches on refresh'
  );
  await page.getByRole('button', { name: '暂存文件：hello.txt', exact: true }).click();
  await changesTree.getByRole('treeitem', { name: '已暂存: hello.txt', exact: true }).hover();
  await page.getByRole('button', { name: '取消暂存文件：hello.txt', exact: true }).waitFor();
  assert.equal((await git('show', ':hello.txt')).stdout, 'after\n');
  assert.equal((await git('show', ':new-code.ts')).stdout, 'export const answer = 42;\n');
  assert.equal(await readFile(join(repository, 'hello.txt'), 'utf8'), 'after\n');
  await page.getByRole('button', { name: '取消暂存文件：hello.txt', exact: true }).click();
  await changesTree.getByRole('treeitem', { name: '未暂存: hello.txt', exact: true }).hover();
  await page.getByRole('button', { name: '暂存文件：hello.txt', exact: true }).waitFor();
  assert.equal((await git('show', ':hello.txt')).stdout, 'before\n');
  await changesTree.getByRole('treeitem', { name: '未跟踪: src', exact: true }).hover();
  await page.getByRole('button', { name: '暂存此组变更：src', exact: true }).click();
  await changesTree.getByRole('treeitem', { name: '已暂存: src', exact: true }).hover();
  await page.getByRole('button', { name: '取消暂存此组变更：src', exact: true }).waitFor();
  assert.match((await git('show', ':src/components/App.tsx')).stdout, /Hello/);
  await page.getByRole('button', { name: '取消暂存此组变更：src', exact: true }).click();
  await changesTree.getByRole('treeitem', { name: '未跟踪: src', exact: true }).hover();
  await page.getByRole('button', { name: '暂存此组变更：src', exact: true }).waitFor();
  assert.equal((await git('show', ':new-code.ts')).stdout, 'export const answer = 42;\n');
  await page.waitForFunction(
    () => !globalThis.document.querySelector('[aria-label="暂存文件：hello.txt"]')?.disabled
  );
  await changesTree.getByRole('treeitem', { name: '未暂存: hello.txt', exact: true }).hover();
  await page.screenshot({ path: join(evidence, 'project-git-index-actions.png') });
  report.checks.push(
    'Real Git stage/unstage from file and folder rows preserves working files and unrelated staged entries'
  );
  await page.getByRole('button', { name: '提交', exact: true }).click();
  const commitDialog = page.getByRole('dialog', { name: '提交到 main', exact: true });
  await commitDialog.waitFor();
  await commitDialog.getByText('new-code.ts', { exact: true }).waitFor();
  await commitDialog.getByLabel('提交说明', { exact: true }).fill('保存新增代码');
  await commitDialog.getByRole('button', { name: '修改提交身份', exact: true }).click();
  await commitDialog.getByLabel('提交者姓名', { exact: true }).fill('Acceptance');
  await commitDialog.getByLabel('提交者邮箱', { exact: true }).fill('test@example.invalid');
  await commitDialog.getByRole('button', { name: '完成身份编辑', exact: true }).click();
  await page.waitForFunction(
    () => !globalThis.document.querySelector('[aria-label="提交已暂存内容"]')?.disabled
  );
  const commitAction = commitDialog.getByRole('button', { name: '提交已暂存内容', exact: true });
  await commitAction.hover();
  await commitAction.evaluate(async (element) => {
    await Promise.all(
      element.getAnimations().map((animation) => animation.finished.catch(() => {}))
    );
  });
  report.commitAction = await commitAction.evaluate((element) => ({
    disabled: element.disabled,
    color: globalThis.getComputedStyle(element).color,
    opacity: globalThis.getComputedStyle(element).opacity
  }));
  assert.equal(report.commitAction.disabled, false);
  await page.screenshot({ path: join(evidence, 'project-git-commit-preview.png') });
  await commitDialog.getByRole('button', { name: '提交已暂存内容', exact: true }).click();
  await commitDialog.waitFor({ state: 'hidden' });
  assert.equal((await git('log', '-1', '--format=%s')).stdout.trim(), '保存新增代码');
  assert.equal((await git('show', 'HEAD:new-code.ts')).stdout, 'export const answer = 42;\n');
  assert.equal((await git('show', 'HEAD:hello.txt')).stdout, 'before\n');
  assert.equal(await readFile(join(repository, 'hello.txt'), 'utf8'), 'after\n');
  assert.equal((await git('rev-list', '--count', 'HEAD')).stdout.trim(), '2');
  report.checks.push(
    'Commit preview shows the actual staged scope and identity; real commit leaves unstaged working edits untouched'
  );
  await page.getByRole('button', { name: '切换分支', exact: true }).click();
  const branchDialog = page.getByRole('dialog', { name: '切换分支', exact: true });
  await branchDialog.getByRole('button', { name: '切换到 main', exact: true }).waitFor();
  await branchDialog.getByLabel('搜索或创建分支').fill('feature/browser');
  await branchDialog.getByRole('button', { name: /创建并切换到/ }).click();
  await branchDialog.waitFor({ state: 'hidden' });
  assert.equal((await git('symbolic-ref', '--short', 'HEAD')).stdout.trim(), 'feature/browser');
  assert.equal(await readFile(join(repository, 'hello.txt'), 'utf8'), 'after\n');
  await page.getByRole('tab', { name: 'hello.txt', exact: true }).click();
  await page.locator('.workspace-file-editor:visible .monaco-editor').click();
  await page.keyboard.press('ControlOrMeta+A');
  await page.keyboard.type('draft survives branch checkout');
  await page
    .locator('[data-tab-key][data-dirty="true"]')
    .filter({ has: page.getByRole('tab', { name: /^hello\.txt/ }) })
    .waitFor();
  await page.getByRole('tab', { name: '源代码管理', exact: true }).click();
  await page.getByRole('button', { name: '切换分支', exact: true }).click();
  await branchDialog.getByRole('button', { name: '切换到 main', exact: true }).waitFor();
  await page.screenshot({ path: join(evidence, 'project-git-branches.png') });
  await branchDialog.getByRole('button', { name: '切换到 main', exact: true }).click();
  await branchDialog.waitFor({ state: 'hidden' });
  assert.equal((await git('symbolic-ref', '--short', 'HEAD')).stdout.trim(), 'main');
  await page.getByRole('tab', { name: /^hello\.txt/ }).click();
  await page
    .locator('.workspace-file-editor:visible .monaco-editor')
    .getByText('draft survives branch checkout', { exact: false })
    .waitFor();
  const targetTree = join(root, 'branch-target');
  await git('worktree', 'add', '-b', 'target', targetTree);
  await writeFile(join(targetTree, 'hello.txt'), 'target branch content\n');
  await promisify(execFile)('git', ['-C', targetTree, 'add', 'hello.txt']);
  await promisify(execFile)('git', [
    '-C',
    targetTree,
    '-c',
    'user.name=Acceptance',
    '-c',
    'user.email=test@example.invalid',
    'commit',
    '-qm',
    'target content'
  ]);
  await git('worktree', 'remove', targetTree);
  await page.getByRole('tab', { name: '源代码管理', exact: true }).click();
  await page.getByRole('button', { name: '切换分支', exact: true }).click();
  await branchDialog.getByRole('button', { name: '切换到 target', exact: true }).click();
  await branchDialog.getByRole('alert').filter({ hasText: '覆盖已有文件' }).waitFor();
  assert.equal((await git('symbolic-ref', '--short', 'HEAD')).stdout.trim(), 'main');
  assert.equal(await readFile(join(repository, 'hello.txt'), 'utf8'), 'after\n');
  await writeFile(join(repository, 'hello.txt'), 'before\n');
  await branchDialog.getByRole('button', { name: '刷新分支', exact: true }).click();
  await branchDialog.getByRole('button', { name: '切换到 target', exact: true }).click();
  await branchDialog.waitFor({ state: 'hidden' });
  assert.equal(await readFile(join(repository, 'hello.txt'), 'utf8'), 'target branch content\n');
  await page.getByRole('tab', { name: /^hello\.txt/ }).click();
  await page
    .locator('.workspace-file-editor:visible .monaco-editor')
    .getByText('draft survives branch checkout', { exact: false })
    .waitFor();
  await page
    .locator('.workspace-file-editor:visible')
    .getByText('文件已有更新，未保存的修改已保留。请对照最新内容后继续。', { exact: true })
    .waitFor();
  await page.screenshot({ path: join(evidence, 'project-branch-draft-preserved.png') });
  report.checks.push(
    'Branch creation/switch uses real Git, refuses overwrites, retains open tabs and unsaved drafts, and reports updated file baselines after checkout'
  );
  assert.ok(await history.getByRole('link', { name: '新会话', exact: true }).isVisible());
  await page.getByRole('tab', { name: / · 文件$/ }).click();
  await projectTree.waitFor();
  await page.setViewportSize({ width: 390, height: 844 });
  await page
    .locator('.sess-tabs:visible')
    .getByRole('button', { name: '浏览文件', exact: true })
    .click();
  const fileDrawer = page.getByRole('dialog');
  await fileDrawer.getByRole('tree', { name: '项目文件' }).waitFor();
  await page.screenshot({ path: join(evidence, 'project-files-mobile-tab.png') });
  await fileDrawer.getByText('hello.txt', { exact: true }).click();
  await fileDrawer.waitFor({ state: 'hidden' });
  await page.setViewportSize({ width: 1512, height: 982 });
  assert.ok(await history.getByRole('link', { name: '新会话', exact: true }).isVisible());
  report.checks.push(
    'project files reopen from their retained tab; compact file navigation opens inside the workspace flow and desktop project/session navigation returns unchanged'
  );
  const sourceProjectId = new URL(page.url()).searchParams.get('project');
  assert.ok(sourceProjectId);
  const sourceProject = (
    await (await context.request.get(`${origin}/api/v1/projects/${sourceProjectId}`)).json()
  ).project;
  const copyTarget = (
    await post('/api/v1/projects', {
      name: '跨项目复制验收',
      commandKey: 'cross-project-copy-target'
    })
  ).project;
  await page.evaluate(() =>
    globalThis.window.dispatchEvent(new globalThis.Event('keeco-projects-changed'))
  );
  await projectTree
    .getByRole('treeitem', { name: 'hello.txt', exact: true })
    .click({ button: 'right' });
  await page.getByRole('menuitem', { name: '复制', exact: true }).click();
  await page.getByText('已复制 hello.txt（已保存内容）', { exact: true }).waitFor();
  await page.getByRole('button', { name: '选择项目', exact: true }).click();
  await page
    .locator('.sess-project-picker:visible')
    .getByRole('button', { name: '跨项目复制验收', exact: true })
    .click();
  await page.waitForURL((url) => url.searchParams.get('project') === copyTarget.id);
  await page.getByRole('tab', { name: '文件', exact: true }).click();
  await page.getByText('已复制 hello.txt（已保存内容）', { exact: true }).waitFor();
  await page
    .locator('.sess-tabs:visible .file-navigator-viewport:visible')
    .click({ button: 'right', position: { x: 8, y: 8 } });
  await page.getByRole('menuitem', { name: /粘贴/ }).click();
  await page.getByRole('treeitem', { name: 'hello.txt', exact: true }).waitFor();
  const transferred = await context.request.get(
    `${origin}/api/v1/projects/${copyTarget.id}/files/entry?path=hello.txt`
  );
  assert.equal(transferred.status(), 200);
  assert.equal((await transferred.json()).text, 'target branch content\n');
  assert.equal(await readFile(join(repository, 'hello.txt'), 'utf8'), 'target branch content\n');
  assert.ok(await history.getByRole('link', { name: '新会话', exact: true }).isVisible());
  await page.screenshot({
    path: join(evidence, 'project-copy-between-projects.png'),
    animations: 'disabled'
  });
  await page.getByRole('button', { name: '取消复制', exact: true }).click();
  await page.getByRole('button', { name: '选择项目', exact: true }).click();
  await page
    .locator('.sess-project-picker:visible')
    .getByRole('button', { name: sourceProject.name, exact: true })
    .click();
  await page.waitForURL((url) => url.searchParams.get('project') === sourceProjectId);
  report.checks.push(
    'copy survives real project navigation and creates saved source content in another project through the real API; source disk and global project/session navigation remain intact'
  );
  // Recovery rendering uses explicit API fixtures in this isolated browser.
  // Real authorization/CAS/container recovery is covered by project-workspace.pg.test.ts.
  let recoveryEntries = [
    { path: 'results', kind: 'directory', size: 0, reason: '项目目录在执行期间已移动' },
    { path: 'results/answer.ts', kind: 'file', size: 25, reason: '项目内容在执行期间已变化' }
  ];
  const recoveryRequests = [];
  await page.route(/\/api\/v1\/projects\/[^/]+\/workspace\/recovery(?:[/?].*)?$/, async (route) => {
    const url = new URL(route.request().url());
    const body = {
      available: true,
      revision: 'a'.repeat(64),
      entries: recoveryEntries,
      truncated: false
    };
    if (url.pathname.endsWith('/entry')) {
      const entry = recoveryEntries.find((item) => item.path === url.searchParams.get('path'));
      return route.fulfill({
        json: {
          revision: body.revision,
          entry,
          execution: {
            text: entry?.kind === 'file' ? 'export const answer = 42;\n' : null,
            truncated: false
          },
          current:
            entry?.kind === 'file'
              ? { text: 'export const answer = 7;\n', version: 3, truncated: false }
              : null
        }
      });
    }
    if (url.pathname.endsWith('/resolve')) {
      const input = route.request().postDataJSON();
      recoveryRequests.push(input);
      recoveryEntries = recoveryEntries.filter((item) => item.path !== input.path);
      return route.fulfill({ json: { ...body, entries: recoveryEntries } });
    }
    return route.fulfill({ json: body });
  });
  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.getByRole('tab', { name: '文件', exact: true }).click();
  await page
    .locator('.project-recovery-notice:visible')
    .getByRole('button', { name: '同步冲突', exact: true })
    .click();
  const recoveryDialog = page.getByRole('dialog', { name: '同步冲突' });
  await recoveryDialog.getByRole('treeitem', { name: 'results', exact: true }).click();
  await recoveryDialog.getByText('answer.ts', { exact: true }).click();
  await recoveryDialog.locator('diffs-container').waitFor();
  await page.screenshot({
    path: join(evidence, 'project-sync-recovery.png'),
    animations: 'disabled'
  });
  await recoveryDialog.locator('.ant-modal-close').click();
  await recoveryDialog.waitFor({ state: 'hidden' });
  await page.setViewportSize({ width: 390, height: 844 });
  await page
    .locator('.sess-tabs:visible')
    .getByRole('button', { name: '浏览文件', exact: true })
    .click();
  await page
    .locator('.project-recovery-notice:visible')
    .getByRole('button', { name: '同步冲突', exact: true })
    .click();
  await recoveryDialog.getByRole('treeitem', { name: 'results', exact: true }).click();
  await recoveryDialog.getByText('answer.ts', { exact: true }).click();
  await recoveryDialog.locator('diffs-container').waitFor();
  await page.screenshot({
    path: join(evidence, 'project-sync-recovery-mobile.png'),
    animations: 'disabled'
  });
  assert.ok(
    await recoveryDialog.evaluate((element) => {
      const box = element.getBoundingClientRect();
      return box.x >= 0 && box.right <= globalThis.innerWidth + 1;
    })
  );
  await recoveryDialog.locator('.ant-modal-close').click();
  await recoveryDialog.waitFor({ state: 'hidden' });
  await page.setViewportSize({ width: 1512, height: 982 });
  await page
    .locator('.project-recovery-notice:visible')
    .getByRole('button', { name: '同步冲突', exact: true })
    .click();
  await recoveryDialog.getByRole('treeitem', { name: 'results', exact: true }).click();
  await recoveryDialog.getByText('answer.ts', { exact: true }).click();
  await recoveryDialog.getByRole('button', { name: '另存副本', exact: true }).click();
  await recoveryDialog.getByRole('textbox', { name: '副本路径' }).fill('saved/answer.ts');
  await recoveryDialog.getByRole('button', { name: '确认另存', exact: true }).click();
  await recoveryDialog.getByText('此项已处理，请继续核对剩余结果。').waitFor();
  assert.deepEqual(recoveryRequests, [
    {
      path: 'results/answer.ts',
      revision: 'a'.repeat(64),
      action: 'save-copy',
      destination: 'saved/answer.ts'
    }
  ]);
  report.checks.push(
    'Explicit recovery API fixtures render the shared tree and highlighted comparison in the project tab, fit mobile, and require a named copy decision; real server behavior is tested separately in the isolated PostgreSQL/container suite'
  );
  assert.deepEqual(errors, []);
  assert.deepEqual(
    report.uiWarnings.filter(({ text }) => /same key|rc-virtual-list/.test(text)),
    [],
    'file navigation must not produce duplicate identities or scroll to missing nodes'
  );
  report.passed = true;
} catch (error) {
  report.error = error instanceof Error ? error.stack : String(error);
  const failedPage = browser?.contexts()[0]?.pages()[0];
  if (failedPage)
    await failedPage.screenshot({ path: join(evidence, 'failure.png') }).catch(() => {});
  process.exitCode = 1;
} finally {
  await browser?.close();
  await host?.close();
  await vite?.close();
  await rm(root, { recursive: true, force: true });
  report.cleaned = true;
  await writeFile(join(evidence, 'report.json'), JSON.stringify(report, null, 2));
  console.log(JSON.stringify(report, null, 2));
}
