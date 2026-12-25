// Real model + current application, isolated SQLite, attachments, cookie and browser.
import { acceptancePath, acceptanceOrigin } from './acceptance-location.mjs';
import assert from 'node:assert/strict';
import { randomBytes, createHash } from 'node:crypto';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createServer } from 'node:http';
import { execFileSync } from 'node:child_process';
import { chromium } from 'playwright';
import { configSchema } from '@keeco/config';
import { newEntityId } from '@keeco/ids';
import { ProviderCredentialResolver } from '@keeco/model-gateway';
import { startPersonalLocal } from '../../apps/api/dist/local-entry.js';

const connected = process.argv.includes('--connected-test');
const connectedHost = process.argv.includes('--connected-host');
const toolsOnly = process.argv.includes('--tools-only');
assert.ok(
  toolsOnly ||
    connectedHost ||
    connected ||
    (process.env.ANTHROPIC_AUTH_TOKEN &&
      process.env.ANTHROPIC_BASE_URL &&
      process.env.ANTHROPIC_MODEL),
  'Configured real model required'
);
const root = await mkdtemp(join(tmpdir(), 'keeco-artifact-loop-'));
const evidence = resolve(
  process.env.ARTIFACT_EVIDENCE ??
    (toolsOnly ? '.local/artifact-recovery-engineering' : '.local/artifact-recovery-real')
);
await mkdir(evidence, { recursive: true });
const socket = createServer();
await new Promise((done) => socket.listen(0, '127.0.0.1', done));
const port = socket.address().port;
await new Promise((done) => socket.close(done));
const origin = `http://127.0.0.1:${port}`;
const key = randomBytes(32);
const vault = {
  id: 'artifact-loop',
  state: async () => 'available',
  current: async () => ({ keyId: 'artifact-loop', key }),
  historical: async () => null,
  close: async () => {}
};
const config = configSchema.parse({
  server: { port },
  identity: {
    mode: 'local-default',
    localOrigin: origin,
    cookieName: `artifact_${randomBytes(6).toString('hex')}`
  },
  personal: { dataRoot: join(root, 'owner') },
  artifacts: { directory: join(root, 'attachments') },
  ...(connectedHost ? { dev: { ui: { upstream: 'http://127.0.0.1:5173' } } } : {}),
  logging: { level: 'warn' }
});
const report = {
  isolated: true,
  realModel: toolsOnly
    ? null
    : connected
      ? 'testplatform (pending selection)'
      : process.env.ANTHROPIC_MODEL,
  checks: [],
  directProviderCalls: connected || connectedHost || toolsOnly ? null : 0,
  delegatedRuns: [],
  pageErrors: [],
  cleaned: false
};
let host, browser, page, cookie, sessionId, modelId, plugins;
let connectedProvider;
const persist = () =>
  writeFile(join(evidence, 'report.json'), JSON.stringify(report, null, 2), { mode: 0o600 });
const check = async (name) => {
  report.checks.push(name);
  await persist();
  console.log(`PASS ${name}`);
};
const nativeFetch = globalThis.fetch;
globalThis.fetch = async (...args) => {
  const url = String(args[0] instanceof globalThis.Request ? args[0].url : args[0]);
  if (
    !connected &&
    !connectedHost &&
    process.env.ANTHROPIC_BASE_URL &&
    url.startsWith(process.env.ANTHROPIC_BASE_URL)
  ) {
    assert.ok(++report.directProviderCalls <= 32, 'Real model call budget exhausted');
    await persist();
  }
  return nativeFetch(...args);
};
const req = async (path, body, status = 200) => {
  const response = await fetch(origin + path, {
    method: body === undefined ? 'GET' : 'POST',
    headers: {
      origin,
      cookie: cookie ?? '',
      'content-type': 'application/json',
      'idempotency-key': randomBytes(12).toString('hex')
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) })
  });
  const value = await response.json();
  assert.equal(response.status, status, `${path}: ${JSON.stringify(value)}`);
  return value;
};
const office = (operation, input) =>
  req(`/api/v1/plugins/deployment%3Akeeco.office.office/tools/${operation}`, { input });
