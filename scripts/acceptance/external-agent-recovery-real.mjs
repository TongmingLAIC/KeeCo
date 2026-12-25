/* global performance */
// Real Codex and real gateway; faults terminate actual transport/processes.
import { acceptancePath } from './acceptance-location.mjs';
import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { randomBytes } from 'node:crypto';
import { mkdtemp, mkdir, writeFile, rm, realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createRequire } from 'node:module';
import { chromium } from 'playwright';
import { allocateLoopbackPort } from '../../apps/desktop/dist/config-bootstrap.js';
import { openConnectedCodingModel } from './connected-coding-model.ts';
import { openResponsesTranslation } from './connected-coding-responses.mjs';
import { pluginTool } from '../lib/plugin-tools.mjs';
const { AgentRpc, codexLaunchArgs, CodexPresentation } = await pluginTool('agents.codex');

const root = await realpath(await mkdtemp(join(tmpdir(), 'keeco-recovery-real-')));
const evidence = resolve(process.argv[2] ?? `.local/external-recovery-${Date.now()}`);
await mkdir(evidence, { recursive: true });
const report = {
  passed: false,
  cleaned: false,
  realModel: true,
  checks: [],
  errors: [],
  faults: [],
  snapshots: []
};
let provider,
  translation,
  driver,
  worker,
  browser,
  page,
  vite,
  phase = 'setup';
let sequence = 0;
const pending = new Map(),
  observers = new Set(),
  methods = [];
