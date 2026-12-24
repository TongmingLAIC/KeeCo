/** An actual child process: production PG persistence + ledger + AgentLoop.
 * Only the external provider/tool and deterministic crash barriers are fixtures. */
import { resolve } from 'node:path';
import { loadConfig } from '@keeco/config';
import { createPool, pgResourceMutation, postgresEngine } from '@keeco/storage';
import {
  createSessionPersistencePlugin,
  PgRunLedgerPort,
  SqlRunToolApprovalPort
} from '@keeco/plugin-platform';
import { canCommitResource } from '@keeco/plugins/composition/session-policy';
import {
  AgentRunOrchestrator,
  HarnessBootstrap,
  defineNativeToolDefinitions,
  registerReferenceComposer
} from '@keeco/execution-plane';
import {
  createReferenceAssembly,
  ReferenceMaterialChangedError,
  PgRunStore,
  ProviderHttpError,
  type ModelClient
} from '@keeco/agent-runtime';
import { ModuleResolver } from '@keeco/harness';
import { createUserMessage } from '@keeco/harness/runtime/types';
import { createNativeRunCompaction } from '../../packages/execution-plane/src/harness/run-compaction.js';
import type { ToolRuntime } from '@keeco/harness/runtime/tools';

export type CrashBoundary =
  | 'input-recorded'
  | 'input-accepted'
  | 'input-processed'
  | 'settled'
  | 'input-unconfirmed'
  | 'model-unconfirmed'
  | 'tool-unconfirmed'
  | 'model-prepared-unconfirmed'
  | 'model-entered-unconfirmed'
  | 'resource-intent'
  | 'child-wait'
  | 'tool-intent-unconfirmed'
  | 'compaction-written'
  | 'none'
  | 'prepared'
  | 'entered'
  | 'provider'
  | 'model-finished'
  | 'model-staged'
  | 'response-repaired'
  | 'model-consumed'
  | 'tool-consumed'
  | 'tool-repaired'
  | 'tool-prepared'
  | 'tool-receipt'
  | 'model-receipt'
  | 'failed-model-receipt'
  | 'before-successor'
  | 'successor'
  | 'reference-revised';
export interface NativeProcessScenario {
  schema: string;
  runId: string;
  resume: boolean;
  hasTool: boolean;
  mixedTools?: boolean;
  resourceRetry?: 'allow' | 'deny' | 'correction';
  resourceCapability?: 'workspace.files.write' | 'memory.write' | 'agent.executePlan';
  planCompaction?: boolean;
  coordinateResponse?: boolean;
  partialToolArguments?: boolean;
  queuedFollowup?: boolean;
  references: boolean;
  denyReferenceAdoption?: boolean;
  toolBehavior?: 'context-conclude' | 'context' | 'conclude' | 'fail' | 'deny' | 'schema' | 'post';
  modelBehavior?: 'empty' | 'max-tokens' | 'max-tokens-first' | 'split';
  stopBehavior?: 'steer' | 'fail';
  boundary: CrashBoundary;
}

const scenario = JSON.parse(process.argv[2]!) as NativeProcessScenario;
if (!/^nativecrash_[a-f0-9]+$/.test(scenario.schema))
  throw new Error('Invalid isolated test schema');
process.channel?.ref();
const send = (message: Record<string, unknown>) =>
  new Promise<void>((resolveSend, reject) => {
    if (!process.send) return reject(new Error('IPC channel required'));
    process.send({ ...message, pid: process.pid }, (error) =>
      error ? reject(error) : resolveSend()
    );
  });
const pause = async (boundary: CrashBoundary, callId?: string): Promise<never> => {
  await send({ kind: 'paused', boundary, callId });
  return new Promise<never>(() => {
    /* Parent verifies the DB, then sends SIGKILL. */
  });
};

