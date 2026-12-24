import { resourceOperation } from '@keeco/plugins/composition/resource-policy';
import type { CreatorActor } from '@keeco/creator-runtime';
import providers, {
  type WebNativeContribution,
  type WebNativeLookup
} from '@keeco/plugins/composition/bindings/web.native';
import {
  CapabilityPermissions,
  WorkflowTaskTarget,
  createAgentCreationProvenanceReader,
  createCreatorNativeProvenanceReader,
  createNativeAgentToolsPlugin,
  creatorPluginRegistrations,
  optimizerPluginRegistrations,
  createPersonalCreatorServices,
  createPersonalOptimizationServices,
  createRunPrincipalReader,
  retainBuiltinCreatorCode,
  retainBuiltinOptimizationCode,
  type WorkflowSubtaskPort
} from '@keeco/execution-plane';
import { pgAccountPluginContext, readResourceIdentity } from '@keeco/identity';
import {
  createBusinessToolContributions,
  mountBusinessCapabilities
} from '@keeco/plugins/composition';
import { publishNativeRunObservation } from '../cordis-native-events.js';
import { createInteractionPermissionBoundary } from '../interaction-compose.js';
import { PluginUnavailableError } from '../plugin-errors.js';
import { sessionRuntimeSummaries } from '../session-catalog.js';
import { workspaceSkillProvider } from '../workspace-skill-provider.js';
import { invocationOf } from '@keeco/agent-runtime';
import {
  bindTrustedInvocation,
  createProjectFileToolsAccess,
  defineExecutorToolDefinitions,
  pgProjectFileToolStorage,
  type NativeAgentTools
} from '@keeco/execution-plane';
import { join } from 'node:path';
import type { FastifyRequest } from 'fastify';
import { WebPluginAdmission } from '../web-plugin-admission.js';
import { webPluginPolicy } from '../web-plugin-policy.js';
import type { SkillsAndSandboxScope } from './skills-sandbox.js';

/** Declared by a later part; read only once that part has run. */
type Later = {
  kickExecution: () => void;
};

