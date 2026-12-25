import researchProviderEntries, {
  type ResearchProvider
} from '@keeco/plugins/composition/bindings/research.provider';
import { optionalProvider } from '@keeco/plugins/composition/libraries/provider';
import { upgradeProvider } from '../skill-upgrades.js';
import { type ModelToolOwners } from '@keeco/plugins/composition/libraries/model/tools';
import {
  createAuthoringRegistries,
  authoringSessionOwnedTools
} from '@keeco/plugins/composition/libraries/authoring/registries';
import {
  createExecutionScopedTarget,
  createPersonalCreatorServices,
  createPersonalOptimizationServices,
  createSandboxPlugin,
  createSkillEvaluationComposition,
  type WorkflowRunHost
} from '@keeco/execution-plane';
import { recordProvider } from '../session-meetings.js';
import { CapabilityPermissions } from '@keeco/execution-plane';
import { SqlAkoStore, type SkillsHost } from '@keeco/skills';
import { nativeExecutorResolver } from '../cordis-native-executor.js';
import { LocalTrustedTarget } from '@keeco/agent-runtime';
import type { Fiber } from '@keeco/cordis';
import { postgresEngine } from '@keeco/storage';
import { automationProvider } from '@keeco/plugins/composition/automation-provider';
import { type ExecutionBindingService } from '../execution-binding.js';
import { createMcpPluginExecutorResolver } from '../mcp-invoker.js';
import { createPluginTarget, trustedPluginExecutorRegistry } from '../plugin-execution.js';
import { pgSessionStore } from '@keeco/session';
import {
  skillUpgradeAdmin,
  skillUpgradeApproval,
  skillUpgradeRegistration
} from '../skill-upgrades.js';
import type { UsageAndModelsScope } from './usage-models.js';
const researchProvider = optionalProvider<ResearchProvider>(
  researchProviderEntries,
  'research.provider'
);

