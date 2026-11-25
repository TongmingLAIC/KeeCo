import type { ContextPolicyService } from '@keeco/harness';
import { configureMobileMemoryRuntime } from './harness-memory.js';
import type {
  ResourceMemoryProvider,
  MemoryCommands,
  MemoryWritePolicySource
} from '@keeco/plugins/memory/portable';
import type { MemoryCallReader } from '@keeco/execution-plane/memory-portable';
import type { SessionModelMessages } from '@keeco/execution-plane/portable';
import { newEntityId } from '@keeco/ids';
import { HarnessHost } from '@keeco/harness/core';
import { installPortableRuntimePlatform } from '@keeco/harness/platform-portable';
import { agentContextPlugin, type AgentContextService } from '@keeco/agent-context';
import { z } from 'zod';
import type { ModelClient, ExecutionInstructionProvider } from '@keeco/agent-runtime/portable';
import type { BuiltinToolContribution } from '@keeco/plugins/catalog';
import { permissionControl } from '@keeco/plugins/permission-control';
import {
  createSessionPersistencePlugin,
  exclusiveFileSessionPersistence,
  HumanDecisions,
  SqlRunToolApprovalPort,
  type LocalRunLedger
} from '@keeco/plugin-platform/harness-portable';
import {
  AgentRunOrchestrator,
  createBridgedRunRouter,
  GovernedLlmAdapter,
  catalogInvocationResolver,
  boundModelToAgentOptions,
  defineNativeToolDefinitions,
  nativeSessionHistoryContext,
  nativeCurrentRunContext,
  createRunToolApprovalPolicyCore,
  recordSessionDecisions,
  type CapabilityPermissions,
  type SystemCapabilityCatalog
} from '@keeco/execution-plane/harness-portable';
import {
  createSessionModelReceiptProjector,
  createPersonalLocalSessionPreviewPort,
  SESSION_INTERNAL_TOOLS,
  type PortableSessionTools
} from '@keeco/execution-plane/portable';
import type { SessionPreviewFrame } from '@keeco/contracts';
import type { StorageEngine } from '@keeco/storage/driver';
import type { MobileSqliteDriver } from './sqlite-driver.js';
import type { TrustedSessionStores } from './trusted-session-entries.js';

