// Isolated real meeting owner/UI checks. Synthetic microphone and ASR transport only.
/* global document, innerWidth, navigator, window, DOMException, localStorage, getComputedStyle, AudioContext, OfflineAudioContext */
import assert from 'node:assert/strict';
import { randomBytes, createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { mkdtemp, mkdir, rm, writeFile, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createServer } from 'node:net';
import { createServer as createHttpServer } from 'node:http';
import { meetingModelReply, sendMeetingModelReply } from './meeting-model.mjs';
import { chromium, _electron } from 'playwright';
import { electronBinary } from '../lib/electron-binary.mjs';
import { createServer as createViteServer } from 'vite';
import { WebSocketServer } from 'ws';
import { configSchema } from '@keeco/config';
import { startPersonalLocal } from '../../apps/api/dist/local-entry.js';
const root = await mkdtemp(join(tmpdir(), 'keeco-meeting-duplex-'));
const evidence = resolve(process.argv[2] ?? '.local/meeting-duplex');
const report = {
  passed: false,
  cleaned: false,
  isolated: true,
  realModel: false,
  realAsr: false,
  microphone:
    'synthetic input/output devices, real PCM capture and Opus encoding; simulated ASR/model; OS devices and audible playback not tested',
  checks: [],
  layouts: [],
  pageErrors: []
};
let host, browser, page, vite, speech, provider, desktopApp;
const appIndex = process.argv.indexOf('--app');
if (appIndex >= 0 && (!process.argv[appIndex + 1] || process.argv[appIndex + 1].startsWith('--')))
  throw new Error('Missing --app installation path');
const installedApp = appIndex < 0 ? null : resolve(process.argv[appIndex + 1]);
const nativeHost = !!installedApp || process.argv.includes('--native-host');
const desktop = nativeHost || process.argv.includes('--desktop');
let backendPid;
const soakMinutes = Number(
  process.argv.find((v) => v.startsWith('--soak-minutes='))?.split('=')[1] ?? 0
);
assert.ok(Number.isFinite(soakMinutes) && soakMinutes >= 0 && soakMinutes <= 60);
report.soakMinutes = soakMinutes;
report.nativeHost = nativeHost;
report.installedApp = installedApp;
const settingsOnly = process.argv.includes('--settings-only');
const virtualAudio = process.argv.includes('--virtual-audio');
report.virtualAudio = virtualAudio;
if (virtualAudio)
  report.microphone =
    'WebAudio oscillator test input; native AudioWorklet/MediaRecorder/PCM/Opus; simulated ASR/model; OS devices and audible output skipped';
report.settingsOnly = settingsOnly;
if (settingsOnly)
  report.microphone =
    'capture not exercised; unanswered microphone request simulated only to verify cancellation';
let modelFailed = true;
let modelCalls = 0;
let finishAfterThree = true;
let speechConnections = 0;
let firstDefinitions;
let audioBytes = 0;
const until = async (read, timeout = 20000) => {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    const value = await read();
    if (value) return value;
    await new Promise((done) => setTimeout(done, 100));
  }
  throw new Error('meeting_strip_condition_timed_out');
};
await mkdir(evidence, { recursive: true });
try {
  if (!installedApp) {
    vite = await createViteServer({
      root: resolve('src/client'),
      configFile: resolve('src/client/vite.config.ts'),
      cacheDir: join(root, 'vite'),
      server: { host: '127.0.0.1', port: 0, hmr: false, watch: null }
    });
    await vite.listen();
  }
  const socket = createServer();
  await new Promise((done) => socket.listen(0, '127.0.0.1', done));
  const port = socket.address().port;
  await new Promise((done) => socket.close(done));
  const origin = `http://127.0.0.1:${port}`,
    key = randomBytes(32),
    cookieName = `meeting_strip_${randomBytes(6).toString('hex')}`;
  if (!nativeHost)
    host = await startPersonalLocal(
      configSchema.parse({
        server: { port },
        identity: { mode: 'local-default', localOrigin: origin, cookieName },
        personal: { dataRoot: join(root, 'data') },
        artifacts: { directory: join(root, 'attachments') },
        logging: { level: 'silent' },
        dev: { ui: { upstream: vite.resolvedUrls.local[0].replace(/\/$/, '') } }
      }),
      {
        admissionRuns: true,
        hostKey: {
          id: 'isolated-meeting-strip',
          state: async () => 'available',
          current: async () => ({ keyId: 'isolated-meeting-strip', key }),
          historical: async () => null,
          close: async () => {}
        }
      }
    );
  const login = await host?.accounts.localDefault({
    ip: null,
    userAgent: 'isolated-meeting-strip'
  });
  let context;
  if (desktop) {
    const entry = join(root, 'main.cjs');
    await writeFile(
      entry,
      `const {app,BrowserWindow}=require('electron');app.whenReady().then(()=>{new BrowserWindow({show:false,width:1440,height:1000,webPreferences:{sandbox:true,contextIsolation:true,nodeIntegration:false,backgroundThrottling:false}}).loadURL('about:blank');});`
    );
    if (nativeHost) {
      await mkdir(join(root, 'data'), { recursive: true });
      const template = await readFile(
        installedApp
          ? join(installedApp, 'Contents/Resources/config.desktop.yaml')
          : 'apps/desktop/resources/config.desktop.yaml',
        'utf8'
      );
      await writeFile(
        join(root, 'data/config.yaml'),
        template
          .replaceAll('{{port}}', String(port))
          .replaceAll('{{dataRoot}}', JSON.stringify(join(root, 'data')))
          .replace('cookieName: keeco_desktop', `cookieName: ${cookieName}`) +
          (installedApp
            ? ''
            : `\ndev:\n  ui:\n    upstream: ${new URL(vite.resolvedUrls.local[0]).origin}\n`)
      );
    }
    desktopApp = await _electron.launch({
      executablePath: installedApp ? join(installedApp, 'Contents/MacOS/KeeCo') : electronBinary(),
      args: [
        ...(nativeHost
          ? [
              ...(installedApp ? [] : [resolve('apps/desktop')]),
              '--data-root',
              join(root, 'data'),
              ...(installedApp ? [] : ['--node-binary', process.execPath]),
              '--no-tray',
              '--acceptance'
            ]
          : [entry]),
        '--user-data-dir=' + join(root, 'desktop-profile'),
        '--use-fake-device-for-media-stream',
        '--use-fake-ui-for-media-stream',
        '--disable-audio-input',
        '--disable-audio-output'
      ],
      env: { ...process.env, NODE_OPTIONS: '', ELECTRON_RUN_AS_NODE: '' }
    });
    context = desktopApp.context();
    if (nativeHost) {
      const status = await until(async () => {
        const state = await readFile(join(root, 'data/run/desktop-status.json'), 'utf8')
          .then(JSON.parse)
          .catch(() => null);
        if (state?.backend.phase === 'failed') throw new Error(state.backend.lastError?.code);
        return state?.backend.phase === 'ready' ? state : null;
      }, 60000);
      backendPid = status.backend.pid;
      if (installedApp) {
        assert.equal(status.app.packaged, true);
        report.installedVersion = status.app.version;
      }
      const main = await desktopApp.firstWindow();
      await main.waitForURL((url) => url.origin === origin, { timeout: 60000 });
      await until(async () => (await context.request.get(origin + '/api/v1/me')).status() === 200);
    }
    report.runtime = await desktopApp.evaluate(({ BrowserWindow }, origin) => {
      const main = BrowserWindow.getAllWindows().find((window) =>
        window.webContents.getURL().startsWith(origin)
      );
      return {
        electron: process.versions.electron,
        chromium: process.versions.chrome,
        hidden: !main.isVisible(),
        backgroundThrottling: main.webContents.backgroundThrottling
      };
    }, origin);
  } else {
    browser = await chromium.launch({
      headless: true,
      args: [
        '--use-fake-device-for-media-stream',
        '--use-fake-ui-for-media-stream',
        '--disable-audio-input',
        '--disable-audio-output'
      ]
    });
    context = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
  }
  if (login)
    await context.addCookies([{ name: cookieName, value: login.login.token, url: origin }]);
  await context.addInitScript((virtualAudio) => {
    if (virtualAudio) {
      const NativeAudioContext = window.AudioContext;
      window.AudioContext = class extends NativeAudioContext {
        constructor(options = {}) {
          super({ ...options, sinkId: { type: 'none' } });
        }
      };
    }
    window.__meetingMicrophoneMissing = false;
    window.__meetingMicrophoneStage = 'not-requested';
    const original = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
    navigator.mediaDevices.getUserMedia = async (constraints) => {
      window.__meetingMicrophoneStage = 'requesting';
      if (window.__meetingMicrophonePending) return new Promise(() => {});
      async function virtualInput() {
        const ctx = new AudioContext({ sampleRate: 48000, sinkId: { type: 'none' } });
        const oscillator = ctx.createOscillator();
        const gain = ctx.createGain();
        gain.gain.value = 0.1;
        const destination = ctx.createMediaStreamDestination();
        oscillator.frequency.value = 440;
        oscillator.connect(gain).connect(destination);
        oscillator.start();
        await ctx.resume();
        const track = destination.stream.getAudioTracks()[0];
        const stop = track.stop.bind(track);
        track.stop = () => {
          stop();
          oscillator.stop();
          void ctx.close();
        };
        return destination.stream;
      }
      const stream = await (window.__meetingMicrophoneMissing
        ? Promise.reject(new DOMException('No microphone', 'NotFoundError'))
        : virtualAudio
          ? virtualInput()
          : original(constraints));
      window.__meetingMicrophoneStage = 'acquired';
      return stream;
    };
  }, virtualAudio);
  const api = async (path, data) => {
    const response =
      data === undefined
        ? await context.request.get(origin + path)
        : await context.request.post(origin + path, { headers: { origin }, data });
    assert.ok([200, 201].includes(response.status()), `${path}: ${await response.text()}`);
    return response.json();
  };
  speech = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await new Promise((done) => speech.once('listening', done));
  speech.on('connection', (client, request) => {
    speechConnections++;
    assert.equal(request.headers.authorization, 'Bearer isolated-strip-speech');
    client.on('message', (raw) => {
      const frame = JSON.parse(raw.toString());
      if (frame.type === 'input_audio_buffer.append')
        audioBytes += Buffer.from(frame.audio, 'base64').length;
      if (frame.type === 'input_audio_buffer.commit') client.close(1000);
    });
  });
  await api('/api/self/v1/asr-preference/update', {
    mode: 'stream',
    provider: 'openai_compatible',
    providerConfig: {
      baseUrl: `ws://127.0.0.1:${speech.address().port}`,
      apiKey: 'isolated-strip-speech'
    }
  });
  provider = createHttpServer(async (request, response) => {
    let raw = '';
    for await (const chunk of request) raw += chunk;
    const body = JSON.parse(raw);
    modelCalls++;
    firstDefinitions ??= body.tools?.map((tool) => tool.function.name);
    if (modelFailed) {
      response.writeHead(401, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ error: { message: 'isolated provider failure' } }));
      return;
    }
    const reply = meetingModelReply(body);
    const nextCall = reply.tool_calls?.some(
      (call) => call.function.name === 'session_meeting_next'
    );
    if (finishAfterThree && reply.page?.readThrough === 3 && nextCall) {
      finishAfterThree = false;
      sendMeetingModelReply(response, body, { content: '本轮整理已保存。' });
    } else sendMeetingModelReply(response, body, reply);
  });
  await new Promise((done) => provider.listen(0, '127.0.0.1', done));
  const registered = await api('/api/v1/model-providers?scope=own', {
    providerKey: 'meeting-duplex',
    name: '隔离整理模型',
    baseUrl: 'http://127.0.0.1:' + provider.address().port + '/v1',
    apiKey: 'fixture-only'
  });
  const model = await api('/api/v1/models?scope=own', {
    providerId: registered.data.id,
    modelId: 'meeting-duplex',
    name: '隔离整理模型',
    upstreamModelId: 'meeting-duplex',
    protocol: 'openai.chat'
  });
  await api('/api/self/v1/models/default', { defaultModelId: model.data.id });
  const { capabilities } = await api('/api/v1/account/capability-authorizations');
  const grants = capabilities.filter((item) =>
    [
      'tools.load',
      'session.meeting.read',
      'session.meeting.next',
      'session.meeting.update'
    ].includes(item.id)
  );
  assert.equal(grants.length, 4);
  await api('/api/v1/account/capability-settings/batch', {
    enabled: true,
    items: grants.map((item) => ({
      capability: item.id,
      revision: item.settingsRevision,
      definitionDigest: item.definitionDigest
    }))
  });
  const { sessionId } = await api('/api/v1/sessions', {
    commandKey: 'meeting-acceptance-' + randomBytes(12).toString('hex'),
    title: '录音条隔离验收'
  });
  const path = `/api/v1/sessions/${sessionId}/meeting`;
  report.sessionId = sessionId;
  await api(path, { action: 'start' });
  await api(path, { action: 'state', status: 'paused', durationMs: 0 });
  page = desktopApp ? await desktopApp.firstWindow() : await context.newPage();
  await page.setViewportSize({ width: 1440, height: 1000 });
  page.setDefaultTimeout(20000);
  // Packaged cold loads (especially Rosetta) include backend and bundle startup.
  page.setDefaultNavigationTimeout(installedApp ? 60000 : 20000);
  page.on('pageerror', (error) => report.pageErrors.push(error.message));
  report.companionRequests = [];
  page.on('request', (request) => {
    if (request.url().includes('/api/v1/personal-companion')) {
      const item = {
        path: new URL(request.url()).pathname,
        method: request.method(),
        startedAt: Date.now()
      };
      report.companionRequests.push(item);
      void request
        .response()
        .then((response) => {
          item.status = response?.status();
          item.elapsedMs = Date.now() - item.startedAt;
        })
        .catch(() => {});
    }
  });
  await page.goto(origin);

  const onboarding = page.getByRole('button', { name: '先看看工作台', exact: true });
  await onboarding.waitFor({ state: 'visible', timeout: 2000 }).catch(() => {});
  if (await onboarding.isVisible()) await onboarding.click();
  await page.goto(origin + '/session/' + sessionId);
  const strip = page.getByRole('region', { name: '会议录音', exact: true });
  // Save through the real controls, reload, then create another meeting. These
  // catalog entries belong solely to the isolated database and are never dialed.
  await api('/api/v1/models?scope=own', {
    providerId: registered.data.id,
    modelId: 'meeting-preference',
    name: '会议偏好验收模型',
    upstreamModelId: 'paraformer-realtime-v2',
    protocol: 'dashscope.asr.realtime'
  });
  const settings = page.getByRole('dialog', { name: '会议设置', exact: true });
  const chosenModel = settings.locator('.sess-meeting-model-choice .ant-select-content');
  async function openSettings() {
    // Allow the full startup budget for session controls on a cold packaged
    // launch, including Rosetta, rather than relying on the visible title.
    await strip.getByRole('button', { name: '会议设置', exact: true }).waitFor({ timeout: 60000 });
    await strip.getByRole('button', { name: '会议设置', exact: true }).click();
    await settings.waitFor();
  }
  async function closeSettings() {
    await settings.getByRole('button', { name: '会议语音设置', exact: true }).focus();
    await page.keyboard.press('Escape');
    await settings.waitFor({ state: 'hidden' });
  }
  async function selectSpeech(label) {
    const select = settings.getByRole('combobox', { name: '转写模型', exact: true });
    await select.click();
    await page
      .locator('.ant-select-dropdown:visible')
      .getByRole('button', { name: '刷新转写模型', exact: true })
      .click();
    await select.fill(label);
    await page.locator('.ant-select-dropdown:visible').getByText(label, { exact: true }).waitFor();
    await select.press('ArrowDown');
    await select.press('Enter');
    await until(async () => (await chosenModel.innerText()) === label);
    await closeSettings();
  }
  await openSettings();
  // Installed macOS hosts advertise system capture, unlike a development
  // Electron host. Keep this synthetic fixture out of OS display permissions.
  if (virtualAudio && installedApp) {
    const source = settings.getByRole('combobox', { name: '录音来源', exact: true });
    await source.click();
    await page
      .locator('.ant-select-dropdown:visible')
      .getByText('仅麦克风', { exact: true })
      .click();
  }
  await selectSpeech('会议偏好验收模型');
  await page.reload();
  await openSettings();
  await until(async () => (await chosenModel.innerText()) === '会议偏好验收模型');
  if (virtualAudio && installedApp) await settings.getByText('仅麦克风', { exact: true }).waitFor();
  await closeSettings();
  await page.getByRole('link', { name: '新会话', exact: true }).click();
  await page.getByText('接下来7天', { exact: true }).waitFor();
  await page.locator('button[aria-label="语音与会议"]:visible').click();
  await page.getByRole('menuitem', { name: '会议模式', exact: true }).click();
  await page.waitForURL(
    (url) => url.pathname !== `/session/${sessionId}` && url.search === '?meeting=1'
  );
  await openSettings();
  await until(async () => (await chosenModel.innerText()) === '会议偏好验收模型');
  await selectSpeech('个人语音配置');
  await page.goto(origin + '/session/' + sessionId);
  await openSettings();
  await until(async () => (await chosenModel.innerText()) === '会议偏好验收模型');
  await selectSpeech('个人语音配置');
  report.checks.push(
    'settings survive reload; new meetings inherit the saved speech model; an existing meeting retains its explicit choice when defaults change'
  );
  if (settingsOnly) {
    for (const width of [1440, 390]) {
      await page.setViewportSize({ width, height: width === 390 ? 844 : 1000 });
      await openSettings();
      assert.equal(await chosenModel.innerText(), '个人语音配置');
      await settings.getByRole('combobox', { name: '转写模型', exact: true }).focus();
      await until(() =>
        settings.evaluate((element) => {
          for (let node = element; node; node = node.parentElement) {
            const style = getComputedStyle(node);
            if (style.visibility === 'hidden' || Number(style.opacity) < 1) return false;
          }
          return true;
        })
      );
      assert.equal(
        await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
        true
      );
      await page.screenshot({
        path: join(evidence, `settings-${width}.png`),
        animations: 'disabled'
      });
      const bounds = await settings.boundingBox();
      report.layouts.push({
        width,
        bounds,
        dialog: await settings.evaluate((el) => ({
          text: el.innerText,
          style: el.getAttribute('style'),
          classes: el.className
        }))
      });
      assert(bounds && bounds.x >= 0 && bounds.x + bounds.width <= width + 1);
      assert(bounds.y >= 0 && bounds.y + bounds.height <= (width === 390 ? 844 : 1000) + 1);
      await closeSettings();
    }
    await page.evaluate(() => {
      window.__meetingMicrophonePending = true;
    });
    const before = (await api(path)).meeting.captureId;
    await strip.getByRole('button', { name: '继续录音', exact: true }).click({ timeout: 120000 });
    await strip.getByRole('button', { name: '取消启动', exact: true }).click();
    await strip.getByRole('button', { name: '继续录音', exact: true }).waitFor();
    assert.equal((await api(path)).meeting.captureId, before);
    assert.equal((await api(path)).meeting.status, 'paused');
    report.checks.push(
      '1440/390px settings and keyboard dismissal; cancelling simulated pending microphone permission creates no server capture'
    );
    if (process.argv.includes('--navigation-only')) {
      await page.setViewportSize({ width: 1440, height: 1000 });
      modelFailed = false;
      await page.getByRole('link', { name: '新会话', exact: true }).click();
      await page.waitForURL((url) => !url.pathname.endsWith(sessionId));
      const composer = page
        .getByRole('region', { name: '向 KeeCo 发消息', exact: true })
        .locator('textarea.agent-composer__input');
      await composer.fill('请简短说明：另一会话能正常工作。');
      assert.equal(await composer.inputValue(), '请简短说明：另一会话能正常工作。');
      await page.getByRole('button', { name: '发送', exact: true }).click();
      await page.waitForURL(
        (url) =>
          /^\/session\/[0-9a-f-]{36}$/.test(url.pathname) && !url.pathname.endsWith(sessionId)
      );
      await page.getByText('聊天与会议并行正常，已收到当前会议上下文。', { exact: true }).waitFor();
      const resolveCompanion = page.waitForResponse(
        (r) =>
          new URL(r.url()).pathname === '/api/v1/personal-companion' &&
          r.request().method() === 'POST'
      );
      await page.getByRole('link', { name: '考拉', exact: true }).click();
      const companion = (await (await resolveCompanion).json()).companion;
      await page.waitForURL((url) => url.pathname === `/session/${companion.sessionId}`);
      report.checks.push('ordinary chat to companion navigation completed');
    }
    report.passed = true;
  } else {
    await strip.getByRole('button', { name: '继续录音', exact: true }).click({ timeout: 120000 });
    await strip.getByRole('button', { name: '暂停', exact: true }).waitFor({ timeout: 90000 });
    await until(() => audioBytes > 6400);
    const startedAt = Date.now();
    console.log('capture-started');
    const say = (text) => {
      for (const client of speech.clients)
        client.send(JSON.stringify({ type: 'transcription.completed', transcript: text }));
    };
    say('先完成语音输入测试，离线回放需要确认。');
    await until(() => modelCalls > 0, 10000);
    report.firstTaskLatencyMs = Date.now() - startedAt;
    assert.ok(report.firstTaskLatencyMs < 10000);
    await until(async () => (await api(path)).meeting.analysis === 'failed');
    assert.ok(firstDefinitions.includes('session_meeting_next'));
    assert.ok(firstDefinitions.includes('session_meeting_update'));
    await strip.getByRole('button', { name: '重试整理', exact: true }).waitFor();
    await strip.getByText('录音中', { exact: true }).waitFor();
    say('配置保存失败，原因还需要调查。');
    await until(async () => (await api(path)).meeting.sources.length === 2);
    assert.equal((await api(path)).meeting.analysis, 'failed');
    for (const width of [1440, 390]) {
      await page.setViewportSize({ width, height: width === 390 ? 844 : 1000 });
      assert.equal(
        await strip.getByRole('button', { name: '暂停', exact: true }).isEnabled(),
        true
      );
      assert.equal(
        await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
        true
      );
      await page.screenshot({ path: join(evidence, 'failed-' + width + '.png') });
    }
    modelFailed = false;
    const retry = strip.getByRole('button', { name: '重试整理', exact: true });
    await retry.focus();
    await page.keyboard.press('Enter');
    await until(async () => (await api(path)).meeting.processedThrough === 2);
    const running = (await api(path)).meeting;
    assert.equal(running.status, 'recording');
    assert.equal(running.analysis, 'running');
    say('小林先检查配置，下次会议前给结论。');
    await until(async () => (await api(path)).meeting.processedThrough === 3);
    assert.equal((await api(path)).meeting.task.submissionToken, running.task.submissionToken);
    await until(async () => (await api(path)).meeting.analysis === 'idle');
    console.log('model-naturally-finished-before-meeting-end');
    report.checks.push(
      'first stable transcript starts analysis; provider failure preserves capture and new transcript; keyboard retry continues the same recording and later updates the same task'
    );
    // Use the real navigation guard and leave the meeting page mounted only as
    // a background resource owner. No second capture or fresh permissions.
    await page.setViewportSize({ width: 1440, height: 1000 });
    await page.getByRole('link', { name: '新会话', exact: true }).click();
    assert.equal(
      await page.getByRole('complementary', { name: '后台会议', exact: true }).count(),
      0
    );
    await page.waitForURL((url) => !url.pathname.endsWith(sessionId));
    const composer = page
      .getByRole('region', { name: '向 KeeCo 发消息', exact: true })
      .locator('textarea.agent-composer__input');
    await composer.fill('请简短说明：另一会话能正常工作。');
    assert.equal(await composer.inputValue(), '请简短说明：另一会话能正常工作。');
    await page.getByRole('button', { name: '发送', exact: true }).click();
    await page.waitForURL(
      (url) => /^\/session\/[0-9a-f-]{36}$/.test(url.pathname) && !url.pathname.endsWith(sessionId)
    );
    await page.getByText('聊天与会议并行正常，已收到当前会议上下文。', { exact: true }).waitFor();
    assert.ok(!page.url().includes(sessionId));
    report.checks.push(
      'another conversation sends a real ordinary task and receives a fixture model reply while recording continues'
    );
    const beforeBackground = audioBytes;
    say('后台录音继续，小林负责检查。');
    await until(async () => (await api(path)).meeting.processedThrough === 4);
    assert.notEqual((await api(path)).meeting.task.submissionToken, running.task.submissionToken);
    report.checks.push(
      'naturally finished organizer resumes on new background transcript in an ordinary task; capture ID and prior evidence are preserved'
    );
    console.log('background-chat-and-analysis-continued');
    await until(() => audioBytes > beforeBackground + 6400);
    assert.equal((await api(path)).meeting.captureId, running.captureId);
    await page.getByRole('link', { name: '考拉', exact: true }).click();
    const returnMeeting = page.getByRole('link', { name: '会议录音中 · 返回会议', exact: true });
    await returnMeeting.waitFor();
    for (const width of [1440, 390]) {
      await page.setViewportSize({ width, height: width === 390 ? 844 : 1000 });
      assert.equal(
        await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
        true
      );
      await returnMeeting.focus();
      await page.screenshot({ path: join(evidence, `koala-meeting-${width}.png`) });
      report.layouts.push({ width, koalaMeetingVisible: true, overflow: false });
    }
    await page.keyboard.press('Enter');
    await page.setViewportSize({ width: 1440, height: 1000 });
    await strip.getByRole('button', { name: '暂停', exact: true }).waitFor();
    // Disconnect the browser transport, independently of upstream/model errors.
    await context.setOffline(true);
    await page.getByRole('button', { name: '重新连接', exact: true }).waitFor();
    await strip.getByText('录音中', { exact: true }).waitFor();
    await page.screenshot({ path: join(evidence, 'offline-recording.png') });
    await context.setOffline(false);
    await page.getByRole('button', { name: '重新连接', exact: true }).waitFor({ state: 'hidden' });
    // CDP offline does not close established WebSockets. End the real upstream
    // socket separately to exercise the speech relay's retryable transport loss.
    for (const client of speech.clients) client.terminate();
    await strip.getByText('转写连接中断，正在重连；录音继续。', { exact: true }).waitFor();
    await strip.getByText('录音中', { exact: true }).waitFor();
    await until(() => speech.clients.size > 0);
    const beforeRecovery = audioBytes;
    await until(() => audioBytes > beforeRecovery + 6400);
    say('连接恢复后继续讨论，预算仍待审批。');
    await until(async () => (await api(path)).meeting.sources.length === 5);
    assert.equal((await api(path)).meeting.captureId, running.captureId);
    report.checks.push(
      'switch to another conversation keeps capture, transcript and original capture ID; Koala returns to the same meeting; speech transport reconnects without reacquiring audio'
    );
    await until(async () => (await page.locator('.sess-turn:visible').count()) === 1);
    assert.equal(await page.getByText('会议整理已开启', { exact: true }).count(), 0);
    assert.equal(await page.getByText('本轮整理已保存。', { exact: true }).count(), 0);
    await page.screenshot({ path: join(evidence, 'meeting-single-process.png') });
    report.checks.push(
      'automatic organizer retries and continuations update one shared process without repeating chat messages'
    );
    // Transcript persistence precedes asynchronous organization. Establish the
    // caught-up baseline before asserting that it stays current in background.
    await until(async () => (await api(path)).meeting.processedThrough === 5, 60000);
    // Actual elapsed time and production recorder/IndexedDB/upload path.
    if (nativeHost) {
      await desktopApp.evaluate(({ BrowserWindow }, origin) => {
        BrowserWindow.getAllWindows()
          .find((w) => w.webContents.getURL().startsWith(origin))
          .hide();
      }, origin);
      assert.equal(
        await desktopApp.evaluate(
          ({ BrowserWindow }, origin) =>
            BrowserWindow.getAllWindows()
              .find((window) => window.webContents.getURL().startsWith(origin))
              .isVisible(),
          origin
        ),
        false
      );
      // With backgroundThrottling disabled Electron can keep Page Visibility
      // "visible" even when the native window is hidden. Check the host above.
      report.backgroundPageVisibility = await page.evaluate(() => document.visibilityState);
    }
    const backgroundStart = Date.now();
    const backgroundBytes = audioBytes;
    const waitMs = Math.max(62000, soakMinutes * 60000);
    let lastProgress = 0;
    await until(async () => {
      const elapsed = Date.now() - startedAt;
      if (elapsed - lastProgress >= 60000) {
        lastProgress = elapsed;
        const m = (await api(path)).meeting;
        console.log(
          JSON.stringify({
            stage: 'recording-soak',
            elapsedMs: elapsed,
            audioBytes,
            savedSegments: m.audioSegments?.length ?? 0,
            status: m.status,
            analysis: m.analysis,
            processedThrough: m.processedThrough
          })
        );
        assert.equal(m.status, 'recording');
        assert.equal(m.captureId, running.captureId);
        assert.equal(m.analysis, 'running');
        assert.equal(m.processedThrough, 5);
      }
      return (
        Date.now() - backgroundStart >= waitMs &&
        (await api(path)).meeting.audioSegments?.length >= Math.floor(waitMs / 60000)
      );
    }, waitMs + 30000);
    assert.ok(audioBytes > backgroundBytes + 6400);
    report.backgroundMs = Date.now() - backgroundStart;
    report.clock = await strip.getByRole('timer').innerText();
    if (nativeHost) {
      // The desktop companion window is retired. The host itself shows the main
      // window and returns to the same recording through the navigation channel.
      await desktopApp.evaluate(
        ({ BrowserWindow }, { origin, route }) => {
          const main = BrowserWindow.getAllWindows().find((window) =>
            window.webContents.getURL().startsWith(origin)
          );
          main.show();
          main.webContents.send('keeco-host:navigate', route);
        },
        { origin, route: `/session/${sessionId}?meeting=1` }
      );
      await page.waitForURL(
        (url) => url.pathname === `/session/${sessionId}` && url.search === '?meeting=1'
      );
      assert.equal((await api(path)).meeting.captureId, running.captureId);
      report.checks.push(
        'production native recording keeps its capture while the main window is hidden and returns to the same recording via host IPC'
      );
    }
    await page.setViewportSize({ width: 1440, height: 1000 });
    const pane = page.getByRole('complementary', { name: '会议记录', exact: true });
    if (!(await pane.isVisible()))
      await page.getByRole('button', { name: '会议记录', exact: true }).click();
    const audio = pane.locator('audio');
    await audio.waitFor();
    if (virtualAudio) {
      report.playback = await audio.evaluate(async (element) => {
        const data = await fetch(element.currentSrc || element.src).then((r) => r.arrayBuffer());
        const bytes = data.byteLength;
        const decoded = await new OfflineAudioContext(1, 48000, 48000).decodeAudioData(data);
        const samples = decoded.getChannelData(0);
        let energy = 0;
        for (const sample of samples) energy += sample * sample;
        return {
          mode: 'offline Opus decode; audible playback skipped',
          duration: decoded.duration,
          rms: Math.sqrt(energy / samples.length),
          bytes
        };
      });
      assert.ok(report.playback.duration > 55);
      assert.ok(report.playback.rms > 0.001);
    } else {
      await audio.evaluate(async (element) => {
        await element.play();
      });
      await until(() => audio.evaluate((element) => element.currentTime > 0 && !element.paused));
      report.playback = await audio.evaluate((element) => ({
        readyState: element.readyState,
        currentTime: element.currentTime,
        error: element.error?.code ?? null
      }));
      await audio.evaluate((element) => element.pause());
    }
    await page.screenshot({ path: join(evidence, 'live-desktop.png') });
    const savedAudioIds = (await api(path)).meeting.audioSegments.map(
      (segment) => segment.attachmentId
    );
    // A real reload releases the browser lock but leaves the server capture active.
    // Resuming must preserve saved evidence and obtain a new authoritative capture.
    page.once('dialog', (dialog) => {
      void dialog.accept().catch(() => undefined);
    });
    if (desktopApp) {
      // This isolated fixture explicitly accepts leaving its own recording page.
      await desktopApp.evaluate(({ BrowserWindow }, origin) => {
        BrowserWindow.getAllWindows()
          .find((w) => w.webContents.getURL().startsWith(origin))
          .webContents.once('will-prevent-unload', (event) => event.preventDefault());
      }, origin);
    }
    await page.reload();
    await strip.getByText('录音待恢复', { exact: true }).waitFor();
    assert.equal(await strip.getByRole('button', { name: '暂停', exact: true }).count(), 0);
    const resume = strip.getByRole('button', { name: '继续录音', exact: true });
    await resume.focus();
    await page.keyboard.press('Enter');
    await strip.getByRole('button', { name: '暂停', exact: true }).waitFor({ timeout: 90000 });
    assert.notEqual((await api(path)).meeting.captureId, running.captureId);
    const resumedAudioIds = (await api(path)).meeting.audioSegments.map(
      (segment) => segment.attachmentId
    );
    assert.ok(savedAudioIds.length >= 1);
    assert.ok(savedAudioIds.every((id) => resumedAudioIds.includes(id)));
    report.checks.push(
      'reload preserves prior audio, does not auto-record, and keyboard resume recovers a stale recording'
    );
    await until(() => speech.clients.size > 0);
    say('恢复录音后继续：保留之前的全部记录。');
    await until(async () => (await api(path)).meeting.sources.length === 6);
    await strip.getByRole('button', { name: '结束会议', exact: true }).click();
    await until(async () => {
      const m = (await api(path)).meeting;
      return m.status === 'ended' && m.finalized && m.analysis === 'idle';
    });
    const ended = (await api(path)).meeting;
    assert.equal(ended.sources.length, 6);
    assert.ok(ended.audioSegments.length >= 2);
    report.checks.push(
      'real minute boundary keeps timer and capture advancing; independently saved audio decodes or plays; ending capture finalizes all transcript without a new task'
    );
    await page.reload();
    // Packaged Intel runs under Rosetta can take longer to restore the page after reload.
    await strip.getByText('会议已结束', { exact: true }).waitFor({ timeout: 60000 });
    assert.equal(await strip.getByRole('button', { name: '暂停', exact: true }).count(), 0);
    report.modelCalls = modelCalls;
    report.speechConnections = speechConnections;
    report.audioSegments = ended.audioSegments.length;
    assert.deepEqual(report.pageErrors, []);
    report.passed = true;
  }
} catch (error) {
  report.error = error.stack ?? String(error);
  if (page) {
    report.navigation = await page
      .evaluate(async () => {
        const { router } = await import('/app/routes.tsx');
        return {
          location: router.state.location.pathname,
          blockers: [...router.state.blockers].map(([key, value]) => ({
            key,
            state: value.state,
            location: value.location?.pathname
          }))
        };
      })
      .catch(() => null);
    report.captureDebug = await page
      .evaluate(
        async (id) => ({
          microphone: window.__meetingMicrophoneStage,
          recordingMessages: [...document.querySelectorAll('.sess-meeting-strip')].map(
            (node) => node.textContent
          ),
          locks: await navigator.locks.query(),
          meeting: await fetch(`/api/v1/sessions/${id}/meeting`).then((r) => r.json()),
          preferences: Object.fromEntries(
            Object.entries(localStorage).filter(([key]) => key.startsWith('keeco.meeting.speech'))
          )
        }),
        report.sessionId
      )
      .catch(() => null);
    if (report.captureDebug)
      Object.assign(report.captureDebug, { speechClients: speech?.clients.size, audioBytes });
    report.visiblePage = (
      await page
        .locator('body')
        .innerText()
        .catch(() => '')
    ).slice(-9000);
    report.voiceControls = await page.locator('.agent-home-voice').evaluateAll((buttons) =>
      buttons.map((button) => ({
        label: button.getAttribute('aria-label'),
        disabled: button.disabled,
        visible: button.getBoundingClientRect().width > 0
      }))
    );
    await page.screenshot({ path: join(evidence, 'failure.png') }).catch(() => {});
  }
  process.exitCode = 1;
} finally {
  if (desktopApp)
    await desktopApp
      .evaluate(({ BrowserWindow }) => {
        for (const window of BrowserWindow.getAllWindows()) window.destroy();
      })
      .catch(() => {});
  await desktopApp?.close();
  await browser?.close();
  for (const socket of speech?.clients ?? []) socket.terminate();
  if (speech) await new Promise((done) => speech.close(done));
  await host?.close();
  if (provider) {
    provider.closeAllConnections();
    await new Promise((done) => provider.close(done));
  }
  await vite?.close();
  if (backendPid)
    await until(() => {
      try {
        process.kill(backendPid, 0);
        return false;
      } catch {
        return true;
      }
    }, 20000);
  if (nativeHost) {
    const name = `KeeCo Acceptance ${createHash('sha256').update(join(root, 'data')).digest('hex').slice(0, 16)}`;
    const cleanup = spawnSync('/usr/bin/security', [
      'delete-generic-password',
      '-s',
      `${name} Safe Storage`
    ]);
    report.keychainCleaned = cleanup.status === 0 || cleanup.status === 44;
  }
  await rm(root, { recursive: true, force: true });
  report.cleaned = !nativeHost || report.keychainCleaned;
  await writeFile(join(evidence, 'report.json'), JSON.stringify(report, null, 2));
  console.log(JSON.stringify(report, null, 2));
}
