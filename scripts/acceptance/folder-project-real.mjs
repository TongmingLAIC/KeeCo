// Real model and session pipeline; only synthetic project files enter the isolated account.
import { acceptancePath } from './acceptance-location.mjs';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtemp, mkdir, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { chromium } from 'playwright';
import { configSchema } from '@keeco/config';
import { newEntityId } from '@keeco/ids';
import { ProviderCredentialResolver } from '@keeco/model-gateway';
import { startPersonalLocal } from '../../apps/api/dist/local-entry.js';
import { openConnectedCodingModel } from './connected-coding-model.ts';
import { allocateLoopbackPort } from '../../apps/desktop/dist/config-bootstrap.js';
import { pluginTool } from '../lib/plugin-tools.mjs';
const { pptxEngine } = await pluginTool('office.presentations');
const { createNodeHost } = await pluginTool('office.kernel');

const evidence = resolve(process.argv[2] ?? '.local/folder-project-real');
const root = await realpath(await mkdtemp(join(tmpdir(), 'keeco-folder-real-')));
const folder = join(root, 'project');
const report = { passed: false, cleaned: false, isolated: true, realModel: true, pageErrors: [] };
let host, provider, browser;
const persist = () =>
  writeFile(join(evidence, 'report.json'), JSON.stringify(report, null, 2), { mode: 0o600 });
await mkdir(evidence, { recursive: true });
const stop = new AbortController();
for (const signal of ['SIGINT', 'SIGTERM'])
  process.once(signal, () => stop.abort(new Error('acceptance_stopped')));
