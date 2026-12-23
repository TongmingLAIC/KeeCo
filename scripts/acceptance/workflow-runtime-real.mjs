// Actual model calls through the existing connected resource authorization and billing chain.
// Every authoring, execution and session write stays in an isolated personal-local host.
import { acceptancePath } from './acceptance-location.mjs';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { configSchema } from '@keeco/config';
import { newEntityId } from '@keeco/ids';
import { startPersonalLocal } from '../../apps/api/dist/local-entry.js';
import { modelCallGraph } from '../../tests/helpers/graph-driver-fixtures.ts';
import { openConnectedCodingModel } from './connected-coding-model.ts';
import { pluginTool } from '../lib/plugin-tools.mjs';
const {
  WorkflowAuthoringService,
  WorkflowDebugService,
  WorkflowLifecycleService,
  openSqliteAgentPlatformStore
} = await pluginTool('workflow.authoring');

const root = await mkdtemp(join(tmpdir(), 'keeco-workflow-real-'));
const evidence = resolve(process.argv[2] ?? '.local/workflow-runtime-real');
await mkdir(evidence, { recursive: true });
const report = { passed: false, cleaned: false, isolated: true, checks: [], calls: [] };
let host, provider;
try {
  provider = await openConnectedCodingModel(acceptancePath(), 'sophnet/qwen3.7-max', {
    maxOutputTokens: 1024
  });
  report.model = { id: provider.model.modelId, name: provider.model.name };
  const socket = createServer();
  await new Promise((done) => socket.listen(0, '127.0.0.1', done));
  const port = socket.address().port;
  await new Promise((done) => socket.close(done));
  const origin = `http://127.0.0.1:${port}`,
    cookieName = `workflow_real_${process.pid}`,
    key = randomBytes(32);
  host = await startPersonalLocal(
    configSchema.parse({
      server: { port },
      personal: { dataRoot: join(root, 'data') },
      artifacts: { directory: join(root, 'attachments') },
      identity: { mode: 'local-default', localOrigin: origin, cookieName },
      logging: { level: 'silent' }
    }),
    {
      admissionRuns: true,
      hostKey: {
        id: 'workflow-real',
        state: async () => 'available',
        current: async () => ({ keyId: 'workflow-real', key }),
        historical: async () => null,
        close: async () => {}
      }
    }
  );
  const boot = await host.accounts.localDefault({
    ip: '127.0.0.1',
    userAgent: 'isolated-workflow-real'
  });
  const headers = {
    host: `127.0.0.1:${port}`,
    origin,
    cookie: `${cookieName}=${boot.login.token}`
  };
  const api = async (url, payload) => {
    const response = await host.app.inject({
      method: payload ? 'POST' : 'GET',
      url,
      headers,
      ...(payload ? { payload } : {})
    });
    assert.ok(response.statusCode < 300, `${url}: ${response.statusCode} ${response.body}`);
    return response.json();
  };
  const actor = await api('/api/v1/me');
  const registered = await api('/api/v1/model-providers?scope=own', {
    providerKey: 'workflow-real',
    name: '隔离工作流验收',
    baseUrl: provider.baseUrl,
    apiKey: provider.apiKey
  });
  const model = (
    await api('/api/v1/models?scope=own', {
      providerId: registered.data.id,
      modelId: 'workflow-real',
      name: provider.model.name,
      upstreamModelId: 'workflow-real',
      protocol: 'openai.chat'
    })
  ).data;
  await api(`/api/v1/models/update?scope=own&id=${model.id}`, {
    contextLength: provider.model.contextLength,
    maxOutputTokens: 1024
  });
  const platform = await openSqliteAgentPlatformStore(host.runtime.context.sqliteDatabase);
  const authoring = new WorkflowAuthoringService(platform),
    debug = new WorkflowDebugService(platform),
    lifecycle = new WorkflowLifecycleService(platform);
  const owner = { tenantId: actor.tenantId, actor: actor.id };
  const { workflow } = await authoring.createWorkflow({
    ...owner,
    name: '真实模型工作流',
    spec: modelCallGraph(model.id, '用一句中文回答问题。')
  });
  const target = { ...owner, workflowId: workflow.id };
  const { snapshot } = await debug.createDebugSnapshot(target);
  const { revision } = await debug.compileDebugRuntimeRevision({
    ...target,
    snapshotId: snapshot.id
  });
  const queued = await api(
    `/api/v1/workflows/debug-runtime-revisions/executions?workflowId=${workflow.id}&workflowDebugRuntimeRevisionId=${revision.id}`,
    { payload: '请计算 17 乘以 23，并用一句话说明计算结果。', deliveryKey: 'real-debug' }
  );
  const { candidate } = await lifecycle.createCandidate(target);
  await lifecycle.recordValidation({ ...target, candidateId: candidate.id });
  const admitted = await lifecycle.admitCandidate({ ...target, candidateId: candidate.id });
  assert.ok(admitted.revision);
  const published = await lifecycle.publishRelease({
    ...target,
    revisionId: admitted.revision.id,
    channel: 'stable',
    environmentId: newEntityId()
  });
  const production = await api('/api/runtime/v1/executions', {
    runtimeRevisionId: published.runtimeRevision.id,
    payload: '请计算 17 乘以 23，并用一句话说明计算结果。',
    deliveryKey: 'real-production'
  });
  for (const [lane, executionId] of [
    ['debug', queued.executionId],
    ['production', production.id]
  ]) {
    let observed;
    const until = Date.now() + 180000;
    do {
      assert.ok(provider.calls.length <= 4, 'unexpected_model_call_count');
      observed = await api(`/api/runtime/v1/executions/observation?executionID=${executionId}`);
      if (['succeeded', 'failed', 'cancelled'].includes(observed.execution.status)) break;
      await delay(500);
    } while (Date.now() < until);
    assert.equal(observed.execution.status, 'succeeded', JSON.stringify(observed));
    const result = await api(`/api/runtime/v1/executions/result?executionID=${executionId}`);
    assert.ok(JSON.stringify(result.outputs).includes('391'), 'model_result_missing');
    const detail = await api(`/api/runtime/v1/executions/detail?executionID=${executionId}`);
    assert.ok(detail.sessionId);
    const session = await host.runtime.context.personalLocalSessions.store.getSession(
      { tenantId: actor.tenantId },
      detail.sessionId
    );
    const calls = await host.runs.store.listCalls(session.mainRunId);
    assert.equal(
      calls.filter((call) => call.kind === 'model' && call.status === 'succeeded').length,
      1
    );
    let items;
    for (let retry = 0; retry < 30; retry++) {
      items = await api(`/api/v1/sessions/${detail.sessionId}/items`);
      if (
        items.items.some(
          (item) => item.kind === 'agent_message' && JSON.stringify(item.payload).includes('391')
        )
      )
        break;
      await delay(200);
    }
    assert.ok(
      items.items.some(
        (item) => item.kind === 'agent_message' && JSON.stringify(item.payload).includes('391')
      ),
      'session_result_missing'
    );
    report.checks.push({
      lane,
      executionId,
      sessionId: detail.sessionId,
      runId: session.mainRunId,
      successfulModelCalls: 1,
      resultInSession: true
    });
  }
  assert.equal(provider.calls.length, 2);
  assert.ok(provider.calls.every((call) => call.billingReceipts >= 1));
  report.passed = true;
} catch (error) {
  report.error = error instanceof Error ? error.message : String(error);
} finally {
  report.calls = provider?.calls ?? [];
  const stopped = await Promise.allSettled([host?.close(), provider?.close()]);
  if (stopped.some((entry) => entry.status === 'rejected')) {
    report.passed = false;
    report.shutdownError = 'acceptance_shutdown_failed';
  }
  await rm(root, { recursive: true, force: true });
  report.cleaned = true;
  await writeFile(join(evidence, 'report.json'), JSON.stringify(report, null, 2), { mode: 0o600 });
  console.log(JSON.stringify(report));
}
if (!report.passed) process.exitCode = 1;
