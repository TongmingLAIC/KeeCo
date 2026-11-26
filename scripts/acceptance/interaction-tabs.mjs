// Real current-workspace UI/API/PG/providers; only disposable TEST data.
// `document` appears only inside page.evaluate() callbacks, which run in the browser.
/* global document */
import { acceptancePath } from './acceptance-location.mjs';
import { tabsModel } from './interaction-tabs-model.mjs';
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir, homedir } from 'node:os';
import { resolve } from 'node:path';
import { createServer } from 'node:http';
import { chromium } from 'playwright';
import { createServer as createViteServer } from 'vite';
import { newEntityId } from '@keeco/ids';
import { loadConfig, configSchema } from '@keeco/config';
import { createPool, migrate } from '@keeco/storage';
import { buildApp } from '../../apps/api/dist/app.js';
import { dropTestSchema } from './drop-test-schema.mjs';
const schema = 'ix_tabs_' + randomBytes(5).toString('hex');
const root = mkdtempSync(resolve(tmpdir(), 'keeco-ix-tabs-'));
const output = resolve('.local/acceptance/interaction-tabs');
mkdirSync(output, { recursive: true });
const nativeFixture = resolve(homedir(), 'Applications', 'KeeCoInputAcceptance-' + schema + '.app');
const lsregister =
  '/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister';
