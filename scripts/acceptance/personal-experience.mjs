// Product acceptance with a real configured model; no shared business writes.
import { acceptancePath, acceptanceOrigin } from './acceptance-location.mjs';
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { mkdtemp, mkdir, rm, writeFile, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createServer } from 'node:http';
import { chromium } from 'playwright';
import { configSchema } from '@keeco/config';
import { newEntityId } from '@keeco/ids';
import { ProviderCredentialResolver } from '@keeco/model-gateway';
import { startPersonalLocal } from '../../apps/api/dist/local-entry.js';

const connected = process.argv.includes('--connected-test');
const uiOnly = process.argv.includes('--ui-only');
const documentOnly = process.argv.includes('--document-only');
assert.ok(
  !documentOnly || connected,
  'Document acceptance uses the explicitly selected test model'
);
assert.ok(
  connected ||
    uiOnly ||
    (process.env.ANTHROPIC_AUTH_TOKEN &&
      process.env.ANTHROPIC_BASE_URL &&
      process.env.ANTHROPIC_MODEL),
  'Real model environment required'
);
const root = await mkdtemp(join(tmpdir(), 'keeco-experience-'));
const evidence = resolve(
  process.env.KEECO_EXPERIENCE_EVIDENCE ?? '.local/personal-experience-20261019'
);
await mkdir(evidence, { recursive: true });
const socket = createServer();
await new Promise((done) => socket.listen(0, '127.0.0.1', done));
const port = socket.address().port;
await new Promise((done) => socket.close(done));
const origin = `http://127.0.0.1:${port}`;
const key = randomBytes(32);
const vault = {
  id: 'experience',
  state: async () => 'available',
  current: async () => ({ keyId: 'experience', key }),
  historical: async () => null,
  close: async () => {}
};
const config = configSchema.parse({
  server: { port },
  identity: {
    mode: 'local-default',
    localOrigin: origin,
    cookieName: `experience_${randomBytes(6).toString('hex')}`
  },
  personal: { dataRoot: join(root, 'owner') },
  artifacts: { directory: join(root, 'attachments') },
  logging: { level: 'warn' }
});
const report = {
  startedAt: new Date().toISOString(),
  realModel: uiOnly
    ? null
    : connected
      ? 'SophNet / DeepSeek-V4-Flash'
      : process.env.ANTHROPIC_MODEL,
  visualFixtures: uiOnly,
  documentOnly,
  isolated: true,
  checks: [],
  pageErrors: [],
  cleaned: false
};
const originalFetch = globalThis.fetch;
globalThis.fetch = async (...args) => {
  const response = await originalFetch(...args);
  const target = String(args[0] instanceof globalThis.Request ? args[0].url : args[0]);
  if (
    !response.ok &&
    process.env.ANTHROPIC_BASE_URL &&
    process.env.ANTHROPIC_AUTH_TOKEN &&
    target.startsWith(process.env.ANTHROPIC_BASE_URL)
  ) {
    const detail = (await response.clone().text())
      .replaceAll(process.env.ANTHROPIC_AUTH_TOKEN, '[redacted]')
      .slice(0, 1600);
    (report.providerFailures ??= []).push({ status: response.status, detail });
  }
  return response;
};
let host, cookie, browser, page;
let connectedId, actorScope;
const stopping = new AbortController();
for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => stopping.abort());
const persist = () =>
  writeFile(
    join(evidence, uiOnly ? 'ui-report.json' : 'report.json'),
    JSON.stringify(report, null, 2),
    { mode: 0o600 }
  );