/** @internal */
export async function composeNativeTools(d: SkillsAndSandboxScope) {
  const {
    webBundles,
    accountParticipation,
    agentSessionDebug,
    artifacts,
    catalogStore,
    composition,
    config,
    coreMemory,
    hasTenantPermission,
    knowledge,
    modelPolicy,
    monitor,
    nativeBundleOwner,
    nonModelUsage,
    optimizationRegistry,
    pool,
    researchTools,
    runActorActive,
    runStore,
    runtime,
    secretsBox,
    sessionCatalog,
    sessionDelegates,
    sessionSkills,
    skillEvaluation,
    skillHubFor,
    skillHubTarget,
    skills,
    skillsAdmin,
    standardPlugins
  } = d;
  const later = d as unknown as Later;
  if (pool && skills && catalogStore && modelPolicy && d.sessionModelCall) {
    const retained =
      artifacts && config.artifacts?.directory
        ? await retainBuiltinCreatorCode({
            artifacts,
            tenantId: config.runtime.tenantId,
            createdBy: config.runtime.workerId,
            directory: join(config.artifacts.directory, 'creator-code')
          })
        : null;
    await composition.mount(d.authoring.creatorRegistration());
    for (const registration of creatorPluginRegistrations(retained))
      await composition.mount(registration);
    d.creatorServices = createPersonalCreatorServices({
      pool,
      creationProofActive: runActorActive,
      registry: d.creatorRegistry,
      optimizers: optimizationRegistry,
      ...(skillEvaluation ? { evaluation: skillEvaluation.service } : {}),
      models: catalogStore,
      modelPolicy,
      modelCall: d.sessionModelCall,
      skills,
      ...(researchTools ? { research: researchTools } : {}),
      ...(retained ? { code: retained.code } : {})
    });
    const retainedOptimizers =
      artifacts && config.artifacts?.directory
        ? await retainBuiltinOptimizationCode({
            artifacts,
            tenantId: config.runtime.tenantId,
            createdBy: config.runtime.workerId,
            directory: join(config.artifacts.directory, 'optimization-code')
          })
        : null;
    if (retainedOptimizers) {
      optimizationRegistry.setRecovery(
        async (pin) => (await retainedOptimizers.code.load(pin)).contribution
      );
      await composition.mount(d.authoring.optimizationRegistration());
      for (const registration of optimizerPluginRegistrations(retainedOptimizers))
        await composition.mount(registration);
      d.optimizationServices = createPersonalOptimizationServices({
        pool,
        ...(researchTools ? { research: researchTools } : {}),
        registry: optimizationRegistry,
        ...(skillEvaluation ? { evaluation: skillEvaluation.service } : {}),
        models: catalogStore,
        modelPolicy,
        modelCall: d.sessionModelCall,
        skills,
        ...(d.skillsHost ? { ako: d.skillsHost.service } : {})
      });
    }
  }
  const modules: readonly WebNativeContribution<SkillsAndSandboxScope>[] = providers;
  if (new Set(modules.map((entry) => entry.packageKey)).size !== modules.length)
    throw new Error('Duplicate web native provider');
  const lookup: WebNativeLookup<SkillsAndSandboxScope> = (key) => d[key];
  const separate = new Set(
    modules.filter((entry) => entry.separateAdmission).map((entry) => entry.packageKey)
  );
  for (const module of modules) {
    const registration = module.startup?.(lookup);
    if (registration) await runtime.composition.mount(registration);
  }
  const nativePluginAdmission =
    pool && standardPlugins && accountParticipation
      ? new WebPluginAdmission({
          pool,
          service: standardPlugins,
          host: nativeBundleOwner,
          sharedReady: d.sharedBundleReady,
          bundles: webBundles.filter((bundle) => !separate.has(bundle.supply.packageKey)),
          ownerContext: (id) => pgAccountPluginContext(pool, id)
        })
      : null;
  if (pool && nativePluginAdmission) {
    const registrations = modules.flatMap((entry) => entry.resource?.(pool, lookup) ?? []);
    if (registrations.length) await composition.mountAll(registrations);
  }
  const applicationPolicy: ReturnType<typeof webPluginPolicy> | undefined =
    pool && nativePluginAdmission ? webPluginPolicy(pool, nativePluginAdmission) : undefined;
  Object.defineProperty(d, 'applicationPolicy', {
    value: applicationPolicy,
    enumerable: true,
    configurable: true,
    writable: true
  });
  const fileReadPolicy: import('../files.js').FileReadPolicy | undefined = applicationPolicy
    ? (request, actor, capability, read) =>
        applicationPolicy.withResourceAccess(
          request.sessionPrincipal?.accountAuthentication,
          actor,
          'files',
          capability === resourceOperation('listFiles')
            ? [resourceOperation('listFiles'), resourceOperation('readFile')]
            : [resourceOperation('readFile')],
          read
        )
    : undefined;
  const businessPermissions = pool
    ? new CapabilityPermissions(pool, runtime.harness.capabilityCatalog.list)
    : null;
  const notificationPolicy = async <T>(
    request: FastifyRequest,
    capability: string,
    action: () => Promise<T>
  ) => {
    if (!pool || !businessPermissions) throw new Error('notification_policy_unavailable');
    const auth = request.sessionPrincipal?.accountAuthentication;
    if (!auth) throw Object.assign(new Error('notification_account_required'), { statusCode: 403 });
    if (!applicationPolicy) throw new PluginUnavailableError('通知');
    return applicationPolicy.withNotifications(auth, capability, action);
  };
  const businessModules =
    pool && businessPermissions
      ? await mountBusinessCapabilities({
          context: runtime.context,
          pool,
          permissions: businessPermissions,
          knowledge,
          mount: (registration) => composition.mount(registration),
          onPollError: (error) =>
            monitor.record({
              layer: 'L3',
              level: 'error',
              component: 'knowledge',
              name: 'lifecycle.sweep_failed',
              message: error instanceof Error ? error.message : 'knowledge lifecycle sweep failed'
            })
        })
      : null;
  await composition.mount({
    name: '@keeco/execution-plane/native-tools',
    plugin: createNativeAgentToolsPlugin({
      searchAssets: sessionCatalog,
      withBindingCommitGuard: (binding, task, options) => {
        const authority = runtime.context.get('executionBinding');
        if (!authority) throw new Error('application_source_commit_guard_unavailable');
        return authority.withBindingCommitGuard(binding, task, options);
      },
      ...(businessPermissions ? { permissions: businessPermissions } : {}),
      contributions: createBusinessToolContributions({
        services: [
          ...(businessModules?.tools ?? []),
          ...(pool ? modules.flatMap((entry) => entry.tools?.(lookup) ?? []) : [])
        ],
        ...(pool && businessPermissions
          ? {
              authoring: {
                pool,
                permissions: businessPermissions,
                creation: createAgentCreationProvenanceReader({
                  store: runStore,
                  principalOf: createRunPrincipalReader({
                    store: runStore,
                    hostAuthority: 'account',
                    proofActive: runActorActive
                  })
                })
              }
            }
          : {}),
        ...(researchTools
          ? {
              research: {
                service: researchTools,
                pins: () => d.workflowAgentPins,
                debug: () => agentSessionDebug,
                store: runStore
              }
            }
          : {}),
        ...(pool ? { automation: () => runtime.context.automationCreator ?? null } : {}),
        ...(d.creatorServices
          ? {
              creator: {
                creation: createCreatorNativeProvenanceReader({
                  store: runStore,
                  principalOf: createRunPrincipalReader({
                    store: runStore,
                    hostAuthority: 'account',
                    proofActive: runActorActive
                  })
                }),
                registry: d.creatorRegistry,
                service: () => d.creatorServices!.service,
                catalog: (actor: CreatorActor) => d.creatorServices!.catalog(actor)
              }
            }
          : {}),
        ...(d.optimizationServices ? { optimization: d.optimizationServices } : {})
      }),
      session: () => d.nativeSessionCapabilities,
      store: runStore,
      ...(pool
        ? {
            memory: () => (runtime.context.get('memory')?.available ? coreMemory : null),
            memoryCommands: () => (runtime.context.get('memory')?.available ? coreMemory : null)
          }
        : {}),
      ...(pool && secretsBox && nonModelUsage ? { web: () => d.websearch } : {}),
      ...(skills ? { instructions: () => d.executionBinding } : {}),
      ...(pool
        ? {
            sessionFileScope: async (actor, sessionId) => {
              const target = await pgProjectFileToolStorage(pool).target(actor, sessionId);
              return target && !('unavailable' in target) ? 'workspace' : null;
            },
            workspaceSkills: (authorize) =>
              workspaceSkillProvider(
                createProjectFileToolsAccess(pgProjectFileToolStorage(pool)),
                authorize
              )
          }
        : {}),
      availableAutomaticTools: (binding, capabilities) =>
        d.executionBinding?.availableAutomaticTools(binding, capabilities) ??
        Promise.resolve(new Set()),
      runtimeCatalog: (principal, model, kind) =>
        sessionRuntimeSummaries(sessionDelegates, principal, model, kind),
      installedSkillCatalog: async (run) => {
        const principal = run.input.principal;
        if (
          !skills ||
          !run.input.sessionContext ||
          !principal ||
          principal.subject.kind !== 'user' ||
          !principal.accountAuthentication ||
          !(await runActorActive(principal))
        )
          throw new Error('skill_catalog_unavailable');
        return sessionSkills.list({
          tenantId: principal.tenantId,
          userId: principal.subject.id,
          authentication: principal.accountAuthentication
        });
      },
      skillHub: async (run, operation) => {
        const principal = run.input.principal;
        if (
          !principal ||
          principal.subject.kind !== 'user' ||
          !(await hasTenantPermission(
            { id: principal.subject.id, tenantId: principal.tenantId },
            operation === 'preview' ? 'workspace.content.manage' : 'workspace.access'
          ))
        )
          return null;
        const hub = skillHubFor(principal.tenantId);
        return hub ? { ...hub, target: skillHubTarget } : null;
      },
      ...(skillsAdmin
        ? {
            skillsAdmin: () => skillsAdmin,
            skillSession: async (run: import('@keeco/agent-runtime').RunRecord) => {
              return run.input.sessionContext && (await runStore.revalidateSessionRun?.(run.id))?.ok
                ? run.input.sessionContext.sessionId
                : null;
            }
          }
        : {})
    })
  });
  const nativeAgentTools = runtime.context.nativeAgentTools.target;
  const interactionPermissionBoundary = pool
    ? createInteractionPermissionBoundary(
        new CapabilityPermissions(pool, runtime.harness.capabilityCatalog.list)
      )
    : null;
  for (const { unavailable } of modules) {
    if (unavailable)
      runtime.harness.capabilityCatalog.declareUnavailable(unavailable.specs(), unavailable.reason);
  }

  // No native dispatch without a mapped run and a live account and session.
  const nativeRunResolver = async (input: {
    readonly toolName: string;
    readonly runtimeSessionId: string | null;
    readonly callId: string;
  }) => {
    if (!input.runtimeSessionId || !pool)
      throw new Error(
        'native_run_context_required: native dispatch requires a calling agent session bound to a KeeCo run (C10 mapping)'
      );
    const mapping = await pool.query<{ run_id: string }>(
      `SELECT run_id FROM agent_session_mappings WHERE runtime_session_id = $1 LIMIT 1`,
      [input.runtimeSessionId]
    );
    const runId = mapping.rows[0]?.run_id;
    if (!runId)
      throw new Error(
        `native_run_context_required: no KeeCo run is mapped to session ${input.runtimeSessionId}`
      );
    const run = await runStore.getRun(runId);
    if (!run)
      throw new Error(`native_run_context_required: mapped run ${runId} is not in the ledger`);
    const principal = run.input.principal;
    if (
      principal?.accountAuthentication?.kind === 'device-resource' &&
      !(await readResourceIdentity(pool, {
        account: principal.accountAuthentication,
        user: { id: principal.subject.id, tenantId: principal.tenantId }
      }))
    )
      throw new Error('device_access_revoked');
    if (run.input.sessionContext && !(await runStore.revalidateSessionRun?.(run.id))?.ok)
      throw new Error('session_authorization_revoked');
    return run;
  };
  Object.defineProperty(d, 'nativeRunResolver', {
    value: nativeRunResolver,
    enumerable: true,
    configurable: true,
    writable: true
  });
  const nativeToolsHost = nativeAgentTools as NativeAgentTools;
  runtime.kernel.tools.connect({
    registerOwnedContributions: (tools) => nativeToolsHost.registerOwnedContributions(tools),
    principalOf: createRunPrincipalReader({
      store: runStore,
      hostAuthority: 'account',
      proofActive: runActorActive
    })
  });
  nativeToolsHost.registerCapabilities({
    register: (definitions) => runtime.harness.registerCapabilityTools(definitions),
    runFor: nativeRunResolver
  });
  const prefixes = new Set<string>();
  for (const entry of modules) {
    const binding = entry.executor?.(lookup);
    if (!binding) continue;
    const { namePrefix, name, executor } = binding;
    if (!namePrefix || prefixes.has(namePrefix))
      throw new Error('Invalid or duplicate native executor prefix: ' + namePrefix);
    prefixes.add(namePrefix);
    runtime.harness.registerCapabilityTools(
      defineExecutorToolDefinitions(
        executor,
        async (input: {
          readonly toolName: string;
          readonly args: Record<string, unknown>;
          readonly signal: AbortSignal;
          readonly runtimeSessionId: string | null;
          readonly callId: string;
        }) => {
          const run = await nativeRunResolver(input);
          // A lease may pin only the sealed publication of this run.
          const publicationId = run.composition?.publicationId ?? null;
          if (!publicationId)
            throw new Error(
              `${namePrefix}_native_context_required: run ${run.id} has no sealed composition publication to pin an ${name} dispatch`
            );
          const generation = runtime.harness.activeGeneration;
          if (!generation || generation.publicationId !== publicationId)
            throw new Error(
              `${namePrefix}_native_context_required: no active harness generation runs publication ${publicationId} of run ${run.id}`
            );
          // Retries of one call share the same attempt identity.
          const attemptId = `${namePrefix}:${run.id}:${input.callId}`;
          const invocation = invocationOf(
            {
              run,
              call: { id: input.callId },
              command: { capabilityId: `plugin.${executor.pluginKey}` }
            },
            { id: attemptId, generation: run.leaseGeneration }
          );
          const trusted = await bindTrustedInvocation(runtime.harness, generation, {
            invocation,
            attemptId,
            leaseGeneration: run.leaseGeneration,
            publicationId,
            bindingId: `${namePrefix}:${run.id}`,
            kind: 'tool',
            extraSignals: [input.signal]
          });
          return { ...trusted, installation: invocation.tool?.plugin ?? null };
        },
        { namePrefix }
      )
    );
  }
  // B01: the one canonical target assembly — the same order and validation
  // the Worker and ACP entries use. The API no longer builds its own fork.
  const recordRunObservation = (observation: import('@keeco/agent-runtime').ServiceObservation) => {
    monitor.record({
      layer: observation.layer,
      level: observation.level,
      component: observation.component,
      name: observation.name,
      message: observation.message
    });
    if (d.nativeTextOptions)
      void publishNativeRunObservation(
        d.nativeTextOptions,
        runStore,
        observation,
        (installationId) =>
          monitor.record({
            layer: 'L3',
            level: 'warn',
            component: 'cordis',
            name: 'native.observer_failed',
            message: `Plugin observer failed: ${installationId}`
          })
      ).catch(() =>
        monitor.record({
          layer: 'L3',
          level: 'warn',
          component: 'cordis',
          name: 'native.observer_unavailable',
          message: 'Native observation delivery unavailable'
        })
      );
  };
  // T4: the workflow sub-task target — `workflow.task` dispatch for agent
  // bindings that seal a workflow pin (§6.3 "Agent 可调用的具名任务"). The
  // sub-task lane and the execution pump are both composed AFTER this point,
  // so the target holds lazy refs; the closures run only at dispatch time,
  // which makes the declaration order safe by construction.
  const workflowSubtasksRef: { current: WorkflowSubtaskPort | null } = { current: null };
  const workflowTaskTarget = new WorkflowTaskTarget({
    store: runStore,
    subtasks: () => workflowSubtasksRef.current,
    wake: () => later.kickExecution()
  });
  return {
    nativePluginAdmission,
    applicationPolicy,
    fileReadPolicy,
    businessPermissions,
    notificationPolicy,
    nativeAgentTools,
    interactionPermissionBoundary,
    nativeRunResolver,
    nativeToolsHost,
    recordRunObservation,
    workflowSubtasksRef,
    workflowTaskTarget
  };
}

/** @internal */
export type NativeToolsScope = SkillsAndSandboxScope &
  Awaited<ReturnType<typeof composeNativeTools>>;