const sourceEvents = [];
const wait = (ms) => new Promise((done) => setTimeout(done, ms));
async function until(read, label, timeout = 180000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    const value = await read();
    if (value) return value;
    await wait(350);
  }
  throw new Error(`timeout:${label}`);
}
function command(operation, input) {
  const id = ++sequence;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      pending.delete(id);
      reject(new Error(`host_timeout:${operation}`));
    }, 60000);
    pending.set(id, { resolve, reject, timer });
    worker.send({ id, operation, input });
  });
}
async function startHost(input) {
  worker = fork(resolve('scripts/acceptance/external-agent-recovery-host.mjs'), [], {
    execArgv: [],
    stdio: ['ignore', 'ignore', 'pipe', 'ipc']
  });
  worker.stderr.resume();
  worker.on('message', (message) => {
    if (message.observerPid) observers.add(message.observerPid);
    if (message.observerClosed) observers.delete(message.observerClosed);
    if (message.observerKilled)
      report.faults.push({ kind: 'observer-sigkill', pid: message.observerKilled });
    if (message.observedMethod) methods.push(message.observedMethod);
    const request = pending.get(message.id);
    if (request) {
      clearTimeout(request.timer);
      pending.delete(message.id);
      if (message.error) request.reject(new Error(message.error));
      else request.resolve(message.result);
    }
  });
  return command('start', input);
}
async function crashHost() {
  const exited = once(worker, 'exit');
  report.faults.push({ kind: 'api-sigkill', pid: worker.pid });
  worker.kill('SIGKILL');
  await exited;
  // These PIDs were reported by this isolated child only.
  for (const pid of observers) {
    try {
      process.kill(pid, 'SIGKILL');
    } catch (error) {
      if (error.code !== 'ESRCH') throw error;
    }
  }
  observers.clear();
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
      PATH: '/opt/homebrew/bin:/usr/bin:/bin',
      KEECO_CODEX_API_KEY: translation.apiKey
    }
  };
  async function connectDriver() {
    driver = new AgentRpc(launch, 60000);
    const initialized = await driver.request('initialize', {
      clientInfo: { name: 'keeco_recovery_real', version: '1' },
      capabilities: { experimentalApi: true }
    });
    report.codexVersion = initialized.userAgent;
    driver.notify('initialized');
    driver.subscribe((method, params) => {
      if (['turn/completed', 'item/completed', 'item/started'].includes(method))
        sourceEvents.push({ method, ...params });
    });
  }
  await connectDriver();
  const thread = await driver.request('thread/start', {
    model: provider.model.modelId,
    cwd: workspace,
    approvalPolicy: 'never',
    sandbox: 'read-only',
    persistExtendedHistory: true
  });
  const threadId = thread.thread.id;
  const require = createRequire(resolve('src/client/package.json'));
  const { build, preview } = await import(require.resolve('vite'));
  const ui = {
    root: resolve('src/client'),
    configFile: resolve('src/client/vite.config.ts'),
    cacheDir: join(root, 'vite'),
    logLevel: 'error',
    build: { outDir: join(root, 'ui'), emptyOutDir: true },
    preview: { host: '127.0.0.1', port: await allocateLoopbackPort() }
  };
  await build(ui);
  const staticUi = await preview(ui);
  vite = {
    resolvedUrls: staticUi.resolvedUrls,
    close: () =>
      new Promise((done, reject) =>
        staticUi.httpServer.close((error) => (error ? reject(error) : done()))
      )
  };
  const port = await allocateLoopbackPort(),
    origin = `http://127.0.0.1:${port}`;
  const cookieName = `recovery_${randomBytes(6).toString('hex')}`;
  const hostInput = {
    root,
    launch,
    threadId,
    key: randomBytes(32).toString('base64'),
    config: {
      server: { port },
      personal: { dataRoot: join(root, 'data') },
      artifacts: { directory: join(root, 'attachments') },
      logging: { level: 'silent' },
      identity: { mode: 'local-default', localOrigin: origin, cookieName },
      dev: { ui: { upstream: vite.resolvedUrls.local[0].replace(/\/$/, '') } }
    }
  };
  const login = await startHost(hostInput),
    sessionId = login.sessionId;
  browser = await chromium.launch();
  const context = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
  await context.addCookies([{ name: cookieName, value: login.token, url: origin }]);
  page = await context.newPage();
  page.on('pageerror', (error) => report.errors.push(error.message));
  const navigations = [];
  report.navigations = navigations;
  page.on('framenavigated', (frame) => {
    if (frame === page.mainFrame()) navigations.push({ phase, url: frame.url() });
  });
  const streams = [];
  page.on('request', (request) => {
    if (
      request.url().includes('/events') &&
      new URL(request.url()).searchParams.get('stream') === '1'
    )
      streams.push({ url: request.url(), phase });
  });
  const read = async (path) => {
    const response = await context.request.get(`${origin}/api/v1/sessions/${sessionId}/${path}`, {
      timeout: 10000
    });
    assert.ok(response.ok(), `${path}:${response.status()}`);
    return response.json();
  };
  const items = async () => (await read('items?limit=500')).items;
  const turnState = async (id) =>
    (await items()).find(
      (item) => item.payload?.externalTurn && item.payload.externalActivity.turnId === id
    )?.payload;
  const idsBySource = new Map();
  const durableEvents = new Map();
  async function verifySnapshot(label, completedTurn) {
    const all = await items();
    const native = all.filter((item) => item.payload?.externalActivity);
    const keys = native.map((item) => {
      const ref = item.payload.externalActivity;
      return `${ref.turnId}/${ref.itemRef}`;
    });
    assert.equal(new Set(keys).size, keys.length, 'duplicate native item');
    for (const [index, item] of native.entries()) {
      const old = idsBySource.get(keys[index]);
      if (old) assert.equal(item.itemId, old, 'item identity changed');
      idsBySource.set(keys[index], item.itemId);
    }
    for (const key of idsBySource.keys()) assert.ok(keys.includes(key), `lost item:${key}`);
    if (completedTurn) {
      const source = new CodexPresentation(threadId, completedTurn);
      for (const event of sourceEvents.filter(
        (e) => e.method === 'item/completed' && e.turnId === completedTurn
      ))
        source.item(event.item);
      assert.ok(source.items.size > 0);
      for (const value of source.items.values()) {
        const saved = native.find(
          (item) =>
            item.payload.externalActivity.turnId === completedTurn &&
            item.payload.externalActivity.itemRef === value.itemRef
        );
        assert.ok(saved, `missing source fact:${value.itemRef}`);
        assert.equal(saved.payload.status, value.status);
        if (value.text !== undefined)
          assert.equal(
            saved.payload[value.kind === 'reasoning' ? 'reasoning' : 'text'],
            value.text
          );
        if (value.kind === 'tool')
          assert.equal(JSON.parse(saved.payload.detail).output, value.output ?? '');
      }
      assert.equal((await turnState(completedTurn))?.status, 'succeeded');
      const final = source.output().trim();
      assert.ok(final.length > 0);
      // Markdown formatting is ignored, actual final prose must reach the real page.
      await until(
        async () =>
          (await page.locator('body').innerText()).includes(
            final.split('\n').at(-1).replaceAll(/[*`]/g, '').trim()
          ),
        'final-visible'
      );
      const last = [...source.items.values()].filter((item) => item.kind === 'message').at(-1);
      const answer = native.find(
        (item) =>
          item.payload.externalActivity.turnId === completedTurn &&
          item.payload.externalActivity.itemRef === last.itemRef
      );
      await page
        .locator(`.sess-message[data-item-id="${answer.itemId}"]`)
        .waitFor({ state: 'visible' });
      assert.equal(await page.locator(`.sess-message[data-item-id="${answer.itemId}"]`).count(), 1);
    }
    const events = await read('events?limit=500');
    assert.ok(events.events.length < 500, 'acceptance needs event pagination');
    assert.equal(
      new Set(events.events.map((event) => event.eventId)).size,
      events.events.length,
      'duplicate durable event'
    );
    for (const [id, prior] of durableEvents)
      assert.deepEqual(
        events.events.find((event) => event.eventId === id),
        prior,
        'durable event lost or altered'
      );
    for (const event of events.events) durableEvents.set(event.eventId, event);
    const visibleIds = await page
      .locator('.sess-message[data-item-id]')
      .evaluateAll((elements) => elements.map((element) => element.getAttribute('data-item-id')));
    assert.equal(new Set(visibleIds).size, visibleIds.length, 'duplicate rendered message');
    report.snapshots.push({
      label,
      items: native.length,
      events: events.events.length,
      cursor: events.cursor ?? events.nextCursor
    });
    return { all, events: events.events };
  }
  async function startTurn(text) {
    const result = await driver.request('turn/start', {
      threadId,
      input: [{ type: 'text', text, text_elements: [] }],
      approvalPolicy: 'never'
    });
    return result.turn.id;
  }
  async function waitCommand(id) {
    await until(
      () =>
        sourceEvents.some(
          (e) =>
            e.method === 'item/started' && e.turnId === id && e.item.type === 'commandExecution'
        ),
      'real-command-start'
    );
  }
  async function complete(id) {
    const end = await until(
      () => sourceEvents.find((e) => e.method === 'turn/completed' && e.turn.id === id),
      'real-turn-completion'
    );
    assert.equal(end.turn.status, 'completed');
    await until(async () => (await turnState(id))?.status === 'succeeded', 'observed-completion');
  }
  await page.goto(`${origin}/session/${sessionId}`, { waitUntil: 'domcontentloaded' });
  const welcome = page.getByRole('heading', { name: '欢迎使用 KeeCo', exact: true });
  await welcome.waitFor();
  await welcome.focus();
  await page.keyboard.press('Escape');
  await welcome.waitFor({ state: 'hidden' });
  const documentStarted = await page.evaluate(() => performance.timeOrigin);
  const initialCookie = (await context.cookies(origin)).find(
    (cookie) => cookie.name === cookieName
  )?.value;

  phase = 'browser-disconnect';
  const first = await startTurn(
    '请实际执行一条只读 shell 命令 `sleep 12; printf recovery_browser_ok`，然后用一行中文报告实际输出；不要修改文件。'
  );
  await waitCommand(first);
  await until(async () => !!(await turnState(first)), 'initial-state');
  const beforeOffline = await verifySnapshot('before-browser-offline');
  await context.setOffline(true);
  report.faults.push({ kind: 'browser-offline' });
  await until(
    () => sourceEvents.some((e) => e.method === 'turn/completed' && e.turn.id === first),
    'completion-while-offline'
  );
  await context.setOffline(false);
  await complete(first);
  const afterOffline = await verifySnapshot('after-browser-reconnect', first);
  for (const event of beforeOffline.events)
    assert.ok(afterOffline.events.some((e) => e.eventId === event.eventId));
  report.checks.push('browser-reconnect-recovers-final-without-reload-or-duplicate-items');
  console.log('Browser disconnection recovered.');

  phase = 'observer-disconnect';
  await command('disconnect');
  await until(
    async () => (await turnState(first))?.observation === 'unavailable',
    'observer-unavailable'
  );
  assert.equal((await turnState(first)).status, 'succeeded');
  await page
    .getByText(/同步暂不可用，正在重试/)
    .first()
    .waitFor();
  const second = await startTurn(
    '请实际执行一条只读 shell 命令 `printf recovery_observer_ok`，然后用一行中文报告输出。'
  );
  await until(
    () => sourceEvents.some((e) => e.method === 'turn/completed' && e.turn.id === second),
    'source-completed-during-observer-loss'
  );
  await command('reconnect');
  await complete(second);
  await verifySnapshot('after-observer-reconnect', second);
  assert.equal((await turnState(first)).observation, 'current');
  report.checks.push('observer-process-loss-retains-content-and-terminal-result-then-fills-gap');
  console.log('Read-only observer disconnection recovered.');

  phase = 'api-restart';
  const third = await startTurn(
    '请实际执行一条只读 shell 命令 `sleep 12; printf recovery_api_ok`，然后用一行中文报告输出。'
  );
  await waitCommand(third);
  await until(async () => !!(await turnState(third)), 'pre-crash-state');
  const beforeCrash = await verifySnapshot('before-api-sigkill');
  const oldPid = worker.pid;
  await crashHost();
  await until(
    () => sourceEvents.some((e) => e.method === 'turn/completed' && e.turn.id === third),
    'completion-while-api-dead'
  );
  const restarted = await startHost({ ...hostInput, startDisconnected: true });
  assert.notEqual(restarted.pid, oldPid);
  assert.equal(restarted.sessionId, sessionId);
  await until(
    async () => (await turnState(third))?.observation === 'unavailable',
    'restart-while-observer-disconnected'
  );
  assert.equal((await turnState(first))?.status, 'succeeded');
  await verifySnapshot('restarted-host-with-source-still-disconnected');
  await command('reconnect');
  report.checks.push('restart-during-source-outage-restores-snapshot-and-marks-unavailable');
  // Retain the original browser and cookie; do not reload or relogin.
  await complete(third);
  const afterCrash = await verifySnapshot('after-api-restart', third);
  assert.equal(
    await page.evaluate(() => performance.timeOrigin),
    documentStarted,
    'API restart reloaded the document'
  );
  assert.equal(
    (await context.cookies(origin)).find((cookie) => cookie.name === cookieName)?.value,
    initialCookie,
    'restart replaced login'
  );
  assert.equal(await welcome.count(), 0, 'restart reopened dismissed welcome');
  for (const event of beforeCrash.events)
    assert.ok(afterCrash.events.some((e) => e.eventId === event.eventId));
  report.checks.push(
    'api-sigkill-restart-keeps-authentication-event-prefix-identities-and-catches-up'
  );
  console.log('API process restart recovered.');

  phase = 'codex-restart';
  const fourth = await startTurn('请实际运行一条只读 shell 命令 `sleep 30`，等执行完再回复一句。');
  await waitCommand(fourth);
  await until(async () => !!(await turnState(fourth)), 'pre-source-crash-state');
  const requestsBeforeCrash = provider.calls.length;
  report.faults.push({ kind: 'codex-sigkill', pid: driver.child.pid });
  const stopped = once(driver.child, 'exit');
  driver.child.kill('SIGKILL');
  await stopped;
  await driver.close();
  await connectDriver();
  await driver.request('thread/read', { threadId, includeTurns: false });
  await until(
    async () => (await turnState(fourth))?.status === 'unknown',
    'interrupted-without-completion-is-unknown'
  );
  await wait(6500);
  assert.equal(provider.calls.length, requestsBeforeCrash, 'observation replayed model work');
  assert.equal((await turnState(fourth)).status, 'unknown');
  await verifySnapshot('after-source-restart-no-automatic-replay');
  // Explicit user-authorized new work is distinct from observation recovery.
  await driver.request('thread/resume', {
    threadId,
    model: provider.model.modelId,
    cwd: workspace,
    approvalPolicy: 'never',
    sandbox: 'read-only'
  });
  const fifth = await startTurn(
    '上一次执行因进程停止而中断，不要重新执行 sleep 或任何工具。现在仅回复一行：恢复后新的回复。'
  );
  await complete(fifth);
  await verifySnapshot('after-explicit-continuation', fifth);
  report.checks.push(
    'codex-process-restart-preserves-unknown-and-does-not-replay-work',
    'explicit-new-turn-after-restart-no-duplicate-history'
  );
  console.log('Codex restart and explicit continuation verified.');
  assert.ok(
    !methods.some((method) => ['thread/resume', 'thread/start', 'turn/start'].includes(method)),
    'observer mutated source'
  );
  assert.equal(await page.getByText('本轮没有文本回复。', { exact: true }).count(), 0);
  const stable = await verifySnapshot('before-stability-poll');
  phase = 'repeated-reconnect';
  for (let attempt = 0; attempt < 3; attempt++) {
    const before = streams.length;
    await context.setOffline(true);
    await wait(1500);
    await context.setOffline(false);
    await until(() => streams.length > before, 'repeat-stream-reconnect');
    await wait(1500);
    await verifySnapshot(`repeat-reconnect-${attempt + 1}`);
  }
  await wait(11000);
  const settled = await verifySnapshot('after-stability-poll');
  assert.deepEqual(
    settled.all.map((item) => [item.itemId, item.revision]),
    stable.all.map((item) => [item.itemId, item.revision])
  );
  assert.equal(
    settled.events.length,
    stable.events.length,
    'unchanged snapshots duplicated events'
  );
  report.checks.push(
    'unchanged-snapshots-do-not-append-events-or-increment-revisions',
    'observer-only-used-read-protocol',
    'repeated-cursor-reconnect-no-duplicate-visible-messages'
  );
  for (const width of [1440, 390]) {
    await page.setViewportSize({ width, height: 1000 });
    await wait(500);
    await page.screenshot({ path: join(evidence, `recovered-${width}.png`), fullPage: true });
  }
  report.streamReconnects = streams.map((stream) => ({
    phase: stream.phase,
    hasCursor: new URL(stream.url).searchParams.has('cursor')
  }));
  report.pageNavigations = navigations.length;
  assert.equal(
    await page.evaluate(() => performance.timeOrigin),
    documentStarted,
    'recovery reloaded the document'
  );
  assert.ok(
    report.streamReconnects.some(
      (stream) => stream.phase === 'browser-disconnect' && stream.hasCursor
    )
  );
  assert.ok(
    report.streamReconnects.some((stream) => stream.phase === 'api-restart' && stream.hasCursor)
  );
  report.unverified = [
    'other providers, Windows and installed builds; provider model network outage; histories exceeding bounded snapshot coverage'
  ];
  const successful = provider.calls.filter((call) => call.status === 'succeeded');
  report.failedModelAttempts = provider.calls
    .filter((call) => call.status !== 'succeeded')
    .map((call) => call.status);
  assert.ok(successful.length >= 8 && successful.every((call) => call.billingReceipts === 1));
  assert.deepEqual(report.errors, []);
  report.passed = true;
} catch (error) {
  report.failure = { phase, message: String(error), stack: error.stack };
  process.exitCode = 1;
  await page?.screenshot({ path: join(evidence, 'failure.png'), fullPage: true }).catch(() => {});
} finally {
  report.calls = provider?.calls;
  const cleanup = await Promise.allSettled([browser?.close(), driver?.close()]);
  if (worker && worker.exitCode === null && worker.signalCode === null) {
    try {
      await command('close');
    } catch {
      await crashHost();
    }
  }
  cleanup.push(
    ...(await Promise.allSettled([vite?.close(), translation?.close(), provider?.close()]))
  );
  for (const request of pending.values()) clearTimeout(request.timer);
  try {
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  } catch (error) {
    cleanup.push({ status: 'rejected', reason: error });
  }
  report.cleaned = cleanup.every((result) => result.status === 'fulfilled');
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
        passed: report.passed,
        cleaned: report.cleaned,
        checks: report.checks,
        failure: report.failure,
        calls: report.calls?.map((c) => ({ status: c.status, billingReceipts: c.billingReceipts }))
      },
      null,
      2
    )
  );
}