try {
  await mkdir(join(folder, '交流材料'), { recursive: true });
  await writeFile(join(folder, '目录说明.md'), '对外演示文稿位于交流材料子目录。');
  const initial = pptxEngine.create('首开园区合作方案', '').document;
  const slides = [
    {
      title: '合作目标',
      bullets: ['在滨河园区开展人工智能试点。', '首期场景为设备巡检和访客服务。']
    },
    {
      title: '交付内容',
      bullets: [
        '提供个人工作助手和园区服务助手。',
        '文件留在本地，调用企业能力时单独校验资源权限。'
      ]
    },
    {
      title: '试点计划',
      bullets: ['2026年11月15日完成试点准备。', '试点周期为六周，完成后评审再决定是否扩大。']
    },
    {
      title: '验收与边界',
      bullets: ['以真实巡检记录和访客服务闭环为验收依据。', '预算尚未确定，不承诺全园区上线日期。']
    }
  ];
  const bytes = pptxEngine.apply(
    initial,
    slides.map((s, index) => ({
      type: 'insertSlide',
      clientRef: `slide-${index}`,
      layout: 'bullets',
      ...s
    })),
    createNodeHost(),
    new Map()
  ).document;
  await writeFile(join(folder, '交流材料', '首开园区合作方案.pptx'), bytes);
  provider = await openConnectedCodingModel(acceptancePath(), process.argv[3], {
    maxOutputTokens: 8192
  });
  report.model = { id: provider.model.modelId, name: provider.model.name };
  const port = await allocateLoopbackPort();
  const origin = `http://127.0.0.1:${port}`;
  const cookieName = `folder_real_${randomBytes(6).toString('hex')}`;
  const key = randomBytes(32);
  host = await startPersonalLocal(
    configSchema.parse({
      server: { port },
      identity: { mode: 'local-default', localOrigin: origin, cookieName },
      personal: { dataRoot: join(root, 'data') },
      artifacts: { directory: join(root, 'attachments') },
      dev: { ui: { upstream: 'http://127.0.0.1:5173' } },
      logging: { level: 'silent' }
    }),
    {
      admissionRuns: true,
      hostKey: {
        id: 'folder-real-isolated',
        state: async () => 'available',
        current: async () => ({ keyId: 'temporary', key }),
        historical: async () => null,
        close: async () => {},
        chooseProjectDirectory: async () => folder
      }
    }
  );
  const login = await host.accounts.localDefault({
    ip: '127.0.0.1',
    userAgent: 'isolated-folder-real'
  });
  const headers = {
    host: `127.0.0.1:${port}`,
    origin,
    cookie: `${cookieName}=${login.login.token}`
  };
  const api = async (method, url, payload) => {
    const result = await host.app.inject({ method, url, headers, ...(payload ? { payload } : {}) });
    assert(result.statusCode < 300, `${url}: ${result.statusCode} ${result.body}`);
    return result.json();
  };
  const catalog = host.runtime.context.personalLocalModelCatalog.catalog;
  const providerId = newEntityId(),
    modelId = newEntityId(),
    tenantId = login.tenantId;
  await catalog.createProvider({
    id: providerId,
    tenantId,
    providerKey: 'folder-real',
    name: '已授权真实模型',
    baseUrl: provider.baseUrl,
    credentialRef: new ProviderCredentialResolver(await host.secrets.box()).seal(provider.apiKey),
    rpmLimit: 60,
    tpmLimit: null,
    spendLimitMicros: null,
    status: 'active',
    ownerUserId: null
  });
  await catalog.createModel({
    id: modelId,
    tenantId,
    providerId,
    ownerUserId: null,
    modelId: provider.model.modelId,
    legacyModelIds: [],
    upstreamModelId: provider.model.modelId,
    upstreamModelName: null,
    baseModelName: null,
    name: { zh: provider.model.name },
    modelVendor: null,
    modelTypes: ['chat'],
    modelFeatures: ['tool-calling'],
    protocolCapabilities: null,
    webSearchEnabled: false,
    contextLength: provider.model.contextLength,
    maxOutputTokens: 8192,
    modelSource: null,
    pricing: null,
    status: 'enabled'
  });
  await catalog.createManualRoute({
    tenantId,
    modelCatalogId: modelId,
    providerId,
    upstreamModelId: provider.model.modelId,
    priority: 100,
    weight: 100,
    complianceTags: [],
    protocolCapabilities: null,
    protocol: 'openai.chat',
    status: 'enabled'
  });
  const { selection } = await api('POST', '/api/v1/projects/local-folder/choose', {});
  const { project } = await api('POST', '/api/v1/projects/local-folder/create', {
    name: '外部交流',
    commandKey: 'folder-real',
    selectionToken: selection.token
  });
  const draft = await api('POST', '/api/v1/session-drafts', {});
  const submitted = await api('POST', '/api/v1/session-inputs', {
    submissionToken: draft.submissionToken,
    projectId: project.id,
    kind: 'advance',
    text: '首开的PPT主要内容有哪些',
    plugins: [],
    modelId: provider.model.modelId,
    executionOptions: { approvalMode: 'full_access' }
  });
  report.sessionId = submitted.sessionId;
  report.attachmentCount = 0;
  report.url = `${origin}/session/${submitted.sessionId}`;
  console.log(JSON.stringify({ ready: true, url: report.url, model: report.model, evidence }));
  browser = await chromium.launch({ headless: true });
  const context = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
  await context.addCookies([{ name: cookieName, value: login.login.token, url: origin }]);
  const page = await context.newPage();
  page.on('pageerror', (error) => report.pageErrors.push(error.message));
  await page.goto(report.url, { waitUntil: 'domcontentloaded' });
  const deadline = Date.now() + 600000;
  let previous = '';
  while (Date.now() < deadline) {
    stop.signal.throwIfAborted();
    assert(provider.calls.length <= 35, 'model_call_budget_exceeded');
    const { session } = await api('GET', `/api/v1/sessions/${submitted.sessionId}`);
    const run = session.mainRunId ? await host.runs.store.getRun(session.mainRunId) : null;
    const status = `${run?.status ?? 'admitting'}: model calls ${provider.calls.length}`;
    if (status !== previous) {
      console.log(status);
      previous = status;
    }
    report.calls = provider.calls;
    report.events = (
      await host.runtime.context.sqliteDatabase.query(
        'SELECT event FROM agent_session_events ORDER BY runtime_session_id,seq'
      )
    ).rows
      .map((r) => JSON.parse(String(r.event)))
      .filter((e) => ['tool/call', 'tool/result'].includes(e.type));
    await persist();
    if (run && ['succeeded', 'failed', 'canceled'].includes(run.status)) {
      report.run = { status: run.status, failure: run.failure, output: run.output };
      assert.equal(run.status, 'succeeded', JSON.stringify(run.failure));
      const calls = report.events.filter((e) => e.type === 'tool/call');
      const names = calls.map((e) => e.data.name);
      for (const name of ['workspace.files.list', 'data.ingest', 'data.query'])
        assert(names.includes(name), `missing ${name}`);
      const queries = new Set(
        calls.filter((e) => e.data.name === 'data.query').map((e) => e.data.callId)
      );
      const results = report.events
        .filter((e) => e.type === 'tool/result' && queries.has(e.data.message?.toolCallId))
        .map((e) =>
          e.data.message.content
            .filter((part) => part.type === 'text')
            .map((part) => part.text)
            .join('')
        );
      assert(
        results.some((text) => {
          try {
            return ['supported', 'partial'].includes(JSON.parse(text).status);
          } catch {
            return false;
          }
        }),
        'analysis did not succeed'
      );
      for (const term of ['滨河园区', '设备巡检', '访客服务'])
        assert(run.output.includes(term), `answer missing ${term}`);
      assert.match(run.output, /预算.*(未|待)|(?:未|待).*预算/);
      assert.match(run.output, /首开园区合作方案/);
      assert(!/请.*(?:重新|再).*上传/.test(run.output), 'incorrect reupload request');
      await page.getByText('滨河园区', { exact: false }).first().waitFor({ timeout: 30000 });
      await page.screenshot({ path: join(evidence, 'conversation-1440.png'), fullPage: true });
      await page.setViewportSize({ width: 390, height: 844 });
      await page.screenshot({ path: join(evidence, 'conversation-390.png'), fullPage: true });
      assert.equal(report.pageErrors.length, 0);
      report.passed = true;
      console.log(
        JSON.stringify({ passed: true, output: run.output, calls: provider.calls.length })
      );
      break;
    }
    await new Promise((done) => setTimeout(done, 1500));
  }
  assert(report.passed, 'real_session_timeout');
} catch (error) {
  report.error = error.message;
  console.error(error.message);
  process.exitCode = 1;
} finally {
  await browser?.close();
  await host?.close();
  await provider?.close();
  await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  report.cleaned = true;
  await persist();
  console.log(JSON.stringify({ passed: report.passed, cleaned: report.cleaned, evidence }));
}
