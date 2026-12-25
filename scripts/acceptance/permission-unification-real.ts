/** Real model, host policy, durable SQLite approvals and actual isolated file I/O. */
import { acceptancePath } from './acceptance-location.mjs';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { newEntityId } from '@keeco/ids';
import { buildExecutionBinding } from '@keeco/agent-runtime';
import { configSchema } from '@keeco/config';
import { ModuleResolver } from '@keeco/harness';
import type { ToolRuntime } from '@keeco/harness/runtime/tools';
import { OpenAIChatModelAdapter } from '@keeco/model-adapters';
import {
  SqlRunToolApprovalPort,
  createSessionPersistencePlugin,
  exclusiveFileSessionPersistence
} from '@keeco/plugin-platform';
import {
  HarnessBootstrap,
  AgentRunOrchestrator,
  CapabilityPermissions,
  SqliteCapabilityPermissionStorage,
  SystemCapabilityCatalog,
  createRunToolApprovalPolicy,
  createSessionApprovalPolicy
} from '@keeco/execution-plane';
import { startPersonalLocal } from '../../apps/api/src/local-entry.js';
import { openConnectedCodingModel } from './connected-coding-model.js';
import { sqliteEngine } from '@keeco/storage';
import { localRunLedger } from '../../apps/api/src/local-run-ledger.js';
import { approvalProvider } from '@keeco/plugins/composition/approval-policy';

const permissionControl = approvalProvider()?.policy;
if (!permissionControl) throw new Error('approval_policy_unavailable');

