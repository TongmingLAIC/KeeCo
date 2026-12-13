import { allocateLoopbackPort } from '../../apps/desktop/dist/config-bootstrap.js';
// Isolated current-workspace browser -> personal host -> catalog-bound Paraformer protocol simulator.
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createServer } from 'node:http';
import { chromium } from 'playwright';
import { WebSocketServer } from 'ws';
import { configSchema } from '@keeco/config';
import { dialAliyunDashScopeAt } from '@keeco/asr';
import { startPersonalLocal } from '../../apps/api/dist/local-entry.js';
const root = await mkdtemp(join(tmpdir(), 'keeco-speech-catalog-'));
const evidence = resolve('.local/speech-model-catalog');
const report = {
  isolated: true,
  provider: 'protocol-simulator',
  realProviderTested: false,
  checks: [],
  cleaned: false
};
let host, browser, upstream, modelServer;
let bytes = 0,
  selectedModel,
  streamCount = 0;
const check = (name) => {
  report.checks.push(name);
  console.log('PASS', name);
};
try {
  await mkdir(evidence, { recursive: true });
  const pcm = Buffer.alloc(16000 * 2 * 4);
  for (let i = 0; i < pcm.length / 2; i++)
    pcm.writeInt16LE(Math.round(Math.sin((i * Math.PI) / 40) * 12000), i * 2);
  const header = Buffer.alloc(44);
  header.write('RIFF');
  header.writeUInt32LE(pcm.length + 36, 4);
  header.write('WAVEfmt ', 8);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(16000, 24);
  header.writeUInt32LE(32000, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write('data', 36);
  header.writeUInt32LE(pcm.length, 40);
  const audio = join(root, 'speech.wav');
  await writeFile(audio, Buffer.concat([header, pcm]));
  upstream = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await new Promise((done) => upstream.once('listening', done));
  upstream.on('connection', (socket, request) => {
    assert.equal(request.headers.authorization, 'Bearer isolated-catalog-secret');
    streamCount++;
    let taskId,
      sent = false;
    socket.on('message', (data, binary) => {
      if (binary) {
        bytes += data.length;
        if (!sent && bytes > 6400) {
          sent = true;
          socket.send(
            JSON.stringify({
              header: { event: 'result-generated', task_id: taskId },
              payload: {
                output: { sentence: { text: '实时模型已经接入会议。', sentence_end: true } }
              }
            })
          );
        }
        return;
      }
      const frame = JSON.parse(data.toString());
      if (frame.header.action === 'run-task') {
        taskId = frame.header.task_id;
        selectedModel = frame.payload.model;
        socket.send(JSON.stringify({ header: { event: 'task-started', task_id: taskId } }));
      } else if (frame.header.action === 'finish-task') {
        setTimeout(() => {
          socket.send(
            JSON.stringify({
              header: { event: 'result-generated', task_id: taskId },
              payload: { output: { sentence: { text: '最后一句已经保存。', sentence_end: true } } }
            })
          );
          socket.send(JSON.stringify({ header: { event: 'task-finished', task_id: taskId } }));
        }, 500);
      }
    });
  });
  modelServer = createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString());
    report.modelRequests ??= [];
    report.modelRequests.push({ stream: !!body.stream, messages: body.messages?.length });
    const content = body.messages?.some((m) => m.content?.startsWith('你是会议记录助手。'))
      ? JSON.stringify({
          notes: [{ text: '已接通实时语音模型', sources: [1] }],
          overview: [],
          decisions: [],
          actions: [],
          questions: []
        })
      : '聊天继续正常。';
    const usage = { prompt_tokens: 10, completion_tokens: 10, total_tokens: 20 };
    if (body.stream) {
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      response.write(
        `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content }, finish_reason: null }] })}\n\n`
      );
      response.end(
        `data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage })}\n\ndata: [DONE]\n\n`
      );
    } else {
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(
        JSON.stringify({
          choices: [{ message: { role: 'assistant', content }, finish_reason: 'stop' }],
          usage
        })
      );
    }
  });
  await new Promise((done) => modelServer.listen(0, '127.0.0.1', done));
  const key = randomBytes(32);
  const origin = `http://127.0.0.1:${await allocateLoopbackPort()}`;
  host = await startPersonalLocal(
    configSchema.parse({
      server: { port: Number(new URL(origin).port) },
      runtime: {
        authority: 'speech-acceptance',
        workerId: 'speech-acceptance',
        deploymentMode: 'single-process-trial'
      },
      personal: { dataRoot: join(root, 'data') },
      artifacts: { directory: join(root, 'attachments') },
      identity: {
        mode: 'local-default',
        localOrigin: origin,
        cookieName: 'speech_catalog_acceptance'
      },
      logging: { level: 'warn' }
    }),
    {
      admissionRuns: true,
      staticRoot: resolve('dist/client'),
      speechModelDial: (config) =>
        dialAliyunDashScopeAt(config, `ws://127.0.0.1:${upstream.address().port}`),
      hostKey: {
        id: 'isolated',
        state: async () => 'available',
        current: async () => ({ keyId: 'isolated', key }),
        historical: async () => null,
        close: async () => {}
      }
    }
  );
  const login = await host.accounts.localDefault({ ip: null, userAgent: 'speech-acceptance' });
  const headers = {
    cookie: `speech_catalog_acceptance=${login.login.token}`,
    origin,
    host: new URL(origin).host
  };
  const post = async (url, payload) => {
    const r = await host.app.inject({ method: 'POST', url, headers, payload });
    assert.ok(r.statusCode < 300, `${url}: ${r.statusCode} ${r.body}`);
    return r.json();
  };
  await post('/api/self/v1/asr-preference/update', {
    mode: 'stream',
    provider: 'aliyun_dashscope',
    providerConfig: { apiKey: 'isolated-personal-retained' }
  });
  const preference = (
    await host.app.inject({ url: '/api/self/v1/asr-preference', headers })
  ).json();
  const provider = (
    await post('/api/v1/model-providers?scope=own', {
      providerKey: 'speech-acceptance',
      name: '个人语音模型',
      baseUrl: 'https://speech.example',
      apiKey: 'isolated-catalog-secret'
    })
  ).data;
  const model = (
    await post('/api/v1/models?scope=own', {
      providerId: provider.id,
      modelId: 'paraformer',
      upstreamModelId: 'paraformer-realtime-v2',
      name: { zh: '实时转写验收模型' },
      protocol: 'dashscope.asr.realtime'
    })
  ).data;
  const chatProvider = (
    await post('/api/v1/model-providers?scope=own', {
      providerKey: 'chat-acceptance',
      name: '笔记模型',
      baseUrl: `http://127.0.0.1:${modelServer.address().port}/v1`,
      apiKey: 'isolated-chat'
    })
  ).data;
  const chatModel = (
    await post('/api/v1/models?scope=own', {
      providerId: chatProvider.id,
      modelId: 'notes',
      upstreamModelId: 'notes',
      name: { zh: '聊天与笔记' },
      protocol: 'openai.chat'
    })
  ).data;
  await post('/api/self/v1/models/default', { defaultModelId: chatModel.id });
  const choices = (await host.app.inject({ url: '/api/self/v1/asr-models', headers })).json()
    .models;
  assert.deepEqual(
    choices.map((c) => c.modelId),
    [model.id]
  );
  check('catalog_filters_realtime_models_and_preserves_personal_credentials');
  browser = await chromium.launch({
    headless: true,
    args: [
      '--use-fake-device-for-media-stream',
      '--use-fake-ui-for-media-stream',
      `--use-file-for-fake-audio-capture=${audio}`
    ]
  });
  const context = await browser.newContext({
    viewport: { width: 1487, height: 1058 },
    permissions: ['microphone']
  });
  await context.addCookies([
    { name: 'speech_catalog_acceptance', value: login.login.token, url: origin, httpOnly: true }
  ]);
  const page = await context.newPage();
  await page.goto(origin);
  await page
    .getByRole('button', { name: '先看看工作台', exact: true })
    .click({ timeout: 5000 })
    .catch(() => undefined);
  await page.getByRole('button', { name: '语音与会议', exact: true }).click();
  await page.getByRole('menuitem', { name: '会议模式', exact: true }).click();
  const settingsButton = page.getByRole('button', { name: '友声设置', exact: true });
  await settingsButton.click();
  const settings = page.getByRole('dialog', { name: '友声设置', exact: true });
  const select = settings.getByRole('combobox', { name: '转写模型', exact: true });
  await select.click();
  const popup = page.locator('.ant-select-dropdown:visible');
  await popup.getByRole('button', { name: '刷新转写模型', exact: true }).click();
  await popup.getByText('实时转写验收模型', { exact: true }).click();
  if (await popup.isVisible()) {
    await select.focus();
    await page.keyboard.press('Escape');
  }
  await popup.waitFor({ state: 'hidden' });
  assert.equal(
    await settings.locator('.sess-meeting-model-choice .ant-select-content').innerText(),
    '实时转写验收模型'
  );
  await settings.getByRole('switch', { name: '会后跟进', exact: true }).focus();
  await page.keyboard.press('Escape');
  await settings.waitFor({ state: 'hidden' });
  const input = page.getByRole('textbox', { name: '消息输入' });
  await input.fill('保留的聊天草稿');
  await page.getByRole('button', { name: '开始录音并整理', exact: true }).click();
  await page
    .getByText('实时模型已经接入会议。', { exact: true })
    .first()
    .waitFor({ timeout: 20000 });
  assert.equal(selectedModel, 'paraformer-realtime-v2');
  await settingsButton.click();
  assert.equal(await select.isDisabled(), true);
  await settings.getByRole('switch', { name: '会后跟进', exact: true }).focus();
  await page.keyboard.press('Escape');
  await settings.waitFor({ state: 'hidden' });
  assert.equal(await input.inputValue(), '保留的聊天草稿');
  const before = bytes;
  await page.getByRole('button', { name: '关闭标签页：会议记录', exact: true }).click();
  await page.waitForTimeout(1200);
  assert.ok(bytes > before);
  await page.getByRole('button', { name: '会议记录', exact: true }).click();
  check('meeting_selects_catalog_model_and_continues_capture_across_tabs');
  await page.screenshot({ path: join(evidence, 'recording.png') });
  await input.fill('聊天是否正常');
  await page.getByRole('button', { name: '发送', exact: true }).click();
  await page.getByText('聊天继续正常。', { exact: true }).waitFor({ timeout: 30000 });
  check('normal_chat_runs_alongside_catalog_transcription');
  await page.getByRole('button', { name: '结束会议', exact: true }).click();
  await page.getByText('会议已结束', { exact: true }).waitFor({ timeout: 20000 });
  const sessionId = new URL(page.url()).pathname.split('/').at(-1);
  const record = (
    await host.app.inject({ url: `/api/v1/sessions/${sessionId}/meeting`, headers })
  ).json().meeting;
  assert.ok(record.sources.some((s) => s.text === '最后一句已经保存。'));
  assert.equal(record.audioIds.length, 1);
  await page.reload();
  await settingsButton.click();
  await select.waitFor();
  assert.equal(
    await settings.locator('.sess-meeting-model-choice .ant-select-content').innerText(),
    '实时转写验收模型'
  );
  await select.click();
  await popup.getByText('个人语音配置', { exact: true }).click();
  if (await popup.isVisible()) {
    await select.focus();
    await page.keyboard.press('Escape');
  }
  await popup.waitFor({ state: 'hidden' });
  assert.equal(
    await settings.locator('.sess-meeting-model-choice .ant-select-content').innerText(),
    '个人语音配置'
  );
  await settings.getByRole('switch', { name: '会后跟进', exact: true }).focus();
  await page.keyboard.press('Escape');
  await settings.waitFor({ state: 'hidden' });
  assert.deepEqual(
    (await host.app.inject({ url: '/api/self/v1/asr-preference', headers })).json(),
    preference
  );
  check('tail_audio_persisted_selection_restored_and_personal_option_retained');
  await page.setViewportSize({ width: 840, height: 900 });
  assert.equal(
    await page.evaluate(
      () => globalThis.document.documentElement.scrollWidth > globalThis.innerWidth + 1
    ),
    false
  );
  await page.screenshot({ path: join(evidence, 'compact.png') });
  check('compact_layout_has_no_horizontal_overflow');
  await page.setViewportSize({ width: 1487, height: 1058 });
  await page.goto(`${origin}/market/models`);
  await page.getByText('实时转写验收模型', { exact: true }).first().waitFor({ timeout: 10000 });
  await page.getByText('实时语音识别', { exact: true }).first().waitFor();
  await page.getByText('实时转写 · 16 kHz · 按音频时长计量', { exact: true }).first().waitFor();
  await page.screenshot({ path: join(evidence, 'catalogue.png') });
  check('unified_catalogue_displays_realtime_asr');
  report.bytes = bytes;
  report.streamCount = streamCount;
  report.passed = true;
} catch (error) {
  report.failure = String(error);
  if (host)
    report.runs = (
      await host.runtime.context.sqliteDatabase.query('SELECT id,status FROM agent_runs', [])
    ).rows;
  const failedPage = browser?.contexts()[0]?.pages()[0];
  if (failedPage) {
    await failedPage.screenshot({ path: join(evidence, 'failure.png') });
    report.pageText = (await failedPage.locator('body').innerText()).slice(-8000);
  }
  throw error;
} finally {
  await browser?.close();
  await host?.close();
  if (upstream) {
    for (const client of upstream.clients) client.terminate();
    await new Promise((done) => upstream.close(done));
  }
  if (modelServer) await new Promise((done) => modelServer.close(done));
  await rm(root, { recursive: true, force: true });
  report.cleaned = true;
  await writeFile(join(evidence, 'report.json'), JSON.stringify(report, null, 2));
  console.log(JSON.stringify(report));
}
