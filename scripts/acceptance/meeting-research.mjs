// Isolated current-workspace browser acceptance; never uses the daily database.
/* global document, innerWidth -- Only inside Playwright browser callbacks. */
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createServer } from 'node:net';
import { chromium } from 'playwright';
import { configSchema } from '@keeco/config';
import { newEntityId } from '@keeco/ids';
import { ProviderCredentialResolver } from '@keeco/model-gateway';
import { startPersonalLocal } from '../../apps/api/dist/local-entry.js';
const root = await mkdtemp(join(tmpdir(), 'keeco-meeting-research-'));
const evidence = resolve('.local/meeting-research');
const report = { passed: false, cleaned: false, checks: [], realModel: false };
let host, browser, page;
await mkdir(evidence, { recursive: true });
try {
  const socket = createServer();
  await new Promise((done) => socket.listen(0, '127.0.0.1', done));
  const port = socket.address().port;
  await new Promise((done) => socket.close(done));
  const origin = `http://127.0.0.1:${port}`,
    key = randomBytes(32),
    cookieName = `meeting_research_${randomBytes(6).toString('hex')}`;
  host = await startPersonalLocal(
    configSchema.parse({
      server: { port },
      identity: { mode: 'local-default', localOrigin: origin, cookieName },
      personal: { dataRoot: join(root, 'data') },
      artifacts: { directory: join(root, 'attachments') },
      logging: { level: 'silent' },
      dev: { ui: { upstream: 'http://127.0.0.1:5173' } }
    }),
    {
      admissionRuns: true,
      hostKey: {
        id: 'isolated-meeting-research',
        state: async () => 'available',
        current: async () => ({ keyId: 'isolated-meeting-research', key }),
        historical: async () => null,
        close: async () => {}
      }
    }
  );
  const login = await host.accounts.localDefault({
    ip: null,
    userAgent: 'isolated-meeting-research'
  });
  const catalog = host.runtime.context.personalLocalModelCatalog.catalog;
  const providerId = newEntityId(),
    modelId = newEntityId();
  await catalog.createProvider({
    id: providerId,
    tenantId: login.tenantId,
    providerKey: 'isolated',
    name: '验收模型',
    baseUrl: 'http://127.0.0.1:1',
    credentialRef: new ProviderCredentialResolver(await host.secrets.box()).seal('fixture-only'),
    rpmLimit: null,
    tpmLimit: null,
    spendLimitMicros: null,
    status: 'active',
    ownerUserId: null
  });
  await catalog.createModel({
    id: modelId,
    tenantId: login.tenantId,
    providerId,
    ownerUserId: null,
    modelId: 'isolated-model',
    legacyModelIds: [],
    upstreamModelId: 'isolated-model',
    upstreamModelName: null,
    baseModelName: null,
    name: '隔离验收模型',
    modelVendor: null,
    modelTypes: ['chat'],
    modelFeatures: [],
    protocolCapabilities: null,
    webSearchEnabled: false,
    contextLength: 128000,
    maxOutputTokens: 16000,
    modelSource: null,
    pricing: null,
    status: 'enabled'
  });
  await catalog.createManualRoute({
    tenantId: login.tenantId,
    modelCatalogId: modelId,
    providerId,
    upstreamModelId: 'isolated-model',
    priority: 100,
    weight: 100,
    complianceTags: [],
    protocolCapabilities: null,
    protocol: 'openai.chat',
    status: 'enabled'
  });
  browser = await chromium.launch({ headless: true });
  const context = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
  await context.addCookies([{ name: cookieName, value: login.login.token, url: origin }]);
  const api = async (path, data) => {
    const response =
      data === undefined
        ? await context.request.get(origin + path)
        : await context.request.post(origin + path, { headers: { origin }, data });
    assert.equal(response.status(), 200, `${path}: ${await response.text()}`);
    return response.json();
  };
  const me = await api('/api/v1/me');
  const sessionId = newEntityId();
  await host.runtime.context.personalLocalSessions.store.createSession({
    sessionId,
    tenantId: me.tenantId,
    workspaceId: configSchema.parse({}).runtime.workspaceId,
    ownerType: 'human',
    ownerId: me.id,
    title: '隔离会议跟进',
    now: new Date()
  });
  const path = `/api/v1/sessions/${sessionId}/meeting`;
  await api(path, { action: 'start' });
  await api(path, {
    action: 'append',
    position: 1,
    elapsedMs: 1000,
    text: '流失原因还需要核对数据。'
  });
  await api(path, { action: 'state', status: 'paused', durationMs: 1000 });
  page = await context.newPage();
  page.setDefaultTimeout(20000);
  await page.goto(origin);
  const onboarding = page.getByRole('dialog', { name: '开始使用 KeeCo' });
  await onboarding.waitFor({ state: 'visible', timeout: 1500 }).catch(() => {});
  if (await onboarding.isVisible())
    await onboarding.getByRole('button', { name: '先看看工作台' }).click();
  await page.goto(origin + '/session/' + sessionId);
  const toggle = page.getByRole('switch', { name: '会后跟进' });
  await page.getByRole('button', { name: '友声设置', exact: true }).click();
  await toggle.waitFor();
  assert.equal(await toggle.getAttribute('aria-checked'), 'false');
  const enabled = page.waitForResponse(
    (r) => r.url().endsWith(path) && r.request().method() === 'POST'
  );
  await toggle.focus();
  await page.keyboard.press('Space');
  assert.equal((await enabled).status(), 200);
  assert.equal((await api(path)).meeting.research.enabled, true);
  await page.reload();
  await page.getByRole('button', { name: '友声设置', exact: true }).click();
  await toggle.waitFor();
  assert.equal(await toggle.getAttribute('aria-checked'), 'true');
  report.checks.push('keyboard opt-in persists on the meeting owner and survives reload');
  await page.screenshot({ path: join(evidence, 'desktop.png') });
  await page.setViewportSize({ width: 390, height: 844 });
  await toggle.scrollIntoViewIfNeeded();
  await toggle.focus();
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  await page.screenshot({ path: join(evidence, 'narrow.png') });
  let refuse = true;
  await context.route('**' + path, (route) => {
    if (refuse && route.request().method() === 'POST')
      return route.fulfill({
        status: 503,
        json: { error: { code: 'unavailable', message: '设置未保存，请重试。' } }
      });
    return route.continue();
  });
  await toggle.click();
  await page.getByText('设置未保存，请重试。', { exact: true }).waitFor();
  assert.equal(await toggle.getAttribute('aria-checked'), 'true');
  assert.equal((await api(path)).meeting.research.enabled, true);
  refuse = false;
  const disabled = page.waitForResponse(
    (r) => r.url().endsWith(path) && r.request().method() === 'POST'
  );
  await toggle.click();
  assert.equal((await disabled).status(), 200);
  assert.equal((await api(path)).meeting.research.enabled, false);
  report.checks.push(
    '390px path fits; failed save preserves actual state and retry disables follow-up'
  );
  await api(path, { action: 'research', enabled: true, modelId });
  await page.setViewportSize({ width: 1440, height: 1000 });
  await page.goto(origin);
  await page.getByRole('region', { name: '日历', exact: true }).waitFor();
  assert.equal(await page.getByRole('region', { name: '会后跟进', exact: true }).count(), 0);
  await page.screenshot({ path: join(evidence, 'home-desktop.png') });
  await page.setViewportSize({ width: 390, height: 844 });
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  await page.screenshot({ path: join(evidence, 'home-narrow.png') });
  await page.goto(origin + '/session/' + sessionId);
  await page.getByRole('button', { name: '友声设置', exact: true }).click();
  await toggle.waitFor();
  assert.equal(await toggle.getAttribute('aria-checked'), 'true');
  report.checks.push(
    'home starts with calendar; original meeting preserves follow-up setting at 390px'
  );
  report.passed = true;
} catch (error) {
  report.error = String(error);
  if (page) {
    report.page = (await page.locator('body').innerText()).slice(-6000);
    await page.screenshot({ path: join(evidence, 'failure.png') }).catch(() => {});
  }
  throw error;
} finally {
  await browser?.close();
  await host?.close();
  await rm(root, { recursive: true, force: true });
  report.cleaned = true;
  await writeFile(join(evidence, 'report.json'), JSON.stringify(report, null, 2));
}