const evidence = resolve(
  process.env.PERMISSION_REAL_EVIDENCE ?? '.local/permission-unification-real'
);
await mkdir(evidence, { recursive: true });
const root = await mkdtemp(join(tmpdir(), 'keeco-permission-real-'));
const report = {
  passed: false,
  cleaned: false,
  realModel: true,
  checks: [] as object[],
  calls: [] as unknown[],
  errors: [] as string[]
};
let host: Awaited<ReturnType<typeof startPersonalLocal>> | undefined;
let provider: Awaited<ReturnType<typeof openConnectedCodingModel>> | undefined;
let bootstrap: HarnessBootstrap | undefined;
let orchestrator: AgentRunOrchestrator | undefined;
try {
  provider = await openConnectedCodingModel(
    acceptancePath(),
    process.env.ACCEPTANCE_MODEL_ID ?? 'sophnet/qwen3.7-max'
  );
  report.calls = provider.calls;
  host = await startPersonalLocal(
    configSchema.parse({
      personal: { dataRoot: join(root, 'data') },
      artifacts: { directory: join(root, 'attachments') },
      identity: {
        mode: 'local-default',
        localOrigin: 'http://127.0.0.1',
        cookieName: 'permission_real_isolated'
      },
      logging: { level: 'silent' }
    }),
    { admissionRuns: true }
  );
  const boot = await host.owners.bootstrap({
    ip: '127.0.0.1',
    userAgent: 'permission-real-acceptance'
  });
  const response = await host.app.inject({
    url: '/api/v1/me',
    headers: { host: '127.0.0.1', cookie: `permission_real_isolated=${boot.token}` }
  });
  assert.equal(response.statusCode, 200);
  const me = response.json();
  const principal = {
    tenantId: me.tenantId,
    workspaceId: 'default',
    subject: { kind: 'user' as const, id: me.id },
    source: 'http-session' as const,
    delegatedBy: null
  };
  const db = host.runtime.context.sqliteDatabase;
  const store = host.runs!.store;
  const ledger = localRunLedger(db);
  const approvals = new SqlRunToolApprovalPort(sqliteEngine(db));
  const catalog = new SystemCapabilityCatalog();
  const permissions = new CapabilityPermissions(
    await SqliteCapabilityPermissionStorage.open(db, store),
    catalog.list
  );
  const base = createSessionApprovalPolicy({ createdInSession: async () => false });
  const policy = createRunToolApprovalPolicy(store, base, permissions, permissionControl);
  bootstrap = new HarnessBootstrap({
    role: 'api',
    ownerId: newEntityId(),
    sessionPersistence: createSessionPersistencePlugin(exclusiveFileSessionPersistence(db))
  });
  orchestrator = new AgentRunOrchestrator({
    bootstrap,
    ledger,
    approvals: { port: approvals, policy, timeoutMs: 90000 }
  });
  const publicationId = newEntityId();
  const generation = await bootstrap.mount({
    role: 'api',
    ownerId: newEntityId(),
    publicationId,
    entries: [],
    moduleResolver: new ModuleResolver({ mode: 'release' })
  });
  const runtime = generation.internalContext().get('tools') as ToolRuntime;
  const effects: { runId: string; callId: string; index: number; tool: string }[] = [];
  for (const index of [1, 2])
    await writeFile(join(root, `${index}.txt`), `isolated content ${index}`);
  for (const [name, sideEffect] of [
    ['permission.read', 'none'],
    ['permission.write', 'idempotent']
  ] as const) {
    const tool = {
      name,
      description:
        name === 'permission.read'
          ? 'Read an isolated local test file, indexed 1 or 2.'
          : 'Append an isolated audit file, indexed 1 or 2.',
      executionPin: { capability: name },
      sideEffect,
      parameters: {
        type: 'object',
        properties: { index: { type: 'integer', enum: [1, 2] } },
        required: ['index'],
        additionalProperties: false
      },
      output: {
        schema: { type: 'string' },
        render: (_args: unknown, value: unknown) => [{ type: 'text' as const, text: String(value) }]
      },
      execute: async (
        args: { index: number },
        exec: { callId: string; agent?: { id: unknown } }
      ) => {
        const owner = await ledger.resolveRunForSession(String(exec.agent!.id));
        assert(owner, 'tool must have durable run identity');
        const run = (await store.getRun(owner.runId))!;
        await permissions.assertCall(run, name, args, String(exec.callId));
        assert([1, 2].includes(args.index));
        effects.push({ runId: run.id, callId: String(exec.callId), index: args.index, tool: name });
        if (name === 'permission.write')
          await writeFile(join(root, `result-${args.index}.txt`), String(exec.callId));
        return readFile(join(root, `${args.index}.txt`), 'utf8');
      }
    };
    runtime.register(tool as Parameters<ToolRuntime['register']>[0]);
    catalog.register([tool]);
  }
  const upstream = new OpenAIChatModelAdapter({
    baseUrl: provider.baseUrl,
    apiKey: provider.apiKey,
    model: 'authorized-real-model',
    requestedOutputTokens: 2048
  });
  bootstrap.registerGovernedRoutes({
    routes: { governed: { name: 'Authorized real gateway' } },
    clientFor: () => upstream,
    resolveInvocation: async (input) => {
      const owner = await ledger.resolveRunForSession(input.sessionId!);
      return owner
        ? {
            runId: owner.runId,
            callId: input.callId,
            attemptId: `attempt:${input.callId}`,
            generation: 1,
            bindingDigest: null,
            principal: {
              tenantId: me.tenantId,
              workspaceId: 'default',
              subjectId: me.id,
              subjectKind: 'user',
              source: 'trusted-local'
            },
            modelIdentifier: null,
            modelCatalogId: null,
            modelSemanticDigest: null,
            agentReleaseId: null,
            tool: null
          }
        : null;
    }
  });
  const cases = (
    process.env.PERMISSION_REAL_CASES ??
    'auto-read,full-read,mode-switch,write-confirm,always-ask,refusal'
  ).split(',');
  for (const name of cases) {
    const tool = name === 'write-confirm' ? 'permission.write' : 'permission.read';
    const runId = newEntityId();
    const budget = { maxCalls: 12, maxAttemptsPerCall: 1, runDeadlineMs: 150000 };
    const approvalMode =
      name === 'full-read'
        ? 'full_access'
        : ['always-ask', 'mode-switch', 'refusal'].includes(name)
          ? 'always_ask'
          : name === 'write-confirm'
            ? 'on_demand'
            : 'on_risk';
    await store.submitRun({
      runId,
      taskId: newEntityId(),
      tenantId: me.tenantId,
      workspaceId: 'default',
      authority: 'isolated-permission-acceptance',
      idempotencyKey: runId,
      idempotencyDigest: runId,
      prompt: 'Permission acceptance',
      tools: [tool],
      budget,
      binding: buildExecutionBinding({
        principal,
        agent: null,
        model: null,
        tools: [{ capability: tool, capabilityVersion: '1.0.0', plugin: null, operations: [] }],
        skills: [],
        budget,
        targetRequirements: { networkPolicy: null, deploymentTarget: null, sandboxProvider: null },
        compilerVersion: '1'
      }),
      principal,
      history: null,
      now: new Date(),
      executionKind: 'harness',
      approvalMode
    });
    const selected = await orchestrator.selectOrCreate({
      resume: false,
      ownership: {
        tenantId: me.tenantId,
        conversationId: newEntityId(),
        runId,
        runtimeSessionId: `session:${runId}`,
        publicationId,
        generationId: generation.id,
        createdAt: new Date().toISOString()
      },
      agentOptions: { provider: 'governed', model: 'authorized-real-model' }
    });
    assert.equal(selected.path, 'bridge');
    if (selected.path !== 'bridge') throw new Error('native bridge required');
    (selected.run.agent.ctx.get('tools') as ToolRuntime).restrict({ allow: [tool] });
    const before = provider.calls.length;
    let done = false,
      failure: unknown;
    const work = orchestrator
      .deliver(
        runId,
        newEntityId(),
        `这是隔离验收。请依次调用工具 ${tool} 两次，第一次 index=1，成功后第二次 index=2。不要调用其他工具，不要重复任何一次。全部成功后简短回答两个文件的内容。被拒绝时停止。`
      )
      .then(() => selected.run.whenIdle())
      .catch((error) => {
        failure = error;
      })
      .finally(() => {
        done = true;
      });
    const handled = new Set<string>();
    const deadline = Date.now() + 145000;
    while (!done && Date.now() < deadline) {
      for (const row of await approvals.listApprovals(runId)) {
        if (row.status !== 'pending' || handled.has(row.callId)) continue;
        handled.add(row.callId);
        const run = (await store.getRun(runId))!;
        if (name === 'refusal') {
          await permissions.reject(run, row.callId, row.argumentsDigest, principal);
        } else if (name === 'mode-switch') {
          assert.equal(handled.size, 1);
          const changed = await store.changeApprovalMode!({
            runId,
            mode: 'full_access',
            expectedRevision: run.approvalPolicy?.revision ?? 0,
            principal,
            now: new Date()
          });
          assert.equal(changed.outcome, 'changed');
        } else if (['write-confirm', 'always-ask'].includes(name)) {
          await approvals.decideApproval({
            runId,
            callId: row.callId,
            requestDigest: row.argumentsDigest,
            decision: 'approved',
            decidedBy: me.id,
            now: new Date()
          });
        } else throw new Error(`unexpected_confirmation:${name}`);
      }
      await delay(100);
    }
    if (!done) {
      await selected.run.cancel();
      throw new Error(`scenario_timeout:${name}`);
    }
    await work;
    if (failure) throw failure;
    const expectedEffects = name === 'refusal' ? [] : [1, 2];
    assert.deepEqual(
      effects.filter((e) => e.runId === runId).map((e) => e.index),
      expectedEffects,
      name
    );
    assert.equal(
      handled.size,
      ['auto-read', 'full-read'].includes(name)
        ? 0
        : ['write-confirm', 'always-ask'].includes(name)
          ? 2
          : 1,
      name
    );
    const rows = await approvals.listApprovals(runId);
    assert(rows.every((row) => row.status === (name === 'refusal' ? 'rejected' : 'approved')));
    const records = (await permissions.records(me.id)).filter((row) => row.runId === runId);
    if (['full-read', 'mode-switch'].includes(name))
      assert.equal(new Set(records.map((r) => r.callId)).size, 2);
    assert(provider.calls.length > before, 'a real model call must occur');
    report.checks.push({
      name,
      runId,
      confirmations: handled.size,
      executions: expectedEffects.length,
      modelCalls: provider.calls.length - before,
      authorizationRecords: records.length
    });
    console.log(JSON.stringify(report.checks.at(-1)));
    await ledger.settleBridgedRun(runId, {
      output: null,
      writerFence: selected.run.ownership.writerFence
    });
    await orchestrator.release(runId);
  }
  report.passed = true;
} catch (error) {
  report.errors.push(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
} finally {
  await orchestrator?.dispose();
  await bootstrap?.close();
  await provider?.close();
  await host?.close();
  await rm(root, { recursive: true, force: true });
  report.cleaned = true;
  await writeFile(join(evidence, 'report.json'), JSON.stringify(report, null, 2));
  console.log(
    JSON.stringify({
      passed: report.passed,
      cleaned: report.cleaned,
      checks: report.checks,
      errors: report.errors
    })
  );
}
