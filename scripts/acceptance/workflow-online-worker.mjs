// Actual online API, independent CLI worker and authorized model gateway.
// All business writes are confined to an independent TEST schema and attachments.
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { spawn } from 'node:child_process';
import { mkdir, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { acquireRuntimeAdmission, postgresEngine } from '@keeco/storage';
import { newEntityId } from '@keeco/ids';
import { PgRunStore } from '@keeco/agent-runtime';
import { pgSessionStore } from '@keeco/session';
import { workflowDigest } from '../../packages/execution-plane/src/harness/workflow-interactions.ts';
import { accountWorld, accountCookie } from '../../tests/helpers/account-world.ts';
import {
  modelCallGraph,
  baseNode,
  edge,
  end,
  literal
} from '../../tests/helpers/graph-driver-fixtures.ts';
import { readWebWorkflowModel, registerWebWorkflowModel } from './web-workflow-model.mjs';
import { buildApp } from '../../apps/api/dist/app.js';
import { pluginTool } from '../lib/plugin-tools.mjs';
const { WorkflowAuthoringService, WorkflowLifecycleService, SqlAgentPlatformStore } =
  await pluginTool('workflow.authoring');

const evidence = resolve(process.argv[2] ?? '.local/workflow-online-worker');
await mkdir(evidence, { recursive: true });
const cleanup = [],
  failures = [];
const report = {
  passed: false,
  cleaned: false,
  realModel: false,
  authorityMode: 'exclusive sequential API/Worker handover',
  checks: [],
  workers: []
};
let child, provider, world, app, apiAdmission;
let output = '';
let interrupted = false;
const onInterrupt = () => {
  interrupted = true;
};
process.on('SIGTERM', onInterrupt);
process.on('SIGINT', onInterrupt);
const stopWorker = async (signal = 'SIGTERM') => {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  const current = child;
  await new Promise((done, reject) => {
    const timeout = setTimeout(() => {
      current.kill('SIGKILL');
      reject(new Error('Worker shutdown timed out'));
    }, 15000);
    current.once('exit', () => {
      clearTimeout(timeout);
      done();
    });
    current.kill(signal);
  });
};
const until = async (read, accept, label, timeout = 90000) => {
  const deadline = Date.now() + timeout;
  let result;
  do {
    if (interrupted) throw new Error('Acceptance interrupted; releasing isolated resources');
    result = await read();
    if (accept(result)) return result;
    if (child && (child.exitCode !== null || child.signalCode !== null))
      throw new Error(`${label}: worker exited; ${output.slice(-5000)}`);
    await delay(250);
  } while (Date.now() < deadline);
  throw new Error(`${label}: timeout; ${JSON.stringify(result)}; ${output.slice(-5000)}`);
};
try {
  const modelConfig = await readWebWorkflowModel(process.argv[3]);
  report.model = { id: modelConfig.modelId };
  world = await accountWorld(cleanup, 'workflow_process', {
    secrets: { masterKey: randomBytes(32).toString('base64') },
    runtime: { authority: 'workflow-online-api', workerId: 'workflow-online-api', leaseTtlMs: 3000 }
  });
  app = world.app;
  apiAdmission = await acquireRuntimeAdmission(
    world.config.database,
    false,
    () => {
      interrupted = true;
    },
    world.config.runtime.authority
  );
  cleanup.push(async () => {
    await apiAdmission?.release();
  });
  const registered = await app.inject({
    method: 'POST',
    url: '/api/v1/auth/register',
    payload: {
      email: 'workflow-process@example.test',
      password: 'Isolated-workflow-process-123'
    }
  });
  assert.equal(registered.statusCode, 201, registered.body);
  const headers = {
    cookie: accountCookie(registered),
    host: 'localhost',
    origin: 'http://localhost'
  };
  const api = async (url, body) => {
    const response = await app.inject({
      url,
      headers,
      method: body === undefined ? 'GET' : 'POST',
      ...(body === undefined ? {} : { payload: body })
    });
    assert(response.statusCode < 300, `${url}: ${response.statusCode} ${response.body}`);
    return response.json();
  };
  const actor = await api('/api/v1/me');
  provider = await registerWebWorkflowModel(
    api,
    world.pool,
    actor,
    modelConfig,
    'workflow-process-real'
  );
  const { model } = provider;
  const spec = modelCallGraph(model.id, '请用一句中文回答计算结果。');
  spec.graph.nodes.push(
    {
      ...baseNode('approval'),
      kind: 'HumanApproval',
      config: {
        humanApproval: {
          policyRef: 'named',
          approverUserIds: [actor.id],
          approvalMode: 'all',
          timeoutSeconds: 300
        }
      }
    },
    {
      ...baseNode('timer'),
      kind: 'Wait',
      config: { wait: { durationSeconds: 60, timeoutSeconds: 150 } }
    },
    { ...end(literal('审批超时')), id: 'timeout-end' }
  );
  spec.graph.controlEdges = [
    edge('start', 'approval'),
    edge('approval', 'timer'),
    edge('timer', 'model'),
    edge('timer', 'timeout-end', 'timeout'),
    edge('approval', 'timeout-end', 'timeout'),
    edge('model', 'end')
  ];
  const platform = new SqlAgentPlatformStore(postgresEngine(world.pool, { detached: true }), {
    personalDataOwner: 'accountId'
  });
  const authoring = new WorkflowAuthoringService(platform),
    lifecycle = new WorkflowLifecycleService(platform);
  const { workflow } = await authoring.createWorkflow({
    tenantId: actor.tenantId,
    actor: actor.id,
    name: '独立进程工作流',
    spec
  });
  const target = { tenantId: actor.tenantId, actor: actor.id, workflowId: workflow.id };
  const { candidate } = await lifecycle.createCandidate(target);
  await lifecycle.recordValidation({ ...target, candidateId: candidate.id });
  const admitted = await lifecycle.admitCandidate({ ...target, candidateId: candidate.id });
  const published = await lifecycle.publishRelease({
    ...target,
    revisionId: admitted.revision.id,
    channel: 'stable',
    environmentId: newEntityId()
  });
  const installation = await api('/api/self/v1/workflow-installations', {
    workflowId: workflow.id,
    releaseId: published.release.id
  });
  const execution = await api('/api/runtime/v1/executions', {
    installationId: installation.id,
    installationVersion: installation.version,
    triggerId: 'manual',
    kind: 'manual',
    payload: '计算 17 乘以 23。',
    deliveryKey: 'online-original'
  });
  const executionRow = async (id = execution.id) =>
    (await world.pool.query('SELECT * FROM workflow_executions WHERE id=$1', [id])).rows[0];
  assert.equal((await executionRow()).status, 'pending');
  assert.equal((await provider.receipts()).length, 0);
  const configPath = join(world.directory, 'worker.json');
  const startWorker = async (name) => {
    await writeFile(
      configPath,
      JSON.stringify({ ...world.config, runtime: { ...world.config.runtime, workerId: name } }),
      { mode: 0o600 }
    );
    output = '';
    child = spawn(
      process.execPath,
      [resolve('apps/cli/dist/index.js'), 'worker', '--config', configPath],
      { cwd: process.cwd(), stdio: ['ignore', 'pipe', 'pipe'] }
    );
    report.workers.push({ name, pid: child.pid });
    child.stdout.on('data', (chunk) => {
      output = (output + chunk).slice(-32000);
    });
    child.stderr.on('data', (chunk) => {
      output = (output + chunk).slice(-32000);
    });
  };
  cleanup.push(() => stopWorker('SIGKILL'));
  const waiting = await until(
    () => api(`/api/runtime/v1/executions/observation?executionID=${execution.id}`),
    (value) => value.humanTasks.some((task) => task.status === 'pending'),
    'Online API reaches approval'
  );
  const firstRow = await executionRow();
  report.initialClaimOwner = firstRow.claimed_by;
  assert(firstRow.agent_run_id);
  const detail = await api(`/api/runtime/v1/executions/detail?executionID=${execution.id}`);
  assert(detail.sessionId);
  assert.equal((await provider.receipts()).length, 0, 'model called before approval');
  const task = waiting.humanTasks.find((entry) => entry.status === 'pending');
  await api(`/api/runtime/v1/human-tasks/decisions?humanTaskID=${task.id}`, {
    approved: true,
    expectedVersion: task.version,
    decisionKey: 'online-approved',
    decisionDigest: workflowDigest({ approved: true })
  });
  const timed = await until(
    () => api(`/api/runtime/v1/executions/observation?executionID=${execution.id}`),
    (value) => value.waits.some((wait) => wait.status === 'pending' && wait.kind === 'timer'),
    'Approved task reaches durable wait'
  );
  assert.equal((await provider.receipts()).length, 0);
  report.timer = timed.waits.find((wait) => wait.kind === 'timer');
  await app.close();
  app = undefined;
  await apiAdmission.release();
  apiAdmission = undefined;
  await startWorker('workflow-process-one');
  await until(
    async () => output,
    (value) => value.includes('execution worker started'),
    'First worker readiness'
  );
  assert.equal((await provider.receipts()).length, 0, 'timer must still be waiting before restart');
  await stopWorker('SIGKILL');
  child = undefined;
  report.checks.push(
    'Actual registered account installs and admits fixed release; real approval persists a 60-second wait; API closes before model execution; independent CLI worker reaches readiness then is killed'
  );
  await startWorker('workflow-process-two');
  const finished = await until(
    executionRow,
    (value) => ['succeeded', 'failed', 'cancelled'].includes(value.status),
    'Restarted worker executes with API offline',
    180000
  );
  assert.equal(finished.status, 'succeeded', JSON.stringify(finished));
  assert.equal(finished.agent_run_id, firstRow.agent_run_id);
  assert.equal(finished.runtime_revision_id, published.runtimeRevision.id);
  assert(JSON.stringify(finished.output).includes('391'));
  const sessionStore = pgSessionStore(world.pool);
  const session = await sessionStore.getSession({ tenantId: actor.tenantId }, detail.sessionId);
  assert.equal(session.mainRunId, firstRow.agent_run_id);
  const calls = await new PgRunStore(world.pool).listCalls(firstRow.agent_run_id);
  assert.equal(
    calls.filter((call) => call.kind === 'model' && call.status === 'succeeded').length,
    1
  );
  const receipts = await provider.receipts();
  assert.equal(receipts.length, 1);
  assert.equal(receipts[0].status, 'succeeded');
  assert.equal(receipts[0].usage_status, 'succeeded');
  assert.ok(receipts[0].usage_id && Number(receipts[0].total_tokens) > 0);
  report.calls = receipts;
  report.realModel = true;
  report.execution = {
    id: execution.id,
    runId: firstRow.agent_run_id,
    sessionId: detail.sessionId,
    runtimeRevisionId: finished.runtime_revision_id
  };
  report.checks.push(
    'Worker killed during persisted timer; restarted CLI worker completes same Run and Session with API offline using one metered real model request'
  );
  await stopWorker();
  child = undefined;
  apiAdmission = await acquireRuntimeAdmission(
    world.config.database,
    false,
    () => {
      interrupted = true;
    },
    world.config.runtime.authority
  );
  const reopened = await buildApp(world.config);
  app = reopened.app;
  cleanup.push(() => app.close());
  const restored = await api(`/api/runtime/v1/executions/detail?executionID=${execution.id}`);
  assert.equal(restored.sessionId, detail.sessionId);
  const items = await until(
    () => api(`/api/v1/sessions/${detail.sessionId}/items`),
    (value) =>
      value.items.some(
        (item) => item.kind === 'agent_message' && JSON.stringify(item.payload).includes('391')
      ),
    'Reopened API exposes real Session result'
  );
  assert(items.items.length > 0);
  const cancelled = await api('/api/runtime/v1/executions', {
    installationId: installation.id,
    installationVersion: installation.version,
    triggerId: 'manual',
    kind: 'manual',
    payload: '计算 31 乘以 19。',
    deliveryKey: 'online-cancel'
  });
  await until(
    () => api(`/api/runtime/v1/executions/observation?executionID=${cancelled.id}`),
    (value) => value.humanTasks.some((entry) => entry.status === 'pending'),
    'New task reaches approval'
  );
  const cancelDetail = await api(`/api/runtime/v1/executions/detail?executionID=${cancelled.id}`);
  await api('/api/runtime/v1/executions/cancel?executionID=' + cancelled.id, {
    expectedVersion: cancelDetail.version
  });
  const stopped = await until(
    () => executionRow(cancelled.id),
    (value) => value.status === 'cancelled',
    'Online API cancellation'
  );
  assert(stopped.agent_run_id);
  assert.equal((await provider.receipts()).length, 1, 'cancelled task must not invoke model');
  report.checks.push(
    'Worker releases exclusive authority before API reopens; original Session result remains readable; shared query cancellation stops a new task without additional model calls'
  );
  await stopWorker();
  report.passed = true;
} catch (error) {
  failures.push(error);
  report.error = String(error?.stack ?? error);
  report.workerTail = output.slice(-5000);
} finally {
  process.off('SIGTERM', onInterrupt);
  process.off('SIGINT', onInterrupt);
  try {
    report.calls = provider ? await provider.receipts() : [];
  } catch (error) {
    report.receiptError = String(error);
    failures.push(error);
  }
  const cleanupFailures = [];
  for (const close of cleanup.reverse()) {
    try {
      await close();
    } catch (error) {
      cleanupFailures.push(String(error));
      failures.push(error);
    }
  }
  report.cleaned = cleanupFailures.length === 0;
  if (cleanupFailures.length) report.cleanupFailures = cleanupFailures;
  if (failures.length) report.passed = false;
  await writeFile(join(evidence, 'report.json'), JSON.stringify(report, null, 2), { mode: 0o600 });
  console.log(JSON.stringify(report));
}
if (failures.length) process.exitCode = 1;
