/* global document, innerWidth, window */
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { chromium } from 'playwright';
import { configSchema } from '@keeco/config';
import { startPersonalLocal } from '../../apps/api/dist/local-entry.js';

const root = await mkdtemp(join(tmpdir(), 'keeco-runtime-paths-'));
const evidence = resolve(
  '.local/runtime-user-paths',
  new Date().toISOString().replaceAll(':', '-')
);
await mkdir(evidence, { recursive: true });
const report = {
  isolated: true,
  realModel: false,
  passed: false,
  cleaned: false,
  checks: [],
  pageErrors: []
};
let host, browser, page;
const seen = [];
let releaseHeld;
const heldModel = new Promise((resolve) => {
  releaseHeld = resolve;
});
const modelWire = createServer(async (req, res) => {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  const body = JSON.parse(Buffer.concat(chunks).toString());
  seen.push(body);
  if (!body.stream) {
    res.setHeader('content-type', 'application/json');
    res.end(
      JSON.stringify({
        choices: [
          { message: { role: 'assistant', content: '隔离验收已完成' }, finish_reason: 'stop' }
        ]
      })
    );
    return;
  }
  if (JSON.stringify(body.messages).includes('隔离等待记录')) await heldModel;
  res.setHeader('content-type', 'text/event-stream');
  if (seen.filter((r) => r.stream).length === 1) {
    const read = body.tools?.find((t) => t.function?.name === 'plugins_search');
    if (read) {
      res.end(
        `data: ${JSON.stringify({ choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'isolated-discovery', type: 'function', function: { name: read.function.name, arguments: '{}' } }] }, finish_reason: null }] })}\n\ndata: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] })}\n\ndata: [DONE]\n\n`
      );
      return;
    }
  }
  res.end(
    `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: '隔离验收已完成' }, finish_reason: null }] })}\n\ndata: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } })}\n\ndata: [DONE]\n\n`
  );
});
await new Promise((done) => modelWire.listen(0, '127.0.0.1', done));
const allocate = createServer();
await new Promise((done) => allocate.listen(0, '127.0.0.1', done));
const port = allocate.address().port;
await new Promise((done) => allocate.close(done));
const origin = `http://127.0.0.1:${port}`;
const routingSettingsPath = '/market/plugins?plugin=%40keeco%2Fplugins%2Fmodel-routing';
const key = randomBytes(32);
const config = configSchema.parse({
  server: { port },
  personal: {
    dataRoot: join(root, 'data'),
    externalAgents: { codex: null, claudeCode: null, opencode: null, zcode: null, workbuddy: null }
  },
  artifacts: { directory: join(root, 'attachments') },
  identity: {
    mode: 'local-default',
    localOrigin: origin,
    cookieName: `runtime_paths_${randomBytes(6).toString('hex')}`
  },
  logging: { level: 'error' }
});
const options = {
  staticRoot: resolve('dist/client'),
  admissionRuns: true,
  hostKey: {
    id: 'runtime-paths',
    state: async () => 'available',
    current: async () => ({ keyId: 'runtime-paths', key }),
    historical: async () => null,
    close: async () => {}
  }
};
async function runAcceptance() {
  const routingOnly = process.argv.includes('--routing-only');
  host = await startPersonalLocal(config, options);
  browser = await chromium.launch({ headless: true });
  const context = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
  assert.equal(
    (
      await context.request.post(origin + '/api/v1/auth/local-default', {
        headers: {
          origin,
          'x-keeco-local-bootstrap': '1',
          'x-keeco-local-proof': host.issueLocalBootstrapProof()
        },
        data: {}
      })
    ).status(),
    200
  );
  const api = async (path, data, status = 200) => {
    const response =
      data === undefined
        ? await context.request.get(origin + path)
        : await context.request.post(origin + path, { headers: { origin }, data });
    assert.equal(response.status(), status, `${path}: ${await response.text()}`);
    return response.json();
  };
  const localProfile = await api('/api/v1/me');
  const me = { tenantId: localProfile.scope.tenantId, id: localProfile.scope.userId };
  const scopes = (await api('/api/v1/memory/scopes')).scopes;
  const scope = { kind: 'personal', id: scopes.find((s) => s.kind === 'personal').id };
  const original = '请用简洁的中文回答。\n\n请用简洁的中文回答。\n\n保留测试项目约定。';
  await api('/api/v1/memory/document', {
    scope,
    commandId: 'initial',
    expectedRevision: 0,
    memory: { text: original },
    enabled: true,
    private: true
  });
  page = await context.newPage();
  page.setDefaultTimeout(20000);
  page.on('pageerror', (e) => report.pageErrors.push(e.message));
  page.on('console', (message) => {
    if (message.type() === 'error') console.error('[browser]', message.text());
  });
  page.on('requestfailed', (request) =>
    console.error('[request]', request.url(), request.failure()?.errorText)
  );
  const editor = page.getByRole('dialog', { name: '编辑个人记忆', exact: true });
  let doc;
  if (!routingOnly) {
    await page.goto(origin + '/memory/personal');
    const skip = page.getByRole('button', { name: '先看看工作台', exact: true });
    const personalMemory = page.getByText('个人记忆', { exact: true });
    await Promise.race([skip.waitFor(), personalMemory.waitFor()]);
    if (await skip.isVisible()) {
      await skip.click();
      await page.goto(origin + '/memory/personal');
    }
    await personalMemory.click();
    await page.getByRole('button', { name: '整理记忆', exact: true }).click();
    await page.getByRole('heading', { name: '整理后', exact: true }).waitFor();
    await page.screenshot({ path: join(evidence, 'memory-proposal.png') });
    await page.getByRole('button', { name: '继续编辑', exact: true }).click();
    await editor.getByRole('button', { name: '保存', exact: true }).click();
    await editor.waitFor({ state: 'hidden' });
    doc = await api(`/api/v1/memory/document?kind=personal&id=${scope.id}`);
    assert.equal(doc.revision, 2);
    assert.equal(doc.memory.text.split('请用简洁的中文回答。').length, 2);
    await page.getByRole('button', { name: '版本历史', exact: true }).click();
    await page.getByRole('combobox', { name: '版本', exact: true }).waitFor();
    await page
      .getByRole('dialog', { name: '版本历史', exact: true })
      .getByRole('button', { name: /关闭|Close/ })
      .click();
    await page.getByRole('button', { name: '编辑记忆', exact: true }).click();
    await editor.getByRole('textbox').fill('未保存草稿');
    await api('/api/v1/memory/document', {
      scope,
      commandId: 'concurrent',
      expectedRevision: 2,
      memory: { text: '其他写入的最新内容' },
      enabled: true,
      private: true
    });
    await editor.getByRole('button', { name: '保存', exact: true }).click();
    await editor.getByRole('alert').waitFor();
    assert.equal(await editor.getByRole('textbox').inputValue(), '未保存草稿');
    await editor.getByRole('button', { name: '对照最新版本', exact: true }).click();
    await editor.getByText('其他写入的最新内容', { exact: true }).waitFor();
    await editor.getByRole('button', { name: '基于最新版本继续编辑', exact: true }).click();
    assert.equal(await editor.getByRole('textbox').inputValue(), '未保存草稿');
    await editor.getByRole('textbox').fill('其他写入的最新内容\n\n未保存草稿');
    await editor.getByRole('button', { name: '保存', exact: true }).click();
    await editor.waitFor({ state: 'hidden' });
    doc = await api(`/api/v1/memory/document?kind=personal&id=${scope.id}`);
    assert.equal(doc.revision, 4);
    assert.equal(doc.memory.text, '其他写入的最新内容\n\n未保存草稿');
    await page.reload();
    await page.getByText('其他写入的最新内容', { exact: true }).waitFor();
    await page.getByRole('button', { name: '使用预览', exact: true }).click();
    const preview = page.getByRole('dialog', { name: '记忆使用预览', exact: true });
    await preview.getByRole('textbox', { name: '预览问题' }).fill('我的偏好');
    await preview.getByRole('button', { name: '预览', exact: true }).click();
    await preview.getByText('会使用 · 私密', { exact: true }).waitFor();
    await page.screenshot({ path: join(evidence, 'memory-recall.png') });
    await preview.getByRole('button', { name: /关闭|Close/ }).click();
    report.checks.push('记忆整理审阅、CAS 冲突保留草稿并对照最新版本合并保存、历史与召回预览');
  }
  const provider = await api(
    '/api/v1/model-providers?scope=own',
    {
      providerKey: 'isolated',
      name: '隔离模型服务',
      baseUrl: `http://127.0.0.1:${modelWire.address().port}/v1`,
      apiKey: 'fixture-only'
    },
    201
  );
  const createModel = async (id, price) =>
    (
      await api(
        '/api/v1/models?scope=own',
        {
          providerId: provider.data.id,
          modelId: id,
          name: id,
          upstreamModelId: id,
          protocol: 'openai.chat',
          modelFeatures: ['tools'],
          contextLength: 64000,
          maxOutputTokens: 4096,
          pricing: { currency: 'USD', inputPer1k: price, outputPer1k: price }
        },
        201
      )
    ).data;
  const large = await createModel('route-large', 0.01);
  const small = await createModel('route-small', 0.001);
  await api('/api/self/v1/models/default', { defaultModelId: large.id });
  await page.goto(origin + '/settings/models?tab=routing');
  const welcome = page.getByRole('button', { name: '先看看工作台', exact: true });
  if (routingOnly) {
    await Promise.race([
      welcome.waitFor(),
      page.getByRole('heading', { name: 'KeeCo 模型路由', exact: true }).waitFor()
    ]);
    if (await welcome.isVisible()) {
      await welcome.click();
      await page.goto(origin + '/settings/models?tab=routing');
    }
  }
  await page.waitForURL(origin + routingSettingsPath);
  await page.getByRole('heading', { name: 'KeeCo 模型路由', exact: true }).waitFor();
  const routingSwitch = page.getByRole('switch', { name: '启用 KeeCo 模型路由', exact: true });
  if ((await routingSwitch.getAttribute('aria-checked')) !== 'true') await routingSwitch.click();
  await page.getByRole('radio', { name: '仅观察', exact: true }).waitFor();

  const choose = async (name, text) => {
    const control = page.getByRole('combobox', { name, exact: true });
    await control.click();
    await page
      .locator('.ant-select-dropdown:visible .ant-select-item-option-content')
      .filter({ hasText: new RegExp(`^${text}$`) })
      .click();
  };
  await page.getByRole('radio', { name: '仅观察', exact: true }).check();
  await page.getByRole('radio', { name: '按预计费用', exact: true }).check();
  const addCandidate = async (name) => {
    await page.getByRole('combobox', { name: '候选模型', exact: true }).click();
    await page
      .locator('.ant-select-dropdown:visible .ant-select-item-option-content')
      .filter({ hasText: name })
      .click();
  };
  await addCandidate('route-small');
  await page
    .getByRole('region', { name: '模型路由', exact: true })
    .getByRole('button', { name: '保存', exact: true })
    .click();
  await page.getByText('已保存', { exact: true }).waitFor();
  await page.reload();
  assert.equal((await api('/api/self/v1/models/routing')).settings.mode, 'observe');
  const submit = async (modelId) => {
    const draft = await api('/api/v1/session-drafts', {}, 201);
    const accepted = await api(
      '/api/v1/session-inputs',
      {
        submissionToken: draft.submissionToken,
        kind: 'advance',
        text: '请回答已完成。',
        ...(modelId ? { modelId } : {})
      },
      202
    );
    for (let i = 0; i < 200; i++) {
      const row = (
        await host.runtime.context.sqliteDatabase.query(
          'SELECT id FROM agent_runs WHERE session_id=? ORDER BY created_at LIMIT 1',
          [accepted.sessionId]
        )
      ).rows[0];
      const run = row ? await host.runs.store.getRun(String(row.id)) : null;
      if (run && ['succeeded', 'failed', 'canceled'].includes(run.status)) {
        assert.equal(run.status, 'succeeded', JSON.stringify(run.failure));
        return run;
      }
      await new Promise((done) => setTimeout(done, 50));
    }
    throw new Error('Session did not settle');
  };
  const tracedRun = await submit();
  assert.equal(seen.find((r) => r.stream)?.model, 'route-large');
  await page.getByRole('radio', { name: '自动', exact: true }).check();
  await page.getByRole('radio', { name: '按我的顺序', exact: true }).check();
  await addCandidate('route-large');
  const rows = page.locator('[data-routing-key]');
  await rows.first().getByRole('button', { name: '下移' }).click();
  assert.equal(await rows.first().getAttribute('data-routing-key'), large.id);
  await rows.nth(1).getByRole('button', { name: '拖动调整顺序' }).dragTo(rows.first());
  assert.equal(await rows.first().getAttribute('data-routing-key'), small.id);

  await page
    .getByRole('region', { name: '模型路由', exact: true })
    .getByRole('button', { name: '保存', exact: true })
    .click();
  await page.getByText('已保存', { exact: true }).waitFor();
  const before = seen.length;
  await submit();
  assert.ok(seen.slice(before).some((r) => r.stream && r.model === 'route-small'));
  const explicit = seen.length;
  await submit(large.id);
  assert.ok(seen.slice(explicit).some((r) => r.stream && r.model === 'route-large'));
  report.checks.push('设置保存刷新、观察不切换、自动路由实际模型、显式选择优先');
  async function verifyRetiredModel() {
    // A provider can retire a model between visits. Its saved references keep
    // their identity, and an automatic run can still use the next candidate.
    const retained = (await api('/api/self/v1/models/routing')).settings;
    const originalPin = await api(`/api/v1/models/${small.id}/publication-revisions`, {}, 201);
    const pinnedAgent = await api(
      '/api/v1/agents',
      {
        name: 'Pinned model',
        spec: {
          apiVersion: 'agent.tlaic.io/v1alpha1',
          kind: 'Agent',
          metadata: { key: 'pin-check', name: 'Pinned model' },
          instructions: { system: 'Use the pinned model.' },
          executionRequirements: {
            deploymentTarget: 'platform',
            networkPolicy: 'isolated',
            sandboxProvider: ''
          },
          dependencyRequirements: [
            { kind: 'model', id: 'language', revisionDigest: originalPin.revisionDigest }
          ]
        }
      },
      201
    );
    const pinnedFlow = await api('/api/v1/workflows', { name: 'Pinned workflow' }, 201);
    const flowPath = '/api/v1/workflows/draft?workflowId=' + pinnedFlow.id;
    const flow = await api(flowPath);
    await api('/api/v1/workflows/draft/save?workflowId=' + pinnedFlow.id, {
      expectedVersion: flow.version,
      spec: {
        ...flow.spec,
        dependencyRequirements: [
          ...flow.spec.dependencyRequirements,
          { kind: 'model', id: 'language', revisionDigest: originalPin.revisionDigest }
        ]
      }
    });
    const agentPath = '/api/v1/agents/draft?agentId=' + pinnedAgent.id;
    const savedDrafts = await Promise.all([api(agentPath), api(flowPath)]);
    await api('/api/v1/models/update?scope=own&id=' + small.id, { status: 'disabled' });
    await page.goto(origin + routingSettingsPath);
    const retired = page.locator('[data-routing-key]').filter({ hasText: '模型已失效' });
    await retired.getByText('路由会自动跳过此候选。').waitFor();
    assert.equal(await page.getByRole('dialog').count(), 0);
    assert.deepEqual((await api('/api/self/v1/models/routing')).settings, retained);
    const afterRetirement = seen.length;
    const fallbackRun = await submit();
    assert.ok(seen.slice(afterRetirement).some((r) => r.stream && r.model === 'route-large'));
    for (const [index, path] of [agentPath, flowPath].entries()) {
      const read = await api(path);
      assert.equal(read.modelCatalogIdsByRevision[originalPin.revisionDigest], small.id);
      assert.deepEqual(read, savedDrafts[index]);
    }
    await page.setViewportSize({ width: 390, height: 1000 });
    await page
      .locator('.model-routing')
      .screenshot({ path: join(evidence, 'routing-retired-390.png') });
    const fallbackSession = fallbackRun.input.sessionContext.sessionId;
    const currentUser = await api('/api/v1/me');
    const draftKey =
      'keeco.session.capabilities.' +
      (currentUser.scope?.userId ?? currentUser.id) +
      '.session:' +
      fallbackSession;
    await page.evaluate(
      ({ key, id }) =>
        window.localStorage.setItem(
          key,
          JSON.stringify({
            modelId: id,
            knowledgeBaseIds: [],
            plugins: [],
            executionOptions: {},
            runtimeMode: null
          })
        ),
      { key: draftKey, id: small.id }
    );
    await page.goto(origin + '/session/' + fallbackSession);
    const composer = page.getByRole('region', { name: '消息输入区', exact: true });
    const composerNotice = page.locator('.keeco-composer-alert');
    await composerNotice.getByText('模型已失效', { exact: true }).waitFor();
    assert.equal(await composer.getByText('模型已失效', { exact: true }).count(), 0);
    assert.equal(await page.getByRole('dialog').count(), 0);
    assert.equal(
      await page.evaluate((key) => JSON.parse(window.localStorage.getItem(key)).modelId, draftKey),
      small.id
    );
    report.checks.push(
      '路由设置标记失效候选，会话提示位于输入框外，自动跳过失效模型并保留智能体和工作流的固定版本'
    );
  }
  if (routingOnly) {
    await verifyRetiredModel();
    assert.deepEqual(report.pageErrors, []);
    report.passed = true;
    return;
  }
  const tracedSession = tracedRun.input.sessionContext.sessionId;
  let tracedItems, tracedCall;
  for (let i = 0; i < 50; i++) {
    tracedItems = (await api(`/api/v1/sessions/${tracedSession}/items`)).items;
    tracedCall = tracedItems.find((item) => item.kind === 'call' && item.payload.kind === 'model');
    if (
      tracedItems.filter((item) => item.kind === 'call' && item.payload.kind === 'model').length >=
      2
    )
      break;
    await new Promise((done) => setTimeout(done, 100));
  }
  assert.ok(tracedCall, 'Native model call must be projected: ' + JSON.stringify(tracedItems));
  const modelCalls = tracedItems.filter(
    (item) => item.kind === 'call' && item.payload.kind === 'model'
  );
  assert.ok(
    modelCalls.length >= 2,
    'Expected multiple real model calls: ' +
      JSON.stringify(seen.find((r) => r.stream)?.tools?.map((t) => t.function?.name))
  );
  for (const item of modelCalls)
    assert.equal(
      (
        await api(
          `/api/v1/sessions/${tracedSession}/memory-calls/${encodeURIComponent(item.itemId)}`
        )
      ).state,
      'entered'
    );
  const traceUrl = `/api/v1/sessions/${tracedSession}/memory-calls/${encodeURIComponent(tracedCall.itemId)}`;
  const trace = await api(traceUrl);
  assert.equal(trace.state, 'entered');
  assert.equal(trace.materials[0].source.revision, '4');
  assert.equal(trace.materials[0].text, '其他写入的最新内容\n\n未保存草稿');
  assert.equal(trace.materials[0].reason, 'selected');
  assert.ok(JSON.stringify(seen.find((r) => r.stream)).includes('其他写入的最新内容'));
  doc = await api(`/api/v1/memory/document?kind=personal&id=${scope.id}`);
  await api('/api/v1/memory/document', {
    scope,
    commandId: 'trace-new-version',
    expectedRevision: doc.revision,
    memory: { text: '现在的记忆已经改变' },
    enabled: true,
    private: true
  });
  assert.equal((await api(traceUrl)).materials[0].source.revision, '4');
  await page.goto(origin + `/session/${tracedSession}`);
  assert.equal(
    tracedItems.filter((item) => item.payload?.memory?.callItemId).length,
    2,
    'Only entered nonempty memory calls create events'
  );
  const memoryEvents = page.locator('.sess-memory-event');
  await memoryEvents.first().waitFor();
  assert.equal(await page.getByRole('button', { name: '使用的记忆', exact: true }).count(), 0);
  assert.equal(await memoryEvents.count(), 2);
  for (const width of [1440, 390]) {
    await page.setViewportSize({ width, height: 1000 });
    for (let index = 0; index < 2; index++) {
      const event = memoryEvents.nth(index);
      await event.locator('summary').press('Enter');
      await event.getByText('其他写入的最新内容\n\n未保存草稿', { exact: true }).waitFor();
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1));
      await page.screenshot({
        path: join(evidence, 'memory-event-' + width + '-' + index + '.png')
      });
      await event.locator('summary').press('Enter');
      await event
        .getByText('其他写入的最新内容\n\n未保存草稿', { exact: true })
        .waitFor({ state: 'hidden' });
    }
  }
  await page.setViewportSize({ width: 1440, height: 1000 });
  const sessionBeforeArchive = await api(`/api/v1/sessions/${tracedSession}`);
  const archived = await context.request.patch(origin + `/api/v1/sessions/${tracedSession}`, {
    headers: { origin },
    data: { archive: true, expectedRevision: sessionBeforeArchive.session.revision }
  });
  assert.equal(archived.status(), 200, await archived.text());
  assert.equal((await api(traceUrl)).materials[0].source.revision, '4');
  report.checks.push(
    '会话同轮两次模型调用分别查看、原文与模型请求一致、更新及归档后保留旧版本、桌面窄屏与键盘'
  );

  const waitingDraft = await api('/api/v1/session-drafts', {}, 201);
  const waiting = await api(
    '/api/v1/session-inputs',
    { submissionToken: waitingDraft.submissionToken, kind: 'advance', text: '隔离等待记录' },
    202
  );
  await page.goto(origin + `/session/${waiting.sessionId}`);
  const waitingEvent = page.locator('.sess-memory-event').first();
  await waitingEvent.waitFor();
  await waitingEvent.locator('summary').click();
  await waitingEvent.getByText('现在的记忆已经改变', { exact: true }).waitFor();
  await page.screenshot({ path: join(evidence, 'memory-call-running.png') });
  await waitingEvent.locator('summary').click();
  releaseHeld();
  await page.getByText('隔离验收已完成', { exact: true }).first().waitFor();
  report.checks.push('模型仍等待响应时可查看已进入调用的记忆记录');
  // Publish through the original Agent owner, then reuse its scheduled execution path.
  const revision = await api(`/api/v1/models/${large.id}/publication-revisions`, {}, 201);
  const agent = await api(
    '/api/v1/agents',
    {
      name: '记忆变化验收',
      spec: {
        apiVersion: 'agent.tlaic.io/v1alpha1',
        kind: 'Agent',
        metadata: { key: 'memory-watch', name: '记忆变化验收' },
        instructions: { system: 'Report that the observed memory changed.' },
        executionRequirements: {
          deploymentTarget: 'platform',
          networkPolicy: 'isolated',
          sandboxProvider: ''
        },
        dependencyRequirements: [
          { id: 'language', kind: 'model', revisionDigest: revision.revisionDigest }
        ]
      }
    },
    201
  );
  const built = await api(
    `/api/v1/agents/candidates/build?agentId=${agent.id}`,
    { expectedDraftVersion: 1 },
    201
  );
  const admitted = await api(
    `/api/v1/agents/candidates/admission-decisions?agentId=${agent.id}&candidateId=${built.candidate.id}`,
    {},
    201
  );
  await api(
    '/api/v1/agents/personal-use-activation',
    { agentId: agent.id, revisionId: admitted.revision.id },
    201
  );
  await page.goto(origin + '/automations/new');
  await page.getByRole('textbox', { name: '任务名称', exact: true }).fill('记忆变更任务');
  await page.getByRole('textbox', { name: '任务内容', exact: true }).fill('报告记忆已变化。');
  await page.getByText('记忆变化时', { exact: true }).click();
  await choose('关注的记忆', '个人记忆');
  const taskResponse = page.waitForResponse(
    (r) => r.url().endsWith('/api/v1/automation-tasks') && r.request().method() === 'POST'
  );
  await page.getByRole('button', { name: '创建任务', exact: true }).click();
  const created = await taskResponse;
  assert.equal(created.status(), 200, await created.text());
  const task = await created.json();
  await page.getByRole('dialog').waitFor({ state: 'hidden' });
  await page.screenshot({ path: join(evidence, 'proactive-created.png') });
  await host.runtime.context.automation.runOnce();
  assert.equal(
    (
      await host.runtime.context.automation.listRuns(
        { tenantId: me.tenantId, userId: me.id },
        task.id
      )
    ).length,
    0
  );
  await page.getByRole('button', { name: '暂停任务', exact: true }).click();
  await page.getByRole('dialog').getByRole('button', { name: '暂停任务', exact: true }).click();
  await page.getByRole('button', { name: '恢复任务', exact: true }).waitFor();
  doc = await api(`/api/v1/memory/document?kind=personal&id=${scope.id}`);
  await api('/api/v1/memory/document', {
    scope,
    commandId: 'source-change',
    expectedRevision: doc.revision,
    memory: { text: '关注的新版本' },
    enabled: true,
    private: true
  });
  await host.runtime.context.automation.runOnce();
  assert.equal(
    (
      await host.runtime.context.automation.listRuns(
        { tenantId: me.tenantId, userId: me.id },
        task.id
      )
    ).length,
    0
  );
  await page.getByRole('button', { name: '恢复任务', exact: true }).click();
  await page.getByRole('dialog').getByRole('button', { name: '恢复任务', exact: true }).click();
  await page.getByRole('button', { name: '暂停任务', exact: true }).waitFor();
  for (let i = 0; i < 150; i++) {
    await host.runtime.context.automation.runOnce();
    const runs = await host.runtime.context.automation.listRuns(
      { tenantId: me.tenantId, userId: me.id },
      task.id
    );
    if (runs[0]?.status === 'succeeded') break;
    await new Promise((done) => setTimeout(done, 50));
  }
  let runs = await host.runtime.context.automation.listRuns(
    { tenantId: me.tenantId, userId: me.id },
    task.id
  );
  assert.equal(runs.length, 1);
  assert.equal(runs[0].status, 'succeeded', JSON.stringify(runs));
  assert.ok(runs[0].sessionId);
  await host.close();
  host = await startPersonalLocal(config, options);
  await host.runtime.context.automation.runOnce();
  runs = await host.runtime.context.automation.listRuns(
    { tenantId: me.tenantId, userId: me.id },
    task.id
  );
  assert.equal(runs.length, 1);
  report.checks.push('主动任务真实原生执行、暂停不触发、恢复后变化、重启游标不重复');
  assert.equal((await api('/api/self/v1/models/routing')).settings.mode, 'auto');
  assert.equal((await api(traceUrl)).materials[0].source.revision, '4');
  for (const width of [1440, 390]) {
    await page.setViewportSize({ width, height: 1000 });
    await page.goto(origin + '/memory/personal');
    await page.getByText('个人记忆', { exact: true }).click();
    await page.getByRole('button', { name: '编辑记忆', exact: true }).waitFor();
    const editButton = page.getByRole('button', { name: '编辑记忆', exact: true });
    const bounds = await editButton.boundingBox();
    assert.ok(bounds && bounds.x >= 0 && bounds.x + bounds.width <= width + 1);
    await editButton.focus();
    await page.keyboard.press('Enter');
    await editor.waitFor();
    await page.keyboard.press('Escape');
    await editor.waitFor({ state: 'hidden' });
    assert.ok(
      await page.evaluate(
        () => globalThis.document.documentElement.scrollWidth <= globalThis.innerWidth + 1
      )
    );
    await page.screenshot({ path: join(evidence, `memory-${width}.png`) });
    await page.goto(origin + routingSettingsPath);
    await page.getByRole('radio', { name: '自动', exact: true }).waitFor();
    assert.ok(
      await page.evaluate(
        () => globalThis.document.documentElement.scrollWidth <= globalThis.innerWidth + 1
      )
    );
    await page.screenshot({ path: join(evidence, `routing-${width}.png`) });
  }
  // User controls the same Cordis owners through the authenticated management UI.
  const manager = await context.newPage();
  manager.on('pageerror', (e) => report.pageErrors.push(e.message));
  const managerDialog = manager.getByRole('dialog', { name: '插件管理', exact: true });
  await manager.goto(origin + '/market/plugins?keyword=保留查询');
  await manager.getByRole('button', { name: '插件管理', exact: true }).click();
  await managerDialog.getByRole('button', { name: /记忆.*已启用/ }).waitFor();
  await managerDialog.screenshot({
    path: join(evidence, 'plugin-management-list.png'),
    animations: 'disabled'
  });
  const manage = async (key) => {
    await manager.bringToFront();
    await manager.goto(
      origin + '/market/plugins?manage=runtime&plugin=' + key + '&keyword=保留查询'
    );
    await managerDialog.getByRole('button', { name: '返回插件列表', exact: true }).waitFor();
  };
  const setRoutingEnabled = async (enabled) => {
    await page.goto(origin + routingSettingsPath);
    const control = page.getByRole('switch', { name: '启用 KeeCo 模型路由', exact: true });
    await control.waitFor();
    if ((await control.getAttribute('aria-checked')) !== String(enabled)) await control.click();
    await page.getByRole('switch', { name: '启用 KeeCo 模型路由', checked: enabled }).waitFor();
  };
  const enablePlugin = async (key) => {
    if (key === 'keeco.model-routing') return setRoutingEnabled(true);
    await manage(key);
    await managerDialog.getByRole('button', { name: '启用', exact: true }).click();
    await managerDialog.getByText('已启用', { exact: true }).waitFor();
    await page.bringToFront();
  };
  const disablePlugin = async (name) => {
    if (name === 'model-routing') return setRoutingEnabled(false);
    const key = {
      'keeco-automation': 'keeco.automation',
      memory: 'keeco.memory'
    }[name];
    await manage(key);
    await managerDialog.getByRole('button', { name: '停用', exact: true }).click();
    await managerDialog.getByText('确认停用此插件？', { exact: false }).waitFor();
    await managerDialog.getByRole('button', { name: '确认停用', exact: true }).click();
    await managerDialog.getByText('已停用', { exact: true }).waitFor();
    await page.bringToFront();
    return () => enablePlugin(key);
  };
  const savedMemory = await api('/api/v1/memory/document?kind=personal&id=' + scope.id);
  const restoreMemory = await disablePlugin('memory');
  await api('/api/v1/memory/scopes', undefined, 503);
  await api('/api/v1/memory/document/organize', scope, 503);
  await api(traceUrl, undefined, 503);
  const noMemoryFrom = seen.length;
  await submit();
  assert.ok(seen.slice(noMemoryFrom).some((r) => r.stream));
  assert.ok(!JSON.stringify(seen.slice(noMemoryFrom)).includes('关注的新版本'));
  await page.goto(origin + '/memory/personal');
  await page.getByText('插件已停用或暂不可用').waitFor();
  await page.getByRole('link', { name: '插件管理', exact: true }).click();
  await page.getByRole('dialog', { name: '插件管理', exact: true }).waitFor();
  await restoreMemory();
  assert.deepEqual(await api('/api/v1/memory/document?kind=personal&id=' + scope.id), savedMemory);
  await api(traceUrl);
  report.checks.push(
    '统一管理入口停用记忆后，读写/整理/调用记录拒绝且新调用不注入；从不可用页面可进入管理并恢复原数据'
  );
  await page.setViewportSize({ width: 1440, height: 1000 });
  await page.goto(origin + routingSettingsPath);
  await page.getByRole('radio', { name: '自动', exact: true }).waitFor();
  const beforeState = await api('/api/v1/ui-plugins');
  assert.deepEqual(await api('/api/v1/ui-plugins'), beforeState);
  await setRoutingEnabled(false);
  assert.equal((await api('/api/self/v1/models/routing')).settings.mode, 'auto');
  await page.getByText('插件已停用。可以保存配置，启用插件后生效。').waitFor();
  assert.equal(await page.getByRole('heading', { name: '最近路由', exact: true }).count(), 0);
  await page.getByRole('button', { name: 'KeeCo 模型路由的更多操作', exact: true }).click();
  await page.getByRole('menuitem', { name: '路由记录', exact: true }).click();
  await page.getByRole('heading', { name: '路由记录', exact: true }).waitFor();
  const retainedRoutingRecords = await api('/api/self/v1/models/routing/records');
  assert.ok(
    retainedRoutingRecords.records.some((record) => record.snapshot && record.selected.receipt)
  );
  await page.getByRole('link', { name: '返回路由配置', exact: true }).click();
  await setRoutingEnabled(true);
  await page.getByRole('radio', { name: '自动', exact: true }).waitFor();
  const afterState = await api('/api/v1/ui-plugins');
  assert.notEqual(
    beforeState.bindings.find((b) => b.pluginKey === 'keeco.model-routing').generation,
    afterState.bindings.find((b) => b.pluginKey === 'keeco.model-routing').generation
  );
  assert.equal((await api('/api/self/v1/models/routing')).settings.mode, 'auto');
  const afterRestart = seen.length;
  await submit();
  assert.ok(seen.slice(afterRestart).some((r) => r.stream && r.model === 'route-small'));
  await page.screenshot({ path: join(evidence, 'routing-plugin-restored.png') });
  await page.goto(
    origin +
      '/automations/edit?id=' +
      task.id +
      '&filter=enabled&q=' +
      encodeURIComponent('记忆变更')
  );
  await page.getByRole('textbox', { name: '任务名称', exact: true }).waitFor();
  await page.getByRole('textbox', { name: '任务名称', exact: true }).fill('暂存草稿');
  await page.route('**/api/v1/ui-plugins', (route) =>
    route.fulfill({
      status: 409,
      contentType: 'application/json',
      body: JSON.stringify({
        error: { code: 'isolated_unavailable', message: 'Isolated state read failure' }
      })
    })
  );
  await page.getByText('插件状态暂未更新').waitFor();
  assert.equal(
    await page.getByRole('textbox', { name: '任务名称', exact: true }).inputValue(),
    '暂存草稿'
  );
  await page.unroute('**/api/v1/ui-plugins');
  await page.getByText('插件状态暂未更新').waitFor({ state: 'hidden' });
  assert.equal(
    await page.getByRole('textbox', { name: '任务名称', exact: true }).inputValue(),
    '暂存草稿'
  );
  report.checks.push('插件状态读取失败与恢复均保留未保存编辑内容');
  const enableAutomation = await disablePlugin('keeco-automation');
  await api('/api/v1/automation-tasks', undefined, 503);
  await api('/api/v1/automation-tasks/enablement', { id: task.id, enabled: false }, 503);
  await page.getByText('插件已停用或暂不可用').waitFor();
  assert.equal(await page.getByRole('dialog').count(), 0);
  await page.screenshot({ path: join(evidence, 'automation-plugin-disabled.png') });
  await enableAutomation();
  await page.getByRole('textbox', { name: '任务名称', exact: true }).waitFor();
  assert.equal(
    await page.getByRole('textbox', { name: '任务名称', exact: true }).inputValue(),
    '记忆变更任务'
  );
  await page.getByRole('dialog').getByRole('button', { name: '取消', exact: true }).click();
  await page.getByRole('dialog').waitFor({ state: 'hidden' });
  assert.ok(new URL(page.url()).searchParams.get('q') === '记忆变更');
  await host.runtime.context.automation.runOnce();
  assert.equal(
    (
      await host.runtime.context.automation.listRuns(
        { tenantId: me.tenantId, userId: me.id },
        task.id
      )
    ).length,
    1
  );
  await page.screenshot({ path: join(evidence, 'automation-plugin-restored.png') });
  await page.setViewportSize({ width: 390, height: 1000 });
  const editTask = page.getByRole('button', { name: '编辑 记忆变更任务', exact: true });
  await editTask.focus();
  await page.keyboard.press('Enter');
  await page.getByRole('textbox', { name: '任务名称', exact: true }).waitFor();
  const taskDialog = page.getByRole('dialog');
  const taskBounds = await taskDialog.boundingBox();
  assert.ok(taskBounds && taskBounds.x >= 0 && taskBounds.x + taskBounds.width <= 391);
  await taskDialog.screenshot({
    path: join(evidence, 'automation-editor-390.png'),
    animations: 'disabled'
  });
  await page.keyboard.press('Escape');
  await taskDialog.waitFor({ state: 'hidden' });
  assert.ok(new URL(page.url()).searchParams.get('q') === '记忆变更');
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1));
  await page.screenshot({ path: join(evidence, 'automation-390.png') });
  report.checks.push(
    '真实 Cordis 停用停止运行能力；路由配置与记录仍可读取；重启实例后路由实际生效、任务编辑恢复且不重复执行，取消编辑保留筛选'
  );
  await disablePlugin('memory');
  await disablePlugin('model-routing');
  await disablePlugin('keeco-automation');
  await host.close();
  host = await startPersonalLocal(config, options);
  assert.ok((await api('/api/v1/ui-plugins')).bindings.every((b) => !b.active));
  assert.ok(
    (await api('/api/v1/runtime-plugins/controls')).entries.every((b) => b.status === 'disabled')
  );
  await api('/api/v1/memory/scopes', undefined, 503);
  await api('/api/v1/automation-tasks', undefined, 503);
  await enablePlugin('keeco.memory');
  await enablePlugin('keeco.model-routing');
  await enablePlugin('keeco.automation');
  assert.deepEqual(await api('/api/v1/memory/document?kind=personal&id=' + scope.id), savedMemory);
  await host.runtime.context.automation.runOnce();
  assert.equal(
    (
      await host.runtime.context.automation.listRuns(
        { tenantId: me.tenantId, userId: me.id },
        task.id
      )
    ).length,
    1
  );
  const anonymous = await browser.newContext();
  assert.equal(
    (await anonymous.request.get(origin + '/api/v1/runtime-plugins/controls')).status(),
    401
  );
  await anonymous.close();
  const deniedControl = await context.request.post(origin + '/api/v1/runtime-plugins/controls', {
    headers: { origin: 'https://untrusted.invalid' },
    data: {
      key: 'keeco.memory',
      enabled: false,
      expectedRevision: 0,
      idempotencyKey: 'cross-origin-rejected'
    }
  });
  assert.equal(deniedControl.status(), 403);
  const audit = (
    await host.runtime.context.sqliteDatabase.query('SELECT * FROM runtime_plugin_control_events')
  ).rows;
  assert.ok(
    audit.length >= 12 &&
      audit.every(
        (row) =>
          String(row.id)[14] === '7' && row.account_id === me.accountId && row.phase === 'idle'
      )
  );
  await manager.setViewportSize({ width: 390, height: 1000 });
  await manage('keeco.memory');
  await managerDialog.getByRole('button', { name: '返回插件列表', exact: true }).click();
  const memoryRow = managerDialog.getByRole('button', { name: /记忆.*已启用/ });
  await managerDialog.screenshot({
    path: join(evidence, 'plugin-management-list-390.png'),
    animations: 'disabled'
  });
  await memoryRow.focus();
  await manager.keyboard.press('Enter');
  await managerDialog.getByRole('heading', { name: '记忆', exact: true }).waitFor();
  await managerDialog.screenshot({
    path: join(evidence, 'plugin-management-390.png'),
    animations: 'disabled'
  });
  await manager.keyboard.press('Escape');
  await managerDialog.waitFor({ state: 'hidden' });
  assert.equal(new URL(manager.url()).searchParams.get('keyword'), '保留查询');
  report.checks.push(
    '三插件停用状态在宿主重启后保留，用户逐项恢复，授权接口拒绝匿名，UUID v7 审计记录完整，390px与键盘管理路径通过'
  );
  await host.runtime.context.sqliteDatabase.query(
    "UPDATE session_memberships SET status='removed' WHERE session_id=? AND principal_id=?",
    [tracedSession, me.id]
  );
  const revoked = await api(traceUrl, undefined, 403);
  assert.ok(!JSON.stringify(revoked).includes('其他写入的最新内容'));
  report.checks.push('重启后历史记录仍可读、会话成员撤销后接口拒绝且无记忆正文泄漏');
  await verifyRetiredModel();
  assert.deepEqual(report.pageErrors, []);
  report.checks.push('1440/390 像素布局、编辑按钮完整可见、键盘打开与关闭编辑器');
  report.passed = true;
}
try {
  await runAcceptance();
} catch (error) {
  report.error = String(error.stack ?? error);
  await page?.screenshot({ path: join(evidence, 'failure.png') }).catch(() => {});
  process.exitCode = 1;
} finally {
  releaseHeld();
  const cleanup = [
    ...(await Promise.allSettled([
      browser?.close(),
      host?.close(),
      new Promise((done) => modelWire.close(done))
    ]))
  ];
  await rm(root, { recursive: true, force: true });
  report.cleaned = cleanup.every((r) => r.status === 'fulfilled');
  if (!report.cleaned) {
    report.cleanupErrors = cleanup
      .filter((r) => r.status === 'rejected')
      .map((r) => String(r.reason));
    report.passed = false;
    process.exitCode = 1;
  }
  await writeFile(join(evidence, 'report.json'), JSON.stringify(report, null, 2));
  console.log(JSON.stringify({ evidence, ...report }));
}
