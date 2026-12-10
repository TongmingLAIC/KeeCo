// Isolated real meeting owner/UI checks. Synthetic microphone and ASR transport only.
/* global document, innerWidth, navigator, window, DOMException, requestAnimationFrame */
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createServer } from 'node:net';
import { chromium } from 'playwright';
import { createServer as createViteServer } from 'vite';
import { WebSocketServer } from 'ws';
import { configSchema } from '@keeco/config';
import { newEntityId } from '@keeco/ids';
import { startPersonalLocal } from '../../apps/api/dist/local-entry.js';
const root = await mkdtemp(join(tmpdir(), 'keeco-meeting-strip-'));
const evidence = resolve(process.argv[2] ?? '.local/meeting-recorder-strip');
const report = {
  passed: false,
  cleaned: false,
  isolated: true,
  realModel: false,
  realAsr: false,
  microphone:
    'explicit synthetic browser device; NotFoundError injected for unavailable-device case',
  checks: [],
  layouts: [],
  pageErrors: []
};
let host, browser, page, vite, speech;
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
  vite = await createViteServer({
    root: resolve('src/client'),
    configFile: resolve('src/client/vite.config.ts'),
    cacheDir: join(root, 'vite'),
    server: { host: '127.0.0.1', port: 0, hmr: false, watch: null }
  });
  await vite.listen();
  const socket = createServer();
  await new Promise((done) => socket.listen(0, '127.0.0.1', done));
  const port = socket.address().port;
  await new Promise((done) => socket.close(done));
  const origin = `http://127.0.0.1:${port}`,
    key = randomBytes(32),
    cookieName = `meeting_strip_${randomBytes(6).toString('hex')}`;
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
  const login = await host.accounts.localDefault({ ip: null, userAgent: 'isolated-meeting-strip' });
  browser = await chromium.launch({
    headless: true,
    args: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream']
  });
  const context = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
  await context.addCookies([{ name: cookieName, value: login.login.token, url: origin }]);
  await context.addInitScript(() => {
    window.__meetingMicrophoneMissing = true;
    const original = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
    navigator.mediaDevices.getUserMedia = (constraints) =>
      window.__meetingMicrophoneMissing
        ? Promise.reject(new DOMException('No microphone', 'NotFoundError'))
        : original(constraints);
  });
  const api = async (path, data) => {
    const response =
      data === undefined
        ? await context.request.get(origin + path)
        : await context.request.post(origin + path, { headers: { origin }, data });
    assert.equal(response.status(), 200, `${path}: ${await response.text()}`);
    return response.json();
  };
  speech = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await new Promise((done) => speech.once('listening', done));
  speech.on('connection', (client, request) => {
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
  const me = await api('/api/v1/me');
  const sessionId = newEntityId();
  await host.runtime.context.personalLocalSessions.store.createSession({
    sessionId,
    tenantId: me.tenantId,
    workspaceId: configSchema.parse({}).runtime.workspaceId,
    ownerType: 'human',
    ownerId: me.id,
    title: '录音条隔离验收',
    now: new Date()
  });
  const path = `/api/v1/sessions/${sessionId}/meeting`;
  const started = await api(path, { action: 'start' });
  await api(path, {
    action: 'state',
    status: 'interrupted',
    durationMs: 0,
    captureId: started.meeting.captureId
  });
  page = await context.newPage();
  page.setDefaultTimeout(20000);
  page.on('pageerror', (error) => report.pageErrors.push(error.message));
  await page.goto(origin);
  const onboarding = page.getByRole('button', { name: '先看看工作台', exact: true });
  await onboarding.waitFor({ state: 'visible', timeout: 2000 }).catch(() => {});
  if (await onboarding.isVisible()) await onboarding.click();
  await page.goto(origin + '/session/' + sessionId);
  const strip = page.getByRole('region', { name: '会议录音', exact: true });
  const settings = strip.getByRole('button', { name: '友声设置', exact: true });
  const dialog = page.getByRole('dialog', { name: '友声设置', exact: true });
  const toggle = dialog.getByRole('switch', { name: '会后跟进', exact: true });
  const openSettings = async () => {
    await settings.focus();
    await page.keyboard.press('Enter');
    await dialog.waitFor();
    await page.evaluate(
      () => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done)))
    );
  };
  const closeSettings = async () => {
    assert.equal(await page.locator('.ant-select-dropdown:visible').count(), 0);
    await toggle.focus();
    await page.keyboard.press('Escape');
    await dialog.waitFor({ state: 'hidden' });
    assert.equal(await settings.evaluate((el) => document.activeElement === el), true);
  };
  await strip.waitFor();
  assert.equal(await page.getByRole('region', { name: '实时转写与友声', exact: true }).count(), 0);
  assert.equal(await strip.getByRole('switch').count(), 0);
  assert.equal(await strip.getByRole('combobox').count(), 0);
  for (const width of [1440, 390]) {
    await page.setViewportSize({ width, height: width === 390 ? 844 : 1000 });
    await strip.getByRole('button', { name: /继续录音|重试录音/, exact: true }).click();
    await strip.getByRole('button', { name: '重试录音', exact: true }).waitFor();
    assert.equal(await strip.getByRole('alert').count(), 1);
    assert.equal(
      await page.getByRole('region', { name: '实时转写与友声', exact: true }).count(),
      0
    );
    assert.equal((await api(path)).meeting.status, 'interrupted');
    assert.equal((await api(path)).meeting.sources.length, 0);
    await until(() => page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    report.layouts.push({
      width,
      interrupted: await strip.innerText(),
      geometry: await strip.boundingBox()
    });
    await page.screenshot({
      animations: 'allow',
      path: join(evidence, `interrupted-${width}.png`)
    });
    await openSettings();
    const speechSelect = dialog.getByRole('combobox', { name: '转写模型', exact: true });
    await speechSelect.click();
    const popup = page.locator('.ant-select-dropdown:visible');
    await popup.getByRole('button', { name: '刷新转写模型', exact: true }).click();
    await popup.getByText('个人语音配置', { exact: true }).click();
    if (await popup.isVisible()) {
      await speechSelect.focus();
      await page.keyboard.press('Escape');
    }
    await popup.waitFor({ state: 'hidden' });
    assert.equal(await speechSelect.getAttribute('aria-expanded'), 'false');
    assert.equal(
      await dialog.locator('.sess-meeting-model-choice .ant-select-content').innerText(),
      '个人语音配置'
    );
    const before = (await api(path)).meeting.research?.enabled ?? false;
    assert.equal(await toggle.getAttribute('aria-checked'), String(before));
    const saved = page.waitForResponse(
      (r) => r.url().endsWith(path) && r.request().method() === 'POST'
    );
    await toggle.focus();
    await page.keyboard.press('Space');
    assert.equal((await saved).status(), 200);
    assert.equal((await api(path)).meeting.research.enabled, !before);
    await page.waitForFunction(() =>
      Array.from(document.querySelectorAll('[role=dialog]')).every((el) =>
        el.getAnimations({ subtree: true }).every((animation) => animation.playState !== 'running')
      )
    );
    await page.screenshot({ path: join(evidence, `settings-${width}.png`) });
    await closeSettings();
    await page.reload();
    await strip.waitFor();
    await openSettings();
    assert.equal(await toggle.getAttribute('aria-checked'), String(!before));
    let refuse = true;
    const routeHandler = (route) =>
      route.request().method() === 'POST' && refuse
        ? route.fulfill({
            status: 503,
            json: { error: { code: 'unavailable', message: '设置未保存，请重试。' } }
          })
        : route.continue();
    await context.route('**' + path, routeHandler);
    await toggle.click();
    await page.getByText('设置未保存，请重试。', { exact: true }).waitFor();
    assert.equal(await toggle.getAttribute('aria-checked'), String(!before));
    assert.equal((await api(path)).meeting.research.enabled, !before);
    await page.screenshot({
      animations: 'allow',
      path: join(evidence, `save-failed-${width}.png`)
    });
    refuse = false;
    const retried = page.waitForResponse(
      (r) => r.url().endsWith(path) && r.request().method() === 'POST'
    );
    await toggle.focus();
    await page.keyboard.press('Space');
    assert.equal((await retried).status(), 200);
    assert.equal((await api(path)).meeting.research.enabled, before);
    await context.unroute('**' + path, routeHandler);
    await closeSettings();
    report.checks.push(
      `${width}px: interruption/no microphone has one inline error; keyboard settings persist and reload; 503 preserves authority and retry succeeds; Escape restores focus`
    );
  }
  await page.evaluate(() => {
    window.__meetingMicrophoneMissing = false;
  });
  await strip.getByRole('button', { name: /继续录音|重试录音/, exact: true }).click();
  await strip.getByRole('button', { name: '暂停', exact: true }).waitFor();
  await until(() => audioBytes > 6400);
  for (const width of [1440, 390]) {
    await page.setViewportSize({ width, height: width === 390 ? 844 : 1000 });
    assert.equal((await api(path)).meeting.status, 'recording');
    assert.equal(await strip.getByRole('switch').count(), 0);
    assert.equal(await strip.getByRole('combobox').count(), 0);
    await page.screenshot({
      animations: 'allow',
      path: join(evidence, `recording-${width}.png`)
    });
    await openSettings();
    assert.equal(
      await dialog.getByRole('combobox', { name: '转写模型', exact: true }).isDisabled(),
      true
    );
    assert.equal(
      await dialog.getByRole('button', { name: '会议语音设置', exact: true }).isDisabled(),
      true
    );
    assert.equal(await toggle.isEnabled(), true);
    await closeSettings();
  }
  await strip.getByRole('button', { name: '暂停', exact: true }).click();
  await until(async () => (await api(path)).meeting.status === 'paused');
  report.audioBytes = audioBytes;
  report.checks.push(
    'real capture lifecycle consumes synthetic PCM; recording settings stay available while audio configuration is disabled; follow-up remains independently usable'
  );
  assert.deepEqual(report.pageErrors, []);
  report.passed = true;
} catch (error) {
  report.error = error.stack ?? String(error);
  if (page) {
    report.domState = await page.evaluate(() => ({
      active: document.activeElement?.outerHTML?.slice(0, 1200),
      selectors: Array.from(document.querySelectorAll('[role=combobox]')).map((el) => ({
        label: el.getAttribute('aria-label'),
        expanded: el.getAttribute('aria-expanded')
      }))
    }));
    report.visiblePage = (
      await page
        .locator('body')
        .innerText()
        .catch(() => '')
    ).slice(-9000);
    await page
      .screenshot({ animations: 'allow', path: join(evidence, 'failure.png') })
      .catch(() => {});
  }
  process.exitCode = 1;
} finally {
  await browser?.close();
  for (const socket of speech?.clients ?? []) socket.terminate();
  if (speech) await new Promise((done) => speech.close(done));
  await host?.close();
  await vite?.close();
  await rm(root, { recursive: true, force: true });
  report.cleaned = true;
  await writeFile(join(evidence, 'report.json'), JSON.stringify(report, null, 2));
  console.log(
    JSON.stringify({
      passed: report.passed,
      cleaned: report.cleaned,
      error: report.error,
      checks: report.checks
    })
  );
}