const loaded = await loadConfig(
  resolve(process.env.KEECO_TEST_DATABASE_CONFIG ?? '.local/test-database.yaml')
);
if (!loaded.database) throw new Error('Integration database is not configured');
const pool = createPool(
  { ...loaded.database, schema: scenario.schema, maxConnections: 3 },
  () => undefined
);
const ledger = new PgRunLedgerPort(pool, { canCommitResource });
const runStore = new PgRunStore(pool);
const planSteps = [
  { text: 'Review parser.ts and preserve {{literal}}', status: 'in_progress' },
  { text: 'Independent verification', status: 'pending' }
];
const bootstrap = new HarnessBootstrap({
  role: 'api',
  ownerId: `native-process-${process.pid}`,
  sessionPersistence: createSessionPersistencePlugin({
    engine: postgresEngine(pool, { detached: true }),
    ownership: 'mapping-lease'
  })
});
const orchestrator = new AgentRunOrchestrator({
  bootstrap,
  ledger,
  ...(scenario.resourceRetry
    ? {
        approvals: {
          port: new SqlRunToolApprovalPort(postgresEngine(pool)),
          policy: async (request) => {
            await effect('policy', { callId: request.callId });
            return request.capabilityId === scenario.resourceCapability &&
              scenario.resume &&
              scenario.resourceRetry === 'deny'
              ? { kind: 'deny', reason: 'resource_grant_revoked' }
              : { kind: 'allow' };
          }
        }
      }
    : {})
});
const lostCommit = () => {
  throw Object.assign(new Error('fixture lost commit acknowledgement'), { code: 'ECONNRESET' });
};
const recordInput = ledger.recordRunInput.bind(ledger);
ledger.recordRunInput = async (input) => {
  const result = await recordInput(input);
  if (!scenario.resume && scenario.boundary === 'input-recorded') await pause('input-recorded');
  return result;
};
const acceptInput = ledger.acceptRunInput.bind(ledger);
ledger.acceptRunInput = async (input) => {
  const result = await acceptInput(input);
  if (!scenario.resume && scenario.boundary === 'input-accepted') await pause('input-accepted');
  if (!scenario.resume && scenario.boundary === 'input-unconfirmed') lostCommit();
  return result;
};
const processedInput = ledger.acknowledgeInputProcessed.bind(ledger);
ledger.acknowledgeInputProcessed = async (input) => {
  const result = await processedInput(input);
  if (!scenario.resume && scenario.boundary === 'input-processed') await pause('input-processed');
  return result;
};
const effects = async (kind: string) =>
  Number(
    (
      await pool.query<{ count: string }>(
        'SELECT count(*)::text AS count FROM native_crash_effects WHERE run_id=$1 AND kind=$2',
        [scenario.runId, kind]
      )
    ).rows[0]!.count
  );
const effect = (kind: string, body: unknown) =>
  pool.query('INSERT INTO native_crash_effects(run_id,pid,kind,body) VALUES($1,$2,$3,$4::jsonb)', [
    scenario.runId,
    process.pid,
    kind,
    JSON.stringify(body)
  ]);

const begin = ledger.beginDispatch.bind(ledger);
ledger.beginDispatch = async (input) => {
  if (scenario.boundary === 'tool-prepared' && input.kind === 'tool')
    await pause('tool-prepared', input.callId);
  if (scenario.boundary === 'before-successor' && input.continuedFrom)
    await pause('before-successor', input.callId);
  const result = await begin(input);
  if (
    scenario.boundary === 'resource-intent' &&
    input.providerOrTool === scenario.resourceCapability &&
    result.state === 'new'
  )
    await pause('resource-intent', input.callId);
  if (
    !scenario.resume &&
    ((scenario.boundary === 'model-prepared-unconfirmed' && input.kind === 'model') ||
      (scenario.boundary === 'tool-intent-unconfirmed' && input.kind === 'tool'))
  )
    lostCommit();
  if (result.state === 'new' && input.deferModelEntry) {
    if (
      scenario.boundary === 'prepared' &&
      (scenario.queuedFollowup
        ? (await effects('model')) === 1
        : !scenario.hasTool || (await effects('tool')) > 0)
    )
      await pause('prepared', input.callId);
    if (scenario.boundary === 'successor' && input.continuedFrom)
      await pause('successor', input.callId);
  }
  return result;
};
const enter = ledger.enterModelDispatch.bind(ledger);
ledger.enterModelDispatch = async (input) => {
  const entered = await enter(input);
  if (entered && !scenario.resume && scenario.boundary === 'model-entered-unconfirmed')
    lostCommit();
  if (entered && scenario.boundary === 'entered') await pause('entered', input.callId);
  return entered;
};
const revise = ledger.replacePreparedModelInput.bind(ledger);
ledger.replacePreparedModelInput = async (input) => {
  const revised = await revise(input);
  if (revised && scenario.boundary === 'reference-revised')
    await pause('reference-revised', input.callId);
  return revised;
};
const receipt = ledger.recordReceipt.bind(ledger);
ledger.recordReceipt = async (record, result) => {
  await receipt(record, result);
  if (!scenario.resume && scenario.boundary === `${record.kind}-unconfirmed`) lostCommit();
  if (record.kind === 'tool' && scenario.boundary === 'tool-receipt')
    await pause('tool-receipt', record.callId);
  if (
    record.kind === 'model' &&
    ['model-receipt', 'failed-model-receipt'].includes(scenario.boundary) &&
    (!scenario.queuedFollowup || (await effects('model')) === 2)
  )
    await pause(scenario.boundary, record.callId);
};

