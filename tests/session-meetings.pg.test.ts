import { meetingModelReply, sendMeetingModelReply } from '../scripts/acceptance/meeting-model.mjs';
import { createServer } from 'node:http';
import { createServer as createHttpsServer } from 'node:https';
import { execFileSync } from 'node:child_process';
import { getCACertificates, setDefaultCACertificates } from 'node:tls';
import { randomBytes } from 'node:crypto';
import { buildBrowserClient } from './helpers/build-browser-client.js';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { chromium, type Page } from 'playwright';
import { WebSocketServer } from 'ws';
import { afterEach, expect, it, vi } from 'vitest';
import { Context } from '@keeco/cordis';
import { postgresEngine } from '@keeco/storage';
import { createMeetingPlugin } from '@keeco/plugins/meeting';
import { createMeetingStore } from '@keeco/plugins/meeting';
import { pgSessionStore } from '@keeco/session';
import { createModelProviderFetch } from '@keeco/model-gateway';
import { accountWorld, accountCookie } from './helpers/account-world.js';
import {
  expectMeetingToolProbe,
  meetingToolProbeReply,
  removedMeetingTool
} from './helpers/meeting-tool-probe.js';

const cleanup: (() => Promise<unknown>)[] = [];
let inspectedPage: Page | undefined;
const evidence = resolve('.local/session-meetings-online-web');
const report = {
  isolated: true,
  backend: 'PostgreSQL',
  browser: 'Chromium without preload',
  provider: 'deterministic protocol servers',
  checks: [] as string[],
  passed: false,
  cleaned: false
};
afterEach(async () => {
  if (!report.passed && inspectedPage) {
    await mkdir(evidence, { recursive: true });
    await inspectedPage.screenshot({ path: resolve(evidence, 'failure.png') }).catch(() => {});
    await writeFile(
      resolve(evidence, 'failure.txt'),
      await inspectedPage
        .locator('body')
        .innerText()
        .catch(() => 'Page unavailable')
    );
  }
  for (const close of cleanup.splice(0).reverse()) await close();
  report.cleaned = true;
  await mkdir(evidence, { recursive: true });
  await writeFile(resolve(evidence, 'report.json'), JSON.stringify(report, null, 2));
});

