import { meetingModelReply, sendMeetingModelReply } from './meeting-model.mjs';
// Isolated desktop UI -> microphone/worklet -> local SQLite ASR -> provider.
// Default: deterministic provider, synthetic microphone; --real: user configures provider.
/* global document, window, innerWidth, HTMLAnchorElement, location, performance, navigator */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { spawnSync, execFileSync } from 'node:child_process';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { electronBinary } from '../lib/electron-binary.mjs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { WebSocketServer } from 'ws';
import { _electron, chromium } from 'playwright';
import { allocateLoopbackPort } from '../../apps/desktop/dist/config-bootstrap.js';

const real = process.argv.includes('--real');
const web = process.argv.includes('--web');
const visual = process.argv.includes('--visual');
const durableAudio = process.argv.includes('--durable-audio');
const captureInterruption = process.argv.includes('--capture-interruption');
const delayedMicrophone = process.argv.includes('--delayed-microphone');
const agenda = process.argv.includes('--agenda');
const uiArg = process.argv.find((argument) => argument.startsWith('--ui-upstream='));
const uiUpstream = uiArg ? new URL(uiArg.slice('--ui-upstream='.length)) : undefined;
assert.ok(
  !uiUpstream ||
    (uiUpstream.protocol === 'http:' &&
      ['127.0.0.1', 'localhost'].includes(uiUpstream.hostname) &&
      !uiUpstream.username &&
      !uiUpstream.password &&
      !uiUpstream.search &&
      !uiUpstream.hash &&
      uiUpstream.pathname === '/')
);
const soakArg = process.argv.find((argument) => argument.startsWith('--soak-minutes='));
const soakMinutes = soakArg ? Number(soakArg.split('=')[1]) : 0;
const intelligence = process.argv.includes('--intelligence') || visual;
const meeting = process.argv.includes('--meeting') || intelligence;
assert.ok(!intelligence || !real, 'Intelligence acceptance uses an isolated model protocol server');
assert.ok(
  !agenda ||
    (intelligence &&
      !web &&
      !real &&
      !visual &&
      !durableAudio &&
      !captureInterruption &&
      !delayedMicrophone &&
      !soakMinutes),
  'Agenda acceptance uses the isolated desktop and complete shared meeting flow'
);
assert.ok(
  !durableAudio || (intelligence && !visual),
  'Durable audio checks require full intelligence acceptance'
);
assert.ok(!captureInterruption || (intelligence && !visual && !durableAudio));
assert.ok(
  !delayedMicrophone ||
    (intelligence && !visual && !durableAudio && !captureInterruption && !soakMinutes && !real)
);
assert.ok(!soakArg || (Number.isInteger(soakMinutes) && soakMinutes >= 1 && soakMinutes <= 180));
assert.ok(
  !soakMinutes || (intelligence && !visual && !durableAudio && !captureInterruption && !real)
);
const root = await mkdtemp(join(tmpdir(), 'keeco-asr-acceptance-'));
const data = join(root, 'data');
const evidence = resolve(
  (web ? '.local/web-' : '.local/') +
    (agenda
      ? 'meeting-agenda-live'
      : delayedMicrophone
        ? 'meeting-delayed-microphone'
        : soakMinutes
          ? `meeting-soak-${soakMinutes}m`
          : captureInterruption
            ? 'meeting-capture-interruption'
            : durableAudio
              ? 'meeting-durable-audio'
              : visual
                ? 'unified-meeting-design'
                : intelligence
                  ? 'personal-local-meeting-live'
                  : meeting
                    ? real
                      ? 'personal-local-meeting-real'
                      : 'personal-local-meeting'
                    : real
                      ? 'personal-local-asr-real'
                      : 'personal-local-asr')
);
const report = {
  isolated: true,
  surface: web ? 'web' : 'desktop',
  mode: visual ? 'visual-only' : 'acceptance',
  provider: real ? 'user-configured' : 'deterministic-protocol-server',
  microphone: 'synthetic-audio-via-getUserMedia',
  osPermissionPromptTested: false,
  installedPackage: false,
  ...(agenda
    ? {
        agenda: true,
        notification: 'explicit-native-show-click-fixture',
        externalLaunch: 'explicit-shell-fixture-no-external-meeting'
      }
    : {}),
  ...(uiUpstream ? { uiUpstream: uiUpstream.origin } : {}),
  ...(soakMinutes
    ? { soakMinutes, builtUi: !process.argv.includes('--dev-ui') && !uiUpstream }
    : {}),
  checks: [],
  cleaned: false
};
let host, browser, page, upstream, backendPid, modelServer;
let modelCalls = 0;
let audioBytes = 0;
let nonzeroAudioBytes = 0;
let expectedSpeechKey = 'isolated-speech-test';
let providerFailure;
let soakRunning = false;
let soakFinalCount = 0;
const pause = (ms) => new Promise((done) => setTimeout(done, ms));
const until = async (read, ms = 60000) => {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (providerFailure) throw providerFailure;
    const value = await read();
    if (value) return value;
    await pause(200);
  }
  throw new Error('Isolated ASR acceptance timed out');
};
const check = async (name) => {
  report.checks.push(name);
  console.log(`PASS ${name}`);
};
try {
  await mkdir(data, { recursive: true });
  await mkdir(evidence, { recursive: true });
  const audio = join(root, 'speech.wav');
  execFileSync('/usr/bin/say', [
    '-v',
    'Tingting',
    '-o',
    audio,
    '--file-format=WAVE',
    '--data-format=LEI16@16000',
    '今天我们测试语音输入。请把这句话转换成文字。'
  ]);
  // Normalize macOS's extra WAV chunks to a canonical PCM fixture.
  const synthesized = await readFile(audio);
  const chunks = new Map();
  for (let offset = 12; offset + 8 <= synthesized.length;) {
    const size = synthesized.readUInt32LE(offset + 4);
    chunks.set(
      synthesized.toString('ascii', offset, offset + 4),
      synthesized.subarray(offset + 8, offset + 8 + size)
    );
    offset += 8 + size + (size % 2);
  }
  const format = chunks.get('fmt ');
  const samples = chunks.get('data');
  assert.ok(format && samples && samples.some((byte) => byte !== 0));
  const header = Buffer.alloc(44);
  header.write('RIFF', 0);
  header.writeUInt32LE(36 + samples.length, 4);
  header.write('WAVEfmt ', 8);
  header.writeUInt32LE(16, 16);
  format.copy(header, 20, 0, 16);
  header.write('data', 36);
  header.writeUInt32LE(samples.length, 40);
  await writeFile(audio, Buffer.concat([header, samples]));
  const port = await allocateLoopbackPort();
  const template = await readFile('apps/desktop/resources/config.desktop.yaml', 'utf8');
  const config = template
    .replaceAll('{{port}}', String(port))
    .replaceAll('{{origin}}', `http://127.0.0.1:${port}`)
    .replaceAll('{{dataRoot}}', data.replaceAll('\\', '/'))
    .replace('cookieName: keeco_desktop', 'cookieName: keeco_asr_acceptance');
  await writeFile(
    join(data, 'config.yaml'),
    config +
      (uiUpstream || process.argv.includes('--dev-ui')
        ? `\ndev:\n  ui:\n    upstream: ${uiUpstream?.origin ?? 'http://127.0.0.1:5173'}\n`
        : ''),
    { mode: 0o600 }
  );
  host = await _electron.launch({
    executablePath: electronBinary(),
    args: [
      resolve('apps/desktop'),
      `--user-data-dir=${join(root, 'browser')}`,
      '--data-root',
      data,
      '--node-binary',
      process.execPath,
      '--no-tray',
      '--acceptance',
      '--use-fake-device-for-media-stream',
      '--use-fake-ui-for-media-stream',
      // Electron's audio utility sandbox cannot read the temporary WAV on macOS.
      // Test process only; production launch and renderer sandbox stay unchanged.
      '--disable-features=AudioServiceSandbox',
      `--use-file-for-fake-audio-capture=${audio}`
    ],
    env: { ...process.env, NODE_OPTIONS: '', ELECTRON_RUN_AS_NODE: '' },
    timeout: 60000
  });
  page = await host.firstWindow();
  if (agenda) {
    await host.evaluate(({ Notification, shell, app }) => {
      if (!app.commandLine.hasSwitch('acceptance')) throw new Error('Isolated host required');
      globalThis.__agendaAcceptance = { notifications: [], launches: [], failLaunch: true };
      Notification.isSupported = () => true;
      Notification.prototype.show = function () {
        globalThis.__agendaAcceptance.notifications.push(this);
        this.emit('show');
      };
      Notification.prototype.close = function () {};
      shell.openExternal = async (url) => {
        if (url !== 'https://meeting.tencent.com/s/isolatedAgendaLive')
          throw new Error('Unexpected test launch');
        globalThis.__agendaAcceptance.launches.push(url);
        if (globalThis.__agendaAcceptance.failLaunch)
          throw new Error('Explicit isolated launch failure');
      };
    });
  }
  await page.waitForURL(/^http:\/\/127\.0\.0\.1:/);
  if (web) {
    browser = await chromium.launch({
      headless: !real,
      args: [
        '--use-fake-device-for-media-stream',
        '--use-fake-ui-for-media-stream',
        `--use-file-for-fake-audio-capture=${audio}`
      ]
    });
    page = await (await browser.newContext()).newPage();
    await page.goto(`http://127.0.0.1:${port}/`);
    assert.equal(await page.evaluate(() => typeof window.keecoHost), 'undefined');
  }
  await page.setViewportSize({ width: 1487, height: 1058 });
  report.meetingCommands = [];
  page.on('request', (request) => {
    if (request.method() === 'POST' && /\/sessions\/[^/]+\/meeting$/.test(request.url())) {
      const body = request.postDataJSON();
      report.meetingCommands.push({
        action: body.action,
        status: body.status,
        position: body.position
      });
    }
  });
  report.captureFlags = await host.evaluate(({ app }) => ({
    fake: app.commandLine.hasSwitch('use-fake-device-for-media-stream'),
    file: app.commandLine.getSwitchValue('use-file-for-fake-audio-capture')
  }));
  await host.evaluate(({ BrowserWindow }, interactive) => {
    for (const window of BrowserWindow.getAllWindows()) {
      window.on('page-title-updated', (event) => event.preventDefault());
      window.setTitle('KeeCo 语音隔离验收');
      if (!interactive) {
        window.webContents.setBackgroundThrottling(false);
        window.setIgnoreMouseEvents(true);
        window.setFocusable(false);
        window.showInactive();
      }
    }
  }, real);
  const status = await until(async () => {
    const s = await readFile(join(data, 'run/desktop-status.json'), 'utf8')
      .then(JSON.parse)
      .catch(() => null);
    if (s?.backend.phase === 'failed') throw new Error(s.backend.lastError?.code);
    return s?.backend.phase === 'ready' ? s : null;
  });
  backendPid = status.backend.pid;
  await page.waitForURL(/^http:\/\/127\.0\.0\.1:/);
  await page.getByRole('textbox', { name: '消息输入' }).waitFor();
  const ordinaryRailWidth = await page
    .locator('.workspace-rail')
    .evaluate((el) => el.getBoundingClientRect().width);
  const pref = () =>
    page.evaluate(async () => {
      const r = await fetch('/api/self/v1/asr-preference');
      if (!r.ok) throw new Error(`ASR preference status ${r.status}`);
      return r.json();
    });
  // The composer can mount before personal-local authentication finishes.
  await until(() =>
    page.evaluate(async () => {
      const response = await fetch('/api/self/v1/asr-preference');
      if (response.status === 401) return false;
      if (!response.ok) throw new Error(`ASR preference status ${response.status}`);
      return true;
    })
  );
  assert.equal((await pref()).mode, 'stream');
  await check('shared_client_boots_with_personal_stream_preference');
  await page.goto(`http://127.0.0.1:${port}/settings?section=voice`);
  await page.getByRole('form', { name: '个人语音服务' }).waitFor();
  if (real) {
    console.log(
      'AWAITING_USER_ASR_CONFIG: 在独立 KeeCo Acceptance 窗口填写并保存个人语音服务；不要把密钥发到聊天。'
    );
    await until(async () => {
      try {
        return (await pref()).configured;
      } catch (error) {
        // The user can refresh/navigate while entering settings; Vite may also
        // reload the workspace UI. Retry only transient page-context changes.
        if (/Execution context was destroyed|Cannot find context/.test(error.message)) return false;
        throw error;
      }
    }, 15 * 60000);
    report.selectedProvider = (await pref()).provider;
  } else {
    upstream = new WebSocketServer({ host: '127.0.0.1', port: 0 });
    await new Promise((done) => upstream.once('listening', done));
    upstream.on('connection', (socket, req) => {
      try {
        assert.equal(req.headers.authorization, `Bearer ${expectedSpeechKey}`);
      } catch (error) {
        providerFailure = error;
        socket.close();
        return;
      }
      let stableSent = false;
      let nextSoakFinal = Date.now() + 30000;
      socket.on('message', (raw) => {
        const frame = JSON.parse(raw.toString());
        if (frame.type === 'input_audio_buffer.append') {
          const pcm = Buffer.from(frame.audio, 'base64');
          audioBytes += pcm.length;
          nonzeroAudioBytes += pcm.reduce((count, byte) => count + (byte !== 0 ? 1 : 0), 0);
          if (soakRunning && Date.now() >= nextSoakFinal) {
            nextSoakFinal = Date.now() + 30000;
            soakFinalCount += 1;
            socket.send(
              JSON.stringify({
                type: 'transcription.completed',
                transcript: `连续录音核验第 ${soakFinalCount} 段，原文保持不变。`
              })
            );
          }
          if (audioBytes > 6400)
            socket.send(JSON.stringify({ type: 'transcription.partial', text: '今天我们测试' }));
          if (intelligence && !stableSent && audioBytes > 16000) {
            stableSent = true;
            socket.send(
              JSON.stringify({
                type: 'transcription.completed',
                transcript:
                  '会议决定先完成语音输入测试，负责人和时间待确认。需要支持离线回放。当前配置保存失败，原因待查；如果问题持续，会影响明天的录音。离线格式还需要确认。'
              })
            );
          }
        }
        if (frame.type === 'input_audio_buffer.commit') {
          // Delayed final verifies that stop does not discard the tail after 2 seconds.
          setTimeout(() => {
            socket.send(
              JSON.stringify({
                type: 'transcription.completed',
                transcript: '今天我们测试语音输入。请把这句话转换成文字。'
              })
            );
            socket.close();
          }, 2500);
        }
      });
    });
    await page.getByRole('combobox', { name: '服务提供方' }).click();
    await page.getByText('OpenAI 兼容接口', { exact: true }).click();
    await page
      .getByRole('textbox', { name: 'WebSocket 地址', exact: true })
      .fill(`ws://127.0.0.1:${upstream.address().port}`);
    await page.locator('input[aria-label="API Key"]').fill('isolated-speech-test');
    await page.getByRole('button', { name: '保存语音服务' }).click();
    await page.getByText('个人语音服务已保存', { exact: true }).waitFor();
  }
  const saved = await pref();
  assert.equal(saved.configured, true);
  assert.equal(typeof saved.providerConfig.apiKey, 'object');
  await check('configuration_saved_through_ui_and_masked_by_api');
  if (intelligence) {
    await page.getByRole('combobox', { name: '消息追加方式', exact: true }).click();
    await page.getByRole('option', { name: '立即追加', exact: true }).click();
    modelServer = createServer(async (request, response) => {
      const parts = [];
      for await (const part of request) parts.push(part);
      const body = JSON.parse(Buffer.concat(parts).toString());
      if (process.argv.includes('--diagnose-protocol'))
        await writeFile(join(evidence, 'model-protocol-last.json'), JSON.stringify(body, null, 2));
      modelCalls += 1;
      const reply = meetingModelReply(body);
      if (reply.content?.includes('聊天与会议'))
        report.chatHasMeetingContext = JSON.stringify(body.messages).includes('先完成语音输入测试');
      if (reply.tool_calls?.[0]?.function.name?.includes('meeting_update')) {
        report.modelRequests ??= [];
        report.modelRequests.push({
          final: reply.page?.status === 'ended',
          hasTail: JSON.stringify(reply.page).includes('请把这句话转换成文字')
        });
      }
      if (modelCalls > 100) {
        response.writeHead(400);
        response.end('fixture loop did not settle');
        return;
      }
      sendMeetingModelReply(response, body, reply);
    });
    await new Promise((done) => modelServer.listen(0, '127.0.0.1', done));
    await page.evaluate(async (baseUrl) => {
      const post = async (url, body) => {
        const response = await fetch(url, {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-keeco-client-app': 'app' },
          body: JSON.stringify(body)
        });
        if (!response.ok)
          throw new Error(`Isolated model setup ${response.status}: ${await response.text()}`);
        return response.json();
      };
      const capabilityList = await (await fetch('/api/v1/account/permission-activity')).json();
      const selected = capabilityList.capabilities.filter((item) =>
        [
          'tools.load',
          'meeting.transcript.read',
          'meeting.transcript.wait',
          'meeting.notes.update'
        ].includes(item.id)
      );
      if (selected.length !== 4) throw new Error('Meeting task capabilities unavailable');
      const provider = (
        await post('/api/v1/model-providers?scope=own', {
          providerKey: 'meeting-acceptance',
          name: '会议隔离验收',
          baseUrl,
          apiKey: 'isolated-model-key'
        })
      ).data;
      const model = (
        await post('/api/v1/models?scope=own', {
          providerId: provider.id,
          modelId: 'meeting-notes',
          upstreamModelId: 'meeting-notes',
          name: '会议隔离模型',
          protocol: 'openai.chat'
        })
      ).data;
      await post('/api/self/v1/models/default', { defaultModelId: model.id });
    }, `http://127.0.0.1:${modelServer.address().port}/v1`);
  }
  await page.goto(`http://127.0.0.1:${port}/`);
  const input = page.getByRole('textbox', { name: '消息输入' });
  const skipOnboarding = page.getByRole('button', { name: '先看看工作台', exact: true });
  await skipOnboarding
    .waitFor({ timeout: 5000 })
    .then(() => skipOnboarding.click())
    .catch(() => undefined);
  await input.fill('原有草稿：');
  report.captureProbe = await page.evaluate(async () => {
    const stream = await globalThis.navigator.mediaDevices.getUserMedia({
      audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false }
    });
    const context = new globalThis.AudioContext();
    await context.resume();
    const source = context.createMediaStreamSource(stream);
    const analyser = context.createAnalyser();
    source.connect(analyser);
    await new Promise((resolve) => setTimeout(resolve, 1500));
    const samples = new Float32Array(analyser.fftSize);
    analyser.getFloatTimeDomainData(samples);
    const result = {
      settings: stream.getAudioTracks()[0].getSettings(),
      peak: Math.max(...samples.map(Math.abs))
    };
    stream.getTracks().forEach((track) => track.stop());
    await context.close();
    return result;
  });
  if (meeting) {
    const uploaded = [];
    page.on('response', async (response) => {
      if (
        response.url().endsWith('/api/self/v1/agent-attachments') &&
        response.request().method() === 'POST' &&
        response.ok()
      )
        try {
          uploaded.push(await response.json());
        } catch (cause) {
          // Renderer termination can destroy a response body after its headers.
          // Authoritative meeting reads below still verify every bound attachment.
          (report.uploadObservationErrors ??= []).push(String(cause.message ?? cause));
        }
    });
    if (agenda) {
      report.agendaEvent = await page.evaluate(async () => {
        const command = async (body) => {
          const response = await fetch('/api/v1/meeting-agenda', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(body)
          });
          if (!response.ok) throw new Error(`Agenda command failed: ${response.status}`);
          return response.json();
        };
        const { source } = await command({
          action: 'create-source',
          provider: 'tencent-meeting',
          label: '日程联动隔离来源'
        });
        const { event } = await command({
          action: 'create-event',
          sourceId: source.id,
          commandKey: 'isolated-agenda-live-invitation',
          event: {
            title: '日程联动隔离例会',
            text: 'https://meeting.tencent.com/s/isolatedAgendaLive',
            startsAt: new Date(Date.now() + 60000).toISOString(),
            endsAt: new Date(Date.now() + 3600000).toISOString()
          }
        });
        return event;
      });
      await until(() =>
        host.evaluate(() => globalThis.__agendaAcceptance.notifications.length > 0)
      );
      await host.evaluate(() => {
        const notification = globalThis.__agendaAcceptance.notifications.find(
          (item) => item.title === '日程联动隔离例会'
        );
        if (!notification) throw new Error('Expected reminder not shown');
        notification.emit('click');
      });
      const card = page.getByRole('dialog', { name: '日程联动隔离例会', exact: true });
      await card.waitFor();
      await page.screenshot({ path: join(evidence, 'agenda-notification-card.png') });
      await card.getByRole('button', { name: '进入会议会话', exact: true }).click();
      await page.waitForURL(/\/session\/[^/?]+\?meeting=1/);
      await page.getByRole('region', { name: '日程会议卡片' }).waitFor();
      await input.fill('原有草稿：');
      const link = await page.evaluate(async (eventId) => {
        const snapshot = await (await fetch('/api/v1/meeting-agenda')).json();
        const event = snapshot.events.find((item) => item.id === eventId);
        const project = await (await fetch('/api/v1/meeting-agenda/project')).json();
        const sessions = await (
          await fetch(`/api/v1/projects/${project.projectId}/sessions`)
        ).json();
        return {
          event,
          projectId: project.projectId,
          sessions: sessions.sessions.map((item) => item.id)
        };
      }, report.agendaEvent.id);
      assert.equal(
        link.event.meetingBinding.sessionId,
        new URL(page.url()).pathname.split('/').at(-1)
      );
      assert.ok(link.sessions.includes(link.event.meetingBinding.sessionId));
      report.agendaBinding = {
        projectId: link.projectId,
        sessionId: link.event.meetingBinding.sessionId
      };
      await check('native_reminder_click_opens_plugin_card_and_shared_project_meeting');
    } else {
      await page.getByRole('button', { name: '打开扩展菜单', exact: true }).click();
      assert.equal(await page.getByRole('menuitem', { name: '会议录音', exact: true }).count(), 0);
      await page.getByRole('button', { name: '打开扩展菜单', exact: true }).click();
      await page.getByRole('button', { name: '语音与会议', exact: true }).click();
      await page.getByRole('menuitem', { name: '会议模式', exact: true }).waitFor();
      await page.screenshot({ path: join(evidence, 'voice-menu.png') });
      await page.getByRole('menuitem', { name: '会议模式', exact: true }).click();
    }
    if (!real) {
      await page.waitForURL(/\/session\/[^/?]+\?meeting=1/);
      await page.getByRole('button', { name: '开始录音并整理', exact: true }).waitFor();
      const settingsSessionUrl = page.url();
      await page.getByRole('button', { name: '会议设置', exact: true }).click();
      await page.getByRole('button', { name: '会议语音设置', exact: true }).click();
      const dialog = page.getByRole('dialog', { name: '会议语音设置' });
      await dialog.getByRole('form', { name: '个人语音服务' }).waitFor();
      assert.equal(await dialog.getByRole('radiogroup').count(), 0);
      const key = dialog.locator('input[aria-label="API Key"]');
      assert.equal(await key.inputValue(), '');
      await key.fill('isolated-speech-updated');
      await dialog.getByRole('button', { name: '保存语音服务' }).click();
      await dialog.getByText('个人语音服务已保存', { exact: true }).waitFor();
      expectedSpeechKey = 'isolated-speech-updated';
      const updated = await pref();
      assert.equal(updated.mode, 'stream');
      assert.equal(updated.configured, true);
      assert.equal(typeof updated.providerConfig.apiKey, 'object');
      await page.screenshot({ path: join(evidence, 'meeting-settings.png') });
      await page.keyboard.press('Escape');
      await dialog.waitFor({ state: 'hidden' });
      assert.equal(page.url(), settingsSessionUrl);
      assert.equal((await input.inputValue()).trim(), '原有草稿：');
      await check('speech_configuration_repaired_inside_same_meeting_without_losing_draft');
    }
    if (delayedMicrophone) {
      await page.evaluate(() => {
        const devices = navigator.mediaDevices;
        const original = devices.getUserMedia.bind(devices);
        devices.getUserMedia = async (constraints) => {
          devices.getUserMedia = original;
          await new Promise((resolve) => setTimeout(resolve, 25000));
          return original(constraints);
        };
      });
    }
    if (durableAudio && process.argv.includes('--observe-recorders')) {
      await page.evaluate(() => {
        const Recorder = window.MediaRecorder;
        window.__meetingRecorderObservations = [];
        window.MediaRecorder = class extends Recorder {
          constructor(...args) {
            super(...args);
            const observation = {
              createdAt: performance.now(),
              dataEvents: 0,
              bytes: 0,
              stoppedAt: null
            };
            window.__meetingRecorderObservations.push(observation);
            this.addEventListener('dataavailable', (event) => {
              observation.dataEvents++;
              observation.bytes += event.data.size;
            });
            this.addEventListener('stop', () => {
              observation.stoppedAt = performance.now();
            });
          }
        };
      });
    }
    if (agenda) {
      const handoff = page.getByRole('region', { name: '日程会议卡片' });
      await handoff.getByRole('button', { name: '加入并开始录制', exact: true }).click();
      await handoff.getByRole('alert').waitFor();
      assert.equal(audioBytes, 0, 'Failed launch must not start ASR capture');
      const interrupted = await page.evaluate(
        async () =>
          (
            await (
              await fetch(`/api/v1/sessions/${location.pathname.split('/').at(-1)}/meeting`)
            ).json()
          ).meeting
      );
      assert.equal(interrupted.status, 'interrupted');
      report.failedLaunchCaptureId = interrupted.captureIds.at(-1);
      assert.ok(report.failedLaunchCaptureId);
      await check('failed_native_launch_does_not_start_shared_capture');
      await host.evaluate(() => {
        globalThis.__agendaAcceptance.failLaunch = false;
      });
      await handoff.getByRole('button', { name: '加入并开始录制', exact: true }).click();
      await page.getByRole('button', { name: '暂停', exact: true }).waitFor();
      await page.screenshot({ path: join(evidence, 'agenda-recording.png') });
      const launches = await host.evaluate(() => globalThis.__agendaAcceptance.launches);
      assert.equal(launches.length, 2);
      await check('native_launch_retry_starts_the_same_shared_recorder');
    } else await page.getByRole('button', { name: '开始录音并整理', exact: true }).click();
    if (delayedMicrophone) {
      await page.getByText('正在启动录音…', { exact: true }).waitFor();
      assert.equal(await page.getByRole('timer').innerText(), '00:00');
      report.microphoneStartDelayMs = 25000;
    }
    await until(
      async () =>
        real ? (await page.getByRole('timer').innerText()) !== '00:00' : audioBytes > 6400,
      delayedMicrophone ? 45000 : 20000
    );
    const sessionUrl = page.url();
    const sessionId = new URL(sessionUrl).pathname.split('/').at(-1);
    const readMeeting = () =>
      page.evaluate(
        async (id) => (await (await fetch(`/api/v1/sessions/${id}/meeting`)).json()).meeting,
        sessionId
      );
    if (delayedMicrophone) {
      const first = await until(async () => (await readMeeting()).sources[0]);
      assert.ok(
        first.elapsedMs < 5000,
        'permission wait must not shift transcript outside its audio segment'
      );
      report.firstSourceElapsedMs = first.elapsedMs;
      await check('permission_wait_is_excluded_from_the_shared_capture_clock');
    }
    assert.equal(
      await page.locator('.workspace-rail').evaluate((el) => el.getBoundingClientRect().width),
      ordinaryRailWidth,
      'Meeting must not resize the shared navigation'
    );
    assert.equal(
      await page.getByRole('button', { name: '打开浏览器交互', exact: true }).count(),
      0
    );
    assert.equal(await page.locator('.agent-home-composer-meeting').count(), 0);
    await check('meeting_keeps_shared_navigation_and_composer_without_retired_overview');
    assert.equal((await input.inputValue()).trim(), '原有草稿：');
    if (intelligence) {
      await until(async () => {
        const value = await readMeeting();
        if (value?.analysis === 'failed') throw new Error(value.error);
        return report.modelRequests?.length > 0;
      });
      await input.fill('请简短说明目前的决定');
      await page.getByRole('button', { name: /^(发送|立即执行)$/ }).click();
      await page
        .getByText('聊天与会议并行正常，已收到当前会议上下文。', { exact: true })
        .waitFor({ timeout: 30000 });
      assert.equal(page.url(), sessionUrl);
      assert.equal(report.chatHasMeetingContext, true);
      await check('chat_runs_in_same_session_with_live_meeting_context');
      await page
        .locator('.sess-meeting-pane')
        .getByText('实时捕捉语音测试重点', { exact: true })
        .waitFor({ timeout: 60000 });
      assert.equal(await page.getByLabel('会议整理过程', { exact: true }).count(), 0);
      assert.ok((await readMeeting()).task?.inputId);
      assert.equal(await page.locator('.sess-meeting-feedback').count(), 0);
      await pause(1000);
      const waitingCalls = modelCalls;
      await pause(2000);
      assert.equal(modelCalls, waitingCalls, 'waiting for transcript must not poll the model');
      await check('automatic_notes_and_shared_conversation_process');
      for (const kind of ['requirements', 'issues', 'risks', 'actions', 'questions']) {
        assert.equal(
          await page.locator(`.sess-meeting-note-section[data-kind="${kind}"]`).count(),
          1
        );
      }
      assert.equal(
        await page
          .locator('.sess-meeting-note-section[data-kind="actions"]')
          .getByText('确认离线回放格式')
          .count(),
        0
      );

      await page.locator('.sess-meeting-pane .sess-meeting-evidence summary').first().click();
      await page
        .locator('.sess-meeting-pane')
        .getByRole('button', { name: '定位转写 1', exact: true })
        .first()
        .click();

      assert.equal(
        await page.locator('.sess-meeting-original li[data-selected="true"]').count(),
        1
      );
      await page.getByRole('tab', { name: 'AI 整理', exact: true }).click();
      await check('notes_minutes_and_source_navigation_update_while_recording');
      await check('meeting_elements_and_direct_evidence_navigation');
      await input.fill('保留的会议聊天草稿');
      const recordingBeforeTabs = await readMeeting();
      const bytesBeforeTabs = audioBytes;
      const meetingPane = page.locator('.sess-meeting-pane');
      const notesTab = meetingPane.getByRole('tab', { name: 'AI 整理', selected: true });
      const notesPanel = meetingPane.getByRole('tabpanel', { name: 'AI 整理' });
      assert.equal(await notesPanel.isVisible(), true);
      assert.equal(
        await notesTab.getAttribute('aria-controls'),
        await notesPanel.getAttribute('id')
      );
      await page.getByRole('button', { name: '新建标签页', exact: true }).click();
      await page.getByRole('tab', { name: '新标签页', exact: true }).waitFor();
      assert.equal(await page.locator('.sess-meeting-pane').isVisible(), false);
      await until(async () => audioBytes > bytesBeforeTabs);
      assert.equal((await readMeeting()).status, recordingBeforeTabs.status);
      assert.equal((await input.inputValue()).trim(), '保留的会议聊天草稿');
      await page.getByRole('tab', { name: '会议记录', exact: true }).click();
      await page.getByRole('button', { name: '关闭标签页：新标签页', exact: true }).click();
      await page.getByRole('button', { name: '展开为完整视图', exact: true }).click();
      assert.equal(
        await page.locator('.sess-workspace.agent-document-conversation').isVisible(),
        false
      );
      await page.getByRole('button', { name: '恢复左右分栏', exact: true }).click();
      await page.getByRole('button', { name: '收起标签页', exact: true }).click();
      assert.equal(await page.locator('.sess-meeting-pane').isVisible(), false);
      await page.getByRole('button', { name: '会议记录', exact: true }).click();
      assert.equal(await page.locator('.sess-meeting-pane').isVisible(), true);
      assert.equal((await input.inputValue()).trim(), '保留的会议聊天草稿');
      const bytesBeforeClose = audioBytes;
      await page.getByRole('button', { name: '关闭标签页：会议记录', exact: true }).click();
      assert.equal(await page.locator('.sess-meeting-pane').count(), 0);
      await until(async () => audioBytes > bytesBeforeClose);
      assert.equal((await readMeeting()).status, recordingBeforeTabs.status);
      await page.getByRole('button', { name: '会议记录', exact: true }).click();
      await page.locator('.sess-meeting-pane').waitFor();
      await check('meeting_workspace_tabs_keep_capture_and_chat_draft');

      await page.screenshot({ path: join(evidence, 'live.png'), scale: 'css' });
    } else await pause(9000);
    if (visual) {
      await page.getByRole('button', { name: '暂停', exact: true }).click();
      await page.getByRole('button', { name: '继续录音', exact: true }).waitFor();
      await until(async () => uploaded.length === 1);
      await until(async () =>
        page.getByRole('button', { name: '继续录音', exact: true }).isEnabled()
      );
      await page.setViewportSize({ width: 840, height: 900 });
      await page.screenshot({ path: join(evidence, 'compact.png'), scale: 'css' });
      assert.equal(
        await page.evaluate(() => document.documentElement.scrollWidth > innerWidth + 1),
        false
      );
      await check('desktop_and_compact_design_capture');
      await page.setViewportSize({ width: 1487, height: 1058 });
      await page
        .locator('.workspace-rail')
        .getByRole('link', { name: '文件', exact: true })
        .click();
      await page.waitForURL(/\/files(?:[/?#]|$)/);
      await until(
        async () =>
          (await page
            .locator('.workspace-rail')
            .evaluate((el) => el.getBoundingClientRect().width)) === ordinaryRailWidth,
        5000
      );
      assert.equal(
        await page.locator('.workspace-rail').evaluate((el) => el.getBoundingClientRect().width),
        ordinaryRailWidth
      );
      await page.screenshot({ path: join(evidence, 'other-page.png'), scale: 'css' });
      await page
        .locator('.workspace-rail')
        .getByRole('link', { name: '此刻', exact: true })
        .click();
      await page.getByRole('link', { name: '新会话', exact: true }).click();
      await until(
        async () =>
          (await page
            .locator('.workspace-rail')
            .evaluate((el) => el.getBoundingClientRect().width)) === ordinaryRailWidth,
        5000
      );
      assert.equal(
        await page.locator('.workspace-rail').evaluate((el) => el.getBoundingClientRect().width),
        ordinaryRailWidth
      );
      await page.getByRole('textbox', { name: '消息输入' }).fill('普通聊天的独立草稿');
      assert.equal(await page.locator('.sess-meeting-strip:visible').count(), 0);
      assert.equal(await page.locator('.agent-home-composer-meeting:visible').count(), 0);
      await page.screenshot({ path: join(evidence, 'ordinary-chat.png'), scale: 'css' });
      await check('meeting_styles_do_not_leak_to_other_pages_or_new_chat');
    } else {
      if (soakMinutes) {
        const captureId = (await readMeeting()).captureId;
        const startedAt = Date.now();
        let priorBytes = audioBytes;
        soakRunning = true;
        report.soakSamples = [];
        while (Date.now() - startedAt < soakMinutes * 60000) {
          await pause(Math.min(15000, soakMinutes * 60000 - (Date.now() - startedAt)));
          const current = await readMeeting();
          assert.equal(current.status, 'recording');
          assert.equal(current.captureId, captureId);
          assert.notEqual(current.analysis, 'failed', current.error);
          assert.ok(
            current.sources.length - current.processedThrough <= 6,
            'meeting analysis must not accumulate an unbounded backlog'
          );
          assert.ok(audioBytes > priorBytes, 'continuous ASR PCM must keep arriving');
          priorBytes = audioBytes;
          const elapsedMs = Date.now() - startedAt;
          assert.ok(
            current.audioIds.length >= Math.max(0, Math.floor(elapsedMs / 60000) - 1),
            'minute audio uploads must not stall'
          );
          const sample = {
            elapsedMs,
            audioBytes,
            segments: current.audioIds.length,
            sources: current.sources.length,
            processedThrough: current.processedThrough,
            runtime: await page.evaluate(async () => ({
              jsHeapBytes: performance.memory?.usedJSHeapSize ?? null,
              storage: await navigator.storage.estimate()
            }))
          };
          report.soakSamples.push(sample);
          await writeFile(
            join(evidence, 'progress.json'),
            JSON.stringify(
              {
                pid: process.pid,
                backendPid,
                root,
                lastObservedAt: new Date().toISOString(),
                sample,
                targetMinutes: soakMinutes
              },
              null,
              2
            )
          );
          console.log(`SOAK ${JSON.stringify(sample)}`);
        }
        soakRunning = false;
        report.soakFinalCount = soakFinalCount;
        await until(
          async () =>
            (await readMeeting()).sources.filter((source) =>
              source.text.startsWith('连续录音核验第 ')
            ).length === soakFinalCount
        );
        const received = (await readMeeting()).sources.filter((source) =>
          source.text.startsWith('连续录音核验第 ')
        );
        assert.deepEqual(
          received.map((source) => source.text),
          Array.from(
            { length: soakFinalCount },
            (_, index) => `连续录音核验第 ${index + 1} 段，原文保持不变。`
          )
        );
        await check('continuous_capture_keeps_pcm_segment_uploads_and_all_periodic_transcript');
      }
      if (durableAudio) {
        await until(async () => (await readMeeting()).audioIds.length >= 1, 80000);
        const segmented = await readMeeting();
        assert.equal(segmented.status, 'recording');
        assert.equal(segmented.audioSegments[0].complete, true);
        assert.equal(segmented.audioSegments[0].sequence, 0);
        const bytesBefore = audioBytes;
        await pause(1500);
        assert.ok(audioBytes > bytesBefore, 'ASR must continue across audio rotation');
        await check('minute_segment_is_saved_while_same_capture_and_asr_continue');
      }
      await input.fill('保留的会议聊天草稿');
      await page.getByRole('button', { name: '暂停', exact: true }).click();
      await page.getByRole('button', { name: '继续录音', exact: true }).waitFor();
      await until(() => page.getByRole('button', { name: '继续录音', exact: true }).isEnabled());
      const firstCaptureAudioCount = soakMinutes
        ? (await readMeeting()).audioIds.length
        : durableAudio
          ? 2
          : 1;
      await until(async () => uploaded.length === firstCaptureAudioCount);
      assert.equal((await readMeeting()).status, 'paused');
      await page.getByRole('button', { name: '继续录音', exact: true }).click();
      await page.getByRole('button', { name: '暂停', exact: true }).waitFor();
      await pause(1500);
      await page.getByRole('button', { name: '结束会议', exact: true }).click();
      await until(async () => uploaded.length === firstCaptureAudioCount + 1);
      await until(async () => (await readMeeting()).status === 'ended');
      if (intelligence) {
        await until(async () => {
          const value = await readMeeting();
          return value.finalized && value.analysis === 'idle';
        }, 60000);
        await page
          .locator('.sess-meeting-pane')
          .getByText('语音输入测试已进入收尾', { exact: true })
          .waitFor();
        assert.ok(report.modelRequests.at(-1).final);
        assert.ok(report.modelRequests.some((request) => request.hasTail));
        await check('final_minutes_include_stop_tail_and_proactive_feedback');
      }
      const saved = await readMeeting();
      assert.equal(saved.sessionId, sessionId);
      assert.equal(saved.audioIds.length, firstCaptureAudioCount + 1);
      // A failed native launch reserves a capture before opening the application,
      // but must never contribute audio or transcript to that reservation.
      const firstRecordedCaptureId = saved.audioSegments[0]?.captureId;
      assert.ok(firstRecordedCaptureId);
      if (agenda) {
        assert.ok(saved.captureIds.includes(report.failedLaunchCaptureId));
        assert.ok(
          saved.audioSegments.every((segment) => segment.captureId !== report.failedLaunchCaptureId)
        );
        assert.ok(
          saved.sources.every((source) => source.captureId !== report.failedLaunchCaptureId)
        );
      }
      if (soakMinutes) {
        const segments = saved.audioSegments
          .filter((segment) => segment.captureId === saved.captureIds[0])
          .sort((a, b) => a.sequence - b.sequence);
        assert.deepEqual(
          segments.map((segment) => segment.sequence),
          Array.from({ length: segments.length }, (_, index) => index)
        );
        assert.ok(segments.every((segment) => segment.complete));
        report.maximumReportedSegmentGapMs = Math.max(
          0,
          ...segments.slice(1).map((segment, index) => segment.startMs - segments[index].endMs)
        );
        assert.ok(
          report.maximumReportedSegmentGapMs < 2000,
          'reported segment boundaries must not have a multi-second gap'
        );
      }
      assert.ok(saved.sources.some((source) => source.text.includes('请把这句话转换成文字')));
      assert.equal((await input.inputValue()).trim(), '保留的会议聊天草稿');
      for (const file of uploaded) {
        const bytes = await page.evaluate(
          async (id) =>
            (
              await (
                await fetch(`/api/self/v1/agent-attachments/download?attachmentId=${id}`)
              ).arrayBuffer()
            ).byteLength,
          file.id
        );
        assert.equal(bytes, file.sizeBytes);
      }
      await page.getByLabel('会议录音回放 1', { exact: true }).evaluate(async (audio) => {
        await audio.play();
        audio.pause();
        if (audio.error) throw new Error('audio decode failed');
      });
      report.nonzeroAudioBytes = nonzeroAudioBytes;
      assert.ok(real || nonzeroAudioBytes > 0);
      await check('pause_resume_tail_audio_playback_and_unchanged_chat_draft');
      await page.getByRole('tab', { name: '原始转写', exact: true }).click();
      const firstCaptureTail = saved.sources
        .filter((source) => source.captureId === firstRecordedCaptureId)
        .at(-1);
      assert.ok(firstCaptureTail, 'transcript must retain its authoritative capture association');
      await page
        .getByRole('button', {
          name: `定位转写 ${firstCaptureTail.position} 附近录音`,
          exact: true
        })
        .click();
      const firstCaptureSegments = saved.audioSegments.filter(
        (segment) => segment.captureId === firstRecordedCaptureId
      );
      const expectedFirstIndex =
        saved.audioIds.indexOf(firstCaptureSegments.at(-1).attachmentId) + 1;
      assert.equal(
        await page
          .locator('.sess-meeting-audio[data-selected="true"] audio')
          .getAttribute('aria-label'),
        `会议录音回放 ${expectedFirstIndex}`
      );
      await page
        .getByRole('button', {
          name: `定位转写 ${saved.sources.at(-1).position} 附近录音`,
          exact: true
        })
        .click();
      const locatedAudio = page.locator('.sess-meeting-audio[data-selected="true"] audio');
      assert.equal(
        await locatedAudio.getAttribute('aria-label'),
        `会议录音回放 ${saved.audioIds.length}`
      );
      await until(() => locatedAudio.evaluate((audio) => document.activeElement === audio));
      assert.equal(await locatedAudio.evaluate((audio) => audio.paused), true);
      await page.getByText('附近录音 · 按转写接收时间定位，请播放核对', { exact: true }).waitFor();
      await page.screenshot({ path: join(evidence, 'audio-location.png'), scale: 'css' });
      await check('transcript_locates_nearby_saved_audio_without_automatic_playback');
      assert.equal(await page.locator('.sess-meeting-audio audio').count(), 1);
      assert.equal(
        await page.getByRole('button', { name: '下一段录音', exact: true }).isDisabled(),
        true
      );
      await page.getByRole('button', { name: '上一段录音', exact: true }).click();
      const priorPlayer = page.getByLabel(`会议录音回放 ${saved.audioIds.length - 1}`, {
        exact: true
      });
      assert.equal(await priorPlayer.evaluate((audio) => audio.paused), true);
      await page.getByRole('button', { name: '下一段录音', exact: true }).click();
      assert.equal(
        await page
          .getByLabel(`会议录音回放 ${saved.audioIds.length}`, { exact: true })
          .evaluate((audio) => audio.paused),
        true
      );
      await check('single_player_segment_navigation_does_not_autoplay');
      await page.getByRole('tab', { name: 'AI 整理', exact: true }).click();
      assert.equal(await page.locator('.sess-meeting-feedback').count(), 0);
      assert.equal(await page.locator('.sess-meeting-pane input[placeholder*="搜索"]').count(), 0);
      const pane = page.locator('.sess-meeting-pane');
      const citation = pane.locator('.sess-meeting-evidence').first();
      await citation.locator('summary').click();
      await citation
        .getByRole('button', { name: /^试听转写 .* 附近录音$/ })
        .first()
        .click();
      await until(() => pane.locator('audio').evaluate((audio) => !audio.paused));
      await pane.locator('audio').evaluate((audio) => audio.pause());
      await page.screenshot({ path: join(evidence, 'point-audio-evidence.png'), scale: 'css' });
      await page.getByRole('tab', { name: '整理记录', exact: true }).click();
      const revision = await page.evaluate(
        async (id) =>
          (
            await (await fetch(`/api/v1/sessions/${id}/meeting?history=1`)).json()
          ).meeting.revisions.at(-1),
        sessionId
      );
      assert.ok(revision.callId && revision.through === saved.sources.length);
      const taskAudit = await page.evaluate(async (id) => {
        const history = (await (await fetch(`/api/v1/sessions/${id}/meeting?history=1`)).json())
          .meeting;
        const timeline = await (
          await fetch(`/api/v1/sessions/${id}/items?before=9007199254740991&limit=200`)
        ).json();
        return {
          runIds: [...new Set(history.revisions.map((item) => item.runId))],
          inputId: history.task.inputId,
          calls: timeline.items
            .filter(
              (item) =>
                item.kind === 'call' &&
                item.payload.runId === history.task.runId &&
                item.payload.kind === 'model'
            )
            .map((item) => JSON.parse(item.payload.detail).usage)
        };
      }, sessionId);
      assert.equal(taskAudit.runIds.length, 1);
      assert.equal(taskAudit.runIds[0], saved.task.runId);
      assert.equal(taskAudit.inputId, saved.task.inputId);
      assert.ok(taskAudit.calls.length > 1);
      assert.ok(
        taskAudit.calls.every((usage) => usage.promptTokens === 50 && usage.completionTokens === 40)
      );
      assert.ok(await page.locator('.sess-live-tokens').count());
      report.taskAudit = taskAudit;
      await check('one_ordinary_task_owns_updates_and_standard_token_receipts');
      await pane.getByText(revision.digest.overview[0].text, { exact: true }).waitFor();
      assert.equal(await pane.getByText(revision.callId, { exact: true }).count(), 0);
      await page.screenshot({ path: join(evidence, 'revision-audit.png'), scale: 'css' });
      await check('workspace_results_point_audio_and_persisted_revision_audit');
      await page.getByRole('tab', { name: 'AI 整理', exact: true }).click();
      await page.screenshot({ path: join(evidence, 'meeting.png'), scale: 'css' });
      const callsBeforeReload = modelCalls;
      await page.reload();
      await page.getByRole('button', { name: '会议记录', exact: true }).waitFor();
      assert.equal((await input.inputValue()).trim(), '保留的会议聊天草稿');
      const restored = await readMeeting();
      assert.deepEqual(restored.sources, saved.sources);
      assert.deepEqual(restored.digest, saved.digest);
      assert.deepEqual(restored.audioIds, saved.audioIds);
      assert.equal(modelCalls, callsBeforeReload);
      if (agenda) {
        const persisted = await page.evaluate(
          async ({ projectId, eventId }) => {
            const snapshot = await (await fetch('/api/v1/meeting-agenda')).json();
            const projectSessions = await (
              await fetch(`/api/v1/projects/${projectId}/sessions`)
            ).json();
            return {
              binding: snapshot.events.find((event) => event.id === eventId)?.meetingBinding,
              sessions: projectSessions.sessions.map((session) => session.id)
            };
          },
          { projectId: report.agendaBinding.projectId, eventId: report.agendaEvent.id }
        );
        assert.equal(persisted.binding.sessionId, sessionId);
        assert.deepEqual(persisted.sessions, [sessionId]);
        assert.equal((await host.evaluate(() => globalThis.__agendaAcceptance.launches)).length, 2);
        report.agendaRestored = persisted;
        await check('final_record_remains_in_agenda_project_without_duplicate_launch_or_session');
      }
      const sessions = await page.evaluate(
        async () => await (await fetch('/api/v1/sessions')).json()
      );
      report.sessionListing = sessions;
      const rows = sessions.sessions ?? sessions.items ?? sessions.data?.sessions ?? [];
      assert.equal(rows.length, 1, 'meeting and analysis must not create extra sessions');
      await page.getByRole('button', { name: '关闭标签页：会议记录', exact: true }).click();
      await page.reload();
      await page.getByRole('button', { name: '会议记录', exact: true }).waitFor();
      assert.equal(await page.locator('.sess-meeting-pane').count(), 0);
      await page.getByRole('button', { name: '会议记录', exact: true }).click();
      await page.evaluate(() => {
        const originalClick = HTMLAnchorElement.prototype.click;
        HTMLAnchorElement.prototype.click = function () {
          if (this.download === '会议笔记与纪要.md') {
            this.addEventListener('click', (event) => event.preventDefault(), { once: true });
            window.__meetingExport = fetch(this.href).then((response) => response.text());
          }
          return originalClick.call(this);
        };
      });
      await page.getByRole('button', { name: '导出', exact: true }).click();
      await until(() => page.evaluate(() => !!window.__meetingExport));
      const markdown = await page.evaluate(() => window.__meetingExport);
      assert.ok(markdown.includes('请把这句话转换成文字'));
      assert.ok(markdown.includes('语音输入测试已进入收尾'));
      assert.ok(markdown.includes('## 需求\n- 支持离线回放 [转写 1]'));
      assert.ok(markdown.includes('## 问题\n- 配置保存失败，原因待查 [转写 1]'));
      assert.ok(markdown.includes('## 整理记录') && markdown.includes('## 录音索引'));
      await writeFile(join(evidence, 'meeting-export.md'), markdown);
      await page.setViewportSize({ width: 840, height: 900 });
      await page.screenshot({ path: join(evidence, 'compact.png'), scale: 'css' });
      assert.ok(await page.locator('.sess-meeting-pane').isVisible());
      const overflow = await page.evaluate(
        () => document.documentElement.scrollWidth > innerWidth + 1
      );
      assert.equal(overflow, false);
      await check('pane_preference_export_and_compact_layout');
      await page.setViewportSize({ width: 390, height: 844 });
      await page.getByRole('tab', { name: 'AI 整理', exact: true }).focus();
      await page.keyboard.press('ArrowRight');
      assert.equal(
        await page
          .getByRole('tab', { name: '原始转写', exact: true })
          .getAttribute('aria-selected'),
        'true'
      );
      await page.keyboard.press('ArrowRight');
      await page.locator('.sess-meeting-history').waitFor();
      await page.keyboard.press('Home');
      await page.locator('.sess-meeting-pane .sess-meeting-evidence summary').first().click();
      assert.equal(
        await page.evaluate(() => document.documentElement.scrollWidth > innerWidth + 1),
        false
      );
      await page.screenshot({ path: join(evidence, 'narrow-evidence.png'), scale: 'css' });
      await check('narrow_layout_and_keyboard_tabs_keep_source_evidence_accessible');
      report.modelCalls = modelCalls;
      report.meeting = restored;
      await check('durable_same_session_record_reload_without_extra_sessions');
      if (captureInterruption) {
        await page.setViewportSize({ width: 1487, height: 1058 });
        const prior = await readMeeting();
        const previousBytes = audioBytes;
        await page.getByRole('button', { name: '继续录音', exact: true }).click();
        await page.getByRole('button', { name: '暂停', exact: true }).waitFor();
        await until(async () => audioBytes > previousBytes + 32000);
        await pause(1500);
        for (const socket of upstream.clients) socket.close(1011, 'isolated interruption');
        await until(async () => {
          const record = await readMeeting();
          return (
            record.status === 'interrupted' &&
            record.captureIssues?.length === 1 &&
            record.audioIds.length === prior.audioIds.length + 1
          );
        });
        const interrupted = await readMeeting();
        assert.equal(interrupted.captureIssues[0].reason, 'speech');
        assert.ok(interrupted.captureIssues[0].atMs >= prior.durationMs);
        await page.reload();
        await page.getByText('1 次采集中断 · 请核对缺失内容', { exact: true }).click();
        await page.getByText(/语音服务中断，转写可能缺失/).waitFor();
        assert.deepEqual((await readMeeting()).captureIssues, interrupted.captureIssues);
        while (!(await page.getByRole('button', { name: '下一段录音', exact: true }).isDisabled()))
          await page.getByRole('button', { name: '下一段录音', exact: true }).click();
        await page
          .getByLabel(`会议录音回放 ${interrupted.audioIds.length}`, { exact: true })
          .evaluate(async (audio) => {
            await audio.play();
            audio.pause();
            if (audio.error) throw new Error('interrupted audio decode failed');
          });
        await page.screenshot({ path: join(evidence, 'interruption.png'), scale: 'css' });
        report.interruptedMeeting = interrupted;
        await check('provider_disconnect_preserves_audio_and_warning_after_reload');
      }
      if (durableAudio) {
        await page.setViewportSize({ width: 1487, height: 1058 });
        const priorAudio = (await readMeeting()).audioIds.length;
        await page.getByRole('button', { name: '继续录音', exact: true }).click();
        await page.getByRole('button', { name: '暂停', exact: true }).waitFor();
        await pause(3500);
        if (web) {
          const other = await page.context().newPage();
          await other.goto(page.url());
          await other.getByRole('button', { name: '恢复保存', exact: true }).waitFor();
          await other.getByRole('button', { name: '恢复保存', exact: true }).click();
          await other
            .getByText('此会议正在另一个窗口录音或恢复。', { exact: true })
            .first()
            .waitFor();
          assert.equal((await readMeeting()).status, 'recording');
          await other.close();
          await check('second_window_cannot_recover_or_interrupt_active_audio');
        }
        const blockUpload = (route) =>
          route.fulfill({
            status: 503,
            contentType: 'application/json',
            body: JSON.stringify({ error: '录音上传隔离故障' })
          });
        let recoveryRead = readMeeting;
        let recoveryClick = (label) =>
          page.getByRole('button', { name: label, exact: true }).click();
        let waitUploadError = () =>
          page.getByText('录音上传隔离故障', { exact: true }).first().waitFor();
        let unblockUpload = () => page.unroute('**/api/self/v1/agent-attachments', blockUpload);
        let playRecovered = async () => {
          while (
            !(await page.getByRole('button', { name: '下一段录音', exact: true }).isDisabled())
          )
            await page.getByRole('button', { name: '下一段录音', exact: true }).click();
          await page
            .getByLabel(`会议录音回放 ${priorAudio + 1}`, { exact: true })
            .evaluate(async (audio) => {
              await audio.play();
              audio.pause();
              if (audio.error) throw new Error('recovered audio decode failed');
            });
        };
        if (web) {
          await page.route('**/api/self/v1/agent-attachments', blockUpload);
          page.once('dialog', (dialog) => {
            void dialog.accept().catch(() => undefined);
          });
          await page.reload();
          await page.getByRole('button', { name: '恢复保存', exact: true }).waitFor();
        } else {
          const nativeEvaluate = (source) =>
            host.evaluate(async ({ BrowserWindow }, code) => {
              const contents = BrowserWindow.getAllWindows()[0].webContents;
              return Promise.race([
                contents.executeJavaScript(code),
                new Promise((resolve) => setTimeout(() => resolve(null), 2000))
              ]);
            }, source);
          const crashed = page.waitForEvent('crash');
          await host.evaluate(({ BrowserWindow }) =>
            BrowserWindow.getAllWindows()[0].webContents.forcefullyCrashRenderer()
          );
          await crashed;
          // Playwright's old Page remains marked crashed in Electron. Inspect and
          // operate the actual recovered renderer through its existing host, never
          // create a substitute window or bypass the application's restore flow.
          await until(
            async () =>
              nativeEvaluate('!!document.querySelector(\'button[aria-label="恢复保存"]\')').catch(
                () => false
              ),
            20000
          );
          recoveryRead = () =>
            nativeEvaluate(
              "(async () => (await (await fetch('/api/v1/sessions/' + location.pathname.split('/').at(-1) + '/meeting')).json()).meeting)()"
            );
          recoveryClick = (label) =>
            nativeEvaluate(
              `document.querySelector(${JSON.stringify(`button[aria-label="${label}"]`)}).click(); true`
            );
          // An explicit response fixture in this isolated renderer replaces the
          // CDP route lost with the old renderer; normal requests still use fetch.
          await nativeEvaluate(
            `window.__meetingOriginalFetch = window.fetch.bind(window); window.fetch = (input, init) => String(typeof input === 'string' ? input : input.url).endsWith('/api/self/v1/agent-attachments') ? Promise.resolve(new Response(JSON.stringify({error:'录音上传隔离故障'}), {status:503,headers:{'content-type':'application/json'}})) : window.__meetingOriginalFetch(input, init); true`
          );
          waitUploadError = () =>
            until(async () =>
              nativeEvaluate("document.body.innerText.includes('录音上传隔离故障')")
            );
          unblockUpload = () =>
            nativeEvaluate(
              'window.fetch = window.__meetingOriginalFetch; delete window.__meetingOriginalFetch; true'
            );
          playRecovered = async () => {
            await until(async () =>
              nativeEvaluate(
                `(() => { const next = document.querySelector('button[aria-label="下一段录音"]'); if (!next) return false; if (next.disabled) return true; next.click(); return false; })()`
              )
            );
            const played = await nativeEvaluate(
              `(async () => { const audio = document.querySelector(${JSON.stringify(`audio[aria-label="会议录音回放 ${priorAudio + 1}"]`)}); await audio.play(); audio.pause(); return !audio.error; })()`
            );
            assert.equal(played, true, 'recovered native renderer must play persisted bytes');
          };
          report.recoveryAutomation = 'actual-recovered-electron-webcontents';
        }
        report.recoveryInterruption = web ? 'page-reload' : 'isolated-renderer-crash';
        await recoveryClick('恢复保存');
        await waitUploadError();
        assert.equal((await recoveryRead()).audioIds.length, priorAudio);
        await unblockUpload();
        await recoveryClick('恢复保存');
        await until(async () => (await recoveryRead()).audioIds.length === priorAudio + 1);
        const recovered = await recoveryRead();
        assert.equal(recovered.audioSegments.at(-1).complete, false);
        await playRecovered();
        await recoveryClick('结束会议');
        await until(async () => (await recoveryRead()).status === 'ended');
        await until(async () => (await recoveryRead()).finalized, 60000);
        await check('reload_restores_incomplete_audio_and_upload_failure_remains_retryable');
        report.recoveredMeeting = await recoveryRead();
      }
    }
  } else {
    await page.getByRole('button', { name: '语音与会议', exact: true }).click();
    await page.getByRole('menuitem', { name: '语音输入', exact: true }).click();
    await page.getByRole('button', { name: '停止语音输入', exact: true }).waitFor();
    if (real) await pause(9000);
    else await until(async () => audioBytes > 6400, 10000);
    report.audioBeforeStop = audioBytes;
    report.draftBeforeStop = await input.inputValue();
    await page.getByRole('button', { name: '停止语音输入', exact: true }).click();
    await until(async () => {
      const value = await input.inputValue();
      return value.includes('语音输入') && value.includes('文字') && value.startsWith('原有草稿：')
        ? value
        : null;
    }, 30000);
    report.transcript = await input.inputValue();
    report.audioBytes = real ? null : audioBytes;
    report.nonzeroAudioBytes = real ? null : nonzeroAudioBytes;
    if (!real) assert.ok(audioBytes > 6400 && nonzeroAudioBytes > 0);
    await page.getByRole('button', { name: '语音与会议', exact: true }).waitFor();
    await check('microphone_audio_reaches_provider_and_final_text_preserves_draft');
    await page.screenshot({ path: join(evidence, 'transcribed.png') });
  }
  // Only --intelligence submits model calls, to its isolated protocol server.
  report.passed = true;
} catch (error) {
  report.failure = error.message;
  report.backendFailure = await readFile(join(data, 'logs/backend.log'), 'utf8')
    .then((text) => text.slice(-10000))
    .catch(() => undefined);
  report.audioBytes = audioBytes;
  report.modelCalls = modelCalls;
  if (page) {
    report.failureUrl = page.url();
    if (intelligence)
      report.analysisFailure = await page
        .evaluate(async () => {
          const raw = Object.entries(globalThis.localStorage).find(([key]) =>
            key.startsWith('keeco.meeting.live.')
          )?.[1];
          const draft = raw ? JSON.parse(raw) : null;
          const sessionId = location.pathname.split('/').at(-1);
          const get = async (suffix) =>
            (await fetch(`/api/v1/sessions/${sessionId}${suffix}`)).json();
          const detail = sessionId ? await get('') : null;
          const runId = detail?.liveRun?.runId ?? detail?.session?.mainRunId;
          return {
            recorderObservations: window.__meetingRecorderObservations ?? null,
            audioCheckpoints: await new Promise((resolve) => {
              const timeout = setTimeout(() => resolve(null), 2000);
              const request = window.indexedDB.open('keeco-meeting-audio', 1);
              request.onupgradeneeded = () => request.transaction.abort();
              request.onerror = () => resolve(null);
              request.onsuccess = () => {
                const db = request.result;
                if (!db.objectStoreNames.contains('segments')) {
                  db.close();
                  resolve(null);
                  return;
                }
                const read = db.transaction('segments').objectStore('segments').getAll();
                read.onsuccess = () => {
                  db.close();
                  clearTimeout(timeout);
                  resolve(
                    read.result.map(
                      ({ sequence, startMs, endMs, complete, blob, bytes, attachmentId }) => ({
                        sequence,
                        startMs,
                        endMs,
                        complete,
                        bytes: bytes?.byteLength ?? blob?.size ?? null,
                        attachmentId
                      })
                    )
                  );
                };
                read.onerror = () => {
                  db.close();
                  resolve(null);
                };
              };
            }),
            draft,
            meeting: sessionId ? await get('/meeting') : null,
            detail,
            approvals: runId ? await (await fetch(`/api/v1/runs/${runId}/approvals`)).json() : null,
            items: sessionId ? await get('/items?before=9007199254740991&limit=200') : null
          };
        })
        .catch(() => null);
    report.failureDraft = await page
      .getByRole('textbox', { name: '消息输入' })
      .inputValue()
      .catch(() => 'unavailable');
    report.failureUi = await page
      .locator('body')
      .innerText()
      .catch(() => 'unavailable');
    report.failureLayout = await page
      .evaluate(() => ({
        rail: document.querySelector('.workspace-rail')?.getBoundingClientRect().width,
        surfaces: Array.from(document.querySelectorAll('.unified-surface')).map((el) => ({
          hidden: el.hasAttribute('hidden'),
          label: el.getAttribute('aria-label'),
          meeting: !!el.querySelector('.sess-meeting-strip')
        }))
      }))
      .catch(() => null);
    await page.screenshot({ path: join(evidence, 'failure.png') }).catch(() => undefined);
  }
  process.exitCode = 1;
} finally {
  if (browser) await browser.close();
  if (host)
    await host.close().catch(() => {
      report.shutdownFailed = true;
    });
  if (backendPid)
    await until(async () => {
      try {
        process.kill(backendPid, 0);
        return false;
      } catch {
        return true;
      }
    }).catch(() => {
      report.shutdownFailed = true;
    });
  if (upstream)
    await new Promise((done) => {
      for (const client of upstream.clients) client.terminate();
      upstream.close(done);
    });
  if (modelServer) await new Promise((done) => modelServer.close(done));
  if (!report.shutdownFailed) {
    await rm(root, { recursive: true, force: true });
    const name = `KeeCo Acceptance ${createHash('sha256').update(data).digest('hex').slice(0, 16)}`;
    const result = spawnSync('/usr/bin/security', [
      'delete-generic-password',
      '-s',
      `${name} Safe Storage`
    ]);
    report.cleaned = result.status === 0 || result.status === 44;
  }
  await writeFile(join(evidence, 'report.json'), JSON.stringify(report, null, 2));
  console.log(JSON.stringify(report));
}
