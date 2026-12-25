/** Real provider only. Faults affect persistence, cleanup or approval composition, never model output. */
import { resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { loadConfig } from '@keeco/config';
import { createPool, postgresEngine } from '@keeco/storage';
import { newEntityId } from '@keeco/ids';
import {
  PgRunLedgerPort,
  SqlRunToolApprovalPort,
  createSessionPersistencePlugin
} from '@keeco/plugin-platform';
import { canCommitResource } from '@keeco/plugins/composition/session-policy';
import {
  HarnessBootstrap,
  AgentRunOrchestrator,
  CapabilityPermissions,
  createRunToolApprovalPolicy,
  createSessionToolApprovalPolicy
} from '@keeco/execution-plane';
import { OpenAIChatModelAdapter } from '@keeco/model-adapters';
import { ModuleResolver } from '@keeco/harness';
import { PgRunStore, type ModelClient } from '@keeco/agent-runtime';
import type { ToolRuntime } from '@keeco/harness/runtime/tools';
import { approvalProvider } from '@keeco/plugins/composition/approval-policy';

const permissionControl = approvalProvider()?.policy;
if (!permissionControl) throw new Error('approval_policy_unavailable');

export interface RealScenario {
  schema: string;
  runId: string;
  tenantId: string;
  conversationId: string;
  publicationId: string;
  accountId: string;
  inputId: string;
  followupId: string;
  resume: boolean;
  fault: string;
}
const s = JSON.parse(process.argv[2]!) as RealScenario;
const converge =
  [
    'settlement-retry',
    'release-retry',
    'budget-limit',
    'deadline-limit',
    'approval-policy-unavailable'
  ].includes(s.fault) ||
  (s.resume && ['model-entry-exhausted', 'tool-intent-exhausted'].includes(s.fault));
if (!/^harnessreal_[a-f0-9]+$/.test(s.schema)) throw new Error('isolated_schema_required');
const baseUrl = process.env.HARNESS_REAL_BASE_URL;
const modelId = process.env.HARNESS_REAL_MODEL_ID;
const apiKey = process.env.HARNESS_REAL_RELAY_KEY;
if (!baseUrl || !modelId || !apiKey) throw new Error('real_provider_required');
const send = (value: object) =>
  new Promise<void>((done, reject) => {
    if (!process.send) return reject(new Error('IPC_required'));
    process.send(value, (error) => (error ? reject(error) : done()));
  });
process.channel?.ref();
async function barrier(): Promise<never> {
  await send({ kind: 'paused', fault: s.fault });
  return new Promise<never>(() => {});
}
const lost = () => {
  throw Object.assign(new Error('acknowledgement_lost_after_commit'), { code: 'ECONNRESET' });
};
const loaded = await loadConfig(resolve('.local/test-database.yaml'));
if (!loaded.database) throw new Error('isolated_database_required');
const pool = createPool(
  { ...loaded.database, schema: s.schema, maxConnections: 3 },
  () => undefined
);
const ledger = new PgRunLedgerPort(pool, { canCommitResource });
const runStore = new PgRunStore(pool);
let cancellation: Promise<unknown> | undefined;
const bootstrap = new HarnessBootstrap({
  role: 'api',
  ownerId: newEntityId(),
  sessionPersistence: createSessionPersistencePlugin({
    engine: postgresEngine(pool, { detached: true }),
    ownership: 'mapping-lease'
  })
});
const orchestrator = new AgentRunOrchestrator({
  bootstrap,
  ledger,
  approvals: {
    port: new SqlRunToolApprovalPort(postgresEngine(pool)),
    // Only the isolated run's own evidence table is a session-owned effect.
    ...(s.fault === 'approval-policy-unavailable'
      ? {}
      : {
          policy: createRunToolApprovalPolicy(
            runStore,
            createSessionToolApprovalPolicy({
              runs: runStore,
              engine: postgresEngine(pool, { detached: true }),
              sessionOwnedTools: () => ['record_check'],
              permissions: new CapabilityPermissions(pool)
            }),
            undefined,
            permissionControl
          )
        })
  }
});
const effect = async (kind: string, body: object = {}) => {
  await pool.query(
    'INSERT INTO harness_real_effects(id,run_id,kind,body) VALUES($1,$2,$3,$4::jsonb)',
    [newEntityId(), s.runId, kind, JSON.stringify(body)]
  );
};
const counts = new Map<string, number>();
async function fault(name: string) {
  if (s.resume) return;
  const n = (counts.get(name) ?? 0) + 1;
  counts.set(name, n);
  if (s.fault === name) await barrier();
  if (s.fault === name + '-once' && n === 1) lost();
  if (s.fault === name + '-exhausted') lost();
}
const accept = ledger.acceptRunInput.bind(ledger);
ledger.acceptRunInput = async (input) => {
  const r = await accept(input);
  await fault('input');
  return r;
};
let cancelRun: (() => void) | undefined;
const receipt = ledger.recordReceipt.bind(ledger);
ledger.recordReceipt = async (input, value) => {
  await receipt(input, value);
  if (s.fault === 'deadline-limit' && input.kind === 'model')
    await pool.query(
      "UPDATE agent_runs SET budget=jsonb_set(budget,'{runDeadlineMs}','1'::jsonb) WHERE id=$1",
      [s.runId]
    );
  await fault(input.kind + '-receipt');
  if (!s.resume && s.fault === 'cancel-tool-receipt' && input.kind === 'tool') {
    await runStore.cancelRun(s.runId, new Date());
    cancelRun?.();
  }
};
const begin = ledger.beginDispatch.bind(ledger);
ledger.beginDispatch = async (input) => {
  const r = await begin(input);
  await fault(input.kind + '-intent');
  return r;
};
const enter = ledger.enterModelDispatch.bind(ledger);
ledger.enterModelDispatch = async (input) => {
  const r = await enter(input);
  await fault('model-entry');
  return r;
};
const processed = ledger.acknowledgeInputProcessed.bind(ledger);
ledger.acknowledgeInputProcessed = async (input) => {
  const r = await processed(input);
  await fault('processed');
  return r;
};
try {
  const generation = await bootstrap.mount({
    role: 'api',
    ownerId: newEntityId(),
    publicationId: s.publicationId,
    entries: [],
    moduleResolver: new ModuleResolver({ mode: 'release' })
  });
  (generation.internalContext().get('tools') as ToolRuntime).register({
    name: 'record_check',
    description:
      'Record one real isolated database check. Call once per original user request, never again if a successful result already exists.',
    executionPin: { capability: 'record_check' },
    sideEffect: 'idempotent',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    output: {
      schema: { type: 'string' },
      render: (_args, value) => [{ type: 'text', text: String(value) }]
    },
    execute: async (_args, exec) => {
      await effect('tool', { callId: exec.callId });
      return 'CHECK_RECORDED';
    }
  });
  const upstream = new OpenAIChatModelAdapter({
    baseUrl,
    apiKey,
    model: modelId,
    requestedOutputTokens: 2048
  });
  let calls = 0;
  const client: ModelClient = {
    id: 'authorized-real-gateway',
    generate: async (request) => {
      calls++;
      if (calls > 6) throw new Error('acceptance_unexpected_model_loop');
      await effect('model', { callId: request.invocation?.callId });
      const result = upstream.generate({
        ...request,
        onDelta: (delta) => {
          request.onDelta?.(delta);
          if (
            s.fault === 'cancel-inflight' &&
            !cancellation &&
            (delta.text || delta.reasoning || delta.toolCall)
          ) {
            cancellation = runStore.cancelRun(s.runId, new Date()).then(() => cancelRun?.());
          }
        }
      });
      if (!s.resume && s.fault === 'followup' && calls === 1) {
        if (
          !(await orchestrator.deliver(
            s.runId,
            s.followupId,
            '补充要求：最终答复包含 FOLLOWUP_OK。不要重复调用已经成功的 record_check。'
          ))
        )
          throw new Error('followup_rejected');
      }
      return result;
    }
  };
  bootstrap.registerGovernedRoutes({
    routes: { governed: { name: 'Authorized real gateway' } },
    clientFor: () => client,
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
              tenantId: s.tenantId,
              workspaceId: '',
              subjectId: s.accountId,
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
  let settlementAttempts = 0;
  let watchedSettlement: Awaited<ReturnType<typeof ledger.settleBridgedRun>> | undefined;
  const selection = await orchestrator.selectOrCreate(
    {
      ownership: {
        tenantId: s.tenantId,
        conversationId: s.conversationId,
        runId: s.runId,
        runtimeSessionId: `session:${s.runId}`,
        publicationId: s.publicationId,
        generationId: generation.id,
        createdAt: new Date().toISOString()
      },
      agentOptions: { provider: 'governed', model: modelId },
      resume: s.resume,
      leaseMs: 1500
    },
    converge
      ? async (runId, context) => {
          settlementAttempts++;
          if (s.fault === 'settlement-retry' && settlementAttempts <= 5) lost();
          const result = await ledger.settleBridgedRun(runId, {
            output: null,
            writerFence: context.writerFence,
            ...(context.controlFailure
              ? { forceFailure: true, failureMessage: context.controlFailure }
              : {})
          });
          if (!result.settled && result.blocked !== 'run-not-running')
            throw new Error('settlement_blocked:' + result.blocked);
          watchedSettlement = result;
        }
      : undefined
  );
  if (selection.path !== 'bridge') throw new Error('native_harness_required');
  let releaseAttempts = 0;
  if (s.fault === 'release-retry') {
    const dispose = selection.run.dispose.bind(selection.run);
    selection.run.dispose = async () => {
      releaseAttempts++;
      if (releaseAttempts === 1) throw new Error('isolated_disposal_failure');
      await dispose();
    };
  }
  cancelRun = () => selection.run.cancel();
  if (!s.resume) {
    try {
      await orchestrator.deliver(
        s.runId,
        s.inputId,
        s.fault === 'cancel-inflight'
          ? '不调用工具。请用中文详细介绍计算机发展历史，分100段输出，不要省略。'
          : '这是隔离的真实模型可靠性验收。请调用 record_check 工具且只调用一次，成功后只回答 REAL_HARNESS_OK。若历史已有该工具成功回执，直接回答，不要重复调用。'
      );
    } catch (error) {
      if (!s.fault.endsWith('-exhausted')) throw error;
    }
  }
  await selection.run.whenIdle();
  await cancellation;
  if (
    !s.resume &&
    (s.fault.endsWith('-exhausted') || ['cancel-tool-receipt', 'cancel-inflight'].includes(s.fault))
  )
    await barrier();
  if (converge) {
    const deadline = Date.now() + 110000;
    while (!watchedSettlement && Date.now() < deadline) {
      if ((await runStore.getRun(s.runId))?.status === 'failed')
        watchedSettlement = { settled: true, outcome: 'failed' };
      else await delay(100);
    }
    if (!watchedSettlement) throw new Error('settlement_retry_timeout');
    if (s.fault === 'release-retry') {
      const releasedBy = Date.now() + 10000;
      while (orchestrator.bridgedRunIds().includes(s.runId) && Date.now() < releasedBy)
        await delay(100);
      if (orchestrator.bridgedRunIds().includes(s.runId)) throw new Error('release_retry_timeout');
      if (releaseAttempts !== 2) throw new Error('unexpected_release_attempts:' + releaseAttempts);
    }
    await send({ kind: 'done', settled: watchedSettlement, settlementAttempts, releaseAttempts });
  }
  // Replayed input identities must not initiate any additional inference.
  if (s.fault === 'followup') {
    await orchestrator.deliver(
      s.runId,
      s.inputId,
      '这是隔离的真实模型可靠性验收。请调用 record_check 工具且只调用一次，成功后只回答 REAL_HARNESS_OK。若历史已有该工具成功回执，直接回答，不要重复调用。'
    );
    await orchestrator.deliver(
      s.runId,
      s.followupId,
      '补充要求：最终答复包含 FOLLOWUP_OK。不要重复调用已经成功的 record_check。'
    );
    await selection.run.whenIdle();
  }
  if (!converge) {
    const settled = await ledger.settleBridgedRun(s.runId, {
      output: null,
      writerFence: selection.run.ownership.writerFence
    });
    await fault('settled');
    await send({ kind: 'done', settled, faultCounts: Object.fromEntries(counts) });
  }
} catch (error) {
  await send({ kind: 'refused', error: error instanceof Error ? error.message : 'unknown' });
} finally {
  await orchestrator.dispose();
  await bootstrap.close();
  await pool.end();
  process.disconnect?.();
}