/** Same runtime and durable owners as desktop, with preinstalled contributions only. */
export interface MobileHarnessRuntime {
  orchestrator: AgentRunOrchestrator;
  router: ReturnType<typeof createBridgedRunRouter>;
  approvals: SqlRunToolApprovalPort;
  decisions: HumanDecisions;
  memoryCalls?: MemoryCallReader | undefined;
  memorySelection?: Pick<ContextPolicyService, 'select'> | undefined;
  close(): Promise<void>;
}
export async function openMobileHarness(input: {
  driver: MobileSqliteDriver;
  stores: TrustedSessionStores;
  ledger: LocalRunLedger;
  /** The engine over `driver`. */
  engine: StorageEngine;
  client: ModelClient;
  instructions: ExecutionInstructionProvider;
  tools: readonly BuiltinToolContribution[];
  target: PortableSessionTools;
  publish(frame: SessionPreviewFrame): void;
  now(): number;
  permissions: CapabilityPermissions;
  capabilityCatalog: SystemCapabilityCatalog;
  messages: SessionModelMessages;
  memory?: (ResourceMemoryProvider & MemoryCommands & MemoryWritePolicySource) | undefined;
  onUnhandledRejection?: (() => void) | undefined;
}): Promise<MobileHarnessRuntime> {
  installPortableRuntimePlatform(
    input.onUnhandledRejection ? { onUnhandledRejection: input.onUnhandledRejection } : {}
  );
  // A host-owned publication remains stable across restart, so unfinished runs
  // are recovered by the same publication rather than silently changing loops.
  await input.driver.transaction([
    {
      sql: `CREATE TABLE IF NOT EXISTS mobile_harness_publications (revision TEXT PRIMARY KEY, publication_id TEXT NOT NULL)`
    }
  ]);
  const revision = 'shared-harness-v1';
  await input.driver.query('INSERT OR IGNORE INTO mobile_harness_publications VALUES (?,?)', [
    revision,
    newEntityId()
  ]);
  const publication = (
    await input.driver.query(
      'SELECT publication_id FROM mobile_harness_publications WHERE revision=?',
      [revision]
    )
  ).rows[0];
  if (!publication) throw new Error('harness_publication_unavailable');
  const host = new HarnessHost();
  const decisions = new HumanDecisions(
    input.engine,
    input.stores.runs,
    () => new Date(input.now()),
    'local-owner',
    input.driver
  );
  await decisions.initialize();
  const approvals = new SqlRunToolApprovalPort(input.engine);
  const generation = await host.prepare({
    publicationId: String(publication.publication_id),
    entries: [],
    moduleResolver: {
      import: async () => {
        throw new Error('mobile_dynamic_module_unavailable');
      },
      list: () => []
    },
    sessionPersistence: createSessionPersistencePlugin(
      exclusiveFileSessionPersistence(input.driver)
    ),
    hostServices: [
      {
        name: 'mobile-context-owner',
        apply: async (context) => {
          await context.plugin(agentContextPlugin, {});
        }
      }
    ]
  });
  const ctx = generation.internalContext();
  const composer = ctx.get('agentContext') as AgentContextService;
  if (!composer) {
    await host.close();
    throw new Error('harness_context_unavailable');
  }
  const memoryRuntime = input.memory
    ? await configureMobileMemoryRuntime({
        context: ctx,
        composer,
        provider: input.memory,
        stores: input.stores,
        messages: input.messages,
        ledger: input.ledger,
        driver: input.driver
      })
    : undefined;
  ctx.decision.registerProvider(decisions.provider);
  const invocation = catalogInvocationResolver({
    ledger: input.ledger,
    runs: { loadRunBinding: (id) => input.stores.runs.getRun(id) }
  });
  const registeredRoutes = new Set<string>();
  const definitions = defineNativeToolDefinitions({
    specs: input.tools.map((tool) => ({
      id: tool.id,
      description: tool.description,
      schema: z.toJSONSchema(tool.schema, { io: 'input' }),
      sideEffect: tool.sideEffect ?? 'none',
      ...(input.target.describeCapability(tool.id)?.display
        ? { display: input.target.describeCapability(tool.id)!.display }
        : {})
    })),
    runFor: async (request) => {
      request.signal.throwIfAborted();
      const mapping = request.runtimeSessionId
        ? await input.ledger.resolveRunForSession(request.runtimeSessionId)
        : null;
      const run = mapping ? await input.stores.runs.getRun(mapping.runId) : null;
      if (!run?.binding || run.status !== 'running' || run.barrier.active)
        throw new Error('native_run_context_required');
      if (run.input.sessionContext && !(await input.stores.runs.revalidateSessionRun?.(run.id))?.ok)
        throw new Error('session_authorization_revoked');
      request.signal.throwIfAborted();
      return run;
    },
    invoke: (...args) => input.target.invokeTool(...args)
  });
  for (const definition of definitions) ctx.tools.register(definition);
  // Authorization projects the exact registered schemas, including the shared
  // native bridge constraints; it must not reconstruct a second definition.
  const unregisterCapabilities = input.capabilityCatalog.register(definitions);
  const orchestrator = new AgentRunOrchestrator({
    bootstrap: { activeGeneration: generation },
    ledger: input.ledger,
    committedModel: createSessionModelReceiptProjector(
      input.stores.sessions,
      input.stores.runs,
      input.ledger
    ),
    decisionSetup: (agent, runId) => decisions.setup(agent, runId),
    decisionIdle: async (agent, runId) => {
      await decisions.sync(agent);
      const run = await input.stores.runs.getRun(runId);
      if (run) await recordSessionDecisions(input.stores.sessions, run, agent);
    },
    approvals: {
      port: approvals,
      policy: createRunToolApprovalPolicyCore(
        input.stores.runs,
        {
          waiver: async ({ capabilityId }) =>
            SESSION_INTERNAL_TOOLS.has(capabilityId) ? 'session-owned' : null
        },
        input.permissions,
        undefined,
        permissionControl
      )
    },
    preview: createPersonalLocalSessionPreviewPort({
      hub: { publish: input.publish },
      runs: input.stores.runs
    })
  });
  const router = createBridgedRunRouter({
    orchestrator,
    ledger: input.ledger,
    runs: input.stores.runs,
    scanRecoverable: (limit) => input.ledger.scanBridgeRecoverableRunIds({ limit }),
    generation: () => generation,
    waitingForDecision: (runId) => decisions.waiting(runId),
    instructions: input.instructions,
    sessions: input.stores.sessions,
    historyContext: nativeSessionHistoryContext(input.stores.runs, composer),
    agentOptionsOf: async (binding) => {
      const options = await boundModelToAgentOptions(
        binding.model,
        input.stores.catalog,
        binding.principal.tenantId
      );
      if (options && !registeredRoutes.has(options.provider)) {
        ctx.llm.registerAdapter(
          [options.provider],
          new GovernedLlmAdapter(
            { [options.provider]: { name: options.provider } },
            () => input.client,
            invocation,
            nativeCurrentRunContext(input.stores.runs, () => composer)
          )
        );
        registeredRoutes.add(options.provider);
      }
      return options;
    }
  });
  let closing: Promise<void> | undefined;
  return {
    orchestrator,
    router,
    approvals,
    decisions,
    memoryCalls: memoryRuntime?.calls,
    memorySelection: ctx.get('contextPolicy'),
    close(): Promise<void> {
      return (closing ??= (async () => {
        await orchestrator.dispose();
        await host.close();
        unregisterCapabilities();
      })().catch((error) => {
        closing = undefined;
        throw error;
      }));
    }
  };
}