/** @internal */
export async function composeSkillsAndSandbox(d: UsageAndModelsScope) {
  const {
    artifacts,
    authorizeSkill,
    composition,
    config,
    installedMcp,
    installedToolDefinition,
    localTrustedExecutors,
    modelClient,
    monitor,
    pool,
    runStore,
    runtime,
    sandboxLaneRef,
    skills,
    startupCleanup,
    webBundleHost
  } = d;
  const canApproveSkillUpgrade = pool
    ? skillUpgradeApproval(authorizeSkill, pgSessionStore(pool))
    : async () => false;
  let skillsHost: SkillsHost | null = null;
  let skillsFiber: Fiber | null = null;
  if (upgradeProvider && pool && skills) {
    skillsFiber = await composition.mount(
      skillUpgradeRegistration({
        store: new SqlAkoStore(postgresEngine(pool, { detached: true })),
        skills,
        modelCall: d.sessionModelCall,
        artifacts,
        authorizeUpgradeDecision: canApproveSkillUpgrade
      })
    );
    skillsHost = runtime.context.skills;
    startupCleanup.borrow('skills', () => skillsHost!.close());
  }
  const skillsAdmin =
    skillsHost && pool
      ? skillUpgradeAdmin(skillsHost, pgSessionStore(pool), authorizeSkill, canApproveSkillUpgrade)
      : null;
  // Both ordinary and debug runs consume the Cordis-owned sandbox target.
  if (config.sandbox && config.opensandbox)
    throw new Error('Configure only one agent sandbox backend');
  const sandboxFiber =
    config.opensandbox || config.sandbox
      ? await composition.mount({
          name: '@keeco/execution-plane/sandbox',
          plugin: createSandboxPlugin(
            config.opensandbox
              ? {
                  provider: 'opensandbox',
                  options: {
                    ...config.opensandbox,
                    modelTarget: new LocalTrustedTarget(modelClient, [], 'sandbox-model-delegate'),
                    isRunActive: async (id) => {
                      const run = await runStore.getRun(id);
                      return !!run && !['succeeded', 'failed', 'canceled'].includes(run.status);
                    },
                    canCreateWorkspace: async (id) =>
                      !(await runStore.listCalls(id)).some(
                        (call) =>
                          call.capabilityId.startsWith('sandbox.') &&
                          (call.status === 'succeeded' || call.attemptCount > 1)
                      ),
                    onEvent: (name, message) =>
                      monitor.record({
                        layer: 'L3',
                        level: 'warn',
                        component: 'sandbox',
                        name,
                        message
                      })
                  }
                }
              : {
                  provider: 'isolated-process',
                  options: {
                    tools: config.sandbox!.tools,
                    timeoutMs: config.sandbox!.timeoutMs,
                    isolation: config.sandbox!.isolation,
                    readyTimeoutMs: config.sandbox!.readyTimeoutMs,
                    maxOutputBytes: config.sandbox!.maxOutputBytes,
                    denyReadPaths: config.sandbox!.denyReadPaths,
                    id: 'isolated-sandbox',
                    // T5: the lane serves its pinned runs' model transport through this
                    // delegate, so a sandbox placement never needs a local fallback
                    // target — the claimed target is the lane and stays the lane.
                    modelTarget: new LocalTrustedTarget(modelClient, [], 'sandbox-model-delegate'),
                    onEvent: (name, message) =>
                      monitor.record({
                        layer: 'L3',
                        level: 'warn',
                        component: 'sandbox',
                        name,
                        message
                      })
                  }
                }
          )
        })
      : null;
  const sandboxHost = sandboxFiber ? runtime.context.sandbox : null;
  if (sandboxHost) {
    startupCleanup.borrow('sandbox', () => sandboxHost.close());
    try {
      await sandboxHost.start();
    } catch {
      monitor.record({
        layer: 'L3',
        level: 'error',
        component: 'sandbox',
        name: 'sandbox.unavailable',
        message: 'Sandbox startup verification failed; sandbox runs remain unavailable'
      });
    }
  }
  const sandbox = sandboxHost?.target ?? null;
  const remoteSandbox = config.opensandbox ? sandbox : null;
  if (sandbox) {
    // Lane facts for sandbox-pinned admission: only verified OS isolation
    // counts (a bare child process is not a sandbox — see graphRuntimeRequirements).
    // capabilityIds are the operator-composed lane tools — the default sealed
    // tool surface for a sandbox-pinned debug run whose submission carries no
    // tool selection (the unified-session debug surface has no tools channel).
    sandboxLaneRef.current = {
      id: sandbox.id,
      osIsolation: sandbox.osIsolationActive,
      capabilityIds: sandbox.capabilityIds
    };
  }
  // One capability registry for submission-time fact sealing AND dispatch-time
  // execution (E01/B03): the LIVE first-party registry resolves inside this
  // target at call time — canExecute, describeCapability and execute all
  // consult the same authority, and bindings sealed to an executor epoch
  // dispatch the pinned instance. Local first-party executors (Office/MCP in
  // this instance's composition) register statically beside it; two owners
  // answering one key remain an ambiguity the target refuses. The registry
  // executes inside a per-execution Cordis scope (composition lifecycle only;
  // the durable owners keep their resource authority).
  const pluginTarget = createExecutionScopedTarget({
    root: runtime.context,
    inner: createPluginTarget(
      localTrustedExecutors,
      'plugin-platform',
      [
        ...(installedMcp ? [createMcpPluginExecutorResolver(installedMcp)] : []),
        ...(d.nativeTextOptions
          ? [nativeExecutorResolver(d.nativeTextOptions, (id) => !webBundleHost?.isReady(id))]
          : [])
      ],
      trustedPluginExecutorRegistry
    ),
    onScopeEvent: (event) =>
      monitor.record({
        layer: 'L3',
        level: event.kind === 'release_failed' ? 'error' : 'info',
        component: 'cordis',
        name: `execution-scope.${event.kind}`,
        message: `${event.scope} ${event.capabilityId}${event.message ? `: ${event.message}` : ''}`
      })
  });
  installedToolDefinition.current = (id) => pluginTarget.describeCapability?.(id) ?? null;
  // B03: the live plugin capability projection the candidate-resolution
  // routes verify against — the SAME registry authority dispatch resolves
  // through, so a resolution can never name an operation the live view
  // cannot execute (I-03).
  const livePluginCapabilityOf = (pluginKey: string) => {
    const capability =
      d.bundleSession?.target.describeCapability?.(`plugin.${pluginKey}`) ??
      pluginTarget.describeCapability?.(`plugin.${pluginKey}`);
    const operations = capability?.inputSchema?.['properties'] as
      Record<string, unknown> | undefined;
    const operation = operations?.['operation'] as { enum?: unknown } | undefined;
    return Array.isArray(operation?.enum)
      ? { operations: operation.enum.filter((value): value is string => typeof value === 'string') }
      : undefined;
  };
  let executionBinding: ExecutionBindingService | null = null;
  Object.defineProperty(d, 'executionBinding', {
    get: () => executionBinding,
    set: (value) => {
      executionBinding = value;
    },
    enumerable: true,
    configurable: true
  });
  // P14/F06 workflow graph service handles — assigned in the authenticated
  // profile once the binding dependencies exist, mounted after the agent
  // driver (the plugin injects it). Null in every other profile: the
  // workflow lanes stay fail-closed, never silently served by the loop.
  let workflowGraphResolver: import('@keeco/agent-runtime').ExecutionBindingAuthority | null = null;
  let workflowAgentPins: import('@keeco/agent-runtime').AgentPinAuthority | null = null;
  Object.defineProperty(d, 'workflowAgentPins', {
    get: () => workflowAgentPins,
    set: (value) => {
      workflowAgentPins = value;
    },
    enumerable: true,
    configurable: true
  });
  let workflowRunsHost: WorkflowRunHost | null = null;
  const meetingOwners = pool
    ? (recordProvider()?.bind(
        runtime.context,
        new CapabilityPermissions(pool, runtime.harness.capabilityCatalog.list)
      ) ?? null)
    : null;
  let modelToolOwners: ModelToolOwners | null = null;
  let nativeSessionCapabilities: import('@keeco/execution-plane').NativeSessionCapabilities | null =
    null;
  if (pool && automationProvider)
    await composition.mount(
      automationProvider.creator(() => nativeSessionCapabilities?.automations ?? null)
    );
  const researchTools = researchProvider?.open({
    web: () => d.websearch,
    artifacts,
    workspaceId: config.runtime.workspaceId
  });

  const skillEvaluation = pool ? createSkillEvaluationComposition(pool, config.evaluation) : null;
  if (skillEvaluation)
    for (const registration of skillEvaluation.registrations) await composition.mount(registration);
  const authoring = createAuthoringRegistries();
  const { creatorRegistry, optimizationRegistry } = authoring;
  let optimizationServices: ReturnType<typeof createPersonalOptimizationServices> | null = null;
  Object.defineProperty(d, 'optimizationServices', {
    get: () => optimizationServices,
    set: (value) => {
      optimizationServices = value;
    },
    enumerable: true,
    configurable: true
  });
  const sessionOwnedTools = () => authoringSessionOwnedTools(creatorRegistry, optimizationServices);
  Object.defineProperty(d, 'sessionOwnedTools', {
    value: sessionOwnedTools,
    configurable: true,
    enumerable: true
  });
  Object.defineProperty(d, 'creatorRegistry', {
    value: creatorRegistry,
    enumerable: true,
    configurable: true,
    writable: true
  });
  let creatorServices: ReturnType<typeof createPersonalCreatorServices> | null = null;
  return {
    get skillsHost() {
      return skillsHost;
    },
    set skillsHost(value) {
      skillsHost = value;
    },
    get skillsFiber() {
      return skillsFiber;
    },
    set skillsFiber(value) {
      skillsFiber = value;
    },
    skillsAdmin,
    sandboxFiber,
    sandboxHost,
    sandbox,
    remoteSandbox,
    pluginTarget,
    livePluginCapabilityOf,
    get executionBinding() {
      return executionBinding;
    },
    set executionBinding(value) {
      executionBinding = value;
    },
    get workflowGraphResolver() {
      return workflowGraphResolver;
    },
    set workflowGraphResolver(value) {
      workflowGraphResolver = value;
    },
    get workflowAgentPins() {
      return workflowAgentPins;
    },
    set workflowAgentPins(value) {
      workflowAgentPins = value;
    },
    get workflowRunsHost() {
      return workflowRunsHost;
    },
    set workflowRunsHost(value) {
      workflowRunsHost = value;
    },
    meetingOwners,
    get modelToolOwners() {
      return modelToolOwners;
    },
    set modelToolOwners(value) {
      modelToolOwners = value;
    },
    get nativeSessionCapabilities() {
      return nativeSessionCapabilities;
    },
    set nativeSessionCapabilities(value) {
      nativeSessionCapabilities = value;
    },
    researchTools,
    skillEvaluation,
    authoring,
    sessionOwnedTools,
    optimizationRegistry,
    get optimizationServices() {
      return optimizationServices;
    },
    set optimizationServices(value) {
      optimizationServices = value;
    },
    creatorRegistry,
    get creatorServices() {
      return creatorServices;
    },
    set creatorServices(value) {
      creatorServices = value;
    }
  };
}

/** @internal */
export type SkillsAndSandboxScope = UsageAndModelsScope &
  Awaited<ReturnType<typeof composeSkillsAndSandbox>>;
