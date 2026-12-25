/* global document, window */
import { mkdtemp, mkdir, writeFile, rm, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { resolve, join } from 'node:path';
import { createRequire } from 'node:module';
import { randomBytes } from 'node:crypto';
import assert from 'node:assert/strict';
import Fastify from 'fastify';
import { chromium } from 'playwright';
import { Context } from '@keeco/cordis';
import { SqliteDatabase } from '@keeco/storage/local';
import { newEntityId } from '@keeco/ids';
import { ensureTestLocalOwner } from '../../tests/helpers/local-owner.ts';
import { pluginTool } from '../lib/plugin-tools.mjs';
const { openWhiteboard, mountWhiteboards, whiteboardTools } = await pluginTool('whiteboard.host');

const output = resolve('.local/whiteboard-acceptance');
await mkdir(output, { recursive: true });
const data = await mkdtemp(join(tmpdir(), 'keeco-whiteboard-acceptance-'));
const fixture = await mkdtemp(resolve('.local/whiteboard-ui-'));
const require = createRequire(resolve('src/client/package.json'));
const { createServer } = await import(require.resolve('vite'));
const react = (await import(require.resolve('@vitejs/plugin-react'))).default;
const sessionId = newEntityId();
const cookie = `keeco_whiteboard_acceptance=${randomBytes(32).toString('hex')}`;
let db, fiber, app, vite, browser, page;
const checks = [];
const errors = [];
const externalRequests = new Set();
const report = {
  checks,
  errors,
  passed: false,
  cleaned: false,
  limits: [
    'Uses the real editor, API, Cordis service and tool contributions with an isolated identity; no real LLM or physical pen/IME.',
    'PDF is rendered from the same printable document in Chromium; native system print dialog is not automated.'
  ]
};
try {
  db = await SqliteDatabase.open(join(data, 'board.sqlite'));
  const { ownerId } = await ensureTestLocalOwner(db);
  const root = new Context();
  fiber = root.plugin(await openWhiteboard(db));
  await fiber;
  app = Fastify();
  mountWhiteboards(
    app,
    () => root.whiteboard,
    (request) => (request.headers.cookie === cookie ? ownerId : undefined),
    async (_request, id) => {
      assert.equal(id, sessionId);
    }
  );
  const apiAddress = await app.listen({ host: '127.0.0.1', port: 0 });
  const client = resolve('src/client');
  const entry = join(fixture, 'entry.tsx');
  await writeFile(
    entry,
    `import React, {useState,useCallback} from 'react';import{createRoot}from'react-dom/client';import{WhiteboardSurface,WhiteboardDialog,useWhiteboardCommands}from'@keeco/plugins/whiteboard/client';import{AgentInputComposer}from'@keeco/components/advanced/AgentInputComposer';
    function DialogHarness(){const[board,setBoard]=useState();const[value,setValue]=useState('保留我的需求');const[files,setFiles]=useState([]);const plugin=useWhiteboardCommands({enabled:true,scope:'dialog-test',onOpen:b=>{setBoard(b);window.__dialogBoard=b.id},onError:e=>{throw Error(e)}});return <><AgentInputComposer value={value} onValueChange={setValue} onSubmit={()=>{window.__submitted=true}} commands={plugin.commands} features={{files:false,agents:false,quickCommands:false,runtimeModes:false}}/>{board&&<WhiteboardDialog boardId={board.id} onClose={()=>setBoard(undefined)} onAsk={(text,files)=>{setFiles(files??[])}}/>}<output aria-label="草图附件">{files.map(f=>f.name).join(',')}</output></>}
    function App(){const[dialogMode,setDialogMode]=useState(false);window.__dialog=()=>setDialogMode(true);const[id,setId]=useState();const[asked,setAsked]=useState('');const[sid,setSid]=useState('${sessionId}');window.__newDraft=()=>setSid(undefined);const guard=useCallback((key,g)=>{window.__guard=g},[]);if(dialogMode)return <DialogHarness/>;return <div style={{height:'100vh',display:'flex',flexDirection:'column'}}><div role="tablist" style={{padding:10,borderBottom:'1px solid #ddd'}}>工作区 / 白板</div><div style={{flex:1,minHeight:0}}><WhiteboardSurface boardId={id} tabKey={'whiteboard:'+id} sessionId={sid} onOpen={(id)=>{setId(id);window.__boardId=id}} onAsk={(text,files)=>{setAsked(text);window.__fileSizes=files?.map(f=>f.size)}} registerGuard={guard}/></div><output style={{padding:12,fontSize:12,borderTop:'1px solid #ddd'}}>{asked}</output></div>}createRoot(document.getElementById('root')).render(<App/>);`
  );
  const html = `<html><head><meta charset="utf-8"><style>body{margin:0;font-family:system-ui}*{box-sizing:border-box}</style></head><body><div id="root"></div><script type="module" src="/@fs/${entry}"></script></body></html>`;
  vite = await createServer({
    configFile: false,
    root: client,
    cacheDir: join(fixture, 'vite-cache'),
    plugins: [
      react(),
      {
        name: 'isolated-whiteboard-entry',
        configureServer(server) {
          server.middlewares.use('/__whiteboard', async (_req, res) => {
            res.setHeader('Content-Type', 'text/html');
            res.end(await server.transformIndexHtml('/__whiteboard', html));
          });
        }
      }
    ],
    optimizeDeps: {
      entries: [entry],
      include: ['@noble/hashes/sha2.js', '@noble/hashes/utils.js']
    },
    resolve: {
      dedupe: ['react', 'react-dom'],
      alias: [
        { find: /^@keeco\/components\/(.+)$/, replacement: `${client}/components/$1` },
        { find: '@keeco/components', replacement: `${client}/components/index.ts` },
        ...[
          'api',
          'auth',
          'branding',
          'domain',
          'hooks',
          'sandbox',
          'shell',
          'telemetry',
          'theme'
        ].map((name) => ({
          find: new RegExp(`^@keeco/shared/${name}$`),
          replacement: `${client}/shared/${name}/index.ts`
        })),
        {
          find: '@keeco/shared/branding/provider',
          replacement: `${client}/shared/branding/provider/index.ts`
        },
        { find: /^@keeco\/shared\/(.+)$/, replacement: `${client}/shared/$1` }
      ]
    },
    server: {
      host: '127.0.0.1',
      port: 0,
      fs: { allow: [resolve('.')] },
      proxy: { '/api': { target: apiAddress, changeOrigin: false } }
    }
  });
  await vite.listen();
  const address = vite.resolvedUrls.local[0].replace(/\/$/, '');
  browser = await chromium.launch({ headless: true });
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  await context.addCookies([
    { name: 'keeco_whiteboard_acceptance', value: cookie.split('=')[1], url: address }
  ]);
  page = await context.newPage();
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('console', (message) => {
    if (message.type() === 'error' && !message.text().startsWith('Failed to load resource:'))
      errors.push(message.text());
  });
  page.on('request', (request) => {
    const url = new URL(request.url());
    if (
      url.protocol.startsWith('http') &&
      url.hostname !== '127.0.0.1' &&
      url.hostname !== 'localhost'
    )
      externalRequests.add(url.origin);
  });
  await page.goto(`${address}/__whiteboard`);
  await page.getByRole('button', { name: '新建白板', exact: true }).click();
  const canvas = page.getByRole('application', { name: '无限白板' });
  await canvas.waitFor();
  assert.equal(await page.getByText('从一个想法开始').count(), 0);
  assert.equal(await canvas.locator('.layer-ui__wrapper').isVisible(), false);
  assert.equal(await canvas.getAttribute('data-engine'), 'excalidraw');
  await page.screenshot({ path: join(output, 'blank.png') });
  const rect = await canvas.boundingBox();
  const stroke = async (tool, x, y, dx, dy) => {
    if (tool === '矩形') {
      await page.getByRole('button', { name: '图形与图片' }).click();
      await page.getByRole('menuitem', { name: tool, exact: true }).click();
    } else await page.getByRole('button', { name: tool, exact: true }).click();
    const saved = page.waitForResponse(
      (r) => r.request().method() === 'POST' && /\/whiteboards\/[^/]+$/.test(r.url())
    );
    await page.mouse.move(rect.x + x, rect.y + y);
    await page.mouse.down();
    await page.mouse.move(rect.x + x + dx, rect.y + y + dy, { steps: 15 });
    await page.mouse.up();
    assert.equal((await saved).status(), 200);
    await page.getByRole('status', { name: '已保存', exact: true }).waitFor({ state: 'attached' });
  };
  await stroke('矩形', 180, 180, 200, 110);
  await page.getByRole('button', { name: '选择', exact: true }).click();
  const firstObject = (
    await root.whiteboard.read(
      { ownerId, source: 'human' },
      await page.evaluate(() => window.__boardId)
    )
  ).objects[0];
  const firstShape = {
    x: rect.x + firstObject.x + 40,
    y: rect.y + firstObject.y + 40,
    width: firstObject.width,
    height: firstObject.height
  };
  await page.mouse.dblclick(
    firstShape.x + firstShape.width / 2,
    firstShape.y + firstShape.height / 2
  );
  await page
    .getByRole('textbox', { name: '编辑文字', exact: true })
    .fill('需求：人和智能体共同创作\n最后整理成图文笔记');
  await page.getByRole('button', { name: '保存文字', exact: true }).click();
  await page.getByRole('status', { name: '已保存', exact: true }).waitFor({ state: 'attached' });
  await stroke('画笔', 220, 400, 180, -60);
  assert.equal(Number(await canvas.getAttribute('data-object-count')), 2);
  checks.push('手写、图形、中文文字及后端保存');
  await page.getByRole('button', { name: '撤销', exact: true }).click();
  await page.waitForFunction(
    () =>
      Number(
        document.querySelector('[data-engine=excalidraw]')?.getAttribute('data-object-count')
      ) === 1
  );
  await page.getByRole('button', { name: '重做', exact: true }).click();
  await page.waitForFunction(
    () =>
      Number(
        document.querySelector('[data-engine=excalidraw]')?.getAttribute('data-object-count')
      ) === 2
  );
  checks.push('空画布无引导文案与网格；工具栏撤销和重做恢复真实对象');
  const activeBoardId = await page.evaluate(() => window.__boardId);
  const snapshot = () => root.whiteboard.read({ ownerId, source: 'human' }, activeBoardId);
  const waitMutation = () =>
    page.waitForResponse(
      (r) => r.request().method() === 'POST' && r.url().endsWith(`/whiteboards/${activeBoardId}`)
    );
  const beforeMove = await snapshot();
  const box = beforeMove.objects.find((o) => o.kind === 'rect');
  const ink = beforeMove.objects.find((o) => o.kind === 'stroke');
  await page.getByRole('button', { name: '选择', exact: true }).click();
  const moved = waitMutation();
  await page.mouse.move(rect.x + box.x + 40 + 20, rect.y + box.y + 40 + 20);
  await page.mouse.down();
  await page.mouse.move(rect.x + box.x + 40 + 80, rect.y + box.y + 40 + 50, { steps: 12 });
  await page.mouse.up();
  assert.equal((await moved).status(), 200);
  await page.getByRole('status', { name: '已保存', exact: true }).waitFor({ state: 'attached' });
  const afterMove = await snapshot();
  assert.equal(afterMove.objects.find((o) => o.id === box.id).x, box.x + 60);
  assert.equal(afterMove.objects.find((o) => o.id === ink.id).version, ink.version);
  const movedBox = afterMove.objects.find((o) => o.id === box.id);
  await page.waitForFunction(() => !document.querySelector('button[aria-label="选择"]').disabled);
  await page.mouse.click(rect.x + movedBox.x + 60, rect.y + movedBox.y + 60);
  await page.getByRole('toolbar', { name: '选中对象' }).waitFor();
  const resized = waitMutation();
  await page.mouse.move(
    rect.x + movedBox.x + 40 + movedBox.width,
    rect.y + movedBox.y + 40 + movedBox.height
  );
  await page.mouse.down();
  await page.mouse.move(
    rect.x + movedBox.x + 80 + movedBox.width,
    rect.y + movedBox.y + 60 + movedBox.height,
    { steps: 12 }
  );
  await page.mouse.up();
  assert.equal((await resized).status(), 200);
  await page.getByRole('status', { name: '已保存', exact: true }).waitFor({ state: 'attached' });
  assert.ok(
    Math.abs((await snapshot()).objects.find((o) => o.id === box.id).width - movedBox.width - 40) <
      0.01
  );
  assert.ok(
    Math.abs(
      (await snapshot()).objects.find((o) => o.id === box.id).height - movedBox.height - 20
    ) < 0.01
  );
  await page.getByRole('button', { name: '橡皮', exact: true }).click();
  const erased = waitMutation();
  await page.mouse.move(rect.x + box.x + 40 + 80, rect.y + box.y + 40 + 50);
  await page.mouse.down();
  await page.mouse.move(rect.x + box.x + 40 + 100, rect.y + box.y + 40 + 60, { steps: 8 });
  await page.mouse.up();
  assert.equal((await erased).status(), 200);
  await page.waitForFunction(
    () =>
      Number(
        document.querySelector('[data-engine=excalidraw]')?.getAttribute('data-object-count')
      ) === 1
  );
  await page.getByRole('button', { name: '撤销', exact: true }).click();
  await page.waitForFunction(
    () =>
      Number(
        document.querySelector('[data-engine=excalidraw]')?.getAttribute('data-object-count')
      ) === 2
  );
  checks.push('Excalidraw 原生拖动、缩放对象与橡皮，后端撤销恢复；未编辑笔迹版本保持不变');
  const rejectSave = (route) =>
    route.request().method() === 'POST'
      ? route.fulfill({
          status: 503,
          contentType: 'application/json',
          body: JSON.stringify({ message: '临时保存失败' })
        })
      : route.continue();
  const boardRoute = `**/api/v1/whiteboards/${activeBoardId}`;
  for (const retry of [true, false]) {
    await page.route(boardRoute, rejectSave);
    await page.getByRole('button', { name: '画笔', exact: true }).click();
    await page.mouse.move(rect.x + 650, rect.y + 580);
    await page.mouse.down();
    await page.mouse.move(rect.x + 760, rect.y + 610, { steps: 12 });
    await page.mouse.up();
    await page.getByRole('status', { name: '未保存', exact: true }).waitFor({ state: 'attached' });
    assert.equal((await snapshot()).objects.length, 2);
    assert.equal(await page.evaluate(() => window.__guard()), false);
    await page.unroute(boardRoute, rejectSave);
    if (retry) {
      const retried = waitMutation();
      await page.getByRole('button', { name: '重试原操作', exact: true }).click();
      assert.equal((await retried).status(), 200);
      await page
        .getByRole('status', { name: '已保存', exact: true })
        .waitFor({ state: 'attached' });
      assert.equal((await snapshot()).objects.length, 3);
      assert.ok(
        (await snapshot()).objects.every((o) =>
          /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(o.id)
        )
      );
      await page.getByRole('button', { name: '撤销', exact: true }).click();
    } else await page.getByRole('button', { name: '放弃未保存操作', exact: true }).click();
    await page.waitForFunction(
      () =>
        Number(
          document.querySelector('[data-engine=excalidraw]')?.getAttribute('data-object-count')
        ) === 2
    );
  }
  checks.push('保存失败保留预览并阻止关闭；重试只保存一次，放弃恢复后端；实体 ID 均为 UUID v7');
  const editorModule = [
    ...vite.environments.client.moduleGraph.getModulesByFile(
      resolve('packages/plugins/src/modules/whiteboard/client/Editor.tsx')
    )
  ][0];
  assert.ok(editorModule);
  await vite.environments.client.reloadModule(editorModule);
  await page.waitForFunction(
    () =>
      Number(
        document.querySelector('[data-engine=excalidraw]')?.getAttribute('data-object-count')
      ) === 2
  );
  checks.push('编辑器 HMR 后已保存内容保持且无重复写入');
  await page.getByRole('button', { name: '选择', exact: true }).click();
  await page.mouse.click(rect.x + 1000, rect.y + 500);
  await page.getByRole('button', { name: '添加到输入框', exact: true }).click();
  await page.locator('output').filter({ hasText: '请和我一起编辑' }).waitFor();
  assert.ok((await page.evaluate(() => window.__fileSizes[0])) > 1000);
  checks.push('分享选区时生成可加入共享会话的视觉附件');
  const boardId = await page.evaluate(() => window.__boardId);
  const run = {
    id: newEntityId(),
    workspaceId: newEntityId(),
    input: {
      principal: { tenantId: newEntityId(), subject: { kind: 'user', id: newEntityId() } },
      sessionContext: { sessionId }
    }
  };
  const contributions = whiteboardTools(
    () => root.whiteboard,
    async () => ownerId
  );
  const call = (id, input) =>
    contributions.find((t) => t.id === id).run(input, run, undefined, { callId: newEntityId() });
  const { scopes } = await call('whiteboard.scopes', {});
  const scopeId = scopes[0].scopeId;
  const read = await call('whiteboard.inspect', { boardId, scopeId });
  assert.equal(read.objects.length, 2);
  const shape = (text, x) => ({
    kind: 'rect',
    x,
    y: 130,
    width: 180,
    height: 90,
    text,
    fill: '#eef7f3'
  });
  await call('whiteboard.apply', {
    boardId,
    scopeId,
    batch: {
      creates: [
        { ref: 'a', body: shape('理解需求', 480) },
        { ref: 'b', body: shape('生成笔记', 760) },
        {
          ref: 'edge',
          body: { kind: 'arrow', x: 570, y: 175, width: 280, height: 1, from: 'a', to: 'b' }
        }
      ]
    }
  });
  await page.waitForFunction(
    () =>
      Number(
        document.querySelector('[data-engine=excalidraw]')?.getAttribute('data-object-count')
      ) === 5
  );
  checks.push('真实工具贡献读取授权选区并新增可编辑节点与连线');
  const forNote = await call('whiteboard.inspect', { boardId, scopeId });
  await call('whiteboard.note', {
    boardId,
    scopeId,
    version: forNote.version,
    ids: forNote.objects.map((o) => o.id),
    title: '协作整理',
    markdown: '# 协作整理\n\n需求、绘图与图文笔记。\n\n![图示](whiteboard.svg)'
  });
  const menu = async (name) => {
    await page.getByRole('button', { name: '白板菜单' }).click();
    await page.getByRole('menuitem', { name, exact: true }).click();
  };
  await menu('图文笔记');
  await page.getByRole('button', { name: '协作整理', exact: true }).waitFor();
  await page.getByRole('button', { name: '关闭笔记目录' }).click();
  checks.push('真实笔记工具保存独立成果并在白板标签内发现');
  await stroke('画笔', 560, 420, 170, 30);
  assert.equal(Number(await canvas.getAttribute('data-object-count')), 6);
  await menu('历史');
  await page
    .getByLabel('修改历史')
    .locator('div')
    .filter({ hasText: '智能体' })
    .getByRole('button', { name: '撤销此修改' })
    .click();
  await page.waitForFunction(
    () =>
      Number(
        document.querySelector('[data-engine=excalidraw]')?.getAttribute('data-object-count')
      ) === 3
  );
  await menu('历史');
  checks.push('撤销智能体图形保留用户后续笔迹');
  await menu('整理成笔记');
  await page
    .getByLabel('笔记正文')
    .fill('# 我的图文笔记\n\n人机共同编辑，原白板保留。\n\n![白板图示](whiteboard.svg)');
  await page.getByRole('button', { name: '保存笔记', exact: true }).click();
  await page.getByRole('status', { name: '已保存', exact: true }).waitFor({ state: 'attached' });
  const downloaded = page.waitForEvent('download');
  await page.getByRole('button', { name: '导出图文包', exact: true }).click();
  const zip = await downloaded;
  await zip.saveAs(join(output, 'note.zip'));
  const { unzipSync, strFromU8 } = await import('fflate');
  const archive = unzipSync(new Uint8Array(await readFile(join(output, 'note.zip'))));
  assert.match(strFromU8(archive['note.md']), /人机共同编辑/);
  assert.match(strFromU8(archive['whiteboard.svg']), /<svg/);
  await page.screenshot({ path: join(output, 'note.png') });
  checks.push('独立编辑笔记与冻结图示的 ZIP 导出');
  const popupPromise = page.waitForEvent('popup');
  await page.getByRole('button', { name: '打印 / 保存 PDF', exact: true }).click();
  const popup = await popupPromise;
  await popup.waitForLoadState();
  await popup.pdf({ path: join(output, 'note.pdf'), format: 'A4', printBackground: true });
  await popup.close();
  assert.ok((await readFile(join(output, 'note.pdf'))).length > 2000);
  const pdfjs = await import(require.resolve('pdfjs-dist/legacy/build/pdf.mjs'));
  const pdfLoading = pdfjs.getDocument({
    data: new Uint8Array(await readFile(join(output, 'note.pdf'))),
    useSystemFonts: true
  });
  const pdf = await pdfLoading.promise;
  const pdfText = (
    await Promise.all(
      Array.from({ length: pdf.numPages }, async (_, i) =>
        (await (await pdf.getPage(i + 1)).getTextContent()).items
          .map((item) => item.str ?? '')
          .join('')
      )
    )
  ).join('');
  assert.match(pdfText.normalize('NFKC'), /图文笔记/);
  await pdfLoading.destroy();
  checks.push('中文图文笔记打印布局与真实 PDF 文件');
  await page.getByRole('button', { name: '返回白板', exact: true }).click();
  const pngDownload = page.waitForEvent('download');
  await menu('导出 PNG');
  await (await pngDownload).saveAs(join(output, 'board-export.png'));
  checks.push('PNG 原样导出');
  await page.screenshot({ path: join(output, 'board.png') });
  await page.reload();
  await page.getByRole('button', { name: /未命名白板/ }).click();
  await page.waitForFunction(
    () =>
      Number(
        document.querySelector('[data-engine=excalidraw]')?.getAttribute('data-object-count')
      ) === 3
  );
  checks.push('关闭页面后从后端恢复白板与笔记');
  await page.setViewportSize({ width: 390, height: 844 });
  await page.screenshot({ path: join(output, 'narrow.png') });
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= 390));
  checks.push('390px 窄屏无页面横向溢出');
  const beforeShare = await root.whiteboard.read({ ownerId, source: 'human' }, boardId);
  await page.evaluate(() => {
    window.__fileSizes = [];
    window.__newDraft();
  });
  await page.getByRole('button', { name: '添加到输入框' }).click();
  await page.waitForFunction(() => window.__fileSizes?.[0] > 1000);
  const afterShare = await root.whiteboard.read({ ownerId, source: 'human' }, boardId);
  assert.equal(afterShare.version, beforeShare.version);
  assert.deepEqual(afterShare.scopes, beforeShare.scopes);
  checks.push('新会话无需先发消息即可添加绘图附件，不创建隐式智能体授权');
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.evaluate(() => window.__dialog());
  await page.getByRole('button', { name: '打开扩展菜单' }).click();
  await page.getByRole('option', { name: /^白板/ }).click();
  const dialog = page.getByRole('dialog', { name: '白板' });
  await dialog.waitFor();
  await canvas.waitFor();
  assert.equal(await page.getByRole('option', { name: /draw/ }).count(), 0);
  await dialog.evaluate(async (el) => {
    await Promise.all(el.getAnimations({ subtree: true }).map((a) => a.finished));
  });
  const drawRect = await canvas.boundingBox();
  assert.ok(Math.abs(drawRect.width - drawRect.height) < 2, 'square drawing surface');
  assert.match(
    await canvas.locator('canvas.interactive').evaluate((el) => window.getComputedStyle(el).cursor),
    /data:image\/svg/
  );
  await page.mouse.move(drawRect.x + 180, drawRect.y + 220);
  const drawingSaved = page.waitForResponse(
    (r) => r.request().method() === 'POST' && /\/whiteboards\/[^/]+$/.test(r.url())
  );
  await page.mouse.down();
  for (let i = 0; i < 60; i++)
    await page.mouse.move(drawRect.x + 180 + i * 5, drawRect.y + 220 + Math.sin(i / 8) * 50);
  await page.mouse.up();
  assert.equal((await drawingSaved).status(), 200);
  await page.getByRole('status', { name: '已保存', exact: true }).waitFor({ state: 'attached' });
  assert.ok(
    await canvas.locator('canvas.static').evaluate((c) => {
      const pixels = c.getContext('2d').getImageData(0, 0, c.width, c.height).data;
      let ink = 0;
      for (let i = 0; i < pixels.length; i += 4)
        if (pixels[i] < 80 && pixels[i + 1] < 80 && pixels[i + 2] < 80 && pixels[i + 3] > 100)
          ink++;
      return ink > 100;
    })
  );
  const drawingSnapshot = await root.whiteboard.read(
    { ownerId, source: 'human' },
    await page.evaluate(() => window.__dialogBoard)
  );
  assert.equal(drawingSnapshot.objects[0].width, 295);
  assert.equal(drawingSnapshot.objects[0].x, 140);
  assert.equal(drawingSnapshot.objects[0].lineWidth, 4);
  assert.equal(drawingSnapshot.objects[0].brushEngine, 'excalidraw');
  assert.equal(await canvas.evaluate((el) => window.getComputedStyle(el).outlineStyle), 'none');
  await page.waitForFunction(() => !document.querySelector('button[aria-label="文字"]').disabled);
  await page.screenshot({ path: join(output, 'dialog.png'), animations: 'disabled' });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.screenshot({ path: join(output, 'dialog-narrow.png'), animations: 'disabled' });
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= 390));
  const narrowCanvas = await canvas.boundingBox();
  assert.ok(Math.abs(narrowCanvas.width - narrowCanvas.height) < 2);
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.getByRole('button', { name: '文字', exact: true }).click();
  await page.mouse.click(drawRect.x + 200, drawRect.y + 340);
  const textEditor = page.getByRole('textbox', { name: '编辑文字', exact: true });
  await textEditor.fill('未提交的文字');
  await page.getByRole('button', { name: 'Close', exact: true }).click();
  assert.equal(await dialog.count(), 1);
  await page.getByRole('alert').filter({ hasText: '尚有未保存内容' }).waitFor();
  await page.getByRole('button', { name: '保存文字', exact: true }).click();
  await page.getByRole('status', { name: '已保存', exact: true }).waitFor({ state: 'attached' });
  await page.getByRole('button', { name: '添加到输入框', exact: true }).click();
  await dialog.waitFor({ state: 'detached' });
  assert.equal(await page.getByRole('textbox', { name: '消息输入' }).inputValue(), '保留我的需求');
  assert.match(await page.getByLabel('草图附件').textContent(), /png/);
  assert.equal(await page.evaluate(() => Boolean(window.__submitted)), false);
  checks.push('统一指令打开正方形弹窗；圆点光标、稳定落点、无激活框、窄屏、关闭保护与回填草稿');
  const composer = page.getByRole('textbox', { name: '消息输入' });
  await composer.fill('/whiteboard');
  await composer.press('Enter');
  await dialog.waitFor();
  await canvas.waitFor();
  assert.equal(Number(await canvas.getAttribute('data-object-count')), 0);
  await page.getByRole('button', { name: 'Close', exact: true }).click();
  await dialog.waitFor({ state: 'detached' });
  assert.equal(await composer.inputValue(), '');
  assert.equal(await page.evaluate(() => Boolean(window.__submitted)), false);
  checks.push('/whiteboard 斜杠指令创建空白弹窗并可正常取消，不发送消息');
  await composer.fill('/whiteboard');
  await composer.press('Enter');
  await canvas.waitFor();
  const compatibilityId = await page.evaluate(() => window.__dialogBoard);
  const legacy = await root.whiteboard.command({ ownerId, source: 'human' }, compatibilityId, {
    action: 'apply',
    batch: {
      key: 'legacy-preview',
      creates: [
        {
          ref: 'legacy',
          body: {
            kind: 'stroke',
            x: 100,
            y: 120,
            width: 120,
            height: 60,
            lineWidth: 8,
            brush: 'mouse',
            stroke: '#111111',
            points: [
              [0, 0, 0.5],
              [60, 60, 0.5],
              [120, 0, 0.5]
            ]
          }
        }
      ]
    }
  });
  await page.waitForFunction(
    () =>
      document.querySelector('[data-engine=excalidraw]')?.getAttribute('data-object-count') === '1'
  );
  await page.waitForFunction(() => {
    const c = document.querySelector('canvas.static');
    if (!c) return false;
    const pixels = c.getContext('2d').getImageData(0, 0, c.width, c.height).data;
    let ink = 0;
    for (let i = 0; i < pixels.length; i += 4) if (pixels[i] < 80 && pixels[i + 3] > 100) ink++;
    return ink > 100;
  });
  const loadedLegacy = await root.whiteboard.read({ ownerId, source: 'human' }, compatibilityId);
  assert.deepEqual(loadedLegacy.objects, legacy.objects);
  const dotRect = await canvas.boundingBox();
  const dotSaved = page.waitForResponse(
    (r) => r.request().method() === 'POST' && /\/whiteboards\/[^/]+$/.test(r.url())
  );
  await page.mouse.click(dotRect.x + 300, dotRect.y + 300);
  assert.equal((await dotSaved).status(), 200);
  await page.getByRole('status', { name: '已保存', exact: true }).waitFor({ state: 'attached' });
  const dotted = await root.whiteboard.read({ ownerId, source: 'human' }, compatibilityId);
  assert.equal(dotted.objects.length, 2);
  assert.deepEqual(dotted.objects[0], legacy.objects[0]);
  assert.equal(dotted.objects[1].brushEngine, 'excalidraw');
  assert.ok(dotted.objects[1].width <= 1 && dotted.objects[1].height <= 1);
  await page.screenshot({ path: join(output, 'legacy-and-dot.png'), animations: 'disabled' });
  await page.getByRole('button', { name: 'Close', exact: true }).click();
  await dialog.waitFor({ state: 'detached' });
  checks.push('旧笔迹真实画布显示且数据不被改写；单击可保存圆点');
  assert.deepEqual([...externalRequests], []);
  checks.push('绘制全程无需第三方网络服务或远程字体');
  assert.deepEqual(errors, []);
  report.passed = true;
} catch (error) {
  errors.push(error.stack ?? String(error));
  await page?.screenshot({ path: join(output, 'failure.png') }).catch(() => {});
  throw error;
} finally {
  await browser?.close();
  await vite?.close();
  await app?.close();
  await fiber?.dispose();
  await db?.close();
  await rm(data, { recursive: true, force: true });
  await rm(fixture, { recursive: true, force: true });
  report.cleaned = true;
  await writeFile(join(output, 'report.json'), JSON.stringify(report, null, 2));
  console.log(JSON.stringify(report));
}