const req = async (path, body, status = 200) => {
  const r = await fetch(origin + path, {
    method: body === undefined ? 'GET' : 'POST',
    headers: { origin, cookie: cookie ?? '', 'content-type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) })
  });
  const value = await r.json();
  assert.equal(r.status, status, `${path}: ${JSON.stringify(value)}`);
  return value;
};
async function actualReply(sessionId, runId) {
  const history = await req(`/api/v1/sessions/${sessionId}/items`);
  const messages = history.items.filter(
    (item) => item.kind === 'agent_message' && item.payload?.runId === runId
  );
  const text = messages.map((item) => item.payload.text ?? '').join('\n');
  assert.ok(text.length > 100, 'Persisted model reply must contain a substantive result');
  return text;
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
      'x-keeco-local-bootstrap': '1',
      'x-keeco-local-proof': host.issueLocalBootstrapProof()
    },
    body: '{}'
  });
  assert.equal(r.status, 200);
  cookie = r.headers.get('set-cookie').split(';')[0];
}
async function until(fn, timeout = 600000, interval = 500) {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    stopping.signal.throwIfAborted();
    if (report.sessionId && actorScope) {
      const inputs = await host.runtime.context.personalLocalSessions.admission.listInputs(
        actorScope,
        report.sessionId
      );
      const rejected = inputs.find((input) => input.status === 'rejected');
      if (rejected) throw Error(`Real input rejected: ${rejected.blockedReason}`);
    }
    const r = await fn();
    if (!report.lastPerformanceAt || Date.now() - report.lastPerformanceAt >= 5000) {
      report.lastPerformanceAt = Date.now();
      (report.runtimePerformance ??= []).push(await req('/api/v1/system/local-performance'));
    }
    if (r) return r;
    await new Promise((done) => setTimeout(done, interval));
  }
  throw Error('Real task timed out');
}
try {
  await boot();
  const me = await req('/api/v1/me');
  actorScope = { tenantId: me.tenantId };
  if (connected) {
    report.authorization = await req('/api/v1/account/connection/authorization/start', {
      origin: acceptanceOrigin()
    });
    report.origin = origin;
    await persist();
    console.log(JSON.stringify({ authorization: report.authorization, origin }));
    await until(
      async () => {
        let state;
        try {
          state = await req('/api/v1/account/connection/authorization/status', {});
        } catch (error) {
          if (error.actual !== 409 || !error.message.includes('暂时无法核验授权状态')) throw error;
          report.authorizationReadRetries = (report.authorizationReadRetries ?? 0) + 1;
          await persist();
          return false;
        }
        if (['expired', 'canceled'].includes(state.state))
          throw Error(`Device authorization ${state.state}`);
        return state.state === 'connected';
      },
      15 * 60_000,
      3000
    );
    const connections = await req('/api/v1/account/connection');
    const connection = connections.connections.find(
      (item) => item.baseUrl === acceptanceOrigin() && item.state === 'connected'
    );
    assert.ok(connection, 'Must use a freshly approved isolated device');
    connectedId = connection.id;
    const models = await req('/api/self/v1/models?view=execution');
    const rows = Array.isArray(models) ? models : models.data;
    const selected = rows.filter(
      (item) => item.displayName === 'DeepSeek-V4-Flash' && item.providerName === 'SophNet'
    );
    assert.equal(selected.length, 1, 'Exact SophNet resource required');
    report.connectedResource = {
      connectionId: connectedId,
      deviceId: connection.deviceId,
      modelId: selected[0].modelId,
      providerName: selected[0].providerName,
      name: { zh: selected[0].displayName }
    };
    report.checks.push('real_test_device_authorization_and_exact_model');
    await persist();
  } else if (!uiOnly) {
    const catalog = host.runtime.context.personalLocalModelCatalog.catalog;
    const providerId = newEntityId(),
      modelId = newEntityId(),
      tenantId = me.tenantId;
    await catalog.createProvider({
      id: providerId,
      tenantId,
      providerKey: 'anthropic',
      name: '真实场景模型',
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
      tenantId,
      providerId,
      ownerUserId: me.id,
      modelId: process.env.ANTHROPIC_MODEL,
      legacyModelIds: [],
      upstreamModelId: process.env.ANTHROPIC_MODEL,
      upstreamModelName: null,
      baseModelName: null,
      name: { zh: process.env.KEECO_EXPERIENCE_MODEL_NAME ?? process.env.ANTHROPIC_MODEL },
      modelVendor: null,
      modelTypes: ['chat'],
      modelFeatures: [],
      protocolCapabilities: null,
      webSearchEnabled: false,
      contextLength: null,
      maxOutputTokens: 4096,
      modelSource: null,
      pricing: null,
      status: 'enabled'
    });
    await catalog.createManualRoute({
      tenantId,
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
  }
  if (connected) {
    const available = await req('/api/v1/account/permission-activity');
    const expectedCapabilities = [
      'tools.load',
      'agent.plan',
      'agent.finish',
      'office.use',
      'office.capabilities',
      'office.create',
      'office.compose',
      'office.transact',
      'office.inspect',
      'office.export'
    ];
    for (const id of expectedCapabilities) {
      const capability = available.capabilities.find((item) => item.id === id);
      assert.ok(capability?.registered, `${id} must be available in the isolated personal host`);
    }
    report.availableLocalCapabilities = expectedCapabilities;
  }
  const metrics = await req('/api/v1/system/local-performance');
  assert.ok(metrics.memoryBytes > 0 && metrics.disk.totalBytes > 0);
  report.checks.push('actual_local_measurements');
  browser = await chromium.launch({ headless: true });
  const context = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
  await context.addCookies([
    { name: cookie.split('=')[0], value: cookie.slice(cookie.indexOf('=') + 1), url: origin }
  ]);
  page = await context.newPage();
  page.on('pageerror', (error) => report.pageErrors.push(error.message));
  await page.goto(origin + '/settings?section=performance', { waitUntil: 'networkidle' });
  await page.waitForTimeout(10500);
  await page.screenshot({ path: join(evidence, 'performance.png'), fullPage: true });
  if (!uiOnly) {
    const plan = await readFile(acceptancePath('KEECO_ACCEPTANCE_OFFICE_MATERIAL'), 'utf8');
    await page.goto(origin + '/session', { waitUntil: 'networkidle' });
    if (connected) {
      const catalog = await req('/api/v1/session-plugins');
      const selected = ['office'].map((key) =>
        catalog.items.find((item) => item.packageKey === key)
      );
      assert.ok(
        selected.every((item) => item?.selectable && item.selection),
        'The real document workflow requires the available Office plugin'
      );
      await page.getByRole('button', { name: /^插件，当前/ }).click();
      for (const item of selected) {
        const add = page.getByRole('button', { name: `加入组合 ${item.name}`, exact: true });
        const joined = page.getByRole('button', { name: `已加入 ${item.name}`, exact: true });
        await add.or(joined).waitFor({ state: 'visible' });
        if (await add.isVisible()) await add.click();
      }
      await page.getByRole('button', { name: '保存组合', exact: true }).click();
      await page.getByRole('dialog', { name: '会话插件组合' }).waitFor({ state: 'hidden' });
      report.selectedPlugins = selected.map((item) => ({
        name: item.name,
        packageKey: item.packageKey
      }));
      await page.getByRole('button', { name: '配置模型与执行偏好' }).click();
      await page.getByRole('menuitem', { name: /^模型/ }).click();
      await page.getByRole('button', { name: /^SophNet，/ }).click();
      await page
        .getByRole('menuitemradio', { name: 'DeepSeek-V4-Flash，供应商：SophNet', exact: true })
        .click();
      await page.getByRole('textbox').first().click();
    }
    const task = documentOnly
      ? `请根据下面的实际实施方案制作一份简洁的 Word 验收清单，包含个人无企业、企业资源撤权、模型供应商标识、工具审批、磁盘空间不足五个场景。每个场景写操作、预期结果和失败信号，标注待验证。请实际创建一份文件；如需修改就编辑同一份，最后重新读取最终保存版本核对内容，再导出这份文件并给我下载入口。\n\n${plan}`
      : `我是 KeeCo 产品负责人，准备验收这次个人端改版。请根据下面的实际实施方案整理可直接执行的验收矩阵，覆盖个人无企业、企业资源撤权、模型供应商标识、工具审批和磁盘空间不足。每个场景写操作、预期结果、失败信号及优先级。指出方案中最可能遗漏的两个边界，不要编造已完成的测试。\n\n${plan}`;
    const submitted = page.waitForResponse(
      (r) => r.url().includes('/api/v1/session-inputs') && r.request().method() === 'POST'
    );
    await page.getByRole('textbox').first().fill(task);
    await page.getByRole('button', { name: '发送', exact: true }).click();
    const accepted = await (await submitted).json();
    report.submission = accepted;
    await persist();
    assert.ok(accepted.sessionId);
    assert.notEqual(accepted.status, 'rejected', JSON.stringify(accepted));
    report.sessionId = accepted.sessionId;
    await persist();
    console.log(`Real task running in isolated host ${origin}`);
    const waitForReply = (previousRunId) =>
      until(async () => {
        const detail = await req(`/api/v1/sessions/${accepted.sessionId}`);
        const runId = detail.session.mainRunId;
        if (!runId || runId === previousRunId) return;
        const run = await host.runs.store.getRun(runId);
        if (run && ['failed', 'canceled'].includes(run.status))
          throw Error(`Real task ${run.status}: ${JSON.stringify(run.failure)}`);
        if (run?.status === 'succeeded' && !detail.liveRun) return runId;
      });
    let runId = await waitForReply();
    await page.screenshot({ path: join(evidence, 'real-task.png'), fullPage: true });
    if (!documentOnly) {
      const firstReply = await actualReply(accepted.sessionId, runId);
      assert.ok(/操作/.test(firstReply) && /预期/.test(firstReply) && /失败/.test(firstReply));
      report.matrix = { runId, reply: firstReply };
      await persist();
      report.checks.push('real_product_acceptance_matrix');
      await page
        .getByRole('textbox')
        .first()
        .fill(
          '请基于刚才的矩阵重新按 P0、P1 排序，并补充两个边界：退出企业后正在执行的任务如何处理，以及手机窄屏下如何检查资源标识和审批交互。保留具体操作、预期与失败信号，不重复原方案。'
        );
      await page.getByRole('button', { name: '发送', exact: true }).click();
      runId = await waitForReply(runId);
      const followupReply = await actualReply(accepted.sessionId, runId);
      assert.ok(
        followupReply !== firstReply && /P0/.test(followupReply) && /P1/.test(followupReply)
      );
      report.followup = { runId, reply: followupReply };
      await persist();
      await page.screenshot({ path: join(evidence, 'real-followup.png'), fullPage: true });
      report.checks.push('real_contextual_followup');
    }
    if (connected) {
      if (!documentOnly) {
        await page
          .getByRole('textbox')
          .first()
          .fill(
            '请把刚才的 P0 验收项整理为一份可下载的 Word 文档，至少包含五个验收场景，每个场景保留操作、预期结果和失败信号。明确标注仍需验证的能力，不要写成已经通过。请实际创建文件，再读取生成的文档核对内容，最后给我下载入口。'
          );
        await page.getByRole('button', { name: '发送', exact: true }).click();
        runId = await waitForReply(runId);
      }
      const history = await req(`/api/v1/sessions/${accepted.sessionId}/items`);
      const calls = history.items.filter(
        (item) => item.kind === 'call' && item.payload?.runId === runId
      );
      report.documentTask = { runId, calls };
      await persist();
      const officeReceipts = calls
        .filter(
          (item) => /office/.test(item.payload.tool ?? '') && item.payload.status === 'succeeded'
        )
        .map((item) => {
          const detail = JSON.parse(item.payload.detail);
          const input = JSON.parse(detail.parameters);
          // Native Office operations and the session Office envelope share the
          // same document owner; validate the actual operation, not its spelling.
          const nativeOperation = /^office\.(\w+)$/.exec(item.payload.tool ?? '')?.[1];
          const envelope = JSON.parse(detail.output);
          assert.notEqual(envelope.isError, true);
          return {
            input: nativeOperation ? { ...input, operation: nativeOperation } : input,
            output: envelope.value ?? envelope
          };
        });
      const created = officeReceipts.findLast(
        ({ input, output }) =>
          input.operation === 'create' &&
          input.arguments?.format === 'docx' &&
          output.format === 'docx' &&
          typeof output.documentId === 'string' &&
          output.version >= 1
      );
      assert.ok(created, 'Document task must actually save a Word document');
      const inspected = officeReceipts.findLast(
        ({ input, output }) =>
          input.operation === 'inspect' &&
          input.arguments?.documentId === created.output.documentId &&
          output.documentId === created.output.documentId &&
          output.version >= created.output.version &&
          output.metadata
      );
      assert.ok(inspected, 'Document task must read back the same saved Word document');
      const savedContent = JSON.stringify(inspected.output.metadata);
      for (const expected of [
        '个人无企业',
        '企业资源撤权',
        '模型供应商标识',
        '工具审批',
        '磁盘空间不足',
        '操作',
        '预期',
        '失败'
      ]) {
        assert.ok(savedContent.includes(expected), `Saved document is missing ${expected}`);
      }
      const exported = officeReceipts.findLast(
        ({ input, output }) =>
          input.operation === 'export' &&
          output.documentId === inspected.output.documentId &&
          output.version === inspected.output.version &&
          output.attachmentId
      );
      assert.ok(exported, 'Export must match the final inspected document revision');
      const download = await fetch(
        `${origin}/api/v1/artifacts/${exported.output.attachmentId}/content`,
        { headers: { origin, cookie } }
      );
      assert.equal(download.status, 200, 'Exported document must be downloadable');
      const downloaded = Buffer.from(await download.arrayBuffer());
      assert.equal(
        'sha256:' + createHash('sha256').update(downloaded).digest('hex'),
        exported.output.contentDigest
      );
      await writeFile(join(evidence, 'real-acceptance-matrix.docx'), downloaded);
      report.documentTask.download = {
        bytes: downloaded.length,
        digest: exported.output.contentDigest
      };
      report.documentTask.verifiedDocument = {
        documentId: created.output.documentId,
        version: inspected.output.version,
        metadata: inspected.output.metadata
      };
      await page.screenshot({ path: join(evidence, 'real-document.png'), fullPage: true });
      report.checks.push('real_document_creation_readback_and_export');
    }
  } else {
    const enterpriseId = newEntityId(),
      connectionId = newEntityId(),
      resourceId = newEntityId();
    await page.route('**/api/v1/account/connection', (route) =>
      route.fulfill({
        json: {
          mode: 'local',
          connections: [
            {
              id: connectionId,
              accountId: me.accountId,
              deviceId: newEntityId(),
              baseUrl: 'https://enterprise.example.test',
              state: 'connected',
              availability: 'available',
              enterprises: [{ id: enterpriseId, name: '产品协作团队' }]
            }
          ]
        }
      })
    );
    await page.route('**/api/v1/account/resources/catalog', (route) =>
      route.fulfill({
        json: {
          models: [
            {
              id: resourceId,
              name: '企业模型',
              providerName: '授权供应商',
              source: { id: enterpriseId, name: '产品协作团队', kind: 'organization' }
            }
          ],
          agents: []
        }
      })
    );
    await page.goto(origin + '/profile', { waitUntil: 'networkidle' });
    await page.getByRole('button', { name: /先看看工作台/ }).click();
    await page.getByRole('region', { name: '产品协作团队授权资源' }).waitFor();
    assert.equal(await page.getByText('企业承担', { exact: true }).count(), 0);
    await page.screenshot({ path: join(evidence, 'enterprise-overview.png'), fullPage: true });
    await page.getByText('企业模型', { exact: true }).waitFor();
    await page.screenshot({ path: join(evidence, 'enterprise-resources.png'), fullPage: true });
    report.checks.push('visual_fixture_inline_enterprise_resources');
    const visualModels = ['SophNet', 'DeepSeek'].map((providerName) => ({
      modelId: `connected/${connectionId}/device/${enterpriseId}/${newEntityId()}`,
      name: { zh: providerName === 'SophNet' ? 'DeepSeek-V4-Flash' : 'DeepSeek-Flash' },
      providerId: connectionId,
      providerName,
      enterpriseProvided: true,
      modelTypes: ['text'],
      modelFeatures: [],
      status: 'enabled'
    }));
    await page.route('**/api/self/v1/models?view=execution', (route) =>
      route.fulfill({ json: { data: visualModels } })
    );
    report.modelPickerLayout = [];
    for (const width of [1440, 390]) {
      await page.setViewportSize({ width, height: width === 390 ? 844 : 1000 });
      await page.goto(origin + '/session', { waitUntil: 'networkidle' });
      if (width === 390) await page.getByRole('button', { name: '输入选项', exact: true }).click();
      await page.getByRole('button', { name: '配置模型与执行偏好' }).click();
      await page.getByRole('menuitem', { name: /^模型/ }).click();
      await page.getByRole('button', { name: 'SophNet，1 个模型' }).click();
      await page
        .getByRole('menuitemradio', { name: 'DeepSeek-V4-Flash，供应商：SophNet' })
        .waitFor();
      await page.screenshot({
        path: join(evidence, `model-picker-${width}.png`),
        fullPage: true,
        animations: 'disabled'
      });
      report.modelPickerLayout.push({
        width,
        rows: await page
          .locator('.agent-home-model-provider-option, .agent-home-model-choice')
          .evaluateAll((rows) =>
            rows.map((row) => {
              const rect = row.getBoundingClientRect();
              const label = row
                .querySelector('.agent-home-model-option-copy')
                ?.getBoundingClientRect();
              const mark = row.querySelector('.enterprise-resource-mark')?.getBoundingClientRect();
              return {
                name: row.getAttribute('aria-label'),
                labelWidth: label?.width,
                horizontallyVisible: rect.left >= 0 && rect.right <= globalThis.innerWidth,
                markInside:
                  !mark ||
                  (mark.left >= rect.left &&
                    mark.right <= rect.right &&
                    mark.top >= rect.top &&
                    mark.bottom <= rect.bottom)
              };
            })
          )
      });
      assert.ok(
        report.modelPickerLayout
          .at(-1)
          .rows.every((row) => row.markInside && row.horizontallyVisible && row.labelWidth >= 64),
        'Provider names and enterprise marks must remain readable within the viewport'
      );
    }
  }

  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(`${origin}/settings?section=performance`, { waitUntil: 'networkidle' });
  await page.screenshot({ path: join(evidence, 'performance-mobile.png'), fullPage: true });
  assert.equal(report.pageErrors.length, 0, JSON.stringify(report.pageErrors));
  report.checks.push('desktop_and_mobile_render');
} catch (error) {
  report.failure = error.stack;
  if (page && !page.isClosed()) {
    await page.screenshot({ path: join(evidence, 'failure.png'), fullPage: true }).catch(() => {});
    report.failurePage = await page
      .locator('body')
      .innerText()
      .catch(() => 'unavailable');
  }
  process.exitCode = 1;
  console.error(error.message);
} finally {
  await browser?.close();
  if (connected && host) {
    try {
      // Inspect the isolated owner even if consuming authorization failed midway.
      // A local connection can exist before the polling call returns success.
      const { connections } = await req('/api/v1/account/connection');
      report.temporaryDevices = connections.map(({ id, deviceId }) => ({ id, deviceId }));
      for (const connection of connections.filter((item) => item.state !== 'revoked')) {
        await req(`/api/v1/account/connection/${encodeURIComponent(connection.id)}/revoke`, {});
      }
      const remaining = (await req('/api/v1/account/connection')).connections;
      report.deviceRevoked = remaining.every((item) => item.state === 'revoked');
      assert.ok(report.deviceRevoked, 'Temporary device revocation must be confirmed');
      report.authorizationFinalState = (
        await req('/api/v1/account/connection/authorization/cancel', {})
      ).state;
      report.authorizationCanceled = ['canceled', 'idle'].includes(report.authorizationFinalState);
    } catch (error) {
      report.cleanupFailure = String(error);
      process.exitCode = 1;
    }
  }
  await host?.close();
  globalThis.fetch = originalFetch;
  await rm(root, { recursive: true, force: true });
  report.cleaned = true;
  await persist();
}
