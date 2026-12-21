import type { ContextPolicyService } from '@keeco/harness';
import { configureMobileMemoryRuntime } from './harness-memory.js';
import { mobileDeviceDiscovery } from './mobile-device-discovery.js';
import type {
  ResourceMemoryProvider,
  MemoryCommands,
  MemoryWritePolicySource
} from '@keeco/plugins/memory/portable';
import type { MemoryCallReader } from '@keeco/execution-plane/memory-portable';
import type { SessionModelMessages } from '@keeco/execution-plane/portable';
import { newEntityId } from '@keeco/ids';
import { migrateLegacyDecisionHistory } from '@keeco/local-schema';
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
  SqlRunToolApprovalPort,
  type LocalRunLedger
} from '@keeco/plugin-platform/harness-portable';
import {
  AgentRunOrchestrator,
  automaticCodingContextStrategy,
  createBridgedRunRouter,
  GovernedLlmAdapter,
  catalogInvocationResolver,
  boundModelToAgentOptions,
  defineNativeToolDefinitions,
  registerDiscoveryFilter,
  registerSessionInitialTools,
  taskModeAllowsTool,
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
import { localizedAssetField, type SessionPreviewFrame } from '@keeco/contracts';
import type { StorageEngine } from '@keeco/storage/driver';
import type { MobileSqliteDriver } from './sqlite-driver.js';
import type { TrustedSessionStores } from './trusted-session-entries.js';

/** Same runtime and durable owners as desktop, with preinstalled contributions only. */
export interface MobileHarnessRuntime {
  setSystemOneEnabled(enabled: boolean): Promise<void>;
  orchestrator: AgentRunOrchestrator;
  router: ReturnType<typeof createBridgedRunRouter>;
  approvals: SqlRunToolApprovalPort;
  memoryCalls?: MemoryCallReader | undefined;
  memorySelection?: Pick<ContextPolicyService, 'select'> | undefined;
  close(): Promise<void>;
}
export async function openMobileHarness(input: {
  decisionGuard(): Promise<boolean>;
  driver: MobileSqliteDriver;
  stores: TrustedSessionStores;
  ledger: LocalRunLedger;
  /** The engine over `driver`. */
  engine: StorageEngine;
  client: ModelClient;
  instructions: ExecutionInstructionProvider;
  deviceInstructions: string;
  tools: readonly BuiltinToolContribution[];
  readTools: ReadonlySet<string>;
  target: PortableSessionTools;
  publish(frame: SessionPreviewFrame): void;
  onSettled(): void;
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
  await migrateLegacyDecisionHistory(input.driver);
  const approvals = new SqlRunToolApprovalPort(input.engine);
  const generation = await host.prepare({
    decision: false,
    decisionGuard: input.decisionGuard,
    systemPromptConfig: { personaPrefix: input.deviceInstructions },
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
  if (input.readTools.size)
    ctx.effect(
      () =>
        composer.addStrategy(
          automaticCodingContextStrategy(input.stores.runs, [], input.readTools)
        ),
      'mobile-read-history'
    );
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
      ...(tool.id.startsWith('device.')
        ? {
            // Only the native operation can distinguish a cancelled action from a successful
            // query about a cancelled job. Keep that fact outside model-facing content.
            presentationMeta: (_args: unknown, result: unknown) =>
              result &&
              typeof result === 'object' &&
              'status' in result &&
              result.status === 'cancelled'
                ? { deviceCancelled: true }
                : null
          }
        : {}),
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
  const discovery = definitions.find((tool) => tool.name === 'tools.load');
  if (discovery) {
    const catalog = new Map(definitions.map((tool) => [tool.name, tool]));
    registerSessionInitialTools(discovery, async (runId) => {
      const run = await input.stores.runs.getRun(runId);
      const principal = run?.input.principal;
      const session = run?.input.sessionContext;
      if (
        !run?.binding ||
        run.status !== 'running' ||
        run.barrier.active ||
        !session ||
        run.parentRunId ||
        session.parentRunId ||
        session.goalContinuation ||
        run.binding.agent ||
        run.binding.agentDebug ||
        run.binding.catalogConsultation ||
        principal?.subject.kind !== 'user' ||
        !principal.localOwnerAuthentication ||
        principal.delegatedBy ||
        principal.peerAccess ||
        principal.source === 'automation'
      )
        return [];
      const candidates = run.binding.tools.flatMap((pin) => {
        const tool = catalog.get(pin.capability);
        if (
          !tool ||
          SESSION_INTERNAL_TOOLS.has(tool.name) ||
          !taskModeAllowsTool(session.executionOptions?.taskMode, tool)
        )
          return [];
        const owner = pin.component?.packageKey ?? tool.name.split('.')[0]!;
        return [
          {
            name: tool.name,
            owner,
            title: localizedAssetField(tool.display, 'operation'),
            description: tool.description,
            parameters: tool.parameters,
            groups: [
              { id: owner, title: localizedAssetField(tool.display, 'provider'), summary: '' }
            ]
          }
        ];
      });
      const allowed = await input.permissions.discoverable(
        run,
        candidates.map(({ name }) => name)
      );
      return mobileDeviceDiscovery(run.input.prompt, run.input.sessionContext).initial(
        candidates.filter(({ name }) => allowed.has(name))
      );
    });
    registerDiscoveryFilter(discovery, async (runId, names) => {
      const run = await input.stores.runs.getRun(runId);
      if (
        !run?.binding ||
        run.status !== 'running' ||
        run.barrier.active ||
        !run.input.sessionContext ||
        run.input.principal?.subject.kind !== 'user' ||
        !(await input.stores.runs.revalidateSessionRun(runId)).ok
      )
        return new Set();
      return input.permissions.discoverable(
        run,
        names.filter(mobileDeviceDiscovery(run.input.prompt, run.input.sessionContext).accepts)
      );
    });
  }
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
    decisionIdle: async (agent, runId) => {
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
    onSettled: input.onSettled,
    ledger: input.ledger,
    runs: input.stores.runs,
    scanRecoverable: (limit) => input.ledger.scanBridgeRecoverableRunIds({ limit }),
    generation: () => generation,
    instructions: input.instructions,
    sessions: input.stores.sessions,
    localTimeAtStart: (date) => {
      const offset = -date.getTimezoneOffset();
      const local = new Date(date.getTime() + offset * 60000).toISOString().slice(0, 19);
      const part = (n: number) => String(n).padStart(2, '0');
      // QuickJS may expose a partial Intl namespace without a timezone formatter.
      const zone =
        typeof Intl !== 'undefined' && typeof Intl.DateTimeFormat === 'function'
          ? Intl.DateTimeFormat().resolvedOptions().timeZone
          : '';
      return `${local}${offset < 0 ? '-' : '+'}${part(Math.floor(Math.abs(offset) / 60))}:${part(Math.abs(offset) % 60)} 星期${'日一二三四五六'[date.getDay()]} ${zone || ''}`.trim();
    },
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
    setSystemOneEnabled: (enabled) => generation.setSystemOneEnabled(enabled),
    orchestrator,
    router,
    approvals,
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
