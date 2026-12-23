/* global document, innerWidth */
// Real Codex + authorized gateway + Cordis catalog + production Session SSE/UI.
import { acceptancePath } from './acceptance-location.mjs';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtemp, mkdir, writeFile, rm, realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createRequire } from 'node:module';
import { chromium } from 'playwright';
import { configSchema } from '@keeco/config';
import { startPersonalLocal } from '../../apps/api/dist/local-entry.js';
import { allocateLoopbackPort } from '../../apps/desktop/dist/config-bootstrap.js';
import { openConnectedCodingModel } from './connected-coding-model.ts';
import { openResponsesTranslation } from './connected-coding-responses.mjs';
import { pluginTool } from '../lib/plugin-tools.mjs';
const { AgentRpc, CodexNativeLibrary, codexLaunchArgs } = await pluginTool('agents.codex');
const { DesktopExternalAgentLibrary } = await pluginTool('agents.desktop');

const root = await realpath(await mkdtemp(join(tmpdir(), 'keeco-events-real-')));
const evidence = resolve(process.argv[2] ?? `.local/external-events-real-${Date.now()}`);
await mkdir(evidence, { recursive: true });
const report = {
  passed: false,
  cleaned: false,
  realModel: true,
  checks: [],
  errors: [],
  unverified: []
};
let host, browser, vite, provider, translation, driver, library, page;
let turnFailure;
const wait = (ms) => new Promise((done) => setTimeout(done, ms));
async function until(read, timeout = 180000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    if (turnFailure) throw new Error(turnFailure);
    const result = await read();
    if (result) return result;
    await wait(350);
  }
  throw new Error('acceptance_timeout');
}
try {
  provider = await openConnectedCodingModel(
    acceptancePath(),
    process.argv[3] ?? 'sophnet/qwen3.7-max'
  );
  translation = await openResponsesTranslation(provider);
  const profile = join(root, 'codex'),
    workspace = join(root, 'work');
  await mkdir(profile);
  await mkdir(workspace);
  await writeFile(join(workspace, 'sample.txt'), 'isolated acceptance content\n');
  const launch = {
    command:
      '/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex',
    args: [
      '-c',
      'web_search="disabled"',
      '-c',
      'features.code_mode=false',
      '-c',
      'features.code_mode_only=false',
      '-c',
      'features.code_mode_host=false',
      ...codexLaunchArgs({
        apiCredentials: { apiKey: translation.apiKey, baseUrl: translation.baseUrl }
      })
    ],
    cwd: workspace,
    env: {
      HOME: root,
      CODEX_HOME: profile,
      PATH: `/opt/homebrew/bin:/usr/bin:/bin`,
      KEECO_CODEX_API_KEY: translation.apiKey
    }
  };
  library = new DesktopExternalAgentLibrary(root, {
    codex: new CodexNativeLibrary(async () => new AgentRpc(launch, 30000))
  });
  driver = new AgentRpc(launch, 60000);
  const initialized = await driver.request('initialize', {
    clientInfo: { name: 'keeco_real_events', version: '1' },
    capabilities: { experimentalApi: true }
  });
  report.codexVersion = initialized.userAgent;
  driver.notify('initialized');
  const observed = [];
  report.events = observed;
  driver.subscribe((method, params) => {
    if (method === 'turn/completed') {
      observed.push({ type: 'turn', id: params.turn?.id, status: params.turn?.status });
      if (params.turn?.status === 'failed')
        turnFailure = params.turn.error?.message ?? 'real_turn_failed';
    }
    if (method === 'item/started' && params.item?.type === 'commandExecution')
      observed.push({ type: 'start', turnId: params.turnId });
    if (method === 'item/completed' && params.item?.type === 'commandExecution')
      observed.push({
        type: 'command',
        status: params.item.status,
        exitCode: params.item.exitCode
      });
  });
  const thread = await driver.request('thread/start', {
    model: provider.model.modelId,
    cwd: workspace,
    approvalPolicy: 'never',
    sandbox: 'read-only',
    experimentalRawEvents: false,
    persistExtendedHistory: true
  });
  const threadId = thread.thread.id;
  const require = createRequire(resolve('src/client/package.json'));
  const { createServer } = await import(require.resolve('vite'));
  vite = await createServer({
    root: resolve('src/client'),
    configFile: resolve('src/client/vite.config.ts'),
    cacheDir: join(root, 'vite'),
    server: { host: '127.0.0.1', port: await allocateLoopbackPort(), hmr: false, watch: null }
  });
  await vite.listen();
  const port = await allocateLoopbackPort(),
    origin = `http://127.0.0.1:${port}`;
  const key = randomBytes(32),
    cookieName = `events_${randomBytes(6).toString('hex')}`;
  host = await startPersonalLocal(
    configSchema.parse({
      server: { port },
      personal: { dataRoot: join(root, 'data') },
      artifacts: { directory: join(root, 'attachments') },
      logging: { level: 'silent' },
      identity: { mode: 'local-default', localOrigin: origin, cookieName },
      dev: { ui: { upstream: vite.resolvedUrls.local[0].replace(/\/$/, '') } }
    }),
    {
      admissionRuns: true,
      nativeAgentLibrary: library,
      hostKey: {
        id: 'isolated-events',
        state: async () => 'available',
        current: async () => ({ keyId: 'isolated-events', key }),
        historical: async () => null,
        close: async () => {}
      }
    }
  );
  const login = await host.accounts.localDefault({ ip: null, userAgent: 'isolated-events' });
  const owner = await host.accounts.ownerUser(login.login.principal.authentication.accountId);
  assert.ok(owner);
  const actor = { tenantId: owner.tenantId, userId: owner.userId };
  const sessionId = await host.runtime.context.nativeAgentCatalog.links.linkObservedSession(
    actor,
    'codex',
    {
      externalRef: threadId,
      title: '外部事件真实模型隔离验收',
      projectPath: workspace
    }
  );
  browser = await chromium.launch();
  const context = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
  await context.addCookies([{ name: cookieName, value: login.login.token, url: origin }]);
  page = await context.newPage();
  page.on('pageerror', (error) => report.errors.push(error.message));
  const items = async () => {
    const r = await context.request.get(`${origin}/api/v1/sessions/${sessionId}/items?limit=500`);
    assert.ok(r.ok());
    return (await r.json()).items;
  };
  await page.goto(`${origin}/session/${sessionId}`, { waitUntil: 'domcontentloaded' });
  const dismissWelcome = async () => {
    const heading = page.getByRole('heading', { name: '欢迎使用 KeeCo', exact: true });
    await heading.waitFor({ timeout: 15000 });
    await heading.focus();
    await page.keyboard.press('Escape');
    await heading.waitFor({ state: 'hidden' });
  };
  await dismissWelcome();
  await driver.request('turn/start', {
    threadId,
    input: [
      {
        type: 'text',
        text: '这是隔离测试。请依次实际运行两条只读 shell 命令，不要合并，不要用 || true：第一条 `sleep 4; rg -n nonexistent_acceptance_marker sample.txt`；第二条 `sleep 4; sh -c "exit 2"`。两条非零退出均为预期观测，请继续，最后用中文简短报告各自退出码。不要修改文件。',
        text_elements: []
      }
    ],
    approvalPolicy: 'never',
    sandboxPolicy: { type: 'readOnly', networkAccess: false }
  });
  await until(async () =>
    (await items()).some(
      (i) => i.payload?.externalTurn && ['running', 'unknown'].includes(i.payload.status)
    )
  );
  report.checks.push('native-unfinished-turn-arrives-without-false-cancellation-or-page-refresh');
  console.log('Observed unfinished native turn through Session events.');
  await until(() => observed.some((e) => e.type === 'turn'));
  const final = await until(async () => {
    const all = await items();
    return all.some(
      (i) =>
        i.payload?.externalKind === 'message' && i.payload.phase !== 'commentary' && i.payload.text
    ) && all.some((i) => i.payload?.externalTurn && i.payload.status === 'succeeded')
      ? all
      : false;
  });
  report.visibleItems = final.map((i) => ({
    kind: i.kind,
    status: i.payload?.status,
    phase: i.payload?.phase,
    textLength: i.payload?.text?.length
  }));
  console.log('Observed actual command exits and completed native turn.');
  for (const code of [1, 2])
    assert.ok(
      final.some(
        (i) =>
          i.payload?.externalResult?.exitCode === code &&
          i.payload.externalResult.outcome === 'nonzero_exit'
      )
    );
  assert.ok(observed.filter((e) => e.type === 'command').length >= 2);
  const processToggle = page.locator('.sess-process-toggle').first();
  await processToggle.waitFor();
  if ((await processToggle.getAttribute('aria-expanded')) !== 'true') await processToggle.click();
  await page
    .getByText('命令结束 · 退出码 1', { exact: true })
    .first()
    .waitFor({ state: 'visible', timeout: 30000 });
  assert.equal(await page.getByText('本轮没有文本回复。', { exact: true }).count(), 0);
  report.checks.push(
    'real-nonzero-command-results-and-successful-turn-independent',
    'final-answer-synced-without-refresh',
    'no-empty-reasoning-placeholder'
  );
  const ids = final.map((i) => i.itemId).sort();
  await page.reload({ waitUntil: 'domcontentloaded' });
  await dismissWelcome();
  await until(
    async () => JSON.stringify((await items()).map((i) => i.itemId).sort()) === JSON.stringify(ids)
  );
  report.checks.push('reload-preserves-item-identities');
  for (const width of [1440, 390]) {
    await page.setViewportSize({ width, height: 1000 });
    await wait(500);
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1));
    await page.screenshot({ path: join(evidence, `timeline-${width}.png`), fullPage: true });
  }
  await page.locator('.sess-process-toggle').first().focus();
  await page.keyboard.press('Enter');
  await page.keyboard.press('Enter');
  const second = await driver.request('turn/start', {
    threadId,
    input: [
      { type: 'text', text: '请实际运行 shell 命令 sleep 30，结束后再回复。', text_elements: [] }
    ],
    approvalPolicy: 'never'
  });
  await until(() => observed.some((e) => e.type === 'start' && e.turnId === second.turn.id));
  await driver.request('turn/interrupt', { threadId, turnId: second.turn.id });
  await until(() =>
    observed.some((e) => e.type === 'turn' && e.id === second.turn.id && e.status === 'interrupted')
  );
  await until(async () =>
    (await items()).some(
      (i) =>
        i.payload?.externalActivity?.turnId === second.turn.id &&
        i.payload.externalTurn &&
        i.payload.status === 'canceled'
    )
  );
  report.checks.push('real-turn-cancellation-confirmed-and-synced', 'desktop-narrow-keyboard');
  const guest = await browser.newContext();
  assert.equal(
    (await guest.request.get(`${origin}/api/v1/sessions/${sessionId}/items`)).status(),
    401
  );
  await guest.close();
  report.checks.push('unauthenticated-read-rejected');
  report.events = observed;
  report.calls = provider.calls;
  assert.ok(
    provider.calls.length > 0 &&
      provider.calls.some((c) => c.status === 'succeeded' && c.billingReceipts === 1)
  );
  assert.deepEqual(report.errors, []);
  report.unverified.push(
    'other providers live model paths; installed desktop builds; Windows; network-loss and process-restart recovery'
  );
  report.passed = true;
} catch (error) {
  report.failure = String(error);
  process.exitCode = 1;
  await page?.screenshot({ path: join(evidence, 'failure.png'), fullPage: true }).catch(() => {});
} finally {
  report.calls = provider?.calls;
  const cleanup = await Promise.allSettled([browser?.close(), driver?.close()]);
  cleanup.push(...(await Promise.allSettled([host?.close(), vite?.close(), translation?.close()])));
  cleanup.push(...(await Promise.allSettled([library?.close(), provider?.close()])));
  try {
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  } catch (error) {
    cleanup.push({ status: 'rejected', reason: error });
  }
  report.cleaned = cleanup.every((r) => r.status === 'fulfilled');
  if (!report.cleaned) {
    report.cleanupErrors = cleanup
      .filter((r) => r.status === 'rejected')
      .map((r) => String(r.reason));
    process.exitCode = 1;
  }
  await writeFile(join(evidence, 'report.json'), JSON.stringify(report, null, 2));
  console.log(
    JSON.stringify(
      {
        ...report,
        calls: report.calls?.map((c) => ({
          status: c.status,
          tokens: c.tokens,
          billingReceipts: c.billingReceipts
        }))
      },
      null,
      2
    )
  );
}