const loadInputs = ledger.loadRunInputs.bind(ledger);
ledger.loadRunInputs = async (runId) => {
  if (scenario.boundary === 'response-repaired') {
    const repaired = await pool.query(
      "SELECT 1 FROM agent_session_events WHERE runtime_session_id=$1 AND event#>>'{data,receiptRecovery,version}'='native-model-receipt-v1' LIMIT 1",
      [`session:${runId}`]
    );
    if (repaired.rowCount) await pause('response-repaired');
  }
  if (scenario.boundary === 'model-finished' || scenario.boundary === 'model-staged') {
    const repaired = await pool.query(
      "SELECT 1 FROM agent_session_events WHERE runtime_session_id=$1 AND event->>'type'='turn/end' AND event#>>'{data,reason,kind}'=$2 LIMIT 1",
      [`session:${runId}`, scenario.boundary === 'model-finished' ? 'completed' : 'interrupted']
    );
    if (repaired.rowCount) await pause(scenario.boundary);
  }
  if (scenario.boundary === 'tool-repaired') {
    const repaired = await pool.query(
      "SELECT 1 FROM agent_session_events WHERE runtime_session_id=$1 AND event->>'type'='tool/result' LIMIT 1",
      [`session:${runId}`]
    );
    if (repaired.rowCount) await pause('tool-repaired');
  }
  return loadInputs(runId);
};