async function until(fn, timeout = 60000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    const v = await fn();
    if (v) return v;
    await new Promise((done) => setTimeout(done, 300));
  }
  throw Error('Acceptance condition timed out');
}
async function boot() {
  host = await startPersonalLocal(config, {
    admissionRuns: true,
    hostKey: vault,
    staticRoot: resolve('dist/client')
  });
  const r = await fetch(origin + '/api/v1/auth/local-default', {
    method: 'POST',
    headers: {
      origin,
      'content-type': 'application/json',
      'idempotency-key': randomBytes(12).toString('hex'),
      'x-keeco-local-bootstrap': '1',
      'x-keeco-local-proof': host.issueLocalBootstrapProof()
    },
    body: '{}'
  });
  assert.equal(r.status, 200);
  cookie = r.headers.get('set-cookie').split(';')[0];
}
async function task(text) {
  const previous = sessionId
    ? (await req(`/api/v1/sessions/${sessionId}`)).session.mainRunId
    : null;
  const draft = await req('/api/v1/session-drafts', {}, 201);
  const accepted = await req(
    '/api/v1/session-inputs',
    {
      submissionToken: draft.submissionToken,
      kind: 'advance',
      text,
      plugins,
      modelId,
      ...(sessionId ? { sessionId } : {})
    },
    202
  );
  assert.notEqual(accepted.status, 'rejected');
  sessionId = accepted.sessionId;
  report.sessionId = sessionId;
  report.url = `${origin}/session/${sessionId}`;
  console.log(JSON.stringify({ sessionUrl: report.url, evidence }));
  await persist();
  const runId = await until(async () => {
    const inputs = await host.runtime.context.personalLocalSessions.admission.listInputs(
      { tenantId: (await req('/api/v1/me')).tenantId },
      sessionId
    );
    const rejected = inputs.find((x) => x.status === 'rejected');
    if (rejected) throw Error(`Input rejected: ${rejected.blockedReason}`);
    const id = (await req(`/api/v1/sessions/${sessionId}`)).session.mainRunId;
    return id && id !== previous ? id : null;
  });
  let lastSnapshot = 0;
  await until(async () => {
    const run = await host.runs.store.getRun(runId);
    if (Date.now() - lastSnapshot > 5000) {
      lastSnapshot = Date.now();
      await persist();
    }
    if (['failed', 'canceled'].includes(run?.status))
      throw Error(`Real task failed: ${JSON.stringify(run.failure)}`);
    return run?.status === 'succeeded';
  }, 600000);
  const history = await req(`/api/v1/sessions/${sessionId}/items`);
  if (connected) report.delegatedRuns.push(runId);
  await writeFile(join(evidence, `run-${runId}.json`), JSON.stringify(history, null, 2), {
    mode: 0o600
  });
  const receipts = history.items
    .filter(
      (i) =>
        i.kind === 'call' &&
        i.payload?.runId === runId &&
        /office/.test(i.payload.tool ?? '') &&
        i.payload.status === 'succeeded'
    )
    .map((i) => {
      const detail = JSON.parse(i.payload.detail);
      const input = JSON.parse(detail.parameters);
      const output = JSON.parse(detail.output);
      return { input, tool: i.payload.tool, output: output.value ?? output };
    });
  return receipts;
}
async function download(documentId, name) {
  const exported = await office('export', { documentId });
  const r = await fetch(origin + `/api/v1/artifacts/${exported.attachmentId}/content`, {
    headers: { origin, cookie }
  });
  assert.equal(r.status, 200);
  const bytes = Buffer.from(await r.arrayBuffer());
  const file = join(evidence, name);
  await writeFile(file, bytes);
  const xml = execFileSync('unzip', ['-p', file, 'word/document.xml'], { encoding: 'utf8' });
  return {
    xml,
    version: exported.version,
    digest: createHash('sha256').update(bytes).digest('hex'),
    bytes: bytes.length
  };
}
try {
  await boot();
  const me = await req('/api/v1/me');
  if (connected) {
    report.authorization = await req('/api/v1/account/connection/authorization/start', {
      origin: acceptanceOrigin()
    });
    await persist();
    console.log(JSON.stringify({ authorization: report.authorization }));
    await until(async () => {
      let state;
      try {
        state = await req('/api/v1/account/connection/authorization/status', {});
      } catch (e) {
        if (e.actual === 409 && e.message.includes('暂时无法核验授权状态')) return false;
        throw e;
      }
      if (['expired', 'canceled'].includes(state.state))
        throw Error(`Authorization ${state.state}`);
      return state.state === 'connected';
    }, 900000);
    report.authorization.state = 'connected';
    const models = await req('/api/self/v1/models?view=execution');
    const rows = Array.isArray(models) ? models : models.data;
    report.models = rows.map((x) => ({
      modelId: x.modelId,
      name: { zh: x.displayName },
      providerName: x.providerName
    }));
    await persist();
    console.log('Connected model catalog received');
    const requestedModel = process.env.KEECO_ACCEPTANCE_MODEL;
    const selected = requestedModel
      ? rows.find((x) => x.modelId === requestedModel || x.displayName === requestedModel)
      : (rows.find((x) => x.providerName === 'SophNet' && /1017/.test(x.displayName)) ??
        rows.find((x) => x.providerName === 'SophNet' && /deepseek.*flash/i.test(x.displayName)));
    assert.ok(selected, 'Requested SophNet model must be available');
    modelId = selected.modelId;
    report.realModel = selected.displayName;
  } else if (connectedHost) {
    const { openConnectedCodingModel } = await import('./connected-coding-model.ts');
    connectedProvider = await openConnectedCodingModel(
      acceptancePath(),
      process.env.KEECO_ACCEPTANCE_MODEL ?? 'sophnet/qwen3.7-max',
      { maxOutputTokens: 8192 }
    );
    report.realModel = connectedProvider.model;
    report.calls = connectedProvider.calls;
    const catalog = host.runtime.context.personalLocalModelCatalog.catalog;
    const providerId = newEntityId(),
      catalogId = newEntityId();
    modelId = connectedProvider.model.modelId;
    await catalog.createProvider({
      id: providerId,
      tenantId: me.tenantId,
      providerKey: 'openai',
      name: '已授权真实模型',
      baseUrl: connectedProvider.baseUrl,
      credentialRef: new ProviderCredentialResolver(await host.secrets.box()).seal(
        connectedProvider.apiKey
      ),
      rpmLimit: 60,
      tpmLimit: null,
      spendLimitMicros: null,
      status: 'active',
      ownerUserId: null
    });
    await catalog.createModel({
      id: catalogId,
      tenantId: me.tenantId,
      providerId,
      ownerUserId: null,
      modelId,
      legacyModelIds: [],
      upstreamModelId: modelId,
      upstreamModelName: null,
      baseModelName: null,
      name: { zh: connectedProvider.model.name },
      modelVendor: null,
      modelTypes: ['chat'],
      modelFeatures: ['tool-calling'],
      protocolCapabilities: null,
      webSearchEnabled: false,
      contextLength: connectedProvider.model.contextLength,
      maxOutputTokens: 8192,
      modelSource: null,
      pricing: null,
      status: 'enabled'
    });
    await catalog.createManualRoute({
      tenantId: me.tenantId,
      modelCatalogId: catalogId,
      providerId,
      upstreamModelId: modelId,
      priority: 100,
      weight: 100,
      complianceTags: [],
      protocolCapabilities: null,
      protocol: 'openai.chat',
      status: 'enabled'
    });
  } else if (!toolsOnly) {
    const catalog = host.runtime.context.personalLocalModelCatalog.catalog;
    const providerId = newEntityId();
    modelId = newEntityId();
    await catalog.createProvider({
      id: providerId,
      tenantId: me.tenantId,
      providerKey: 'anthropic',
      name: '隔离真实模型',
      baseUrl: process.env.ANTHROPIC_BASE_URL,
      credentialRef: new ProviderCredentialResolver(await host.secrets.box()).seal(
        process.env.ANTHROPIC_AUTH_TOKEN
      ),
      rpmLimit: null,
      tpmLimit: null,
      spendLimitMicros: null,
      status: 'active',
      ownerUserId: me.id
    });
    await catalog.createModel({
      id: modelId,
      tenantId: me.tenantId,
      providerId,
      ownerUserId: me.id,
      modelId: process.env.ANTHROPIC_MODEL,
      legacyModelIds: [],
      upstreamModelId: process.env.ANTHROPIC_MODEL,
      upstreamModelName: null,
      baseModelName: null,
      name: { zh: '隔离真实模型' },
      modelVendor: null,
      modelTypes: ['chat'],
      modelFeatures: [],
      protocolCapabilities: null,
      webSearchEnabled: false,
      contextLength: 128000,
      maxOutputTokens: 8192,
      modelSource: null,
      pricing: null,
      status: 'enabled'
    });
    await catalog.createManualRoute({
      tenantId: me.tenantId,
      modelCatalogId: modelId,
      providerId,
      upstreamModelId: process.env.ANTHROPIC_MODEL,
      priority: 100,
      weight: 100,
      complianceTags: [],
      protocolCapabilities: null,
      protocol: 'anthropic.messages',
      status: 'enabled'
    });
    modelId = process.env.ANTHROPIC_MODEL;
  }
  const catalogPlugins = await req('/api/v1/session-plugins');
  const officePlugin = catalogPlugins.items.find((x) => x.packageKey === 'office' && x.selectable);
  assert.ok(officePlugin?.selection);
  plugins = [officePlugin.selection];
  console.log('Generating a real Word artifact in isolated storage');
  const receipts = toolsOnly
    ? [
        {
          output: await office('create', {
            format: 'docx',
            title: '产物闭环验收',
            plan: {
              kind: 'docx',
              title: '产物闭环验收',
              blocks: [
                '活动安排在周六下午三点。',
                '请带一本喜欢的书。',
                '此文档仅供隔离验收。'
              ].map((text) => ({ type: 'paragraph', text }))
            }
          })
        }
      ]
    : await task(
        '请实际创建 Word 文件，标题“产物闭环验收”，正文恰好三段：第一段“活动安排在周六下午三点。”；第二段“请带一本喜欢的书。”；第三段“此文档仅供隔离验收。”。不要只输出聊天文本。创建保存后重新读取同一文档并导出，给出文件入口。'
      );
  report.receipts = receipts;
  await persist();
  const created = receipts.find((x) => x.output.format === 'docx' && x.output.documentId);
  assert.ok(created, 'Real model must create a saved Word document');
  const documentId = created.output.documentId;
  report.documentId = documentId;
  const original = await download(documentId, '01-generated.docx');
  assert.match(original.xml, /活动安排在周六下午三点。/);
  assert.match(original.xml, /请带一本喜欢的书。/);
  report.original = original;
  await check(
    toolsOnly
      ? 'real_engine_created_word_and_native_bytes_verified'
      : 'real_model_created_word_and_native_bytes_verified'
  );
  browser = await chromium.launch({ headless: true });
  const context = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
  await context.addCookies([
    { name: cookie.split('=')[0], value: cookie.slice(cookie.indexOf('=') + 1), url: origin }
  ]);
  page = await context.newPage();
  page.on('pageerror', (e) => report.pageErrors.push(e.message));
  await page.goto(origin + '/files', { waitUntil: 'networkidle' });
  const welcome = page.getByRole('button', { name: '先看看工作台', exact: true });
  if (await welcome.isVisible()) await welcome.click();
  await page
    .getByText('产物闭环验收.docx', { exact: true })
    .filter({ visible: true })
    .first()
    .dblclick();
  const paragraph = page
    .getByRole('textbox', { name: /编辑第/ })
    .filter({ hasText: '活动安排在周六下午三点。' });
  await paragraph.waitFor({ timeout: 20000 });
  await page.screenshot({ path: join(evidence, '01-preview.png') });
  await paragraph.fill('活动安排在周日下午四点。');
  await page.getByRole('button', { name: '保存', exact: true }).click();
  await until(async () =>
    JSON.stringify(await office('inspect', { documentId })).includes('活动安排在周日下午四点。')
  );
  const manual = await download(documentId, '02-manual.docx');
  assert.ok(manual.version > original.version);
  assert.match(manual.xml, /活动安排在周日下午四点。/);
  assert.match(manual.xml, /请带一本喜欢的书。/);
  report.manual = manual;
  await page.screenshot({ path: join(evidence, '02-manual-saved.png') });
  await check('real_preview_manual_edit_save_and_native_download');
  if (toolsOnly) {
    const view = await office('inspect', { documentId });
    const block = view.result.blocks.find((x) => x.text === '请带一本喜欢的书。');
    assert.ok(block);
    await office('transact', {
      documentId,
      baseVersion: view.version,
      baseDigest: view.digest,
      commands: [
        { type: 'setTextBody', blockId: block.blockId, text: '请带两本喜欢的书，并准备一段摘录。' }
      ]
    });
  } else
    await task(
      `修改刚才同一 Word 文档 ${documentId}，保留人工更新的“活动安排在周日下午四点。”和第三段，只把第二段改为“请带两本喜欢的书，并准备一段摘录。”。先读当前版本，再保存并回读确认。禁止新建副本。`
    );
  await until(async () =>
    (await page.getByRole('textbox', { name: /编辑第/ }).allTextContents()).some((t) =>
      t.includes('请带两本喜欢的书，并准备一段摘录。')
    )
  );
  const revised = await download(documentId, '03-agent-revised.docx');
  assert.ok(revised.version > manual.version);
  assert.match(revised.xml, /活动安排在周日下午四点。/);
  assert.match(revised.xml, /请带两本喜欢的书，并准备一段摘录。/);
  report.revised = revised;
  await check(
    toolsOnly
      ? 'external_write_preserves_manual_change_and_preview_refreshes'
      : 'real_agent_edits_same_document_preserves_manual_change_and_preview_refreshes'
  );
  await page.reload({ waitUntil: 'networkidle' });
  await page
    .getByRole('textbox', { name: /编辑第/ })
    .filter({ hasText: '活动安排在周日下午四点。' })
    .waitFor();
  await page.screenshot({ path: join(evidence, '03-reopened.png') });
  await check('saved_document_reopens_with_latest_content');
  if (toolsOnly) {
    const edited = page
      .getByRole('textbox', { name: /编辑第/ })
      .filter({ hasText: '活动安排在周日下午四点。' });
    await edited.fill('人工草稿：活动安排在周日下午五点。');
    let failing = true;
    const inspectRoute = '**/api/self/v1/plugins/**/tools/inspect';
    await page.route(inspectRoute, (route) =>
      failing
        ? route.fulfill({
            status: 503,
            contentType: 'application/json',
            body: JSON.stringify({ code: 'unavailable' })
          })
        : route.continue()
    );
    await page.evaluate(() => globalThis.dispatchEvent(new globalThis.Event('focus')));
    await page
      .getByRole('button', { name: '检查文档更新', exact: true })
      .waitFor({ timeout: 25000 });
    assert.ok(
      (await page.getByRole('textbox', { name: /编辑第/ }).allTextContents()).some((t) =>
        t.includes('人工草稿')
      )
    );
    failing = false;
    await page.getByRole('button', { name: '检查文档更新', exact: true }).click();
    await page
      .getByRole('button', { name: '检查文档更新', exact: true })
      .waitFor({ state: 'hidden' });
    await page.unroute(inspectRoute);
    await check('failed_document_refresh_retries_without_losing_dirty_edit');
    page.on('dialog', (dialog) => dialog.accept());
    await page.reload({ waitUntil: 'networkidle' });
    await page
      .getByRole('textbox', { name: /编辑第/ })
      .filter({ hasText: '人工草稿：活动安排在周日下午五点。' })
      .waitFor();
    await check('real_word_draft_survives_browser_reload');
    const before = await office('inspect', { documentId });
    const other = before.result.blocks.find((x) => x.text === '此文档仅供隔离验收。');
    assert.ok(other);
    await office('transact', {
      documentId,
      baseVersion: before.version,
      baseDigest: before.digest,
      commands: [
        { type: 'setTextBody', blockId: other.blockId, text: '外部更新：此文档仅供隔离验收。' }
      ]
    });
    await page.evaluate(() => globalThis.dispatchEvent(new globalThis.Event('focus')));
    await page
      .getByRole('button', { name: '保留修改并继续编辑', exact: true })
      .waitFor({ timeout: 25000 });
    assert.equal(await page.getByRole('button', { name: '保存', exact: true }).isEnabled(), false);
    assert.ok(
      (await page.getByRole('textbox', { name: /编辑第/ }).allTextContents()).some((t) =>
        t.includes('人工草稿')
      )
    );
    await page.getByRole('button', { name: '保留修改并继续编辑', exact: true }).click();
    await page.getByRole('button', { name: '保存', exact: true }).click();
    await until(async () =>
      JSON.stringify(await office('inspect', { documentId })).includes(
        '人工草稿：活动安排在周日下午五点。'
      )
    );
    const merged = await download(documentId, '04-conflict-resolved.docx');
    assert.match(merged.xml, /人工草稿：活动安排在周日下午五点。/);
    assert.match(merged.xml, /外部更新：此文档仅供隔离验收。/);
    await check('word_conflict_blocks_stale_save_and_explicit_rebase_keeps_both_edits');
    await page.screenshot({ path: join(evidence, '04-conflict-resolved.png') });
    const project = (
      await req('/api/v1/projects', {
        name: '隔离文件闭环',
        description: '临时验收',
        commandKey: randomBytes(12).toString('hex')
      })
    ).project;
    const filePath = `/api/v1/projects/${project.id}/files`;
    const write = (content, expectedVersion) =>
      req(filePath + '/write', { path: 'review.md', content, expectedVersion });
    await write('# 初始文件\n待审阅。\n', 0);
    await page.goto(origin + `/session?project=${project.id}&tab=files`, {
      waitUntil: 'networkidle'
    });
    await page.getByRole('button', { name: 'review.md', exact: true }).click();
    const code = page.getByRole('textbox', { name: '编辑文档原文', exact: true });
    await page.getByRole('button', { name: '源码', exact: true }).click();
    await code.waitFor();
    const edit = async (text) => {
      await code.focus();
      await code.press('ControlOrMeta+A');
      await page.keyboard.insertText(text);
    };
    await edit('# 人工修改\n保存这一版。\n');
    await page.getByRole('button', { name: '保存', exact: true }).click();
    await until(async () =>
      (await req(filePath + '/entry?path=review.md')).text.includes('人工修改')
    );
    await write('# 外部更新\n最新已保存内容。\n', 2);
    await page.getByText('已载入文件的最新内容', { exact: true }).waitFor({ timeout: 25000 });
    await page.getByRole('button', { name: '预览', exact: true }).click();
    await page.getByRole('heading', { name: '外部更新', exact: true }).waitFor();
    await page.getByRole('button', { name: '源码', exact: true }).click();
    await check('project_file_manual_save_external_refresh_and_markdown_preview');
    await edit('# 未保存草稿\n请保留我。\n');
    await write('# 冲突版本\n来自另一窗口。\n', 3);
    await page
      .getByText('文件已有更新，未保存的修改已保留。请对照最新内容后继续。', { exact: true })
      .waitFor({ timeout: 25000 });
    assert.equal(await page.getByRole('button', { name: '保存', exact: true }).isEnabled(), false);
    await page
      .getByRole('region', { name: '对照最新文件内容' })
      .getByText('来自另一窗口', { exact: false })
      .first()
      .waitFor();
    const readRoute = '**/projects/*/files/entry?*';
    await page.route(readRoute, (route) =>
      route.fulfill({
        status: 503,
        contentType: 'application/json',
        body: JSON.stringify({ error: { code: 'unavailable', message: '隔离读取故障' } })
      })
    );
    await page.getByRole('button', { name: '重新读取文件', exact: true }).click();
    await page.getByRole('button', { name: '放弃修改', exact: true }).click();
    await page.getByText('隔离读取故障', { exact: false }).first().waitFor();
    await page.unroute(readRoute);
    await page.reload({ waitUntil: 'networkidle' });
    await page.getByRole('button', { name: 'review.md', exact: true }).click();
    await page
      .getByText('已恢复未保存草稿，但服务器内容已有更新。草稿和原始版本均已保留，请核对后继续。', {
        exact: true
      })
      .waitFor();
    await page.getByRole('button', { name: '预览', exact: true }).click();
    await page.getByRole('heading', { name: '未保存草稿', exact: true }).waitFor();
    await check('project_conflict_and_failed_confirmed_reload_preserve_real_persistent_draft');
    await page.getByRole('button', { name: '保留草稿并继续编辑', exact: true }).click();
    await page.getByRole('button', { name: '保留草稿继续', exact: true }).click();
    await page.getByRole('button', { name: '保存', exact: true }).click();
    const saved = await until(async () => {
      const r = await req(filePath + '/entry?path=review.md');
      return r.file.version === 5 ? r : null;
    });
    assert.match(saved.text, /未保存草稿/);
    await page.screenshot({ path: join(evidence, '05-project-saved.png') });
    await check('project_explicit_conflict_resolution_saves_with_latest_version');
  }
} catch (error) {
  report.failure = error.stack;
  if (page) {
    report.failurePage = await page
      .locator('body')
      .innerText()
      .catch(() => null);
    await page.screenshot({ path: join(evidence, 'failure.png') }).catch(() => {});
  }
  process.exitCode = 1;
} finally {
  await browser?.close();
  if (connected && host) {
    try {
      const list = await req('/api/v1/account/connection');
      for (const c of list.connections.filter((x) => x.state !== 'revoked'))
        await req(`/api/v1/account/connection/${c.id}/revoke`, {});
      await req('/api/v1/account/connection/authorization/cancel', {});
      report.connectionCleaned = true;
      report.authorization.state = 'revoked';
    } catch (e) {
      report.cleanupFailure = String(e);
      process.exitCode = 1;
    }
  }
  await host?.close();
  await connectedProvider?.close();
  globalThis.fetch = nativeFetch;
  await rm(root, { recursive: true, force: true });
  report.cleaned = true;
  report.passed = !report.failure && !report.cleanupFailure && report.pageErrors.length === 0;
  await persist();
  console.log(
    JSON.stringify({
      checks: report.checks,
      directProviderCalls: report.directProviderCalls,
      delegatedRuns: report.delegatedRuns,
      failure: report.failure,
      cleaned: report.cleaned
    })
  );
}