let registeredFixture = false;
const report = { at: new Date().toISOString(), checks: [], cleanup: {} };
console.log(JSON.stringify({ schema, root, at: report.at }));
let app, pool, browser, page, context, base, vite;
const resources = new Set();
const ensure = (ok, message) => {
  if (!ok) throw Error(message);
};
let siteLoads = 0;
const site = createServer((req, res) => {
  siteLoads++;
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
  res.end(
    '<html lang="zh-CN"><meta charset="utf-8"><title>标签页验收</title><style>body{font:24px sans-serif;padding:40px;min-height:1800px}input,button{font:inherit;padding:12px}</style><h1>KeeCo 标签页验收</h1><label>笔记 <input aria-label="笔记"></label><button onclick="document.querySelector(\'output\').textContent=document.querySelector(\'input\').value">保存</button><output></output><p>' +
      req.url +
      '</p></html>'
  );
});
await new Promise((r) => site.listen(0, '127.0.0.1', r));
const siteUrl = 'http://127.0.0.1:' + site.address().port;
const modelKey = randomBytes(32).toString('hex');
const model = tabsModel(siteUrl, modelKey);
await new Promise((r) => model.listen(0, '127.0.0.1', r));
const route = (id, path) => '/api/v1/interactions/' + id + path;
async function api(method, path, data) {
  const response = await context.request.fetch(base + path, { method, data });
  const body = await response.json();
  return { status: response.status(), body };
}
function waitResponse(predicate) {
  const pending = page.waitForResponse(predicate);
  void pending.catch(() => {});
  return pending;
}
async function check(name, fn) {
  const evidence = await fn();
  report.checks.push({ name, status: 'pass', ...evidence });
  console.log(name + ': pass');
}
try {
  const { database } = await loadConfig('.local/test-database.yaml');
  ensure(database, 'dedicated test database required');
  pool = createPool({ ...database, schema }, () => {});
  await migrate(pool, resolve('migrations'), schema);
  // Same current workspace sources, a private dev server without HMR so
  // concurrent work in the shared checkout cannot reload a running probe.
  vite = await createViteServer({
    root: resolve('src/client'),
    configFile: resolve('src/client/vite.config.ts'),
    cacheDir: resolve(root, 'vite-cache'),
    logLevel: 'error',
    server: { host: '127.0.0.1', port: 0, hmr: false, watch: null }
  });
  await vite.listen();
  const uiUpstream = 'http://127.0.0.1:' + vite.httpServer.address().port;
  const config = configSchema.parse({
    database: { ...database, schema },
    server: { host: '127.0.0.1', port: 4341 },
    dev: { ui: { upstream: uiUpstream } },
    identity: { cookieName: 'keeco_' + schema },
    artifacts: { directory: resolve(root, 'attachments') },
    secrets: { masterKey: randomBytes(32).toString('base64') },
    logging: { level: 'error' },
    browserUse: {
      launchRoot: resolve(root, 'browsers'),
      headless: true,
      devServices: [{ host: '127.0.0.1', port: site.address().port, label: 'isolated tabs site' }],
      nodeId: newEntityId(),
      authorityDomain: 'tabs-acceptance'
    },
    computerUse: {
      driverBinary: acceptancePath('KEECO_ACCEPTANCE_CUA_BINARY'),
      driverSocket: acceptancePath('KEECO_ACCEPTANCE_CUA_SOCKET'),
      driverVersion: '0.34.1',
      driverSha256: '56bc881744bfb956d44386e6f6ccb2f6fc7f5cef47be25cc056e08265cdf4c7d',
      nodeId: newEntityId(),
      authorityDomain: 'tabs-acceptance'
    }
  });
  mkdirSync(resolve(root, 'browsers'));
  app = (await buildApp(config)).app;
  await app.listen({ host: '127.0.0.1', port: 0 });
  base = 'http://127.0.0.1:' + app.server.address().port;
  browser = await chromium.launch({ headless: true });
  context = await browser.newContext({ viewport: { width: 1500, height: 1000 } });
  page = await context.newPage();
  page.setDefaultTimeout(30000);
  const registered = await api('POST', '/api/v1/auth/register', {
    email: 'tabs@example.test',
    password: 'Tabs-acceptance-12345',
    displayName: '标签页验收'
  });
  ensure(registered.status === 201, 'register ' + JSON.stringify(registered.body));
  await check(
    'manual browser API: account-owned resource, navigation and stopped frame boundary',
    async () => {
      const created = await api('POST', '/api/v1/interactions/resources', {
        kind: 'browser',
        url: siteUrl + '/first'
      });
      ensure(created.status === 201, 'launch ' + JSON.stringify(created));
      const id = created.body.resourceId;
      resources.add(id);
      const state = await api('GET', route(id, '/state'));
      ensure(state.body.controlMode === 'human', 'manual resource needs human lease');
      const token = (await api('POST', route(id, '/controller-token'), {})).body.controllerToken;
      const nav = await api('POST', route(id, '/navigation'), {
        url: siteUrl + '/second',
        controllerToken: token
      });
      ensure(nav.status === 200, 'navigation ' + JSON.stringify(nav));
      const obs = await api('GET', route(id, '/observe') + '?modes=dom,image');
      ensure(obs.status === 200, 'observation ' + JSON.stringify(obs));
      const input = obs.body.parts
        .flatMap((p) => (p.mode === 'dom' ? p.nodes : []))
        .find((n) => n.name === '笔记');
      ensure(input, 'input observed');
      const action = await api('POST', route(id, '/action'), {
        controllerToken: token,
        action: {
          kind: 'set_text',
          mode: 'replace',
          text: 'KeeCo real input',
          target: {
            observationId: obs.body.observationId,
            targetRef: input.ref,
            revision: obs.body.revision
          }
        }
      });
      ensure(
        action.body.receipt?.execution === 'completed',
        'actual input ' + JSON.stringify(action)
      );
      const stopped = await api('POST', route(id, '/stop'), { reason: 'acceptance' });
      ensure(
        stopped.body.stopConfirmed === true,
        'provider close must confirm ' + JSON.stringify(stopped)
      );
      const retry = await api('POST', route(id, '/navigation'), {
        url: siteUrl,
        controllerToken: token
      });
      ensure(retry.status >= 400, 'stopped navigation accepted');
      resources.delete(id);
      return { resourceId: id, providerClosed: true };
    }
  );
  await page.goto(base + '/session');
  await page.waitForLoadState('networkidle').catch(() => {});
  await page.getByRole('button', { name: '先看看工作台' }).click();
  await page.screenshot({ path: resolve(output, 'session-initial.png'), fullPage: true });
  console.log('UI ' + base + ' ' + (await page.title()));
  await check('new tab opens a real browser canvas', async () => {
    await page.getByRole('button', { name: '打开工作区', exact: true }).click();
    await page.getByRole('button', { name: '打开标签页菜单', exact: true }).first().click();
    await page.getByRole('menuitem', { name: '浏览器', exact: true }).click();
    await page.getByRole('textbox', { name: '网址', exact: true }).fill(siteUrl + '/ui');
    const launched = waitResponse(
      (r) => r.request().method() === 'POST' && r.url().endsWith('/api/v1/interactions/resources')
    );

    await page.getByRole('button', { name: '打开网页', exact: true }).click();
    const response = await launched;
    const row = await response.json();
    ensure(response.status() === 201, 'UI launch ' + JSON.stringify(row));
    resources.add(row.resourceId);
    await page.locator('.sess-interaction-workspace:visible .sess-ix-frame-img').waitFor();
    await page.waitForFunction(() => {
      const image = document.querySelector('.sess-interaction-workspace .sess-ix-frame-img');
      return image?.complete && image.naturalWidth > 0;
    });
    await page.waitForTimeout(2000);
    await page.screenshot({ path: resolve(output, 'browser-tab.png'), fullPage: true });
    const rect = await page.locator('.sess-interaction-workspace:visible').boundingBox();
    ensure(rect?.width > 500 && rect.height > 300, 'workspace canvas too small');
    await page.getByRole('textbox', { name: '浏览器地址' }).fill(siteUrl + '/from-address-bar');
    await page.getByRole('textbox', { name: '浏览器地址' }).press('Enter');
    await page.waitForTimeout(1200);
    const navigation = page.getByRole('navigation', { name: '浏览器导航' });
    const navState = async () => (await api('GET', route(row.resourceId, '/navigation'))).body;
    for (const [label, expected] of [
      ['后退', '/ui'],
      ['前进', '/from-address-bar']
    ]) {
      const answer = waitResponse(
        (r) => r.url().endsWith('/navigation') && r.request().method() === 'POST'
      );

      await navigation.getByRole('button', { name: label, exact: true }).click();
      ensure((await answer).status() === 200, label + ' navigation refused');
      ensure((await navState()).url === siteUrl + expected, label + ' actual URL mismatch');
    }
    await page.waitForFunction(
      () => document.querySelector('[aria-label="前进"]')?.disabled === true
    );

    const beforeReload = siteLoads;
    const reloaded = waitResponse(
      (r) => r.url().endsWith('/navigation') && r.request().method() === 'POST'
    );

    await navigation.getByRole('button', { name: '刷新', exact: true }).click();
    ensure((await reloaded).status() === 200, 'reload refused');
    ensure(siteLoads > beforeReload, 'reload did not reach actual HTTP server');
    await page.waitForTimeout(800);
    const observation = (await api('GET', route(row.resourceId, '/observe') + '?modes=dom,image'))
      .body;
    const target = observation.parts
      .flatMap((p) => (p.mode === 'dom' ? p.nodes : []))
      .find((n) => n.name === '笔记');
    ensure(target?.box, 'input geometry');
    const frame = page.locator('.sess-interaction-workspace:visible .sess-ix-frame-img');
    const imagePart = observation.parts.find((p) => p.mode === 'image');
    const box = await frame.boundingBox();
    const actionResponse = waitResponse(
      (r) => r.url().endsWith('/action') && r.request().method() === 'POST'
    );

    await frame.click({
      position: {
        x: ((target.box.x + target.box.width / 2) * box.width) / imagePart.transform.logicalWidth,
        y: ((target.box.y + target.box.height / 2) * box.height) / imagePart.transform.logicalHeight
      }
    });
    ensure(
      (await (await actionResponse).json()).receipt?.execution === 'completed',
      'canvas pointer refused'
    );
    const inputResponse = waitResponse(
      (r) => r.url().endsWith('/action') && r.request().method() === 'POST'
    );

    await page.waitForFunction(
      () => document.activeElement?.getAttribute('aria-label') === '页面键盘输入'
    );
    await page.keyboard.insertText('标签页真实输入');
    ensure(
      (await (await inputResponse).json()).receipt?.execution === 'completed',
      'focused input refused'
    );
    const after = (await api('GET', route(row.resourceId, '/observe') + '?modes=dom')).body;
    ensure(
      JSON.stringify(after).includes('标签页真实输入'),
      'typed text missing from actual provider observation'
    );
    await page.waitForTimeout(1500);
    await page.screenshot({ path: resolve(output, 'browser-tab.png'), fullPage: true });
    ensure(
      (await page
        .getByRole('region', { name: '浏览器窗口', exact: true })
        .getByRole('button', { name: /重新观察|重新连接画面|释放控制|前往|输入$/ })
        .count()) === 0,
      'debug actions must not appear in resource tabs'
    );
    const scrollResponse = waitResponse(
      (r) => r.url().endsWith('/action') && r.request().method() === 'POST'
    );

    const wheelBox = await frame.boundingBox();
    ensure(wheelBox, 'wheel canvas unavailable');
    await page.mouse.move(wheelBox.x + wheelBox.width / 2, wheelBox.y + wheelBox.height / 2);
    await page.mouse.wheel(0, 400);
    ensure(
      (await (await scrollResponse).json()).receipt?.execution === 'completed',
      'wheel action refused'
    );
    await page.waitForTimeout(400);
    const scrolled = (await api('GET', route(row.resourceId, '/observe') + '?modes=dom')).body;
    const moved = scrolled.parts
      .flatMap((p) => (p.mode === 'dom' ? p.nodes : []))
      .find((n) => n.name === '笔记');
    ensure(moved?.box.y < target.box.y - 100, 'wheel did not scroll the real page');
    return {
      resourceId: row.resourceId,
      canvas: rect,
      realBackForwardReload: true,
      wheelScroll: true,
      pointerAndChineseInput: true,
      diagnosticControlsRemoved: true
    };
  });
  await check('native canvas wheel and Chinese input reach a real macOS text view', async () => {
    const bundleId = 'com.keeco.acceptance.' + schema.replaceAll('_', '-');
    mkdirSync(resolve(nativeFixture, 'Contents/MacOS'), { recursive: true });
    writeFileSync(
      resolve(nativeFixture, 'Contents/Info.plist'),
      `<?xml version="1.0"?><plist version="1.0"><dict><key>CFBundleIdentifier</key><string>${bundleId}</string><key>CFBundleName</key><string>KeeCo 输入验收</string><key>CFBundleExecutable</key><string>NativeInput</string><key>CFBundlePackageType</key><string>APPL</string></dict></plist>`
    );
    execFileSync('/usr/bin/swiftc', [
      resolve('scripts/acceptance/native-input-fixture.swift'),
      '-o',
      resolve(nativeFixture, 'Contents/MacOS/NativeInput')
    ]);
    execFileSync(lsregister, ['-f', nativeFixture]);
    registeredFixture = true;
    const launched = await api('POST', '/api/v1/interactions/resources', {
      kind: 'computer',
      appRef: bundleId
    });
    if (launched.status !== 201)
      console.error(
        'native launch events',
        JSON.stringify(
          (await pool.query('SELECT * FROM interaction_resource_events ORDER BY seq DESC LIMIT 6'))
            .rows
        )
      );
    ensure(launched.status === 201, 'native fixture launch ' + JSON.stringify(launched));
    const id = launched.body.resourceId;
    resources.add(id);
    await page.getByRole('button', { name: '新建标签页', exact: true }).first().click();
    await page.getByRole('button', { name: '打开标签页菜单', exact: true }).first().click();
    await page.getByRole('menuitem', { name: 'Computer Use', exact: true }).click();
    await page.locator('[data-resource-id="' + id + '"]').click();
    const frame = page.locator('.sess-interaction-workspace:visible .sess-ix-frame-img');
    await frame.waitFor();
    await page.waitForFunction(() => {
      const img = document.querySelector(
        '.sess-interaction-workspace:has(.ix-surface-keyboard) img'
      );
      return img?.complete && img.naturalWidth > 0;
    });
    await page.waitForTimeout(1500);
    await page.screenshot({ path: resolve(output, 'native-input-before.png'), fullPage: true });
    const state = () =>
      JSON.parse(readFileSync(resolve(nativeFixture, 'native-input.json'), 'utf8'));
    const before = state().scrollY;
    const scrolled = waitResponse(
      (r) => r.url().endsWith('/action') && r.request().method() === 'POST'
    );

    const wheelBox = await frame.boundingBox();
    ensure(wheelBox, 'wheel canvas unavailable');
    await page.mouse.move(wheelBox.x + wheelBox.width / 2, wheelBox.y + wheelBox.height / 2);
    await page.mouse.wheel(0, 400);
    const wheelResult = await (await scrolled).json();
    ensure(
      wheelResult.receipt?.execution === 'completed',
      'native wheel refused: ' + JSON.stringify(wheelResult)
    );
    for (let i = 0; i < 30 && state().scrollY <= before; i++) await page.waitForTimeout(100);
    ensure(state().scrollY > before, 'real NSScrollView did not move');
    const scrollY = state().scrollY;
    const clicked = waitResponse(
      (r) => r.url().endsWith('/action') && r.request().method() === 'POST'
    );

    await frame.click();
    const focusResult = await (await clicked).json();
    ensure(
      focusResult.receipt?.execution === 'completed',
      'native text focus refused: ' + JSON.stringify(focusResult)
    );
    await page.waitForFunction(
      () => document.activeElement?.getAttribute('aria-label') === '页面键盘输入'
    );
    const originalNativeText = state().text;
    const typed = waitResponse(
      (r) => r.url().endsWith('/action') && r.request().method() === 'POST'
    );

    await page.keyboard.insertText('原生画面直接输入中文');
    ensure(
      (await (await typed).json()).receipt?.execution === 'completed',
      'native Chinese input refused'
    );
    for (let i = 0; i < 30 && !state().text.includes('原生画面直接输入中文'); i++)
      await page.waitForTimeout(100);
    ensure(
      state().text.includes('原生画面直接输入中文') &&
        state().text.replace('原生画面直接输入中文', '') === originalNativeText,
      'actual native text differs: ' + state().text.slice(0, 100)
    );
    await page.waitForTimeout(1000);
    await page.screenshot({ path: resolve(output, 'native-input-after.png'), fullPage: true });
    ensure(
      (await api('POST', route(id, '/stop'), { reason: 'acceptance' })).body.stopConfirmed,
      'native fixture close'
    );
    resources.delete(id);
    return {
      realWheelScroll: scrollY - before,
      actualNativeText: '原生画面直接输入中文',
      preservedSurroundingNativeText: true
    };
  });
  await check('new tab opens a real native application', async () => {
    await page.getByRole('button', { name: '新建标签页', exact: true }).first().click();
    await page.getByRole('button', { name: '打开标签页菜单', exact: true }).first().click();
    await page.getByRole('menuitem', { name: 'Computer Use', exact: true }).click();
    const launched = waitResponse(
      (r) => r.request().method() === 'POST' && r.url().endsWith('/api/v1/interactions/resources')
    );

    await page.locator('[data-app-ref="com.apple.calculator"]').click();
    const response = await launched;
    const row = await response.json();
    ensure(response.status() === 201, 'UI native launch ' + JSON.stringify(row));
    resources.add(row.resourceId);
    await page.locator('.sess-interaction-workspace:visible .sess-ix-frame-img').waitFor();
    await page.waitForFunction(() => {
      const image = document.querySelector('.sess-interaction-workspace .sess-ix-frame-img');
      return image?.complete && image.naturalWidth > 0;
    });
    await page.waitForTimeout(2000);
    const nativeFrame = page.locator('.sess-interaction-workspace:visible .sess-ix-frame-img');
    // Calculator's basic-layout 7 key, grounded in computer-tab.png. Use
    // pixels deliberately: direct canvas input must not depend on AX buttons.
    let clickResult,
      staleGeometryRefusals = 0;
    for (let attempt = 0; attempt < 3; attempt++) {
      const nativeBox = await nativeFrame.boundingBox();
      const clicked = waitResponse(
        (r) => r.url().endsWith('/action') && r.request().method() === 'POST'
      );
      await nativeFrame.click({
        position: { x: nativeBox.width * 0.146, y: nativeBox.height * 0.518 }
      });
      clickResult = await (await clicked).json();
      if (clickResult.receipt?.execution === 'completed') break;
      // Only pre-input geometry refusals are retryable. Never replay an
      // admitted/uncertain effect; click the newly rendered frame instead.
      if (!['observation_stale', 'transform_stale'].includes(clickResult.refused?.code)) break;
      staleGeometryRefusals++;
      await page.waitForTimeout(1200);
    }
    ensure(
      clickResult.receipt?.execution === 'completed',
      'native canvas click failed: ' + JSON.stringify(clickResult)
    );
    await page.waitForFunction(
      () => document.activeElement?.getAttribute('aria-label') === '页面键盘输入'
    );
    const typed = waitResponse(
      (r) => r.url().endsWith('/action') && r.request().method() === 'POST'
    );

    await page.keyboard.press('3');
    ensure(
      (await (await typed).json()).receipt?.execution === 'completed',
      'native direct key failed'
    );
    let displayed = [];
    for (let attempt = 0; attempt < 4; attempt++) {
      const actualNative = (await api('GET', route(row.resourceId, '/observe') + '?modes=dom'))
        .body;
      displayed =
        actualNative.parts
          ?.flatMap((p) => (p.mode === 'ax' ? p.nodes : []))
          .filter((n) => n.axRole === 'AXStaticText')
          .map((n) => String(n.valuePreview ?? '').replace(/[\u200e\u200f\u202a-\u202e]/g, '')) ??
        [];
      if (displayed.includes('73')) break;
      await page.waitForTimeout(500);
    }
    ensure(
      displayed.includes('73'),
      'native direct input result not 73: ' + JSON.stringify(displayed)
    );
    await page.waitForTimeout(1000);
    await page.screenshot({ path: resolve(output, 'computer-tab.png'), fullPage: true });
    return {
      resourceId: row.resourceId,
      directCanvasClickAndKeyboard: true,
      staleGeometryRefusals,
      displayed
    };
  });
  await check('agent-created browser and computer automatically open resource tabs', async () => {
    const catalog = await api('GET', '/api/v1/account/capability-authorizations');
    for (const capability of catalog.body.capabilities.filter(
      (c) => c.registered && /^(browser\.|computer\.|agent\.(capabilities|finish))/.test(c.id)
    ))
      ensure(
        (
          await api('POST', '/api/v1/account/capability-settings', {
            capability: capability.id,
            enabled: true,
            revision: capability.settingsRevision
          })
        ).status === 200,
        'enable ' + capability.id
      );
    const provider = await api('POST', '/api/v1/model-providers?scope=own', {
      providerKey: 'tabs-test',
      name: 'tabs-test',
      baseUrl: 'http://127.0.0.1:' + model.address().port + '/v1',
      apiKey: modelKey
    });
    ensure(provider.status < 300, 'model provider');
    const evidence = [];
    for (const kind of ['browser', 'computer']) {
      const draft = await api('POST', '/api/v1/session-drafts', {});
      const submission = await api('POST', '/api/v1/session-inputs', {
        submissionToken: draft.body.submissionToken,
        kind: 'advance',
        text: kind === 'computer' ? 'desktop-tabs' : 'browser-tabs',
        modelId: 'personal/' + provider.body.data.id + '/tabs-fixture'
      });
      ensure(submission.status === 202, 'submit ' + JSON.stringify(submission));
      await page.goto(base + '/session/' + submission.body.sessionId);
      let resource;
      for (let attempt = 0; attempt < 120; attempt++) {
        const listed = await api(
          'GET',
          '/api/v1/interactions/resources?sessionId=' + submission.body.sessionId
        );
        resource = listed.body.resources?.find((r) => r.kind === kind);
        if (resource) break;
        await page.waitForTimeout(500);
      }
      ensure(resource, 'agent did not open ' + kind);
      resources.add(resource.resourceId);
      const tab = page.locator('[data-tab-key="interaction:' + resource.resourceId + '"]');
      await tab.waitFor();
      ensure((await tab.count()) === 1, 'duplicate resource tabs');
      const workspace = page.locator('.sess-interaction-workspace:visible');
      const frame = workspace.locator('.sess-ix-frame-img');
      await frame.waitFor();
      if (kind === 'browser') {
        const viewport = page.viewportSize();
        try {
          await page.setViewportSize({ width: 1500, height: 1400 });
          await frame.evaluate((img) => img.decode());
          const layout = await workspace.evaluate((element) => {
            const box = (selector) => element.querySelector(selector).getBoundingClientRect();
            const surface = box('.ix-surface-canvas');
            const picture = box('.sess-ix-frame-img');
            const controls = box('[role="group"][aria-label="浏览器控制"]');
            return {
              spareHeight: surface.height - picture.height,
              gap: picture.top - surface.top,
              overlap: controls.bottom - picture.top
            };
          });
          ensure(layout.spareHeight > 1, 'expected spare vertical space in tall pane');
          ensure(Math.abs(layout.gap) <= 1, 'web page must start at the top of the pane');
          ensure(layout.overlap <= 1, 'browser controls obscure the page');
        } finally {
          await page.setViewportSize(viewport);
        }
      }
      await page.waitForTimeout(1500);
      await page.screenshot({
        path: resolve(output, 'agent-' + kind + '-tab.png'),
        fullPage: true
      });
      const run = (
        await pool.query(
          'SELECT status FROM agent_runs WHERE session_id=$1 ORDER BY created_at DESC LIMIT 1',
          [submission.body.sessionId]
        )
      ).rows[0];
      ensure(run?.status === 'succeeded', 'agent run ' + JSON.stringify(run));
      evidence.push({
        kind,
        resourceId: resource.resourceId,
        sessionId: submission.body.sessionId
      });
    }
    return {
      resources: evidence,
      model: 'deterministic planning; real providers and session lifecycle'
    };
  });
} catch (error) {
  report.error = String(error.stack ?? error);
  process.exitCode = 1;
  console.error(report.error);
  if (page)
    await page.screenshot({ path: resolve(output, 'failure.png'), fullPage: true }).catch(() => {});
} finally {
  for (const id of resources)
    try {
      await api('POST', route(id, '/stop'), { reason: 'acceptance-cleanup' });
    } catch {
      /* intentionally empty: no-op catch/reset */
    }
  await browser?.close();
  await app?.close();
  await vite?.close();
  model.closeAllConnections();
  await new Promise((r) => model.close(r));
  site.closeAllConnections();
  await new Promise((r) => site.close(r));
  if (pool) {
    await dropTestSchema(pool, schema);
    await pool.end();
    report.cleanup.schemaDropped = true;
  }
  if (registeredFixture) execFileSync(lsregister, ['-u', nativeFixture]);
  rmSync(nativeFixture, { recursive: true, force: true });
  rmSync(root, { recursive: true, force: true });
  report.cleanup.directoryRemoved = true;
  writeFileSync(resolve(output, 'manifest.json'), JSON.stringify(report, null, 2) + '\n');
  writeFileSync(
    resolve(output, `manifest-${report.at.replace(/[:.]/g, '-')}.json`),
    JSON.stringify(report, null, 2) + '\n'
  );
}