it('uses the shared conversation and meeting plugin through the online Web composition with real account authentication', async () => {
  const requests: string[] = [];
  const offeredNames = new Set<string>();
  const modelServer = createServer(async (request, response) => {
    const parts: Buffer[] = [];
    for await (const chunk of request) parts.push(chunk);
    const body = JSON.parse(Buffer.concat(parts).toString());
    for (const entry of body.tools ?? []) offeredNames.add(entry.function.name);
    const text = JSON.stringify(body.messages);
    requests.push(text);
    sendMeetingModelReply(
      response,
      body,
      meetingToolProbeReply(body, 'dotted') ??
        meetingModelReply(body, {
          notes: '先完成统一会话验收',
          chat: '会话继续正常，已读取会议资料。'
        })
    );
  });
  await new Promise<void>((done) => modelServer.listen(0, '127.0.0.1', done));
  cleanup.push(
    () =>
      new Promise<void>((done) => {
        modelServer.close(() => done());
      })
  );
  const address = modelServer.address();
  if (!address || typeof address === 'string') throw new Error('Model server unavailable');
  // Exercise the catalog's real TLS/DashScope boundary with isolated credentials.
  // Add only this fixture CA to the worker's trust store, then restore it on cleanup.
  const certificates = await mkdtemp(join(tmpdir(), 'keeco-meeting-asr-'));
  cleanup.push(() => rm(certificates, { recursive: true, force: true }));
  const keyPath = join(certificates, 'key.pem');
  const certPath = join(certificates, 'cert.pem');
  execFileSync(
    'openssl',
    [
      'req',
      '-x509',
      '-newkey',
      'rsa:2048',
      '-nodes',
      '-days',
      '1',
      '-subj',
      '/CN=KeeCo isolated speech',
      '-addext',
      'subjectAltName=IP:127.0.0.1,DNS:localhost',
      '-keyout',
      keyPath,
      '-out',
      certPath
    ],
    { stdio: 'ignore' }
  );
  const cert = await readFile(certPath, 'utf8');
  const trusted = getCACertificates('default');
  setDefaultCACertificates([...trusted, cert]);
  cleanup.push(async () => setDefaultCACertificates(trusted));
  const speechServer = createHttpsServer({ key: await readFile(keyPath), cert });
  const asr = new WebSocketServer({ server: speechServer });
  await new Promise<void>((done) => speechServer.listen(0, '127.0.0.1', done));
  cleanup.push(async () => {
    for (const client of asr.clients) client.terminate();
    await new Promise<void>((done) => asr.close(() => done()));
    await new Promise<void>((done) => speechServer.close(() => done()));
  });
  const speechAddress = speechServer.address();
  if (!speechAddress || typeof speechAddress === 'string') throw new Error('ASR unavailable');
  let audioBytes = 0;
  const speechRequests: { path: string | undefined; authorization: string | undefined }[] = [];
  const speechTasks: unknown[] = [];
  asr.on('connection', (socket, request) => {
    speechRequests.push({ path: request.url, authorization: request.headers.authorization });
    let sent = false;
    let taskId = '';
    let taskBytes = 0;
    const transcript = (text: string) =>
      socket.send(
        JSON.stringify({
          header: { event: 'result-generated', task_id: taskId },
          payload: {
            output: { sentence: { text, sentence_end: true } },
            usage: { duration: Math.ceil(taskBytes / 32000) }
          }
        })
      );
    socket.on('message', (raw, binary) => {
      if (binary) {
        const bytes = Array.isArray(raw) ? Buffer.concat(raw).byteLength : raw.byteLength;
        audioBytes += bytes;
        taskBytes += bytes;
        if (!sent && taskBytes > 16000) {
          sent = true;
          transcript('会议决定先完成统一会话验收。');
        }
        return;
      }
      const frame = JSON.parse(raw.toString());
      if (frame.header?.action === 'run-task') {
        taskId = frame.header.task_id;
        speechTasks.push(frame.payload);
        socket.send(JSON.stringify({ header: { event: 'task-started', task_id: taskId } }));
      } else if (frame.header?.action === 'finish-task') {
        transcript('最后一句需要保存。');
        socket.send(JSON.stringify({ header: { event: 'task-finished', task_id: taskId } }));
      }
    });
  });
  const assets = await mkdtemp(join(tmpdir(), 'keeco-meeting-web-assets-'));
  cleanup.push(() => rm(assets, { recursive: true, force: true }));
  buildBrowserClient(assets);
  const world = await accountWorld(
    cleanup,
    'meeting_online',
    {
      secrets: { masterKey: randomBytes(32).toString('base64') }
    },
    { uiDirectory: assets, modelProviderFetch: createModelProviderFetch({ allowPrivate: true }) }
  );
  const origin = await world.app.listen({ host: '127.0.0.1', port: 0 });
  const register = (email: string) =>
    world.app.inject({
      method: 'POST',
      url: '/api/v1/auth/register',
      payload: { email, password: 'Meeting-isolated-strong-123' }
    });
  const registered = await register('meeting-owner@example.test');
  expect(registered.statusCode, registered.body).toBe(201);
  const cookie = accountCookie(registered);
  const headers = { cookie, origin, host: new URL(origin).host };
  const get = (url: string) => world.app.inject({ url, headers });
  const post = (url: string, payload: object) =>
    world.app.inject({ method: 'POST', url, headers, payload });
  const me = (await get('/api/v1/me')).json();
  const provider = await post('/api/v1/model-providers?scope=own', {
    providerKey: 'meeting-test',
    name: '会议测试',
    baseUrl: `http://127.0.0.1:${address.port}/v1`,
    apiKey: 'isolated-secret',
    ownerUserId: me.id
  });
  expect(provider.statusCode, provider.body).toBeLessThan(300);
  const model = await post('/api/v1/models?scope=own', {
    providerId: provider.json().data.id,
    modelId: 'meeting-notes',
    upstreamModelId: 'meeting-notes',
    name: '会议模型',
    modelTypes: ['chat'],
    protocol: 'openai.chat',
    contextLength: 32768,
    maxOutputTokens: 2048
  });
  expect(model.statusCode, model.body).toBeLessThan(300);
  expect(
    (await post('/api/self/v1/models/default', { defaultModelId: model.json().data.id })).statusCode
  ).toBeLessThan(300);
  const speechProvider = await post('/api/v1/model-providers?scope=own', {
    providerKey: 'meeting-speech',
    name: '会议语音服务',
    baseUrl: `https://127.0.0.1:${speechAddress.port}`,
    apiKey: 'isolated-speech-test',
    ownerUserId: me.id
  });
  expect(speechProvider.statusCode, speechProvider.body).toBe(201);
  const speechModel = await post('/api/v1/models?scope=own', {
    providerId: speechProvider.json().data.id,
    modelId: 'meeting-speech',
    upstreamModelId: 'paraformer-realtime-v2',
    name: '会议转写',
    protocol: 'dashscope.asr.realtime'
  });
  expect(speechModel.statusCode, speechModel.body).toBe(201);
  const speechCatalog = await get('/api/self/v1/asr-models');
  expect(speechCatalog.statusCode, speechCatalog.body).toBe(200);
  expect(speechCatalog.json().models).toEqual([
    expect.objectContaining({ modelId: speechModel.json().data.id })
  ]);
  expect(speechCatalog.body).not.toContain('isolated-speech-test');
  const authorization = await get('/api/v1/account/permission-activity');
  expect(authorization.statusCode, authorization.body).toBe(200);
  const requiredTools = [
    'tools.load',
    'meeting.transcript.read',
    'meeting.transcript.wait',
    'meeting.notes.update'
  ];
  const capabilities = authorization.json<{
    capabilities: { id: string; defaultAllowed: boolean; registered: boolean }[];
  }>().capabilities;
  expect(capabilities.map((item) => item.id).filter(removedMeetingTool)).toEqual([]);
  expect(capabilities.map((item) => item.id)).not.toContain('session.model.media');
  expect(capabilities.map((item) => item.id)).not.toContain('session.model.embed');
  expect(capabilities.map((item) => item.id)).not.toContain('session.continuation');
  expect(capabilities).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ id: 'model.media', registered: true }),
      expect.objectContaining({ id: 'model.embed', registered: true })
    ])
  );
  const meetingTools = capabilities.filter((item) => requiredTools.includes(item.id));
  expect(meetingTools.map((item) => item.id).sort()).toEqual([...requiredTools].sort());
  // Session-internal operations use the host's scoped defaults. They cannot be
  // turned into persistent account grants through the capability settings API.
  expect(meetingTools.every((item) => item.registered && item.defaultAllowed)).toBe(true);
  const browser = await chromium.launch({
    headless: true,
    args: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream']
  });
  cleanup.push(() => browser.close());
  const context = await browser.newContext({ viewport: { width: 1487, height: 1058 } });
  const issued = registered.headers['set-cookie'];
  await context.addCookies(
    (Array.isArray(issued) ? issued : [issued!]).map((header) => {
      const pair = header.split(';', 1)[0]!;
      const separator = pair.indexOf('=');
      return { name: pair.slice(0, separator), value: pair.slice(separator + 1), url: origin };
    })
  );
  const page = await context.newPage();
  inspectedPage = page;
  page.setDefaultTimeout(15000);
  // The unified desktop workspace opens settings as a session-window panel; the
  // standalone settings pages (and their device-local preferences) are the
  // compact-viewport surface, so the preferences are set there.
  await page.setViewportSize({ width: 390, height: 844 });
  const chooseSpeechModel = async () => {
    await page.getByRole('button', { name: /默认语音模型/ }).click();
    await page.getByRole('combobox', { name: '默认语音模型' }).click();
    await page.getByText('会议转写 · 会议语音服务', { exact: true }).click();
    await page.getByRole('dialog').getByRole('button', { name: '完成', exact: true }).click();
  };
  await page.goto(`${origin}/settings/models?tab=voice`);
  await page.getByText('默认语音模型').first().waitFor();
  expect(await page.evaluate(() => typeof (globalThis as { keecoHost?: unknown }).keecoHost)).toBe(
    'undefined'
  );
  await chooseSpeechModel();
  await page.reload();
  await page.getByText('默认语音模型').first().waitFor();
  await page.getByRole('button', { name: /默认语音模型/ }).click();
  await page.getByRole('dialog').getByText('会议转写 · 会议语音服务', { exact: true }).waitFor();
  await page.getByRole('dialog').getByRole('button', { name: '完成', exact: true }).click();
  await page.goto(`${origin}/settings?section=general`);
  await page.getByRole('combobox', { name: '消息追加方式', exact: true }).click();
  await page.getByRole('option', { name: '立即追加', exact: true }).click();
  await page.setViewportSize({ width: 1487, height: 1058 });
  const created = await post('/api/v1/sessions', {
    title: '隔离 Web 会议',
    commandKey: 'web-meeting-acceptance'
  });
  expect(created.statusCode, created.body).toBe(201);
  const { sessionId } = created.json<{ sessionId: string }>();
  await page.goto(`${origin}/session/${sessionId}?meeting=1`);
  const input = page.getByRole('textbox', { name: '消息输入' });
  await input.fill('保留原草稿');
  // Names the controls the page did show when the meeting strip is missing.
  await expect
    .poll(async () => (await page.getByRole('button').allTextContents()).join(' | '), {
      timeout: 15000
    })
    .toContain('开始录音并整理');
  await page.getByRole('button', { name: '开始录音并整理', exact: true }).click();
  const path = `/api/v1/sessions/${sessionId}/meeting`;
  const read = async () => {
    const result = await get(path);
    expect(result.statusCode, result.body).toBe(200);
    return result.json().meeting;
  };
  await vi.waitFor(async () => expect((await read())?.sources.length).toBeGreaterThan(0), {
    timeout: 20000
  });
  expect(audioBytes).toBeGreaterThan(16000);
  expect(speechRequests).toEqual([
    { path: '/api-ws/v1/inference', authorization: 'Bearer isolated-speech-test' }
  ]);
  expect(speechTasks).toEqual([
    expect.objectContaining({
      model: 'paraformer-realtime-v2',
      parameters: { format: 'pcm', sample_rate: 16000, heartbeat: true }
    })
  ]);
  expect(await input.inputValue()).toBe('保留原草稿');
  expect(await input.isEditable()).toBe(true);
  report.checks.push('account_login_shared_composer_microphone_transcript_and_draft');
  await vi.waitFor(
    async () =>
      expect((await read()).digest?.notes).toEqual(
        expect.arrayContaining([expect.objectContaining({ text: '先完成统一会话验收' })])
      ),
    { timeout: 30000 }
  );
  const organizing = await read();
  const organizer = await world.built.runStore!.getRunByIdempotency(
    { tenantId: me.tenantId, workspaceId: world.config.runtime.workspaceId },
    `session-input:${organizing.task.inputId}`
  );
  expect(organizer).toBeTruthy();
  await vi.waitFor(() => expectMeetingToolProbe(world.pool, organizer!.id, 'dotted'));
  expect(
    organizer?.binding?.tools.map((tool) => tool.capability).filter(removedMeetingTool)
  ).toEqual([]);
  expect([...offeredNames].filter(removedMeetingTool)).toEqual([]);
  report.checks.push('meeting_tools_discovered_authorized_and_executed_legacy_dispatch_refused');
  // Recording opens on the live transcript. Select the summary before asserting it.
  await page
    .locator('.sess-meeting-pane')
    .getByRole('tab', { name: 'AI 整理', exact: true })
    .click();
  await page
    .locator('.sess-meeting-pane')
    .getByText('先完成统一会话验收', { exact: true })
    .waitFor({ timeout: 30000 });
  await input.fill('根据会议资料继续回答');
  await page.getByRole('button', { name: /^(追加到当前任务|加入队列|发送)$/ }).click();
  await page
    .getByText('会话继续正常，已读取会议资料。', { exact: true })
    .waitFor({ timeout: 30000 });
  expect(
    requests.some(
      (request) =>
        request.includes('当前会话的会议资料') && request.includes('根据会议资料继续回答')
    )
  ).toBe(true);
  expect(new URL(page.url()).pathname).toBe(`/session/${sessionId}`);
  report.checks.push('governed_model_summary_and_same_session_chat_context');
  await input.fill('结束后保留草稿');
  await page.getByRole('button', { name: '暂停', exact: true }).click();
  await page.getByRole('button', { name: '继续录音', exact: true }).waitFor();
  const beforeResume = audioBytes;
  await page.getByRole('button', { name: '继续录音', exact: true }).click();
  await vi.waitFor(() => expect(audioBytes).toBeGreaterThan(beforeResume + 6400), {
    timeout: 20000
  });
  await page.getByRole('button', { name: '结束会议', exact: true }).click();
  await page.getByRole('dialog').getByRole('button', { name: '结束会议', exact: true }).click();
  await vi.waitFor(async () => expect((await read()).finalized).toBe(true), { timeout: 30000 });
  const saved = await read();
  expect(saved.sources.at(-1).text).toBe('最后一句需要保存。');
  expect(saved.audioIds.length).toBe(2);
  expect(saved.sessionId).toBe(sessionId);
  expect(saved.id).toMatch(/^[\da-f-]{14}7[\da-f-]{21}$/);
  for (const id of saved.audioIds)
    expect(
      (await get(`/api/self/v1/agent-attachments/download?attachmentId=${id}`)).statusCode
    ).toBe(200);
  await mkdir(evidence, { recursive: true });
  await writeFile(
    resolve(evidence, 'conversation-window.json'),
    (
      await get(
        `/api/v1/sessions/${sessionId}/items?conversation=1&before=9007199254740991&limit=100`
      )
    ).body
  );
  await page.reload();
  await page
    .locator('.sess-meeting-pane')
    .getByText('先完成统一会话验收', { exact: true })
    .waitFor();
  const savedReply = page.getByText('会话继续正常，已读取会议资料。', { exact: true });
  await page
    .locator('.sess-turn')
    .filter({ has: savedReply })
    .locator('[data-turn-process][aria-expanded="false"]')
    .click();
  await savedReply.waitFor();
  expect(await input.inputValue()).toBe('结束后保留草稿');
  expect((await read()).id).toBe(saved.id);
  await mkdir(evidence, { recursive: true });
  await page.screenshot({ path: resolve(evidence, 'online-meeting.png') });
  report.checks.push('pause_resume_stop_tail_audio_and_reload');
  expect((await world.app.inject({ url: path })).statusCode).toBe(401);
  const stranger = await register('meeting-stranger@example.test');
  const denied = await world.app.inject({
    url: path,
    headers: { ...headers, cookie: accountCookie(stranger) }
  });
  expect([403, 404]).toContain(denied.statusCode);
  expect(
    (
      await world.app.inject({
        method: 'POST',
        url: path,
        headers: { ...headers, origin: 'https://foreign.invalid' },
        payload: { action: 'start' }
      })
    ).statusCode
  ).toBe(403);
  const foreignAudio = new FormData();
  foreignAudio.append('file', new Blob(['isolated audio'], { type: 'audio/webm' }), 'foreign.webm');
  const uploaded = await fetch(`${origin}/api/self/v1/agent-attachments`, {
    method: 'POST',
    headers: { cookie: accountCookie(stranger), origin },
    body: foreignAudio
  });
  expect(uploaded.status).toBe(201);
  const foreignFile = (await uploaded.json()) as { id: string };
  expect([403, 404]).toContain(
    (await post(path, { action: 'audio', id: foreignFile.id })).statusCode
  );
  await world.pool.query(
    "UPDATE session_memberships SET role='viewer' WHERE session_id=$1 AND principal_id=$2",
    [sessionId, me.id]
  );
  expect((await post(path, { action: 'start' })).statusCode).toBe(403);
  await world.pool.query(
    "UPDATE session_memberships SET role='owner' WHERE session_id=$1 AND principal_id=$2",
    [sessionId, me.id]
  );
  expect(
    (await post(path, { action: 'audio', id: registered.json().accountId })).statusCode
  ).toBeGreaterThanOrEqual(400);
  report.checks.push('anonymous_other_account_and_foreign_attachment_rejected');
  // A second plugin owner shares the durable store, not an alternate domain implementation.
  const root = new Context();
  const serviceStore = createMeetingStore(postgresEngine(world.pool), {
    failAbandonedAnalysis: true
  });
  const plugin = root.plugin(
    createMeetingPlugin({
      store: serviceStore,
      sessions: pgSessionStore(world.pool),
      verifyAudio: async () => {}
    })
  );
  await plugin;
  cleanup.push(() => plugin.dispose());
  const actor = { accountId: registered.json().accountId, userId: me.id, tenantId: me.tenantId };
  const originalEvidence = await root.meeting.evidence(actor, sessionId, {});
  expect(originalEvidence.items).toEqual(saved.sources);
  expect(originalEvidence.next).toBeNull();
  expect(originalEvidence.audio.savedAttachments).toBe(saved.audioIds.length);
  await expect(
    root.meeting.evidence({ ...actor, accountId: stranger.json().accountId }, sessionId, {})
  ).rejects.toMatchObject({ statusCode: 403 });
  report.checks.push(
    'postgres_meeting_evidence_matches_original_sources_and_rejects_other_account'
  );
  // Shared task history is the audit source; the legacy meeting-call table remains read-only.
  expect((await world.pool.query('SELECT * FROM session_meeting_calls')).rows).toHaveLength(0);
  expect(saved.task.inputId).toBeTruthy();
  expect(saved.revision).toBeGreaterThan(0);
  report.checks.push('ordinary_task_keeps_meeting_revisions_without_separate_model_jobs');
  // The workspace opens the account's resident KeeBot home conversation; the
  // audit counts the ordinary sessions the model work itself created.
  expect(
    (
      await world.pool.query(
        `SELECT count(*)::int AS n FROM sessions s WHERE s.tenant_id=$1
         AND NOT EXISTS (SELECT 1 FROM resident_agents r
                         WHERE r.home_session_id=s.id AND r.tenant_id=s.tenant_id)`,
        [me.tenantId]
      )
    ).rows[0].n
  ).toBe(1);
  await post('/api/v1/auth/logout', {});
  expect((await get(path)).statusCode).toBe(401);
  report.checks.push('model_audit_single_session_and_logout_revocation');
  report.passed = true;
}, 300000);
