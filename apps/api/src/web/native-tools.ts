import { createAgentCreatorPlugin } from '@keeco/agent-creator';
import { createAgentOptimizerPlugin } from '@keeco/agent-optimizer';
import { modelToolContributions } from '@keeco/plugins/model-routing';
import type { Principal } from '@keeco/contracts';
import { createCreatorRegistryPlugin } from '@keeco/creator-runtime';
import {
  CapabilityPermissions,
  WorkflowTaskTarget,
  createAgentCreationProvenanceReader,
  createCreatorNativeProvenanceReader,
  createNativeAgentToolsPlugin,
  createPersonalCreatorServices,
  createPersonalOptimizationServices,
  createRunPrincipalReader,
  retainBuiltinCreatorCode,
  retainBuiltinOptimizationCode,
  type WorkflowSubtaskPort
} from '@keeco/execution-plane';
import { pgAccountPluginContext, readResourceIdentity } from '@keeco/identity';
import { createOptimizationRegistryPlugin } from '@keeco/optimization-runtime';
import {
  createBusinessToolContributions,
  mountBusinessCapabilities
} from '@keeco/plugins/composition';
import { meetingToolContributions } from '@keeco/plugins/meeting';
import { createNotificationsResourcePlugin } from '@keeco/plugins/notifications';
import { createProjectsResourcePlugin } from '@keeco/plugins/projects';
import { pgProjects, createSessionsResourcePlugin } from '@keeco/plugins/sessions';
import { createPersonalTodosPlugin } from '@keeco/plugins/todos';
import { createSkillCreatorPlugin } from '@keeco/skill-creator';
import { createSkillOptimizerPlugin } from '@keeco/skill-optimizer';
import { publishNativeRunObservation } from '../cordis-native-events.js';
import {
  browserNativeToolSpecs,
  computerNativeToolSpecs,
  createInteractionPermissionBoundary
} from '../interaction-compose.js';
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
import { type NotificationRouteOptions } from '../notifications.js';
import { WebPluginAdmission } from '../web-plugin-admission.js';
import { webPluginPolicy } from '../web-plugin-policy.js';
import { pgSessionStore } from '@keeco/plugins/sessions';
import type { SkillsAndSandboxScope } from './skills-sandbox.js';

/** Declared by a later part; read only once that part has run. */
type Later = {
  kickExecution: () => void;
};