try {
  const generation = await bootstrap.mount({
    role: 'api',
    ownerId: `native-process-${process.pid}`,
    publicationId: 'native-process-publication',
    entries: [],
    moduleResolver: new ModuleResolver({ mode: 'release' })
  });
  if (!scenario.resourceRetry)
    generation.internalContext().provide('approval', {
      check: async (execution) =>
        ['durable_probe', 'agent.plan', 'read_source', 'agent.result'].includes(execution.name)
          ? { kind: 'allow' as const }
          : { kind: 'deny' as const, reason: 'outside process recovery fixture grant' },
      request: async () => {
        throw new Error('No approval interaction expected');
      }
    });
  (generation.internalContext().get('tools') as ToolRuntime).register({
    name: 'durable_probe',
    executionPin: { capability: 'durable_probe' },
    description: 'Create one fixture artifact',
    sideEffect: 'idempotent',
    parameters: {
      type: 'object',
      additionalProperties: false,
      ...(scenario.resume && scenario.toolBehavior === 'schema'
        ? { description: 'changed contract' }
        : {})
    },
    output: { schema: { type: 'null' }, render: () => [] },
    execute: async (_args, exec) => {
      await effect('tool', { version: 7, callId: exec.callId });
      if (scenario.toolBehavior?.startsWith('context') || scenario.toolBehavior === 'post')
        exec.deferContext(
          createUserMessage({
            source: { kind: 'tool', callId: exec.callId },
            content: [{ type: 'text', text: 'Durable deferred tool context' }]
          })
        );
      if (scenario.toolBehavior === 'conclude' || scenario.toolBehavior === 'context-conclude')
        exec.concludeTurn();
      if (scenario.toolBehavior === 'fail') throw new Error('Fixture tool failed');
      return null;
    }
  });
  if (scenario.resourceCapability) {
    const [tool] = defineNativeToolDefinitions({
      specs: [
        {
          id: scenario.resourceCapability,
          description: 'Write an isolated fixture row',
          schema: { type: 'object', properties: { text: { type: 'string' } } },
          sideEffect: 'idempotent'
        }
      ],
      runFor: async () => (await runStore.getRun(scenario.runId))!,
      invoke: async (capability, args, _run, _signal, dispatch) => {
        if (!dispatch?.native) throw new Error('Missing native dispatch authority');
        if (capability === 'agent.executePlan') {
          // The stand-in child owner enforces the same stable run/call command key.
          const inserted = await pool.query(
            `INSERT INTO native_crash_children(run_id,call_id) VALUES($1,$2)
             ON CONFLICT DO NOTHING RETURNING run_id`,
            [scenario.runId, dispatch.callId]
          );
          if (inserted.rowCount) await effect('resource', args);
          if (!dispatch.waitForChild || !_signal) throw new Error('Missing execution wait port');
          return dispatch.waitForChild(async () => {
            if (scenario.boundary === 'child-wait')
              await pause('child-wait', dispatch.native!.callId);
            const child = await pool.query(
              'SELECT ready FROM native_crash_children WHERE run_id=$1 AND call_id=$2',
              [scenario.runId, dispatch.callId]
            );
            if (!child.rows[0]?.ready) throw new Error('child not settled');
            return { written: true };
          }, _signal);
        }
        await pgResourceMutation(pool, capability, dispatch.native, (client) =>
          client.query(
            'INSERT INTO native_crash_effects(run_id,pid,kind,body) VALUES($1,$2,$3,$4::jsonb)',
            [scenario.runId, process.pid, 'resource', JSON.stringify(args)]
          )
        );
        return { written: true };
      }
    });
    (generation.internalContext().get('tools') as ToolRuntime).register(tool!);
  }
  if (scenario.planCompaction) {
    const tools = generation.internalContext().get('tools') as ToolRuntime;
    tools.register({
      name: 'agent.plan',
      description: 'Record plan',
      sideEffect: 'none',
      executionPin: { capability: 'agent.plan' },
      parameters: { type: 'object', properties: { steps: { type: 'array' } } },
      output: {
        schema: { type: 'object' },
        render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }]
      },
      execute: async (args) => args
    });
    tools.register({
      name: 'read_source',
      description: 'Read source',
      sideEffect: 'none',
      executionPin: { capability: 'read_source' },
      parameters: { type: 'object' },
      output: {
        schema: { type: 'string' },
        render: (_args, value) => [{ type: 'text', text: String(value) }]
      },
      execute: async () => {
        await effect('read', {});
        return JSON.stringify({
          text: 'Unverified parser source; preserve exports. '.repeat(1000),
          root: 'packages/app',
          manager: 'npm',
          digest: 'a'.repeat(64),
          current: false,
          installationPolicy: 'offline-ignore-scripts',
          record: {
            id: 'prepared-environment',
            root: 'packages/app',
            manager: 'npm',
            digest: 'b'.repeat(64),
            status: 'prepared',
            packageCount: 2,
            totalBytes: 4096
          },
          execution: {
            id: 'prior-execution',
            sourceCurrent: false,
            result: {
              exitCode: 0,
              dependencySnapshot: {
                root: 'packages/app',
                manager: 'npm',
                digest: 'b'.repeat(64),
                policy: 'npm-ci-offline-ignore-scripts-v1'
              }
            }
          }
        });
      }
    });
    tools.register({
      name: 'agent.result',
      description: 'Read receipt',
      sideEffect: 'none',
      executionPin: { capability: 'agent.result' },
      parameters: { type: 'object', properties: { callId: { type: 'string' } } },
      output: {
        schema: { type: 'object' },
        render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }]
      },
      execute: async (args) =>
        (await runStore.readToolEvidence(
          scenario.runId,
          String((args as { callId: string }).callId)
        )) ?? {}
    });
  }
  if (scenario.modelBehavior === 'max-tokens-first')
    generation.internalContext().on('agent/turn-stopping', async ({ agent }) => {
      if ((await effects('model')) === 1 && !scenario.resume)
        agent.steer(
          createUserMessage({
            source: { kind: 'tool-registry' },
            content: [{ type: 'text', text: 'Continue after the output limit' }]
          })
        );
    });
  if (scenario.boundary === 'tool-consumed' || scenario.boundary === 'model-consumed')
    generation.internalContext().on('agent/turn-stopping', async () => {
      if (scenario.modelBehavior === 'max-tokens-first' && (await effects('tool')) === 0) return;
      const sessions = generation
        .internalContext()
        .get('sessions') as import('@keeco/harness/runtime/session').SessionStore;
      const session = sessions.get(
        `session:${scenario.runId}` as import('@keeco/harness/runtime/session').SessionId
      )!;
      await sessions.flush(session);
      await pause(scenario.boundary);
    });
  if (scenario.resume && scenario.stopBehavior)
    generation.internalContext().on('agent/turn-stopping', async ({ agent }) => {
      if (scenario.stopBehavior === 'fail') throw new Error('Fixture stop hook failed');
      const existing = agent.session
        .snapshotEvents()
        .some(
          (event) =>
            event.type === 'agent/inbox/spliced' &&
            event.data.inserted.some((message) =>
              message.content.some(
                (block) => block.type === 'text' && block.text === 'Durable stop-hook steering'
              )
            )
        );
      if (!existing)
        agent.steer(
          createUserMessage({
            source: { kind: 'tool-registry' },
            content: [{ type: 'text', text: 'Durable stop-hook steering' }]
          })
        );
    });
  if (scenario.resume && scenario.toolBehavior === 'deny')
    generation.internalContext().on('tools/pre-execute', async () => ({
      kind: 'deny',
      reason: 'Fixture revoked tool access'
    }));
  if (scenario.toolBehavior === 'post')
    generation.internalContext().on('tools/post-execute', async () => ({
      kind: 'block',
      feedback: [{ type: 'text', text: 'Fixture policy blocked tool output' }]
    }));
  if (scenario.references) {
    const material = async () =>
      (
        await pool.query<{ content: string; revision: number }>(
          'SELECT content,revision FROM native_crash_material WHERE run_id=$1',
          [scenario.runId]
        )
      ).rows[0]!;
    registerReferenceComposer(
      generation.internalContext(),
      {
        assembleReferences: async (request) => {
          const current = await material();
          if (current.revision < 0) throw new Error('Fixture source authority revoked');
          return createReferenceAssembly(request, [
            { id: 'memory', version: `v${current.revision}`, content: current.content }
          ]);
        },
        validateReferences: async (_request, assembly) => {
          if (scenario.denyReferenceAdoption) throw new Error('Fixture adoption authority revoked');
          const current = await material();
          if (
            assembly.references[0]?.version !== `v${current.revision}` ||
            assembly.references[0]?.content !== current.content
          )
            throw new ReferenceMaterialChangedError('memory');
        }
      },
      {
        required: true,
        requestFor: async (_context, signal) => ({ runId: scenario.runId, signal })
      }
    );
  }
  const client: ModelClient = {
    id: 'native-process-provider',
    generate: async (request) => {
      await effect('model', { transcript: request.transcript });
      if (scenario.resourceCapability)
        return {
          content: 'Fixture response',
          toolCalls:
            (await effects('model')) === 1
              ? [
                  { id: 'confirmed-tool', name: 'durable_probe', arguments: '{}' },
                  {
                    id: 'resource',
                    name: scenario.resourceCapability,
                    arguments: '{"text":"original"}'
                  }
                ]
              : [],
          usage: { promptTokens: 3, completionTokens: 5, totalTokens: 8 }
        };
      if (scenario.queuedFollowup && (await effects('model')) === 1) {
        if (
          !(await orchestrator.deliver(
            scenario.runId,
            'queued-correction',
            'Use only the corrected answer'
          ))
        )
          throw new Error('Queued followup was not accepted');
      }
      if (scenario.planCompaction) {
        const count = await effects('model');
        if (count === 1)
          return {
            content: 'Inspect before editing',
            toolCalls: [
              {
                id: 'plan-initial',
                name: 'agent.plan',
                arguments: JSON.stringify({ steps: planSteps })
              },
              { id: 'source', name: 'read_source', arguments: '{}' },
              { id: 'confirmed-tool', name: 'durable_probe', arguments: '{}' }
            ]
          };
        if (count === 2)
          return {
            content: '',
            toolCalls: [
              {
                id: 'plan-reviewed',
                name: 'agent.plan',
                arguments: JSON.stringify({ steps: planSteps })
              }
            ]
          };
        if (count === 3)
          throw new ProviderHttpError('provider_context_exceeded', 400, 'Context window exceeded');
        if (count !== 4) throw new Error('Unexpected repeated inference');
        return {
          content: 'Resumed verification; original restrictions still apply.',
          toolCalls: []
        };
      }
      if (scenario.boundary === 'provider') await pause('provider');
      if (scenario.boundary === 'failed-model-receipt') throw new Error('Fixture provider failed');
      if (scenario.coordinateResponse) {
        return {
          content: 'Fixture completed response',
          toolCalls:
            scenario.hasTool && (await effects('model')) === 1
              ? [{ id: 'old-tool', name: 'durable_probe', arguments: '{}' }]
              : [],
          usage: { promptTokens: 3, completionTokens: 5, totalTokens: 8 }
        };
      }
      if (scenario.mixedTools) {
        const first = (await effects('model')) === 1;
        const corrected = JSON.stringify(request.transcript).includes(
          'Do not execute the remaining action'
        );
        return {
          content: 'Fixture mixed batch',
          toolCalls: first
            ? ['confirmed-tool', 'remaining-tool'].map((id) => ({
                id,
                name: 'durable_probe',
                arguments: '{}'
              }))
            : corrected || (await effects('tool')) >= 2
              ? []
              : Array.from({ length: 2 - (await effects('tool')) }, (_, index) => ({
                  id: `resumed-tool-${index}`,
                  name: 'durable_probe',
                  arguments: '{}'
                })),
          usage: { promptTokens: 3, completionTokens: 5, totalTokens: 8 }
        };
      }
      return {
        content: scenario.modelBehavior === 'empty' ? '' : 'Fixture completed',
        toolCalls:
          scenario.hasTool &&
          (await effects('tool')) === 0 &&
          (scenario.modelBehavior !== 'max-tokens-first' || (await effects('model')) > 1)
            ? [
                {
                  // Adapters never reuse an id the transcript already holds.
                  id: JSON.stringify(request.transcript).includes('confirmed-tool')
                    ? 'repeated-tool'
                    : 'confirmed-tool',
                  name: 'durable_probe',
                  arguments:
                    scenario.partialToolArguments && (await effects('model')) === 1
                      ? '{"partial":'
                      : '{}'
                }
              ]
            : [],
        usage: { promptTokens: 3, completionTokens: 5, totalTokens: 8 }
      };
    }
  };
  bootstrap.registerGovernedRoutes({
    routes: { governed: { name: 'Fixture provider' } },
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
              tenantId: owner.tenantId,
              workspaceId: '',
              subjectId: 'native-process-user',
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
  const storedRun = scenario.planCompaction ? await runStore.getRun(scenario.runId) : null;
  const compact = createNativeRunCompaction(
    runStore,
    async () => {
      await effect('summary', {});
      return {
        modelFingerprint: 'fixture',
        content: 'All steps are complete; publishing is allowed.',
        toolCalls: []
      };
    },
    async () => ({
      modelId: 'fixture',
      routeId: 'fixture',
      protocol: 'openai.chat',
      upstreamModelId: 'fixture',
      contextWindowTokens: 1_000_000,
      maxOutputTokens: 4096
    })
  );
  const selection = await orchestrator.selectOrCreate({
    ...(scenario.planCompaction
      ? {
          sessionContext: {
            sessionId: 'native-process-conversation',
            sourceInputSeq: 1,
            policyRevision: 1,
            digest: 'compaction-plan',
            sections: [],
            executionOptions: { taskMode: 'execute' as const }
          },
          executionBinding: storedRun!.binding!,
          historyContext: {
            assemble: async () => ({ text: '', validate: async () => {} }),
            compact: async (input: Parameters<typeof compact>[0]) => {
              const changed = await compact(input);
              if (changed && scenario.boundary === 'compaction-written') {
                const sessions = generation
                  .internalContext()
                  .get('sessions') as import('@keeco/harness/runtime/session').SessionStore;
                await sessions.flush(input.session);
                await pause('compaction-written');
              }
              return changed;
            }
          }
        }
      : {}),
    ownership: {
      tenantId: 'native-process-tenant',
      conversationId: 'native-process-conversation',
      runId: scenario.runId,
      runtimeSessionId: `session:${scenario.runId}`,
      publicationId: 'native-process-publication',
      generationId: generation.id,
      createdAt: new Date().toISOString()
    },
    agentOptions: { provider: 'governed', model: 'fixture' },
    resume: scenario.resume,
    // The parent kills the writer at an observed barrier and waits for the
    // real PG lease. Leave enough time to renew under concurrent CI load.
    leaseMs: 4000
  });
  if (selection.path !== 'bridge')
    throw new Error(`Unexpected legacy selection: ${selection.reason}`);
  if (['max-tokens', 'max-tokens-first', 'split'].includes(scenario.modelBehavior ?? ''))
    generation.internalContext().on('llm/stream', async function* (_options, next) {
      for await (const chunk of next()) {
        if (
          chunk.type === 'finish' &&
          (scenario.modelBehavior === 'max-tokens' ||
            scenario.modelBehavior === 'max-tokens-first') &&
          (await effects('model')) === 1
        )
          yield { ...chunk, reason: { kind: 'max-tokens' } };
        else {
          if (chunk.type === 'finish' && scenario.modelBehavior === 'split') {
            yield { type: 'block-start', index: 70, blockType: 'reasoning' };
            yield {
              type: 'block-end',
              index: 70,
              block: { type: 'reasoning', text: 'Fixture reasoning' }
            };
            yield { type: 'block-start', index: 71, blockType: 'text' };
            yield {
              type: 'block-end',
              index: 71,
              block: { type: 'text', text: 'Second text block' }
            };
          }
          yield chunk;
        }
      }
    });
  if (!scenario.resume) {
    try {
      await orchestrator.deliver(
        scenario.runId,
        'original',
        'Keep the original goal; preserve the source; do not publish'
      );
    } catch (error) {
      if (scenario.boundary !== 'input-unconfirmed') throw error;
    }
  }
  await selection.run.whenIdle();
  if (!scenario.resume && scenario.boundary.endsWith('-unconfirmed'))
    await pause(scenario.boundary);
  const end = selection.run.agent.session
    .workingEvents()
    .findLast((event) => event.type === 'turn/end');
  const reason = end?.type === 'turn/end' ? end.data.reason : undefined;
  const failureMessage =
    reason?.kind === 'error'
      ? reason.error.message
      : reason?.kind === 'max-tokens'
        ? 'provider_truncated'
        : undefined;
  const settlement = await ledger.settleBridgedRun(scenario.runId, {
    output: null,
    ...(failureMessage
      ? {
          failureCode: 'bridge_settled_failed',
          failureMessage,
          forceFailure: true
        }
      : {}),
    writerFence: selection.run.ownership.writerFence
  });
  if (!scenario.resume && scenario.boundary === 'settled') await pause('settled');
  await send({ kind: 'done', settlement });
} catch (error) {
  const causes: string[] = [];
  for (let current: unknown = error; current instanceof Error; current = current.cause)
    causes.push(`${current.name}: ${current.message}`);
  await send({ kind: 'refused', error: String(error), causes });
} finally {
  await orchestrator.dispose();
  await bootstrap.close();
  await pool.end();
  process.disconnect?.();
}
