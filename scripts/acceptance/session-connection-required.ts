/** Real host/UI/SQLite/native ToolRuntime, without model or provider calls. */
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { chromium } from 'playwright';
import { configSchema } from '@keeco/config';
import { newEntityId } from '@keeco/ids';
import { openSqliteAuthorityCeilingSource } from '@keeco/identity';
import { ProviderCredentialResolver } from '@keeco/model-gateway';
import type { ToolRuntime } from '@keeco/harness/runtime/tools';
import { startPersonalLocal } from '../../apps/api/src/local-entry.js';
import { createHttpRequestProviderPlugin } from '../../tests/helpers/http-request-connector.js';

const evidence = resolve(process.argv[2] ?? '.local/session-connection-required');
const home = process.argv.includes('--home');
const authorizationScopes = process.argv.includes('--authorization-scopes');
const root = await mkdtemp(join(tmpdir(), 'keeco-session-connection-'));
await mkdir(evidence, { recursive: true });
const report = {
  passed: false,
  cleaned: false,
  realHost: true,
  realModel: false,
  modelCalls: 0,
  providerCalls: 0,
  admission: 'trusted tool protocol fixture',
  checks: [] as string[],
  errors: [] as string[]
};
let host: Awaited<ReturnType<typeof startPersonalLocal>> | undefined;
let browser: Awaited<ReturnType<typeof chromium.launch>> | undefined;
let pending: ReturnType<ToolRuntime['execute']> | undefined;
const abort = new AbortController();
try {
  const allocator = createServer();
  await new Promise<void>((done) => allocator.listen(0, '127.0.0.1', done));
  const port = (allocator.address() as { port: number }).port;
  await new Promise<void>((done) => allocator.close(() => done()));
  const origin = `http://127.0.0.1:${port}`;
  const cookieName = `isolated_connection_${randomBytes(6).toString('hex')}`;
  const key = randomBytes(32);
  const config = configSchema.parse({
    server: { port },
    identity: { mode: 'local-default', localOrigin: origin, cookieName },
    personal: { dataRoot: join(root, 'data') },
    artifacts: { directory: join(root, 'attachments') },
    logging: { level: 'silent' },
    dev: { ui: { upstream: 'http://127.0.0.1:5173' } }
  });
  host = await startPersonalLocal(config, {
    admissionRuns: true,
    hostKey: {
      id: 'isolated-connection-ui',
      state: async () => 'available',
      current: async () => ({ keyId: 'isolated', key }),
      historical: async () => null,
      close: async () => {}
    }
  });
  // Explicit isolated protocol fixture; the normal host does not expose a generic HTTP plugin.
  await host.runtime.context.plugin(createHttpRequestProviderPlugin());
  if (authorizationScopes) {
    // Trusted test declaration only; no model or external provider is called.
    const provider = host.runtime.context.connections.registry.providerOf('http-request');
    assert.ok(provider);
    Object.assign(provider, {
      authorizationScopes: ['isolated.refresh'],
      scopes: {
        ...provider.scopes,
        'isolated.refresh': { title: '离线访问（隔离验收）', dataClasses: [] }
      }
    });
  }
  const bootstrap = await host.owners.bootstrap({
    ip: '127.0.0.1',
    userAgent: 'isolated-connection-ui'
  });
  const owner = bootstrap.owner;
  // Catalog metadata permits sealing a native tool binding. No model input is
  // submitted and this unreachable transport must never receive a request.
  const catalog = host.runtime.context.personalLocalModelCatalog.catalog;
  const providerId = newEntityId(),
    modelId = newEntityId();
  const sealed = new ProviderCredentialResolver(await host.secrets!.box()).seal(
    'unused-isolated-key'
  );
  assert.equal(
    (
      await catalog.createProvider({
        id: providerId,
        tenantId: owner.tenantId,
        providerKey: 'isolated-not-invoked',
        name: 'Isolated metadata',
        baseUrl: 'http://127.0.0.1:9',
        credentialRef: sealed,
        rpmLimit: null,
        tpmLimit: null,
        spendLimitMicros: null,
        status: 'active',
        ownerUserId: null
      })
    ).outcome,
    'created'
  );
  assert.equal(
    (
      await catalog.createModel({
        id: modelId,
        tenantId: owner.tenantId,
        providerId,
        ownerUserId: null,
        modelId: 'isolated-not-invoked',
        legacyModelIds: [],
        upstreamModelId: 'isolated-not-invoked',
        upstreamModelName: null,
        baseModelName: null,
        name: 'Isolated metadata',
        modelVendor: null,
        modelTypes: ['chat'],
        modelFeatures: [],
        protocolCapabilities: null,
        webSearchEnabled: false,
        contextLength: null,
        maxOutputTokens: null,
        modelSource: null,
        pricing: null,
        status: 'enabled'
      })
    ).outcome,
    'created'
  );
  assert.equal(
    (
      await catalog.createManualRoute({
        tenantId: owner.tenantId,
        modelCatalogId: modelId,
        providerId,
        upstreamModelId: 'isolated-not-invoked',
        priority: 100,
        weight: 100,
        complianceTags: [],
        protocolCapabilities: null,
        protocol: 'openai.chat',
        status: 'enabled'
      })
    ).outcome,
    'created'
  );
  const database = host.runtime.context.sqliteDatabase;
  const facts = await (
    await openSqliteAuthorityCeilingSource(database)
  ).ceiling({
    subject: { kind: 'local-owner', ownerId: owner.ownerId },
    workspaceId: config.runtime.workspaceId
  });
  assert.ok(facts.ok && facts.facts.localOwnerAuthentication);
  const principal = {
    tenantId: owner.tenantId,
    workspaceId: config.runtime.workspaceId,
    subject: { kind: 'user' as const, id: owner.userId },
    source: 'trusted-local' as const,
    delegatedBy: null,
    localOwnerAuthentication: facts.facts.localOwnerAuthentication
  };
  const service = await host.runs!.agent();
  assert.ok(service);
  const prepared = await service.prepareSessionExecution(
    { idempotencyKey: 'isolated-ui', prompt: 'Inspect native connection interaction', tools: [] },
    { principal, includeConnectionTools: true }
  );
  if (prepared.outcome !== 'resolved') throw new Error(prepared.reason);
  const sessionId = newEntityId(),
    runId = newEntityId();
  await host.runtime.context.personalLocalSessions.store.createSession({
    sessionId,
    tenantId: owner.tenantId,
    workspaceId: config.runtime.workspaceId,
    ownerType: 'human',
    ownerId: owner.userId,
    title: '连接请求隔离验收',
    now: new Date()
  });
  const submitted = await host.runs!.store.submitRun({
    runId,
    taskId: newEntityId(),
    tenantId: owner.tenantId,
    workspaceId: config.runtime.workspaceId,
    authority: config.runtime.authority,
    idempotencyKey: runId,
    idempotencyDigest: runId,
    prompt: '',
    tools: ['connector.http-request.get'],
    budget: prepared.binding.budget,
    binding: prepared.binding,
    principal,
    history: null,
    executionKind: 'harness',
    now: new Date()
  });
  // Link the trusted protocol fixture to a real Session owner/membership.
  // This does not claim to exercise first-input admission or model behavior.
  await database.query(
    "UPDATE agent_runs SET session_id=?,session_stop_epoch=0,run_role='root',input=json_set(input,'$.sessionContext',json(?)) WHERE id=?",
    [sessionId, JSON.stringify({ sessionId, sourceInputSeq: 0 }), runId]
  );
  const generation = host.runtime.harness.activeGeneration!;
  const selected = await host.bridge!.orchestrator.selectOrCreate({
    executionBinding: prepared.binding,
    executionGeneration: submitted.run.leaseGeneration,
    ownership: {
      runId,
      runtimeSessionId: newEntityId(),
      tenantId: owner.tenantId,
      workspaceId: config.runtime.workspaceId,
      conversationId: sessionId,
      publicationId: generation.publicationId,
      generationId: generation.id,
      createdAt: new Date().toISOString()
    },
    agentOptions: { provider: 'not-invoked', model: 'not-invoked' },
    resume: false
  });
  if (selected.path !== 'bridge') throw new Error(selected.reason);
  pending = (generation.internalContext().get('tools') as ToolRuntime).execute({
    callId: 'isolated-ui-connection' as never,
    name: 'connector.http-request.get',
    arguments: { url: 'https://fixture.invalid/never-sent' },
    agent: selected.run.agent,
    signal: abort.signal
  });
  browser = await chromium.launch({ headless: true });
  const context = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
  context.setDefaultTimeout(30_000);
  await context.addCookies([{ name: cookieName, value: bootstrap.token, url: origin }]);
  const page = await context.newPage();
  page.on('pageerror', (error) => report.errors.push(error.message));
  await page.goto(home ? origin : `${origin}/session/${sessionId}`);
  const card = page.locator('.session-connection-required');
  await card.getByRole('button', { name: '取消本次调用', exact: true }).waitFor();
  const original = (await host.runs!.store.listConnectionRequests(runId))[0]!;
  assert.equal(original.status, 'pending');
  if (authorizationScopes) {
    assert.deepEqual(original.requirement.requestedScopes, ['http.request']);
    await card.getByText('离线访问（隔离验收）', { exact: true }).waitFor();
  }
  report.checks.push(
    home
      ? 'real Home attention discovers persisted request via authenticated aggregate API'
      : 'real shared Session page discovers persisted request via authenticated aggregate API'
  );
  await card.getByText('访问指定服务', { exact: true }).waitFor();
  assert.equal(await card.getByText('http.request', { exact: true }).count(), 0);
  for (const width of [1440, 390, 320]) {
    await page.setViewportSize({ width, height: 1000 });
    assert.ok(
      await card.evaluate((element) => {
        const rect = element.getBoundingClientRect();
        return (
          rect.left >= 0 &&
          rect.right <= window.innerWidth + 1 &&
          element.scrollWidth <= element.clientWidth + 1
        );
      })
    );
    await page.screenshot({ path: join(evidence, `request-${width}.png`), fullPage: true });
    report.checks.push(`visible actions and card bounds at ${width}px`);
  }
  const connect = card.getByRole('button', { name: '连接并继续', exact: true });
  await connect.focus();
  const started = page.waitForResponse(
    (response) =>
      new URL(response.url()).pathname === '/api/v1/connections/attempts' &&
      response.request().method() === 'POST'
  );
  await page.keyboard.press('Enter');
  const attemptResponse = await started;
  assert.ok(attemptResponse.ok());
  if (authorizationScopes) {
    assert.deepEqual(attemptResponse.request().postDataJSON().requestedScopes, [
      'isolated.refresh',
      'http.request'
    ]);
    report.checks.push(
      'authentication includes declared auxiliary scope while the persisted operation scopes stay unchanged'
    );
  }
  const attempt = (await attemptResponse.json()) as {
    attemptId: string;
    appId: string | null;
    step: { kind: string };
  };
  assert.equal(attempt.appId, null);
  assert.equal(attempt.step.kind, 'secret-form');
  await page.getByLabel('服务地址', { exact: true }).waitFor();
  assert.equal(await page.getByLabel('访问令牌', { exact: true }).getAttribute('type'), 'password');
  assert.equal(await page.getByLabel('客户端 ID', { exact: true }).count(), 0);
  const dialog = page.getByRole('dialog');
  await dialog.waitFor();
  if (authorizationScopes)
    await dialog.getByText('离线访问（隔离验收）、访问指定服务', { exact: true }).waitFor();
  await dialog.getByLabel('服务地址', { exact: true }).click({ trial: true });
  assert.ok(
    await dialog.evaluate((element) => {
      const rect = element.getBoundingClientRect();
      return (
        rect.left >= 0 &&
        rect.right <= window.innerWidth + 1 &&
        rect.top >= 0 &&
        rect.bottom <= window.innerHeight + 1
      );
    })
  );
  await page.screenshot({
    path: join(evidence, 'connection-dialog-320.png'),
    fullPage: true,
    animations: 'disabled'
  });
  if (authorizationScopes) {
    const restarted = page.waitForResponse(
      (response) =>
        new URL(response.url()).pathname === '/api/v1/connections/attempts' &&
        response.request().method() === 'POST'
    );
    Object.assign(host.runtime.context.connections.registry.providerOf('http-request')!, {
      authorizationScopes: []
    });
    const nextAttempt = await restarted;
    assert.ok(nextAttempt.ok());
    assert.deepEqual(nextAttempt.request().postDataJSON().requestedScopes, ['http.request']);
    await dialog.getByText('访问指定服务', { exact: true }).waitFor();
    assert.equal(await dialog.getByText('离线访问（隔离验收）', { exact: false }).count(), 0);
    const cancelled = await page.request.get(
      `${origin}/api/v1/connections/attempts/${attempt.attemptId}`
    );
    assert.ok(cancelled.ok());
    assert.equal((await cancelled.json()).status, 'cancelled');
    report.checks.push(
      'live scope withdrawal cancels the original attempt and starts one matching the displayed consent'
    );
  }
  await page.keyboard.press('Escape');
  await dialog.waitFor({ state: 'hidden' });
  assert.ok(await connect.evaluate((element) => element === document.activeElement));
  assert.equal((await host.runs!.store.listConnectionRequests(runId))[0]!.status, 'pending');
  report.checks.push(
    'app-less HTTP opens service address and secret token fields; Escape restores focus and preserves pending tool request'
  );
  await page.reload();
  await card.getByRole('button', { name: '取消本次调用', exact: true }).waitFor();
  assert.equal((await host.runs!.store.listConnectionRequests(runId))[0]!.id, original.id);
  assert.equal(
    (await database.query('SELECT call_id FROM agent_call_correlations WHERE run_id=?', [runId]))
      .rows.length,
    0
  );
  report.checks.push('reload preserves original request; no tool correlation while waiting');
  if (home) {
    await page.locator('.home-attention-card').getByRole('link', { name: /来源/ }).click();
    await page.waitForURL(`**/session/${sessionId}`);
    await card.getByRole('button', { name: '取消本次调用', exact: true }).waitFor();
    await page.goBack();
    await page
      .locator('.home-attention-card')
      .getByRole('button', { name: '取消本次调用', exact: true })
      .waitFor();
    assert.equal((await host.runs!.store.listConnectionRequests(runId))[0]!.id, original.id);
    const answerPath = `**/api/v1/genui/runs/${runId}/connection-requests/${original.id}`;
    await page.route(answerPath, (route) => route.abort('failed'));
    await card.getByRole('button', { name: '取消本次调用', exact: true }).click();
    await card.getByRole('alert').waitFor();
    assert.equal((await host.runs!.store.listConnectionRequests(runId))[0]!.status, 'pending');
    await page.unroute(answerPath);
    report.checks.push(
      'Home source link returns to the original Session; failed answer remains pending and retryable'
    );
  }

  const cancel = card.getByRole('button', { name: '取消本次调用', exact: true });
  await cancel.focus();
  await page.keyboard.press('Enter');
  assert.equal((await pending).isError, true);
  assert.equal((await host.runs!.store.listConnectionRequests(runId))[0]!.status, 'dismissed');
  await card.waitFor({ state: 'hidden' });
  const refused = (
    await database.query('SELECT intent,receipt FROM agent_call_correlations WHERE run_id=?', [
      runId
    ])
  ).rows;
  assert.equal(refused.length, 1);
  assert.equal(JSON.parse(String(refused[0]!.intent)).notDispatched, true);
  assert.equal(JSON.parse(String(refused[0]!.receipt)).outcome, 'failed');
  report.checks.push(
    'keyboard cancel persists dismissal, removes card and records only a notDispatched failure receipt'
  );
  assert.deepEqual(report.errors, []);
  report.passed = true;
} catch (error) {
  report.errors.push(error instanceof Error ? (error.stack ?? error.message) : String(error));
  process.exitCode = 1;
} finally {
  abort.abort();
  await pending?.catch(() => undefined);
  try {
    await browser?.close();
    await host?.close();
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    report.cleaned = true;
  } catch (error) {
    report.passed = false;
    report.errors.push(`cleanup: ${String(error)}`);
    process.exitCode = 1;
  }
  await writeFile(join(evidence, 'report.json'), JSON.stringify(report, null, 2));
  console.log(JSON.stringify(report, null, 2));
}