/** @internal */
export async function composeNativeTools(d: SkillsAndSandboxScope) {
  const {
    accountBundles,
    accountParticipation,
    agentSessionDebug,
    app,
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
    nativeBundles,
    nonModelUsage,
    notifications,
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
    standardPlugins,
    webTodos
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
    await composition.mount({
      name: '@keeco/creator-runtime',
      plugin: createCreatorRegistryPlugin(d.creatorRegistry)
    });
    await composition.mount({
      name: '@keeco/skill-creator',
      plugin: createSkillCreatorPlugin(retained?.skill)
    });
    await composition.mount({
      name: '@keeco/agent-creator',
      plugin: createAgentCreatorPlugin(retained?.agent)
    });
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
      research: researchTools,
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
      await composition.mount({
        name: '@keeco/optimization-runtime',
        plugin: createOptimizationRegistryPlugin(optimizationRegistry)
      });
      await composition.mount({
        name: '@keeco/skill-optimizer',
        plugin: createSkillOptimizerPlugin(retainedOptimizers?.skill)
      });
      await composition.mount({
        name: '@keeco/agent-optimizer',
        plugin: createAgentOptimizerPlugin(retainedOptimizers?.agent)
      });
      d.optimizationServices = createPersonalOptimizationServices({
        pool,
        research: researchTools,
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
  if (webTodos)
    await runtime.composition.mount({
      name: '@keeco/plugins/todos',
      plugin: createPersonalTodosPlugin(webTodos.service)
    });
  const nativePluginAdmission =
    pool && standardPlugins && accountParticipation
      ? new WebPluginAdmission({
          pool,
          service: standardPlugins,
          host: nativeBundleOwner,
          bundles: [...nativeBundles, ...accountBundles].filter(
            (bundle) => bundle.supply.packageKey !== '@keeco/plugins/model-routing'
          ),
          ownerContext: (id) => pgAccountPluginContext(pool, id)
        })
      : null;
  if (pool && nativePluginAdmission) {
    await composition.mountAll([
      {
        name: '@keeco/plugins/sessions',
        plugin: createSessionsResourcePlugin({
          service: pgSessionStore(pool),
          probe: async () => {
            await pool.query('SELECT id FROM sessions LIMIT 0');
          }
        })
      },
      {
        name: '@keeco/plugins/projects',
        plugin: createProjectsResourcePlugin({
          service: pgProjects(pool),
          probe: async () => {
            await pool.query('SELECT id FROM projects LIMIT 0');
          }
        })
      },
      ...(notifications
        ? [
            {
              name: '@keeco/plugins/notifications',
              plugin: createNotificationsResourcePlugin({
                service: notifications,
                probe: async () => {
                  await pool.query('SELECT id FROM app_notifications LIMIT 0');
                }
              })
            }
          ]
        : [])
    ]);
  }
  if (nativePluginAdmission)
    app.addHook('preHandler', async (request) => {
      const proof =
        request.accountPrincipal?.authentication ?? request.sessionPrincipal?.accountAuthentication;
      if (
        proof?.kind === 'account-session' &&
        request.headers['x-keeco-credential-audience'] !== 'management' &&
        request.url.startsWith('/api/v1/') &&
        !request.url.startsWith('/api/v1/auth/') &&
        // Device presence only leases the verified login session. Importing
        // every account plugin here delays the WebSocket upgrade unnecessarily.
        request.url.split('?')[0] !== '/api/v1/account/devices/presence'
      ) {
        if (pool && (await pgAccountPluginContext(pool, proof.accountId)))
          await nativePluginAdmission.provision(proof);
      }
    });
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
          capability === 'files.list' ? ['files.list', 'files.read'] : ['files.read'],
          read
        )
    : undefined;
  const businessPermissions = pool
    ? new CapabilityPermissions(pool, runtime.harness.capabilityCatalog.list)
    : null;
  const notificationPolicy: NonNullable<NotificationRouteOptions['withReadPolicy']> = async (
    request,
    capability,
    action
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
          ...(webTodos?.tools ?? []),
          ...(pool ? meetingToolContributions(() => d.meetingOwners) : []),
          ...(pool ? modelToolContributions(() => d.modelToolOwners) : [])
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
        research: {
          service: researchTools,
          pins: () => d.workflowAgentPins,
          debug: () => agentSessionDebug,
          store: runStore
        },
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
                catalog: (actor) => d.creatorServices!.catalog(actor)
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
      runtimeCatalog: (principal, model) =>
        sessionRuntimeSummaries(sessionDelegates, principal, model),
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
  runtime.harness.capabilityCatalog.declareUnavailable(
    browserNativeToolSpecs(),
    '浏览器宿主尚未启用，或缺少附件与身份服务。'
  );
  runtime.harness.capabilityCatalog.declareUnavailable(
    computerNativeToolSpecs(),
    '计算机驱动尚未配置或未通过宿主校验。'
  );

  // B05: project the native tool inventory and the first-party Office
  // executor onto the harness generation's ToolRuntime. The run-context
  // resolver is a REAL binding: the calling agent's DSH session id resolves
  // the KeeCo run through the agent_session_mappings table (C10 mapping),
  // then the ledger RunRecord loads from the run store. No session (a
  // global call) or no mapping fails closed — never executes without
  // ledger facts (I-04).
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
  nativeToolsHost.registerCapabilities({
    register: (definitions) => runtime.harness.registerCapabilityTools(definitions),
    runFor: nativeRunResolver
  });
  if (d.officeRuntime) {
    runtime.harness.registerCapabilityTools(
      defineExecutorToolDefinitions(
        d.officeRuntime.executor,
        async (input: {
          readonly toolName: string;
          readonly args: Record<string, unknown>;
          readonly signal: AbortSignal;
          readonly runtimeSessionId: string | null;
          readonly callId: string;
        }) => {
          // Same real binding: session → mapped run → ledger invocation
          // context; the operation handler then re-authorizes against the
          // installation pin exactly as the ledger loop does (C07.15).
          const run = await nativeRunResolver(input);
          // R08.2: a harness lease may pin only the run's SEALED composition
          // publication. No placeholder publication, no fake lease — a run
          // without a sealed publication or without a live generation running
          // it refuses here, before any Office effect.
          const publicationId = run.composition?.publicationId ?? null;
          if (!publicationId)
            throw new Error(
              `office_native_context_required: run ${run.id} has no sealed composition publication to pin an Office dispatch`
            );
          const generation = runtime.harness.activeGeneration;
          if (!generation || generation.publicationId !== publicationId)
            throw new Error(
              `office_native_context_required: no active harness generation runs publication ${publicationId} of run ${run.id}`
            );
          // R08.1/R08.3: the logical call id comes from the DSH ToolRunContext
          // and the attempt id is DERIVED from ledger facts (run + call) —
          // deterministic and idempotent across retries, never Date.now().
          const attemptId = `office:${run.id}:${input.callId}`;
          const invocation = invocationOf(
            {
              run,
              call: { id: input.callId },
              command: { capabilityId: `plugin.${d.officeRuntime!.executor.pluginKey}` }
            },
            { id: attemptId, generation: run.leaseGeneration }
          );
          // First production consumer of the shared invocation binder
          // (R08.4): one REAL lease covering the full async call — the
          // caller's cancellation fuses under the lease signal (each layer
          // may only tighten, §17.3) and the exact-once release runs in the
          // operation bridge's finally.
          const trusted = await bindTrustedInvocation(runtime.harness, generation, {
            invocation,
            attemptId,
            leaseGeneration: run.leaseGeneration,
            publicationId,
            bindingId: `office:${run.id}`,
            kind: 'tool',
            extraSignals: [input.signal]
          });
          return { ...trusted, installation: invocation.tool?.plugin ?? null };
        },
        { namePrefix: 'office' }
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
