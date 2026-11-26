/* global document, innerWidth, navigator, AudioContext, MediaStream, localStorage, getComputedStyle */
// Real authorized model + ASR through the actual workspace desktop host.
// Audio is prerecorded speech, captured by Chromium's file microphone. No model/ASR responses are fabricated.
import { acceptancePath } from './acceptance-location.mjs';
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { spawn, spawnSync, execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { WebSocketServer } from 'ws';
import { DatabaseSync } from 'node:sqlite';
import { _electron } from 'playwright';
import { createServer as createViteServer } from 'vite';
import { electronBinary } from '../lib/electron-binary.mjs';
import { allocateLoopbackPort } from '../../apps/desktop/dist/config-bootstrap.js';
import { openConnectedCodingModel } from './connected-coding-model.ts';

const evidence = resolve(process.argv[2] ?? '.local/meeting-real-desktop');
const conversationChecks = process.argv.includes('--conversation');
const operationChecks = process.argv.includes('--operation-origin');
const nativeAudio = process.argv.includes('--system-audio');
const longRecording = process.argv.includes('--long-recording');
const longRecordingMs = 11 * 60 * 1000;
const backgroundRecovery = process.argv.includes('--background-recovery');
const speechGapCheck = process.argv.includes('--speech-gap') || longRecording;
const settlementReadRace = process.argv.includes('--settlement-read-race');
const actionWithdrawal = process.argv.includes('--action-withdrawal');
const composerEntryCheck = process.argv.includes('--composer-entry');
const queuePauseSoak = process.argv.includes('--queue-pause-soak');
const captureFailure = process.argv.includes('--capture-failure');
const appIndex = process.argv.indexOf('--app');
const packagedApp = appIndex >= 0 ? resolve(process.argv[appIndex + 1]) : undefined;
assert(!nativeAudio || packagedApp, '--system-audio requires --app with a real packaged host');
assert(
  !longRecording || (!nativeAudio && !backgroundRecovery && !captureFailure && !queuePauseSoak),
  '--long-recording requires continuous test-speech capture without pause/reload scenarios'
);
const root = await mkdtemp(join(tmpdir(), 'keeco-real-meeting-'));
const data = join(root, 'data');
const report = {
  passed: false,
  cleaned: false,
  realModel: true,
  realAsr: true,
  microphone: nativeAudio
    ? 'real OS system loopback + physical microphone; local test speech played by afplay'
    : 'prerecorded Chinese speech through desktop getUserMedia; physical microphone deferred by user',
  systemAudio: nativeAudio,
  installedPackage: false,
  checks: [],
  pageErrors: [],
  speech: [],
  samples: []
};
let provider, host, page, speech, backendPid, origin, meetingPath, vite;
let audioBytes = 0;
let denySpeechUntil = 0;
let playback;
const streams = new Set();
const pendingSpeech = new Set();
const pause = (ms) => new Promise((done) => setTimeout(done, ms));
async function until(read, label, ms = 120000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const result = await read();
    if (result) return result;
    await pause(400);
  }
  throw new Error('Timed out: ' + label);
}
async function api(path, body) {
  const r =
    body === undefined
      ? await page.context().request.get(origin + path)
      : await page.context().request.post(origin + path, { headers: { origin }, data: body });
  assert.ok([200, 201].includes(r.status()), path + ': HTTP ' + r.status());
  return r.json();
}
async function meeting() {
  const m = (await api(meetingPath)).meeting;
  if (m.analysis === 'failed')
    throw new Error('Real meeting analysis failed: ' + (m.error ?? 'unknown'));
  return m;
}
function operationEvidence(sessionId) {
  const db = new DatabaseSync(join(data, 'data/keeco.sqlite3'), { readOnly: true });
  try {
    return {
      inputs: db
        .prepare(
          'SELECT id, actor_type, actor_id, content FROM session_inputs WHERE session_id=? ORDER BY input_seq'
        )
        .all(sessionId),
      items: db
        .prepare('SELECT id AS item_id, kind, payload FROM session_items WHERE session_id=?')
        .all(sessionId)
    };
  } finally {
    db.close();
  }
}
acceptance: try {
  await mkdir(evidence, { recursive: true });
  await mkdir(data, { recursive: true });
  provider = await openConnectedCodingModel(
    acceptancePath(),
    process.env.ACCEPTANCE_MODEL_ID ?? 'sophnet/qwen3.7-max'
  );
  report.model = provider.model;
  report.calls = provider.calls;
  report.speechChecks = provider.speechChecks;
  report.sourceHostBefore = JSON.parse(
    await readFile(acceptancePath(undefined, 'run/desktop-status.json'), 'utf8')
  ).backend.pid;
  const selectedSpeech = provider.speechModels.find((m) => m.modelId === 'fun-asr-realtime');
  assert(selectedSpeech, 'Authorized real speech model required');
  report.speechModel = selectedSpeech.name;
  // Three separated discussions, including a changed deadline. Silence leaves time for live notes.
  const phrases = [
    '现在开始桌面会议验收。我们讨论离线录音回放。小林负责检查播放器，原计划周五交付。',
    '补充刚才的安排。播放器必须能定位到原文对应的录音。交付日期改到下周一，不再是周五。',
    '最后确认，预算还没有批准，不能写成已经通过。小王负责核对预算，下次会议前给结论。'
  ];
  if (actionWithdrawal)
    phrases.push(
      '变更刚才的安排。取消小王核对预算的任务，暂不安排核对人。预算仍未批准。播放器仍由小林负责，下周一交付。'
    );
  const parts = [];
  let format;
  for (let i = 0; i < phrases.length; i++) {
    const file = join(root, `speech-${i}.wav`);
    execFileSync(
      '/usr/bin/say',
      ['-v', 'Tingting', '-o', file, '--file-format=WAVE', '--data-format=LEI16@16000', phrases[i]],
      { timeout: 30000 }
    );
    const wav = await readFile(file);
    for (let offset = 12; offset + 8 <= wav.length;) {
      const size = wav.readUInt32LE(offset + 4),
        kind = wav.toString('ascii', offset, offset + 4);
      if (kind === 'fmt ') format = wav.subarray(offset + 8, offset + 24);
      if (kind === 'data') parts.push(wav.subarray(offset + 8, offset + 8 + size));
      offset += 8 + size + (size % 2);
    }
    parts.push(Buffer.alloc(32000 * (actionWithdrawal && i === 2 ? 60 : 30)));
  }
  if (longRecording) {
    // Real-time input, not a sped-up clock or fabricated recognition. Repeat
    // an audible checkpoint every five minutes through minute 10.
    const file = join(root, 'long-checkpoint.wav');
    execFileSync(
      '/usr/bin/say',
      [
        '-v',
        'Tingting',
        '-o',
        file,
        '--file-format=WAVE',
        '--data-format=LEI16@16000',
        '持续录音检查。播放器仍由小林负责，下周一交付。预算仍未批准，不能写成已经通过。'
      ],
      { timeout: 30000 }
    );
    const wav = await readFile(file);
    let checkpoint;
    for (let offset = 12; offset + 8 <= wav.length;) {
      const size = wav.readUInt32LE(offset + 4);
      if (wav.toString('ascii', offset, offset + 4) === 'data')
        checkpoint = wav.subarray(offset + 8, offset + 8 + size);
      offset += 8 + size + (size % 2);
    }
    assert(checkpoint?.length, 'Spoken long-recording checkpoint is required');
    let bytes = parts.reduce((sum, part) => sum + part.length, 0);
    for (let minute = 5; minute < longRecordingMs / 60_000; minute += 5) {
      const padding = 32000 * minute * 60 - bytes;
      assert(padding >= 0);
      parts.push(Buffer.alloc(padding), checkpoint);
      bytes += padding + checkpoint.length;
    }
    parts.push(Buffer.alloc(Math.max(0, (longRecordingMs / 1000) * 32000 - bytes)));
    report.longRecording = {
      requiredMs: longRecordingMs,
      input: 'scheduled synthetic speech; real ASR/model',
      checkpoints: []
    };
  }
  const pcm = Buffer.concat(parts),
    header = Buffer.alloc(44);
  header.write('RIFF');
  header.writeUInt32LE(36 + pcm.length, 4);
  header.write('WAVEfmt ', 8);
  header.writeUInt32LE(16, 16);
  format.copy(header, 20);
  header.write('data', 36);
  header.writeUInt32LE(pcm.length, 40);
  const audio = join(root, 'meeting.wav');
  await writeFile(audio, Buffer.concat([header, pcm]));
  report.inputDurationSeconds = pcm.length / 32000;
  // Authenticated loopback protocol adapter; only real recognized events cross it.
  const speechKey = randomBytes(32).toString('hex');
  speech = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await new Promise((done) => speech.once('listening', done));
  speech.on('connection', (socket, req) => {
    if (req.headers.authorization !== `Bearer ${speechKey}`) return socket.close(1008);
    if (Date.now() < denySpeechUntil) return socket.terminate();
    const opened = provider.openSpeech(selectedSpeech.id);
    let sending = Promise.resolve();
    socket.on('message', (raw) => {
      const frame = JSON.parse(raw.toString());
      sending = sending
        .then(async () => {
          const upstream = await opened;
          if (frame.type === 'input_audio_buffer.append') {
            const pcm = Buffer.from(frame.audio, 'base64');
            audioBytes += pcm.length;
            await upstream.sendAudio(pcm);
          } else if (frame.type === 'input_audio_buffer.commit') await upstream.finish();
        })
        .catch(() => {
          if (socket.readyState === 1)
            socket.send(
              JSON.stringify({ type: 'error', error: { message: 'speech_relay_failed' } })
            );
        });
    });
    const pump = (async () => {
      const upstream = await opened;
      streams.add(upstream);
      socket.on('close', () => void upstream.close());
      for await (const event of upstream.events()) {
        report.speech.push({
          kind: event.kind,
          at: new Date().toISOString(),
          ...(event.kind === 'final' ? { text: event.text } : {})
        });
        if (socket.readyState !== 1) break;
        if (event.kind === 'final' || event.kind === 'partial')
          socket.send(
            JSON.stringify({
              type: `transcription.${event.kind === 'final' ? 'completed' : 'partial'}`,
              transcript: event.text
            })
          );
        else if (event.kind === 'error')
          socket.send(JSON.stringify({ type: 'error', error: { message: 'real_speech_failed' } }));
        else if (event.kind === 'ended') socket.close(1000);
      }
    })().catch(() => socket.close(1011));
    pendingSpeech.add(pump);
    void pump.finally(() => pendingSpeech.delete(pump));
  });
  vite = await createViteServer({
    root: resolve('src/client'),
    configFile: resolve('src/client/vite.config.ts'),
    cacheDir: join(root, 'vite'),
    server: { host: '127.0.0.1', port: 0, hmr: false, watch: null }
  });
  await vite.listen();
  const port = await allocateLoopbackPort();
  origin = `http://127.0.0.1:${port}`;
  const template = await readFile('apps/desktop/resources/config.desktop.yaml', 'utf8');
  await writeFile(
    join(data, 'config.yaml'),
    template
      .replaceAll('{{port}}', String(port))
      .replaceAll('{{dataRoot}}', data)
      .replace('cookieName: keeco_desktop', 'cookieName: keeco_real_meeting_acceptance') +
      `\ndev:\n  ui:\n    upstream: ${new URL(vite.resolvedUrls.local[0]).origin}\n`,
    { mode: 0o600 }
  );
  let launchBinary = packagedApp ? join(packagedApp, 'Contents/MacOS/KeeCo') : electronBinary();
  if (nativeAudio && process.argv.includes('--launch-services')) {
    launchBinary = join(root, 'launch-native.sh');
    const quoted = "'" + packagedApp.replaceAll("'", "'\\''") + "'";
    await writeFile(
      launchBinary,
      `#!/bin/sh\nexec /usr/bin/open -n -W -a ${quoted} --stdout /dev/stdout --stderr /dev/stderr --args "$@"\n`,
      { mode: 0o700 }
    );
    report.launchServices = true;
  }
  host = await _electron.launch({
    executablePath: launchBinary,
    args: [
      ...(packagedApp ? [] : [resolve('apps/desktop')]),
      `--user-data-dir=${join(root, 'browser')}`,
      '--data-root',
      data,
      '--node-binary',
      process.execPath,
      '--no-tray',
      '--acceptance',
      ...(nativeAudio
        ? []
        : [
            '--use-fake-device-for-media-stream',
            '--use-fake-ui-for-media-stream',
            '--disable-features=AudioServiceSandbox',
            `--use-file-for-fake-audio-capture=${audio}%noloop`
          ])
    ],
    env: { ...process.env, NODE_OPTIONS: '', ELECTRON_RUN_AS_NODE: '' },
    timeout: 90000
  });
  page = await host.firstWindow();
  page.setDefaultTimeout(25000);
  page.on('pageerror', (e) => report.pageErrors.push(e.message));
  const status = await until(async () => {
    const s = await readFile(join(data, 'run/desktop-status.json'), 'utf8')
      .then(JSON.parse)
      .catch(() => null);
    if (s?.backend.phase === 'failed') throw new Error(s.backend.lastError?.code);
    return s?.backend.phase === 'ready' ? s : null;
  }, 'desktop backend ready');
  backendPid = status.backend.pid;
  report.runtime = {
    electron: await host.evaluate(() => process.versions.electron),
    vault: status.vault.backend,
    backendPid
  };
  await page.waitForURL(/^http:\/\/127\.0\.0\.1:/);
  await until(
    async () => (await page.context().request.get(origin + '/api/v1/me')).status() === 200,
    'local identity'
  );
  await api('/api/self/v1/asr-preference/update', {
    mode: 'stream',
    provider: 'openai_compatible',
    providerConfig: { baseUrl: `ws://127.0.0.1:${speech.address().port}`, apiKey: speechKey }
  });
  const registered = await api('/api/v1/model-providers?scope=own', {
    providerKey: 'real-meeting',
    name: '真实会议隔离验收',
    baseUrl: provider.baseUrl,
    apiKey: provider.apiKey
  });
  const model = (
    await api('/api/v1/models?scope=own', {
      providerId: registered.data.id,
      modelId: 'real-meeting',
      name: provider.model.name,
      upstreamModelId: 'real-meeting',
      protocol: 'openai.chat'
    })
  ).data;
  await api(`/api/v1/models/update?scope=own&id=${model.id}`, {
    contextLength: provider.model.contextLength,
    maxOutputTokens: 4096,
    protocolCapabilities: {
      'openai.chat': {
        parameterProfile: {
          revision: 'real-meeting-v1',
          controls: [],
          assistantReasoning:
            provider.model.reasoningReplayProtocol === 'assistant-reasoning-v1' ? 'replay' : 'omit'
        }
      }
    }
  });
  await api('/api/self/v1/models/default', { defaultModelId: model.id });
  const { capabilities } = await api('/api/v1/account/capability-authorizations');
  const grants = capabilities.filter((c) =>
    [
      'tools.load',
      'session.meeting.read',
      'session.meeting.next',
      'session.meeting.update'
    ].includes(c.id)
  );
  assert.equal(grants.length, 4);
  const configurableGrants = grants.filter((capability) => !capability.defaultAllowed);
  if (configurableGrants.length)
    await api('/api/v1/account/capability-settings/batch', {
      enabled: true,
      items: configurableGrants.map((c) => ({
        capability: c.id,
        revision: c.settingsRevision,
        definitionDigest: c.definitionDigest
      }))
    });
  await page.reload();
  const skip = page.getByRole('button', { name: '先看看工作台', exact: true });
  if (await skip.isVisible()) await skip.click();
  let releaseCreation;
  let creationResponseHeld = false;
  let creationRequests = 0;
  if (composerEntryCheck) {
    const release = new Promise((resolve) => {
      releaseCreation = resolve;
    });
    await page.locator('textarea.agent-composer__input:visible').first().fill('启动前的会议草稿');
    await page.route('**/api/v1/sessions', async (route) => {
      if (route.request().method() !== 'POST') return route.continue();
      const response = await route.fetch();
      creationRequests++;
      creationResponseHeld = true;
      await release;
      await route.fulfill({ response });
    });
  }
  await page.locator('button[aria-label="语音与会议"]:visible').click();
  await page.getByRole('menuitem', { name: '会议模式', exact: true }).click();
  if (composerEntryCheck) {
    await until(() => creationResponseHeld, 'actual session creation response held');
    await page.locator('button[aria-label="语音与会议"]:visible').click();
    assert(await page.getByRole('menuitem', { name: '会议模式', exact: true }).isDisabled());
    await page
      .locator('textarea.agent-composer__input:visible')
      .first()
      .fill('等待创建期间修改后的会议草稿');
    await page.getByRole('button', { name: '选择执行权限', exact: true }).click();
    await page.getByRole('menuitemradio', { name: /帮我批准/ }).click();
    releaseCreation();
  }
  await page.waitForURL(/\/session\/[^/?]+\?meeting=1/);
  const sessionId = new URL(page.url()).pathname.split('/').pop();
  if (composerEntryCheck) {
    await page.unroute('**/api/v1/sessions');
    assert.equal(creationRequests, 1);
    const input = page.locator('textarea.agent-composer__input:visible').first();
    await until(
      async () => (await input.inputValue()) === '等待创建期间修改后的会议草稿',
      'latest draft carried into plugin-created session'
    );
    const snapshot = await page.evaluate((id) => {
      const key = Object.keys(localStorage).find(
        (key) => key.startsWith('keeco.session.bundle.') && key.endsWith(`.session:${id}`)
      );
      return key ? JSON.parse(localStorage.getItem(key)).values : undefined;
    }, sessionId);
    assert(snapshot);
    assert.equal(
      JSON.parse(snapshot['keeco.session.capabilities']).executionOptions.approvalMode,
      'on_demand'
    );
    assert.equal(snapshot['keeco.session.draft'], '等待创建期间修改后的会议草稿');
    for (const field of ['skills', 'references', 'documents', 'attachments', 'agent'])
      assert(Object.hasOwn(snapshot, `keeco.session.${field}`));
    report.composerContribution = {
      creationRequests,
      latestDraftPreserved: true,
      latestExecutionOverridePreserved: true,
      fullSnapshotStored: true
    };
    report.composerContribution.permissionOverlay = await page.evaluate(() => ({
      triggers: [...document.querySelectorAll('button[aria-label="选择执行权限"]')].map((node) => ({
        expanded: node.getAttribute('aria-expanded'),
        hiddenSurface: node.closest('.unified-surface')?.hidden
      })),
      panels: [...document.querySelectorAll('.agent-home-permission-panel')].map((node) => ({
        rootClass: node.closest('.ant-popover')?.className,
        visible: node.getBoundingClientRect().height > 0
      }))
    }));
    await until(
      async () => (await page.getByRole('menu', { name: '执行权限', exact: true }).count()) === 0,
      'permission selection closes before entering the recording view',
      5000
    );
    report.composerContribution.permissionOverlayClosed = true;
    await input.fill('');
  }
  meetingPath = `/api/v1/sessions/${sessionId}/meeting`;
  report.sessionId = sessionId;
  if (!packagedApp) {
    await host.evaluate(({ powerSaveBlocker }) => {
      globalThis.capturePowerIds = [];
      const start = powerSaveBlocker.start.bind(powerSaveBlocker);
      powerSaveBlocker.start = (type) => {
        const id = start(type);
        globalThis.capturePowerIds.push(id);
        return id;
      };
    });
  }
  if (nativeAudio) {
    assert.equal(status.app.packaged, true);
    report.permissionsBefore = await host.evaluate(({ systemPreferences }) => ({
      microphone: systemPreferences.getMediaAccessStatus('microphone'),
      screen: systemPreferences.getMediaAccessStatus('screen')
    }));
    if (process.argv.includes('--trace-permissions'))
      await host.evaluate(async ({ app, session, BrowserWindow }, origin) => {
        const load = process
          .getBuiltinModule('node:module')
          .createRequire(app.getAppPath() + '/package.json');
        const { installSystemAudio, supportsSystemAudio } = load(
          app.getAppPath() + '/dist/system-audio.js'
        );
        const { installSessionGuards } = load(app.getAppPath() + '/dist/window-security.js');
        const main = BrowserWindow.getAllWindows().find((w) =>
          w.webContents.getURL().startsWith(origin)
        );
        globalThis.captureAudit = [];
        const target = session.defaultSession;
        const proxy = new Proxy(target, {
          get(target, name) {
            if (
              ![
                'setPermissionCheckHandler',
                'setPermissionRequestHandler',
                'setDisplayMediaRequestHandler'
              ].includes(name)
            )
              return typeof target[name] === 'function' ? target[name].bind(target) : target[name];
            return (handler, ...rest) =>
              target[name](
                (...args) => {
                  if (name === 'setPermissionCheckHandler') {
                    const result = handler(...args);
                    globalThis.captureAudit.push({
                      name,
                      permission: args[1],
                      details: args[3],
                      result
                    });
                    return result;
                  }
                  const index = name === 'setDisplayMediaRequestHandler' ? 1 : 2;
                  const callback = args[index];
                  args[index] = (result) => {
                    globalThis.captureAudit.push({
                      name,
                      permission: name === 'setDisplayMediaRequestHandler' ? 'display' : args[1],
                      details:
                        name === 'setDisplayMediaRequestHandler'
                          ? {
                              userGesture: args[0].userGesture,
                              audioRequested: args[0].audioRequested,
                              videoRequested: args[0].videoRequested,
                              mainFrame: args[0].frame === main.webContents.mainFrame,
                              parent: args[0].frame?.parent === null
                            }
                          : args[3],
                      result:
                        typeof result === 'object'
                          ? { video: !!result?.video, audio: result?.audio }
                          : result
                    });
                    callback(result);
                  };
                  return handler(...args);
                },
                ...rest
              );
          }
        });
        const trusted = installSystemAudio(
          proxy,
          () => main.webContents,
          () => origin,
          () => supportsSystemAudio(process.platform, process.getSystemVersion(), app.isPackaged)
        );
        installSessionGuards(proxy, () => origin, trusted);
      }, origin);
    // Observe the actual OS display-audio track separately from microphone mixing.
    // The native API and returned streams are unchanged; no fabricated media/permissions.
    await page.evaluate(() => {
      const acquire = navigator.mediaDevices.getDisplayMedia.bind(navigator.mediaDevices);
      globalThis.nativeAudioEvidence = { acquisitions: 0, samples: [], tracks: [] };
      navigator.mediaDevices.getDisplayMedia = async (constraints) => {
        const facts = globalThis.nativeAudioEvidence;
        let stream;
        try {
          stream = await acquire(constraints);
        } catch (error) {
          facts.error = { name: error.name, message: error.message };
          throw error;
        }
        facts.acquisitions++;
        const track = stream.getAudioTracks()[0];
        if (!track) return stream;
        facts.tracks.push({ settings: track.getSettings(), ended: false });
        const evidence = facts.tracks.at(-1);
        const meter = new AudioContext();
        await meter.resume();
        const source = meter.createMediaStreamSource(new MediaStream([track]));
        const analyser = meter.createAnalyser();
        source.connect(analyser);
        const values = new Float32Array(analyser.fftSize);
        const timer = setInterval(() => {
          analyser.getFloatTimeDomainData(values);
          const rms = Math.sqrt(
            values.reduce((sum, value) => sum + value * value, 0) / values.length
          );
          facts.samples.push({ at: Date.now(), hidden: document.hidden, rms });
        }, 250);
        const release = () => {
          clearInterval(timer);
          source.disconnect();
          void meter.close();
          evidence.ended = true;
        };
        track.addEventListener('ended', release, { once: true });
        // Explicit track.stop does not dispatch ended; monitor its actual state.
        const watcher = setInterval(() => {
          if (track.readyState === 'ended') {
            clearInterval(watcher);
            release();
          }
        }, 500);
        return stream;
      };
    });
  }
  await page.getByRole('button', { name: '开始录音并整理', exact: true }).click();
  if (nativeAudio) {
    await until(
      () =>
        page.evaluate(() => {
          if (globalThis.nativeAudioEvidence.error)
            throw new Error(JSON.stringify(globalThis.nativeAudioEvidence.error));
          return globalThis.nativeAudioEvidence.acquisitions > 0;
        }),
      'OS system audio granted'
    );
    playback = spawn('/usr/bin/afplay', ['-v', '0.3', audio]);
  }
  const uiProjection = (await api('/api/v1/ui-plugins')).bindings.filter(
    (entry) => entry.pluginKey === 'keeco.meeting'
  );
  assert.equal(uiProjection.length, 1);
  assert.equal(uiProjection[0].active, true);
  assert.equal(uiProjection[0].version, '0.1.0');
  assert.equal(typeof uiProjection[0].generation, 'string');
  report.uiPluginProjection = { meeting: uiProjection[0], authenticatedHost: true };
  console.log('STARTED real desktop recording, real ASR, real model');
  const captureStartedAt = Date.now();
  const strip = page.getByRole('region', { name: '会议录音', exact: true });
  await until(() => audioBytes > 6400, 'desktop audio reaches real ASR');
  await until(async () => (await meeting()).sources.length > 0, 'real recognized transcript');
  const first = await until(async () => {
    const m = await meeting();
    return m.processedThrough > 0 ? m : null;
  }, 'real model live digest');
  assert.equal(first.status, 'recording');
  if (!packagedApp) {
    assert(
      await host.evaluate(({ powerSaveBlocker }) =>
        globalThis.capturePowerIds.some((id) => powerSaveBlocker.isStarted(id))
      )
    );
    report.checks.push('actual capture holds host suspension lock');
  }
  assert(first.digest.currentDiscussion?.length, 'Real model must supply cited current discussion');
  assert(
    first.digest.actions.some(
      (action) => action.owner.includes('小林') && action.due.includes('周五')
    ),
    'First real digest preserves the original assignment and deadline'
  );
  report.samples.push({ stage: 'first-live', meeting: first });
  if (operationChecks) {
    const facts = operationEvidence(sessionId);
    assert.equal(facts.inputs.filter((input) => input.actor_type === 'human').length, 0);
    const operation = facts.inputs.find((input) => input.id === first.task.inputId);
    assert(operation);
    assert.equal(operation.actor_type, 'service');
    assert.equal(operation.actor_id, 'meeting-organizer');
    assert.deepEqual(JSON.parse(operation.content), first.task.request);
    assert.equal(first.task.request.kind, 'meeting.organize');
    assert.equal(first.task.request.meetingId, first.id);
    assert(!Object.hasOwn(first.task.request, 'text'));
    assert.equal(
      facts.items.find((item) => item.item_id === `input:${operation.id}`)?.kind,
      'notice'
    );
    // The service notice is retained in the ledger and presented in its shared process group.
    await page.getByRole('region', { name: '处理过程', exact: true }).first().waitFor();
    assert.equal(await page.getByText('会议整理已开启', { exact: true }).count(), 0);
    report.operation = {
      serviceActor: true,
      structuredRequest: true,
      noInventedHumanInput: true,
      visibleOperation: true
    };
  }
  console.log('LIVE_DIGEST ' + first.processedThrough);
  if (captureFailure) {
    // Corrupt only the capture binding of an actual ASR delivery. The real
    // server must reject it; neither ASR nor model output is substituted.
    let rejected = 0;
    const meetingUrl = (url) => url.pathname === meetingPath;
    const rejectOldCapture = async (route) => {
      const request = route.request();
      const body = request.method() === 'POST' ? request.postDataJSON() : undefined;
      if (body?.action !== 'append') return route.continue();
      const response = await route.fetch({
        postData: JSON.stringify({ ...body, captureId: first.id })
      });
      if (response.status() === 409) rejected++;
      await route.fulfill({ response });
    };
    await page.route(meetingUrl, rejectOldCapture);
    await until(() => rejected > 0, 'real server rejects mismatched capture with 409');
    await page.unroute(meetingUrl, rejectOldCapture);
    await strip.getByRole('button', { name: '暂停', exact: true }).click();
    await until(
      async () => (await meeting()).status === 'paused',
      'recording paused after rejected transcript'
    );
    const text = '录音保持暂停，请只回答：CHAT_AFTER_409_OK。';
    const input = page.locator('textarea.agent-composer__input:visible').first();
    await input.fill(text);
    await input.press('Enter');
    const accepted = await until(
      () =>
        operationEvidence(sessionId).inputs.find((row) => {
          const content = JSON.parse(row.content);
          return (
            row.actor_type === 'human' &&
            (typeof content === 'string' ? content : content.text) === text
          );
        }),
      'chat accepted despite permanent transcript failure'
    );
    await until(
      async () => {
        const detail = await api(`/api/v1/sessions/${sessionId}`);
        return (
          !detail.liveRun &&
          detail.inputs.some(
            (item) => item.id === accepted.id && ['applied', 'processed'].includes(item.status)
          )
        );
      },
      'real reply after permanent transcript failure',
      180000
    );
    assert((await page.locator('body').innerText()).includes('CHAT_AFTER_409_OK'));
    await page.screenshot({ path: join(evidence, 'chat-after-409.png') });
    report.permanent409 = { rejected, chatSettled: true };
    console.log('REAL_409_CHAT_SETTLED');
    const crashedAt = Date.now();
    await host.evaluate(({ BrowserWindow }) => {
      for (const window of BrowserWindow.getAllWindows())
        window.webContents.forcefullyCrashRenderer();
    });
    // Capture expiry is independent of analysis: the intentionally rejected
    // transcript can leave analysis incomplete, which must remain visible.
    const expired = await until(
      async () => {
        const record = (await api(meetingPath)).meeting;
        return record.status === 'interrupted' ? record : null;
      },
      'server expires crashed renderer heartbeat',
      160000
    );
    report.rendererCrash = {
      elapsedMs: Date.now() - crashedAt,
      status: expired.status,
      analysis: expired.analysis,
      analysisError: expired.error
    };
    console.log('CRASHED_RENDERER_HEARTBEAT_EXPIRED');
    report.passed = true;
    break acceptance;
  }
  if (backgroundRecovery) {
    await page.getByRole('link', { name: '新会话', exact: true }).first().click();
    await page.waitForURL((url) => url.pathname !== `/session/${sessionId}`);
    report.backgroundComposer = await page
      .locator('textarea.agent-composer__input')
      .evaluateAll((elements) =>
        elements.map((el) => ({
          label: el.getAttribute('aria-label'),
          display: getComputedStyle(el).display,
          visibility: getComputedStyle(el).visibility,
          bounds: {
            width: el.getBoundingClientRect().width,
            height: el.getBoundingClientRect().height
          },
          hiddenSurface: el.closest('.unified-surface')?.hasAttribute('hidden') ?? null
        }))
      );
    const work = page.getByRole('textbox', { name: '消息输入', exact: true });
    await work.fill('这是隔离验收，请简短回复已收到。');
    await work.press('Enter');
    await page.waitForURL(
      (url) => /^\/session\/[0-9a-f-]{36}$/.test(url.pathname) && !url.pathname.endsWith(sessionId)
    );
    const otherId = new URL(page.url()).pathname.split('/').pop();
    await until(
      async () => !(await api(`/api/v1/sessions/${otherId}`)).liveRun,
      'other conversation response'
    );
    assert.equal((await meeting()).captureId, first.captureId);
    const priorBytes = audioBytes;
    // A transport failure while the meeting page is unmounted must recover.
    for (const client of speech.clients) client.terminate();
    await until(
      () => audioBytes > priorBytes + 6400 && speech.clients.size > 0,
      'real speech reconnect in another conversation'
    );
    // This meeting was opened directly, not delegated by Koala. Return through its session entry.
    await page.locator(`a[href="/session/${sessionId}"]`).first().click();
    await page.waitForURL((url) => url.pathname === `/session/${sessionId}`);
    report.checks.push(
      'other conversation can submit while original meeting captures; real ASR reconnects; session navigation returns original meeting'
    );
  }

  const pane = page.getByRole('complementary', { name: '会议记录', exact: true });
  const openRecord = page.getByRole('button', { name: '会议记录', exact: true });
  await openRecord.waitFor();
  // The restored tab may already be opening while its lazy surface is still loading.
  if ((await openRecord.getAttribute('aria-expanded')) === 'false') await openRecord.click();
  await pane.getByRole('heading').first().waitFor();
  if (conversationChecks) {
    const toggle = page.locator('.sess-process-toggle').last();
    await until(
      async () => (await toggle.getAttribute('aria-expanded')) === 'false',
      'background process folded'
    );
    assert.equal(await page.getByRole('region', { name: '计划', exact: true }).count(), 0);
    await toggle.focus();
    await page.keyboard.press('Enter');
    assert.equal(await toggle.getAttribute('aria-expanded'), 'true');
    await page.keyboard.press('Enter');
    assert.equal(await toggle.getAttribute('aria-expanded'), 'false');
    const transcript = page.getByRole('region', { name: '会议实时转写', exact: true });
    assert.equal(
      await transcript.getByRole('button', { name: '展开原文' }).getAttribute('aria-expanded'),
      'false'
    );
    await transcript.getByRole('button', { name: '展开原文' }).click();
    await transcript.getByText(first.sources[0].text, { exact: true }).waitFor();
    await transcript.getByRole('button', { name: '收起原文' }).click();
    const input = page.locator('textarea.agent-composer__input:visible').first();
    await input.fill('请保留预算未审批这一点。');
    report.captionHeight = await strip
      .getByLabel('当前转写')
      .boundingBox()
      .then((box) => box.height);
  }
  await page.screenshot({ path: join(evidence, 'live.png') });
  // Keep actual capture running while the main window is hidden.
  report.runtime.backgroundThrottling = await host.evaluate(({ BrowserWindow }) => {
    const w = BrowserWindow.getAllWindows().find((w) =>
      w.webContents.getURL().includes('/session/')
    );
    const throttled = w.webContents.getBackgroundThrottling();
    w.hide();
    return throttled;
  });
  assert.equal(report.runtime.backgroundThrottling, false);
  const later = await until(
    async () => {
      const m = await meeting();
      return m.sources.some((s) => s.text.includes('预算')) &&
        m.processedThrough === m.sources.length &&
        m.audioSegments.length > 0
        ? m
        : null;
    },
    'later speech and live revision while hidden',
    180000
  );
  report.samples.push({ stage: 'later-live', meeting: later });
  if (actionWithdrawal) {
    assert(
      later.digest.actions.some((action) => action.owner.includes('小王')),
      'Budget assignment must be saved before the later spoken withdrawal'
    );
    const withdrawn = await until(
      async () => {
        const m = await meeting();
        return m.sources.some((source) => source.text.includes('取消')) &&
          m.processedThrough === m.sources.length
          ? m
          : null;
      },
      'real spoken withdrawal is recognized and processed',
      180_000
    );
    report.samples.push({ stage: 'withdrawal-live', meeting: withdrawn });
  }
  if (nativeAudio) {
    report.nativeCapture = await page.evaluate(() => {
      const facts = globalThis.nativeAudioEvidence;
      return {
        acquisitions: facts.acquisitions,
        tracks: facts.tracks,
        samples: facts.samples.length,
        foregroundAudible: facts.samples.filter((s) => !s.hidden && s.rms > 0.001).length,
        backgroundAudible: facts.samples.filter((s) => s.hidden && s.rms > 0.001).length,
        backgroundDurationMs: facts.samples.filter((s) => s.hidden).length * 250
      };
    });
    assert(
      report.nativeCapture.foregroundAudible > 4,
      'real system audio must be audible before hiding'
    );
    assert(
      report.nativeCapture.backgroundAudible > 4,
      'real system audio must be audible while hidden'
    );
    assert.equal(
      report.nativeCapture.acquisitions,
      1,
      'navigation/reconnect must not reacquire audio'
    );
  }

  assert.equal(later.status, 'recording');
  assert.equal(later.task.submissionToken, first.task.submissionToken);
  report.clock = await strip.getByRole('timer').innerText();
  if (conversationChecks) {
    assert.equal(
      await page.locator('textarea.agent-composer__input:visible').first().inputValue(),
      '请保留预算未审批这一点。'
    );
    assert.equal(
      await page.locator('.sess-process-toggle').last().getAttribute('aria-expanded'),
      'false'
    );
    assert.equal(await page.locator('.sess-round-pin-card').count(), 0);
    assert.equal(
      await strip
        .getByLabel('当前转写')
        .boundingBox()
        .then((box) => box.height),
      report.captionHeight
    );
    report.conversation = {
      keyboardDisclosure: true,
      transcriptOptIn: true,
      draftPreserved: true,
      captionHeightStable: true,
      noAutomaticPromptPin: true
    };
  }
  await host.evaluate(({ BrowserWindow }) =>
    BrowserWindow.getAllWindows()
      .find((w) => w.webContents.getURL().includes('/session/'))
      .showInactive()
  );
  if (operationChecks) {
    const supplement = '请保留预算未审批这一点。';
    const input = page.locator('textarea.agent-composer__input:visible').first();
    await input.fill(supplement);
    await input.press('Enter');
    await until(
      () => operationEvidence(sessionId).inputs.some((row) => row.actor_type === 'human'),
      'actual user supplement admitted'
    );
    const human = operationEvidence(sessionId).inputs.filter((row) => row.actor_type === 'human');
    assert.equal(human.length, 1);
    const content = JSON.parse(human[0].content);
    assert.equal(typeof content === 'string' ? content : content.text, supplement);
    report.operation.actualSupplementPreserved = true;
    await page.screenshot({ path: join(evidence, 'supplement.png') });
  }
  if (nativeAudio && backgroundRecovery) {
    const beforeReload = await meeting();
    playback?.kill();
    await host.evaluate(({ BrowserWindow }, origin) => {
      const main = BrowserWindow.getAllWindows().find((w) =>
        w.webContents.getURL().startsWith(origin)
      );
      main.once('will-prevent-unload', (event) => event.preventDefault());
    }, origin);
    page.once('dialog', (dialog) => void dialog.accept().catch(() => {}));
    await page.reload();
    await strip.getByRole('button', { name: '继续录音', exact: true }).waitFor();
    assert.equal((await meeting()).captureId, beforeReload.captureId);
    await strip.getByRole('button', { name: '继续录音', exact: true }).focus();
    await page.keyboard.press('Enter');
    await until(
      async () => (await meeting()).captureId !== beforeReload.captureId,
      'new system capture after reload'
    );
    await strip.getByRole('button', { name: '暂停', exact: true }).waitFor();
    const recoveryAudio = join(root, 'recovery.wav');
    execFileSync(
      '/usr/bin/say',
      [
        '-v',
        'Tingting',
        '-o',
        recoveryAudio,
        '--file-format=WAVE',
        '--data-format=LEI16@16000',
        '恢复录音后再次确认。播放器下周一交付，预算仍然没有批准。小王下次会议前核对预算。'
      ],
      { timeout: 30000 }
    );
    playback = spawn('/usr/bin/afplay', ['-v', '0.3', recoveryAudio]);
    await until(
      async () => (await meeting()).sources.length > beforeReload.sources.length,
      'real speech recognized after capture recovery'
    );
    const resumed = await meeting();
    assert(
      beforeReload.audioSegments.length > 0 &&
        beforeReload.audioSegments.every((old) =>
          resumed.audioSegments.some((value) => value.attachmentId === old.attachmentId)
        ),
      'saved audio must survive reload'
    );
    report.checks.push(
      'reload stops capture honestly; keyboard resume reopens actual OS audio and real ASR; earlier audio is preserved'
    );
    await until(
      async () => (await meeting()).sources.some((source) => source.text.includes('恢复')),
      'recovery speech saved'
    );
    await until(() => playback.exitCode !== null, 'recovery playback finished');
  }
  if (queuePauseSoak) {
    await strip.getByRole('button', { name: '暂停', exact: true }).click();
    await until(async () => (await meeting()).status === 'paused', 'recording paused');
    const pausedAt = Date.now();
    const sendWhilePaused = async (text) => {
      const input = page.locator('textarea.agent-composer__input:visible').first();
      await input.fill(text);
      await input.press('Enter');
      const accepted = await until(
        () =>
          operationEvidence(sessionId).inputs.find((row) => {
            const content = JSON.parse(row.content);
            return (
              row.actor_type === 'human' &&
              (typeof content === 'string' ? content : content.text) === text
            );
          }),
        'message accepted during paused recording'
      );
      await until(
        async () => {
          const detail = await api(`/api/v1/sessions/${sessionId}`);
          return (
            !detail.liveRun &&
            detail.inputs.some(
              (item) => item.id === accepted.id && ['applied', 'processed'].includes(item.status)
            )
          );
        },
        'real answer settles while recording remains paused',
        180000
      );
      assert.equal((await meeting()).status, 'paused');
    };
    await sendWhilePaused('录音保持暂停，请直接回答17加28等于多少。');
    console.log('PAUSED_QUEUE_FIRST_MESSAGE_SETTLED');
    while (Date.now() - pausedAt < 610000) await pause(1000);
    assert.equal((await meeting()).status, 'paused', 'heartbeat preserves a live paused capture');
    await sendWhilePaused('录音继续保持暂停，请直接回答19加26等于多少。');
    report.queuePauseSoak = {
      elapsedMs: Date.now() - pausedAt,
      messagesSettled: 2,
      recordingStatus: 'paused'
    };
    report.checks.push(
      'paused recording for over ten minutes releases the conversation lane; two actual user messages settle through the real model'
    );
  }
  if (longRecording) {
    let sampledMinute = -1;
    while (Date.now() - captureStartedAt < longRecordingMs) {
      const elapsedMs = Date.now() - captureStartedAt;
      if (elapsedMs >= 5 * 60_000 && !report.speechGapRecovery) {
        const beforeBytes = audioBytes;
        const interruptedAt = Date.now();
        denySpeechUntil = interruptedAt + 40_000;
        for (const socket of speech.clients) socket.terminate();
        await until(() => Date.now() >= denySpeechUntil, 'long capture ASR outage', 50_000);
        await until(
          () => audioBytes > beforeBytes + 6400 && speech.clients.size > 0,
          'long capture real ASR resumes'
        );
        report.speechGapRecovery = {
          outageMs: 40_000,
          resumedAfterMs: Date.now() - interruptedAt,
          audioResumed: true
        };
      }
      const minute = Math.floor(elapsedMs / 60_000);
      if (minute !== sampledMinute) {
        const current = await meeting();
        assert.equal(current.status, 'recording');
        assert.equal(current.task.submissionToken, first.task.submissionToken);
        const sample = {
          elapsedMs,
          durationMs: current.durationMs,
          sources: current.sources.length,
          processedThrough: current.processedThrough,
          audioSegments: current.audioSegments.length,
          audioBytes,
          lastSourceMs: current.sources.at(-1)?.elapsedMs ?? 0,
          captureIssues: current.captureIssues ?? [],
          modelCalls: provider.calls.length
        };
        report.longRecording.checkpoints.push(sample);
        await writeFile(
          join(evidence, 'progress.json'),
          JSON.stringify({ status: 'running', ...sample }, null, 2)
        );
        console.log('LONG_RECORDING_PROGRESS ' + JSON.stringify(sample));
        sampledMinute = minute;
      }
      await pause(1000);
    }
    // Persisted capture heartbeats may trail the wall clock by one chunk.
    // Keep the same recording running until its authority confirms the target.
    await until(
      async () => (await meeting()).durationMs >= longRecordingMs,
      'authority confirms eleven minutes of capture',
      90_000
    );
    const current = await meeting();
    assert(
      current.durationMs >= longRecordingMs,
      'Authority confirms at least eleven minutes of actual capture'
    );
    assert(
      current.sources.some((source) => source.elapsedMs >= longRecordingMs - 60_000),
      'Actual ASR recognizes the final spoken checkpoint'
    );
    report.longRecording.elapsedMs = Date.now() - captureStartedAt;
    report.longRecording.durationMs = current.durationMs;
    report.checks.push(
      'at least 11 minutes of real-time capture with real ASR/model, periodic spoken checkpoints and mid-capture ASR outage; not a human-meeting validation'
    );
  }
  if (speechGapCheck && !report.speechGapRecovery) {
    // Drop only the ASR transport. Original capture and the meeting owner keep running.
    const beforeBytes = audioBytes;
    const interruptedAt = Date.now();
    denySpeechUntil = interruptedAt + 40_000;
    for (const socket of speech.clients) socket.terminate();
    await until(() => Date.now() >= denySpeechUntil, 'forty-second ASR transport outage', 50_000);
    await until(
      () => audioBytes > beforeBytes + 6400 && speech.clients.size > 0,
      'real ASR audio resumes after transport outage'
    );
    assert.equal((await meeting()).status, 'recording');
    report.speechGapRecovery = {
      outageMs: 40_000,
      resumedAfterMs: Date.now() - interruptedAt,
      audioResumed: true
    };
  }
  await strip.getByRole('button', { name: '结束会议', exact: true }).click({ noWaitAfter: true });
  await page.getByRole('button', { name: '确认结束', exact: true }).click();
  if (settlementReadRace) {
    await until(async () => {
      const m = await meeting();
      const detail = await api(`/api/v1/sessions/${sessionId}`);
      return m.status === 'ended' && detail.liveRun;
    }, 'real final meeting task begins before reload');
    let captured = false;
    await page.route(
      (url) => url.pathname === `/api/v1/sessions/${sessionId}`,
      async (route) => {
        if (captured || route.request().method() !== 'GET') return route.continue();
        const response = await route.fetch();
        const original = await response.json();
        if (!original.liveRun) return route.fulfill({ response });
        captured = true;
        report.settlementReadRace = { runId: original.liveRun.runId, delayedActualResponse: true };
        await until(
          async () => {
            const detail = await api(`/api/v1/sessions/${sessionId}`);
            return (
              !detail.liveRun &&
              !detail.inputs.some(
                (input) =>
                  input.kind !== 'context' &&
                  ['accepted', 'queued', 'steer_pending', 'attached'].includes(input.status)
              )
            );
          },
          'real run settles while its earlier detail response is delayed',
          180_000
        );
        // Deliver the original real response unchanged, then let the UI read the
        // actual committed item snapshot. No model output or state is fabricated.
        await route.fulfill({ response });
      }
    );
    await page.reload();
    await until(() => captured, 'capture a real running detail response before settlement');
  }
  let ended = await until(
    async () => {
      const m = await meeting();
      return m.status === 'ended' && m.finalized && m.analysis === 'idle' ? m : null;
    },
    'final real model minutes',
    180000
  );
  await until(
    async () => {
      const detail = await api(`/api/v1/sessions/${sessionId}`);
      return (
        !detail.liveRun &&
        !detail.inputs.some(
          (input) =>
            input.kind !== 'context' &&
            ['accepted', 'queued', 'steer_pending', 'attached'].includes(input.status)
        )
      );
    },
    'shared task and actual user supplement settle after final save',
    180000
  );
  ended = await meeting();
  const settledAt = Date.now();
  const sessionHeader = page.locator('.sess-header');
  await sessionHeader.locator('h1[title]').waitFor();
  report.sessionSettlement = {
    authorityIdle: true,
    headerBefore: await sessionHeader.innerText()
  };
  await until(
    async () =>
      !(await sessionHeader.getByRole('button', { name: '停止', exact: true }).isVisible()) &&
      !(await sessionHeader.locator('.sess-status').allTextContents()).some((text) =>
        /进行中|排队中/.test(text)
      ),
    'settled meeting task clears its running header and Stop action',
    30_000
  );
  report.sessionSettlement.headerAfter = await sessionHeader.innerText();
  report.sessionSettlement.visibleSettlementMs = Date.now() - settledAt;
  if (settlementReadRace) {
    const snapshot = await api(`/api/v1/sessions/${sessionId}/items?limit=500`);
    const settled = snapshot.items.find(
      (item) => item.itemId === `run:${report.settlementReadRace.runId}`
    );
    assert.equal(settled?.kind, 'notice');
    assert.equal(settled.payload.status, 'succeeded');
    report.settlementReadRace.noticeConfirmed = true;
    report.settlementReadRace.headerRecovered = true;
  }
  const delta = await api(
    `${meetingPath}?afterSource=${ended.sources.length}&meetingId=${ended.id}`
  );
  assert.equal(delta.sourceOffset, ended.sources.length);
  assert.equal(delta.totalSources, ended.sources.length);
  assert.deepEqual(delta.meeting.sources, []);
  assert.equal(delta.meeting.revisions, undefined);
  const history = (await api(`${meetingPath}?history=1`)).meeting;
  assert.equal(history.revisions.length, history.revision);
  assert(history.revisions.length > 0);
  assert(
    history.revisions.some((revision) =>
      revision.actionChanges?.items.some(
        (change) => change.nextIndex !== null && change.sources.includes(2)
      )
    ),
    'Actual date correction has a persisted action disposition'
  );
  report.actionChangeHistory = history.revisions
    .filter((revision) => revision.actionChanges)
    .map((revision) => ({
      revision: revision.revision,
      actionChanges: revision.actionChanges
    }));
  if (actionWithdrawal) {
    const source = ended.sources.find((entry) => entry.text.includes('取消'));
    assert(source, 'Actual ASR must contain the spoken withdrawal');
    assert(
      history.revisions.some((revision) => {
        const changes = revision.actionChanges;
        const previous = history.revisions.find(
          (item) => item.revision === changes?.previousRevision
        );
        return changes?.items.some(
          (change) =>
            change.nextIndex === null &&
            change.sources.includes(source.position) &&
            previous?.digest.actions[change.previousIndex]?.owner.includes('小王')
        );
      }),
      'Withdrawal cites its actual transcript and the correct prior commitment'
    );
    assert(
      !ended.digest.actions.some((action) => action.owner.includes('小王')),
      'Explicitly withdrawn commitment is no longer an active action'
    );
    report.actionWithdrawal = {
      source: source.position,
      priorCommitmentRecorded: true,
      withdrawn: true
    };
  }
  const database = new DatabaseSync(join(data, 'data/keeco.sqlite3'), { readOnly: true });
  try {
    const compact = JSON.parse(
      database.prepare('SELECT body FROM session_meetings WHERE session_id=?').get(ended.sessionId)
        .body
    );
    assert.deepEqual(compact.sources, []);
    assert.deepEqual(compact.revisions, []);
    assert.equal(
      database
        .prepare('SELECT count(*) AS count FROM session_meeting_sources WHERE session_id=?')
        .get(ended.sessionId).count,
      ended.sources.length
    );
    assert.equal(
      database
        .prepare('SELECT count(*) AS count FROM session_meeting_revisions WHERE session_id=?')
        .get(ended.sessionId).count,
      history.revisions.length
    );
  } finally {
    database.close();
  }
  report.checks.push(
    'real transcript and revisions append separately; incremental response omits prior evidence; full history remains readable'
  );
  if (speechGapCheck) {
    assert(
      ended.captureIssues?.some(
        (issue) =>
          issue.reason === 'speech' && issue.atMs > 0 && issue.atMs <= ended.durationMs - 30_000
      ),
      'Recovered ASR keeps its earlier interruption in meeting evidence'
    );
    const restored = await meeting();
    assert.deepEqual(restored.captureIssues, ended.captureIssues);
    report.speechGapRecovery.persistedIssues = ended.captureIssues;
    report.speechGapRecovery.rereadPreserved = true;
  }
  report.taskSettled = true;
  report.samples.push({ stage: 'final', meeting: ended });
  assert.equal(ended.processedThrough, ended.sources.length);
  assert(ended.audioSegments.length >= 2);
  assert(
    ended.digest.actions.some((a) => a.owner.includes('小林') && a.due.includes('下周一')),
    'Corrected deadline must replace the old commitment'
  );
  assert(
    ended.digest.questions.some((p) => p.text.includes('预算')),
    'Unapproved budget must remain unresolved'
  );
  assert.equal(ended.digest.currentDiscussion?.length ?? 0, 0);
  report.quality = {
    correctedDeadline: true,
    unapprovedBudget: true,
    currentDiscussionCleared: true,
    topics: [
      ...new Set(
        Object.entries(ended.digest)
          .filter(([key]) => key !== 'overview')
          .flatMap(([, points]) => points ?? [])
          .map((p) => p.topic)
          .filter(Boolean)
      )
    ]
  };

  if (process.argv.includes('--workspace-return'))
    await page.getByRole('button', { name: '收起标签页', exact: true }).click();
  if (!(await pane.isVisible()))
    await page.getByRole('button', { name: '会议记录', exact: true }).first().click();
  const audioEl = pane.locator('audio');
  await audioEl.waitFor();
  await audioEl.evaluate((el) => el.play());
  await until(
    () => audioEl.evaluate((el) => el.currentTime > 0 && !el.paused),
    'saved audio playback'
  );
  report.playback = await audioEl.evaluate((el) => ({
    readyState: el.readyState,
    currentTime: el.currentTime,
    error: el.error?.code ?? null
  }));
  await audioEl.evaluate((el) => el.pause());
  await pane.getByRole('heading').first().waitFor();
  const recordAction = page.getByRole('button', { name: '会议记录', exact: true });
  assert.equal(await recordAction.getAttribute('aria-expanded'), 'true');
  await recordAction.focus();
  await page.keyboard.press('Enter');
  await pane.waitFor({ state: 'hidden' });
  assert.equal(await recordAction.getAttribute('aria-expanded'), 'false');
  await recordAction.focus();
  await page.keyboard.press('Enter');
  await pane.getByRole('heading').first().waitFor();
  await strip.getByRole('button', { name: '会议设置', exact: true }).click();
  await page
    .getByRole('dialog', { name: '会议设置', exact: true })
    .getByRole('button', { name: '会议语音设置', exact: true })
    .click();
  const speechSettings = page.getByRole('dialog', { name: '会议语音设置', exact: true });
  await speechSettings.waitFor();
  await speechSettings.getByText('正在读取语音设置…', { exact: true }).waitFor({ state: 'hidden' });
  assert.equal(await speechSettings.getByRole('alert').count(), 0);
  await page.keyboard.press('Escape');
  await speechSettings.waitFor({ state: 'hidden' });
  report.sessionContribution = { desktopKeyboardToggle: true, speechSettingsReadable: true };
  await page.screenshot({ path: join(evidence, 'final.png') });
  await page.setViewportSize({ width: 390, height: 844 });
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  await page.getByRole('button', { name: '会话操作', exact: true }).click();
  await page.getByRole('menuitem', { name: '会议记录', exact: true }).click();
  await page.getByRole('menu').waitFor({ state: 'hidden' });
  await pane.waitFor({ state: 'hidden' });
  await page.getByRole('button', { name: '会话操作', exact: true }).click();
  await page.getByRole('menuitem', { name: '会议记录', exact: true }).click();
  await page.getByRole('menu').waitFor({ state: 'hidden' });
  await pane.getByRole('heading').first().waitFor();
  report.sessionContribution.mobileMenuToggle = true;
  report.sessionContribution.mobileMenuClosed = true;
  assert.deepEqual((await meeting()).digest, ended.digest);
  await page.screenshot({ path: join(evidence, 'narrow.png') });
  await page.setViewportSize({ width: 1440, height: 1000 });
  const workspaceMigration = await page.evaluate(() => {
    for (const key of Object.keys(localStorage)) {
      if (!key.startsWith('keeco:workspace-layout:v1:')) continue;
      const layout = JSON.parse(localStorage.getItem(key));
      const tab = layout.tabs?.find(
        (entry) =>
          entry.kind === 'plugin' && entry.pluginKey === 'keeco.meeting' && entry.view === 'record'
      );
      if (!tab) continue;
      const current = { ...tab };
      // Exercise the exact historical UI descriptor; business data stays on the real backend.
      layout.tabs = layout.tabs.map((entry) =>
        entry === tab ? { key: tab.key, kind: 'meeting', title: '会议记录' } : entry
      );
      localStorage.setItem(key, JSON.stringify(layout));
      return { storageKey: key, current };
    }
    return null;
  });
  assert(workspaceMigration, 'meeting uses the generic plugin workspace descriptor');
  await page.reload();
  await strip.getByText('会议已结束', { exact: true }).waitFor();
  await page.getByRole('tab', { name: '会议记录', exact: true }).focus();
  await page.keyboard.press('Enter');
  await pane.getByRole('heading').first().waitFor();
  await until(
    () =>
      page.evaluate(({ storageKey, current }) => {
        const layout = JSON.parse(localStorage.getItem(storageKey));
        const tab = layout.tabs.find((entry) => entry.key === current.key);
        return (
          tab?.kind === 'plugin' && tab.pluginKey === current.pluginKey && tab.view === current.view
        );
      }, workspaceMigration),
    'legacy meeting tab restores as the same plugin view'
  );
  report.workspaceContribution = {
    descriptor: workspaceMigration.current,
    legacyRestored: true,
    keyboardOpened: true
  };
  assert.deepEqual((await meeting()).digest, ended.digest);
  if (speechGapCheck) {
    assert.deepEqual((await meeting()).captureIssues, ended.captureIssues);
    const issues = page.locator('.sess-meeting-capture-issues');
    await issues.waitFor();
    await issues.locator('summary').focus();
    await page.keyboard.press('Enter');
    await issues.getByText(/语音服务中断，转写可能缺失/).waitFor();
    report.speechGapRecovery.reloadPreserved = true;
    report.speechGapRecovery.keyboardReadable = true;
  }
  report.checks.push(
    'actual desktop host and OS keychain; real model and ASR; live updates during recording; hidden-window capture; final minutes; saved audio playback; reload persistence'
  );
  report.audioBytes = audioBytes;
  if (!packagedApp) {
    assert(
      await host.evaluate(
        ({ powerSaveBlocker }) =>
          globalThis.capturePowerIds.length > 0 &&
          globalThis.capturePowerIds.every((id) => !powerSaveBlocker.isStarted(id))
      )
    );
    report.checks.push('ending actual capture releases host suspension locks');
  }
  assert.deepEqual(report.pageErrors, []);
  assert(provider.calls.every((call) => call.status === 'succeeded'));
  report.passed = true;
} catch (error) {
  report.error = error.stack ?? String(error);
  if (nativeAudio)
    report.captureAudit = await host?.evaluate(() => globalThis.captureAudit ?? []).catch(() => []);
  report.sourceHostAfter = await readFile(
    acceptancePath(undefined, 'run/desktop-status.json'),
    'utf8'
  )
    .then((s) => JSON.parse(s).backend.pid)
    .catch(() => null);
  process.exitCode = 1;
  if (page) {
    report.visiblePage = (
      await page
        .locator('body')
        .innerText()
        .catch(() => '')
    ).slice(-12000);
    if (meetingPath) report.failedMeeting = await api(meetingPath).catch(() => null);
    try {
      const db = new DatabaseSync(join(data, 'data/keeco.sqlite3'), { readOnly: true });
      try {
        report.failureInputs = db
          .prepare('SELECT id, status, blocked_reason, actor_type FROM session_inputs')
          .all();
        report.failureRuns = db.prepare('SELECT id,status,failure FROM agent_runs').all();
      } finally {
        db.close();
      }
      const log = await readFile(join(data, 'logs/backend.log'), 'utf8');
      report.failureLog = log
        .split('\n')
        .filter(
          (line) =>
            /error|Error|failed|invalid/.test(line) &&
            !/apiKey|authorization|cookie|credentialRef/i.test(line)
        )
        .slice(-25);
    } catch (error) {
      report.diagnosticFailure = error.message;
    }
    await page.screenshot({ path: join(evidence, 'failure.png') }).catch(() => {});
  }
} finally {
  playback?.kill();
  await host
    ?.evaluate(({ BrowserWindow }) => {
      for (const window of BrowserWindow.getAllWindows()) window.destroy();
    })
    .catch(() => {});
  await host?.close();
  for (const s of speech?.clients ?? []) s.terminate();
  await Promise.allSettled([...streams].map((s) => s.close()));
  await Promise.allSettled(pendingSpeech);
  if (speech) await new Promise((done) => speech.close(done));
  await provider?.close();
  await vite?.close();
  if (backendPid)
    await until(
      async () => {
        try {
          process.kill(backendPid, 0);
          return false;
        } catch {
          return true;
        }
      },
      'backend cleanup',
      20000
    );
  await rm(root, { recursive: true, force: true });
  const name = `KeeCo Acceptance ${createHash('sha256').update(data).digest('hex').slice(0, 16)}`;
  const cleaned = spawnSync('/usr/bin/security', [
    'delete-generic-password',
    '-s',
    `${name} Safe Storage`
  ]);
  report.cleaned = cleaned.status === 0 || cleaned.status === 44;
  if (longRecording)
    await writeFile(
      join(evidence, 'progress.json'),
      JSON.stringify(
        {
          status: report.passed ? 'passed' : 'failed',
          cleaned: report.cleaned,
          error: report.error,
          longRecording: report.longRecording
        },
        null,
        2
      )
    );
  await writeFile(join(evidence, 'report.json'), JSON.stringify(report, null, 2));
  console.log(
    JSON.stringify({
      passed: report.passed,
      cleaned: report.cleaned,
      error: report.error,
      calls: report.calls,
      report: join(evidence, 'report.json')
    })
  );
}
