import { createChannelsPlugin } from '@keeco/channels';
import {
  BoundSessionEntry,
  CapabilityPermissions,
  PgWorkflowRuntime,
  WorkflowAgentPinAuthority,
  connectionToolPins,
  createAgentDriverPlugin,
  createAgentLoopPlugin,
  createLedgerNativeRunResolver,
  createSessionToolApprovalPolicy,
  createWorkflowRunsPlugin,
  nativeReferenceRequest,
  resolveSessionConnectors,
  scopedMemoryLineageGuard,
  workflowBindingAuthority,
  type WorkflowSessionProjection
} from '@keeco/execution-plane';
import { readResourceIdentity } from '@keeco/identity';
import { creatorSessionOwnedTools, optimizationSessionOwnedTools } from '@keeco/plugins/authoring';
import { pluginKeyEnabled } from '@keeco/plugins/composition';
import { authorizeOfficeUse } from '@keeco/plugins/documents';
import { type GenuiSurfacePort } from '@keeco/plugins/interactions';
import { registerCordisAdmission } from '../cordis-admission.js';
import { ownedNativePlugin } from '../cordis-native-executor.js';
import { resolveSessionPluginComposition } from '../cordis-session-binding.js';
import {
  PgRunStore,
  SqlWorkingCheckpointStore,
  createRunHistoryReader,
  runMatchesComposition
} from '@keeco/agent-runtime';
import {
  ChannelError,
  OutboundDispatcher,
  RunCompletionReconciler,
  type ConversationStarter,
  type RunLauncher,
  type RunOutcomeReader
} from '@keeco/channels';
import {
  SessionScheduler,
  createTaskContinuationContributor,
  currentLocationContributor,
  pgProjectContextSource,
  pgProjectWorkspaceFactsSource,
  projectContextContributor,
  projectWorkspaceContributor,
  sessionModelDeltaToPreviewFrame,
  taskWorkingStateContributor
} from '@keeco/execution-plane';
import { createAssemblyModelCapacity } from '@keeco/model-gateway';
import { WEB_HOST_FACTS } from '@keeco/plugins/connections';
import { postgresEngine } from '@keeco/storage';
import { SessionChannelConversationStarter } from '../channel-conversations.js';
import { SessionChannelRunLauncher } from '../channel-launcher.js';
import { MatterHistoryReader, MatterHistoryStore } from '@keeco/legacy-history';
import { memoryRegistration } from '@keeco/plugins';
import { SqlAgentPlatformStore } from '@keeco/plugins/agents';
import { createMemoryContextPlugin, memoryWriteContributor } from '@keeco/plugins/memory';
import { cordisPluginAuthority } from '../cordis-native-text.js';
import {
  accountAuthorityOf,
  agentPinAuthorityOf,
  executionBindingPlugin,
  modelAuthorityOf,
  serviceAccountLivenessAuthorityOf,
  skillAuthorityOf
} from '../execution-binding.js';
import {
  SessionDelegationPump,
  SessionDelivery,
  SessionGoalContinuation,
  SessionService,
  type SessionStore
} from '@keeco/plugins/sessions';
import type { ConnectionsAndProjectsScope } from './connections-projects.js';

/** Declared by a later part; read only once that part has run. */
type Later = {
  kickSessionLane: () => void;
};

/** @internal */
export async function composeExecution(d: ConnectionsAndProjectsScope) {
  const {
    accountIdentityFiber,
    adoptRecoverableApiRuns,
    agentLifecycle,
    agentSessionDebug,
    apiRunOrchestrator,
    app,
    candidateConfigurations,
    catalogCredentials,
    catalogStore,
    channelAdmissionLimiter,
    channelCipher,
    channelCompletion,
    channelIdentityResolver,
    channelOutbound,
    channelOutboundStore,
    channelRouteStore,
    composition,
    config,
    connectionService,
    coreMemory,
    gatewayKeyStore,
    graphSessionCompositions,
    identity,
    installationLifecycle,
    modelPolicy,
    monitor,
    options,
    pluginPlatform,
    pool,
    projectRepositories,
    projectRepositoryClones,
    recordRunObservation,
    routingIdentity,
    runStore,
    runtime,
    runtimePluginControls,
    sandboxLane,
    scope,
    serviceAccounts,
    sessionPreviewHub,
    skillHubUseRecorder,
    skills,
    standardPlugins,
    startupCleanup,
    webBundleHost,
    webTodos,
    workflowRuntimeRef,
    workflowSubtasksRef
  } = d;
  const later = d as unknown as Later;
  // E01 execution-binding authority (official Cordis plugin, rule 8): mounted
  // on the platform runtime context only in the authenticated profile. The
  // composition root contributes dependencies and nothing else — identity
  // (account liveness), agent lifecycle + candidate configuration (release
  // pins and the release's model/skill/plugin selections), the model catalog
  // (authorized resolution + credential authority), skills revisions,
  // plugin-platform rows, the shared targets, the scope. The domain compiler
  // itself is ExecutionBindingAuthority in @keeco/agent-runtime; with a
  // missing model authority (no database catalog) it refuses every
  // authenticated submission — the echo stand-in never degrades into one.
  if (identity) {
    const bindingDeps = {
      ...(webTodos ? { components: webTodos.components } : {}),
      ...(d.nativeTextOptions
        ? {
            sessionComposition: (
              principal: import('@keeco/agent-runtime').ExecutionPrincipal,
              selections: readonly import('@keeco/contracts').SessionPluginSelection[]
            ) =>
              resolveSessionPluginComposition(
                d.nativeTextOptions,
                d.targets,
                principal,
                selections,
                d.readCordisCatalog,
                composition,
                d.standardMcpSession,
                d.bundleSession
              ),
            sessionPlugins: (
              principal: import('@keeco/agent-runtime').ExecutionPrincipal,
              selections: readonly import('@keeco/contracts').SessionPluginSelection[]
            ) =>
              resolveSessionPluginComposition(
                d.nativeTextOptions,
                d.targets,
                principal,
                selections,
                d.readCordisCatalog,
                composition,
                d.standardMcpSession,
                d.bundleSession
              ).then((result) => result.tools)
          }
        : {}),
      // T6: connector selections resolve through the credential seam's live
      // authorization check — sealed pins carry references only, and a revoked
      // or cross-account selection refuses submission outright.
      sessionConnectors: (
        principal: import('@keeco/agent-runtime').ExecutionPrincipal,
        selections: readonly import('@keeco/contracts').SessionConnectorSelection[]
      ) => resolveSessionConnectors(() => connectionService, principal, selections),
      // §7.4.1：注册表里的连接器操作以未绑定引脚进入自由运行代次。
      connectionTools: () =>
        Promise.resolve(
          connectionToolPins(runtime.context.connections?.registry ?? null, WEB_HOST_FACTS)
        ),
      account: accountAuthorityOf(identity, pool),
      agents: agentLifecycle
        ? agentPinAuthorityOf(
            agentLifecycle,
            candidateConfigurations,
            sandboxLane,
            () => workflowRuntimeRef.current
          )
        : null,
      ...(agentSessionDebug ? { agentDebug: agentSessionDebug } : {}),
      model:
        catalogStore && modelPolicy
          ? modelAuthorityOf(catalogStore, modelPolicy, catalogCredentials)
          : null,
      skills: skills ? skillAuthorityOf(skills, undefined, standardPlugins) : null,
      ...(pool
        ? {
            pluginEnabled: (pluginKey: string) =>
              pluginKeyEnabled(
                async (sql, values) => (await pool.query(sql, [...values])).rows,
                config.runtime.workspaceId,
                pluginKey
              )
          }
        : {}),
      skillUses: skillHubUseRecorder,
      plugins:
        pluginPlatform && d.nativeTextOptions
          ? d.bundleSession
            ? d.bundleSession.authority(cordisPluginAuthority(pluginPlatform, d.nativeTextOptions))
            : cordisPluginAuthority(pluginPlatform, d.nativeTextOptions)
          : pluginPlatform,
      // P25b/P01c (round-22 wiring): service-kind subjects are judged through
      // the scope-aware service-account liveness port over the SAME
      // service-account authority and gateway key store assembled above;
      // without a database the port stays null and the authority REFUSES them
      // (missing_service) instead of treating them as bootstrap-minted users.
      services:
        serviceAccounts && gatewayKeyStore
          ? serviceAccountLivenessAuthorityOf(serviceAccounts.authority, gatewayKeyStore)
          : null,
      targets: d.targets,
      // T5: sandbox lane facts — the debug branch defaults a sandbox-pinned
      // run's sealed tool surface to the lane's registered capabilities when
      // the submission carries no tool selection (session debug surface).
      sandbox: sandboxLane,
      // B03: publication identity of the harness generation backing an
      // installation, read from the instance associations mounted by the
      // lifecycle surface; absent association = fact not sealed, never guessed.
      ...(installationLifecycle
        ? {
            pluginPublicationOf: async (installationId: string) => {
              const generation = runtime.harness.installationGeneration(installationId);
              if (!generation || !d.nativeTextOptions) return undefined;
              if (webBundleHost?.isReady(installationId)) return generation.publicationId;
              const row = await pool!.query<{ tenant_id: string; source_namespace: string }>(
                'SELECT i.tenant_id,p.source_namespace FROM plugin_installations i JOIN plugin_packages p ON p.id=i.package_id AND p.tenant_id=i.tenant_id WHERE i.id=$1',
                [installationId]
              );
              const tenantId = row.rows[0]?.tenant_id;
              const owned = tenantId
                ? await ownedNativePlugin(d.nativeTextOptions, tenantId, installationId)
                : null;
              return owned?.generation.publicationId;
            }
          }
        : {}),
      scope
    };
    await composition.mount({
      name: '@keeco/execution-binding',
      plugin: {
        name: 'keeco-execution-binding',
        apply(ctx) {
          executionBindingPlugin.apply(ctx, bindingDeps);
        }
      }
    });
    d.executionBinding = runtime.context.executionBinding;
    // P14/F06: the workflow graph admission chain — the SAME binding
    // dependencies with `agents` swapped for the workflow-lane authority
    // (workflow runtime revisions/releases instead of agent installations).
    // One admission semantics (ExecutionBindingAuthority), two release-pin
    // sources; the graph service below is the only service whose port can
    // advance the runs this resolver seals. Requires the database-backed
    // catalog (workflow model pins are live-resolved per dependency).
    if (pool && catalogStore) {
      const { agents: loopAgentPins, ...workflowBindingBase } = bindingDeps;
      d.workflowAgentPins = loopAgentPins;
      d.workflowGraphResolver = workflowBindingAuthority(
        workflowBindingBase,
        new WorkflowAgentPinAuthority({
          store: new SqlAgentPlatformStore(postgresEngine(pool, { detached: true }), {
            personalDataOwner: 'accountId'
          }),
          models: catalogStore,
          installedAgents: loopAgentPins,
          sandbox: sandboxLane
        })
      );
    }
  }
  // US11 slice (c): the collaboration context reader retired with the
  // aggregate. Historical in-flight outer-run inner runs settle as honest
  // terminal failures at revalidation ('Context reader unavailable' →
  // missing_service) instead of poison-pilling the loop; unified Session runs
  // never carry a collaboration context reference.
  const publishSessionModelDelta = async (
    frame: import('@keeco/agent-runtime').SessionModelDelta
  ) => {
    // The ONE shared US06 mapping (execution-plane session-messages): a
    // frame's item identity is host-independent, and the committed item the
    // projection folds later repairs missed previews.
    sessionPreviewHub.publish(sessionModelDeltaToPreviewFrame(frame));
  };
  await composition.mount({
    name: '@keeco/execution-plane/agent-driver',
    plugin: createAgentDriverPlugin()
  });
  const agentRunFiber = await composition.mount({
    name: '@keeco/execution-plane/agent-runs',
    plugin: createAgentLoopPlugin({
      // B08 (I-12): the API's ledger dispatch loop serves exactly the runs
      // the orchestrator's bridge does NOT hold AND whose sealed identity is
      // explicitly legacy (composition.publicationId === null, R09.4). A
      // sealed run is never served here even while unbridged — it waits for
      // a process running its sealed publication. The two guards are
      // conjoined, never overwrite each other. P14/F06: graph-bound runs are
      // excluded here — only the workflow graph service (mounted below with
      // the GraphExecutionPort) may advance a sealed graph.
      ...(pool
        ? {
            canServeRun: (run: import('@keeco/agent-runtime').RunRecord) =>
              runMatchesComposition(run, null) &&
              !run.binding?.graph &&
              (!apiRunOrchestrator || !apiRunOrchestrator.bridgedRunIds().includes(run.id))
          }
        : apiRunOrchestrator
          ? {
              canServeRun: (run: { id: string }) =>
                !apiRunOrchestrator.bridgedRunIds().includes(run.id)
            }
          : {}),
      store: runStore,
      targets: d.targets,
      // Four-module separation D-1/C-1: advisory capacity facts from the
      // sealed model identity into context assembly. Needs the catalog
      // (secrets-gated); without it assembly proceeds capacity-less and the
      // dispatch-time budget check stays the sole authority.
      ...(catalogStore && modelPolicy
        ? {
            modelCapacity: createAssemblyModelCapacity({
              store: catalogStore,
              policy: modelPolicy
            })
          }
        : {}),
      ...(pool
        ? {
            approvalPolicy: createSessionToolApprovalPolicy({
              runs: new PgRunStore(pool),
              officeUse: (invocation) =>
                authorizeOfficeUse(postgresEngine(pool, { detached: true }), invocation),
              sessionOwnedTools: () => [
                ...creatorSessionOwnedTools(d.creatorRegistry),
                ...(d.optimizationServices
                  ? optimizationSessionOwnedTools(d.optimizationServices)
                  : [])
              ],
              permissions: new CapabilityPermissions(pool, runtime.harness.capabilityCatalog.list)
            })
          }
        : {}),
      onSessionModelDelta: publishSessionModelDelta,
      authority: config.runtime.authority,
      scope,
      workerId: config.runtime.workerId,
      leaseTtlMs: config.runtime.leaseTtlMs,
      // O05: bounded concurrent dispatch + lease renewal for long calls. null
      // lets the service derive leaseTtlMs/3 (floor 500ms).
      maxConcurrentAttempts: config.runtime.maxConcurrentAttempts,
      // T8: debug reserved capacity — full debug slots skip queued debug runs
      // without failing them; null means no debug-specific bound.
      ...(config.runtime.maxConcurrentDebugAttempts !== null
        ? { maxConcurrentDebugAttempts: config.runtime.maxConcurrentDebugAttempts }
        : {}),
      ...(config.runtime.leaseRenewIntervalMs !== null
        ? { leaseRenewIntervalMs: config.runtime.leaseRenewIntervalMs }
        : {}),
      principalScope: true,
      // The bound driver survives a missing worker or a default-generation reload.
      defaultExecutionKind: ({ binding }) =>
        apiRunOrchestrator &&
        !options.modelClient &&
        binding?.model &&
        runtime.harness.durableDefaultConfigured(options.publishedCompositionId)
          ? 'harness'
          : 'legacy',
      // E01 authenticated mode: the official execution-binding plugin (mounted
      // on the platform runtime context) is the single admission authority —
      // submission resolves and seals, dispatch revalidates the sealed facts,
      // recovery quarantines binding-less active runs. Without identity the
      // trusted-local profile keeps its documented binding-free semantics.
      ...(d.executionBinding
        ? {
            resolver: d.executionBinding,
            revalidator: d.executionBinding,
            instructions: d.executionBinding
          }
        : {}),
      // E01 H1 (round-9 production wiring): the authoritative history reader
      // over the SAME ledger this service dispatches from. Submissions that
      // carry server-validated prior-run references now validate and load
      // through it; before this wiring they failed closed with
      // history_unavailable (503) rather than executing as empty history.
      history: createRunHistoryReader(runStore),
      onObservation: recordRunObservation,
      onDispatchSettled: () => later.kickSessionLane()
    })
  });
  const agentRunHost = runtime.context.agentRuns;
  startupCleanup.borrow('agent-runs', () => agentRunHost.runs.quiesce());
  const service = agentRunHost.runs;
  // US11 workflow entry: the unified-session block below mounts later in
  // this bootstrap and owns the shared session store/admission, so the
  // workflow lane reaches its projection through this per-call delegating
  // ref (the plugin options are evaluated HERE, before the session block
  // assigns the target — same lazy-bridge shape as the channel entry). The
  // workflow lane only mounts with a pool, and the session block mounts on
  // the same gate, so by the first pump the target is set; a null target
  // skips the projection honestly (no unified-session surfaces).
  const workflowSessionProjectionRef: { current: WorkflowSessionProjection | null } = {
    current: null
  };
  // P14/F06: the workflow graph run service — a SECOND AgentRunService over
  // the SAME ledger/store, whose `graph` port (built by the host) is the
  // workflow adapter. It admits ONLY graph-bound, composition-null runs, so
  // it partitions cleanly from the loop service above (which excludes
  // graph-bound runs); run state lives only in the ledger and whichever
  // process holds the lease advances it. Graph-bound submissions are sealed
  // 'legacy' — they have no bridge path (AgentRunServiceOptions contract).
  if (d.workflowGraphResolver) {
    await composition.mount({
      name: '@keeco/execution-plane/workflow-runs',
      plugin: createWorkflowRunsPlugin({
        sessionComposition: graphSessionCompositions,
        onSessionModelDelta: publishSessionModelDelta,
        canServeRun: (run: import('@keeco/agent-runtime').RunRecord) =>
          runMatchesComposition(run, null) && !!run.binding?.graph,
        store: runStore,
        targets: d.targets,
        authority: config.runtime.authority,
        scope,
        workerId: config.runtime.workerId,
        leaseTtlMs: config.runtime.leaseTtlMs,
        maxConcurrentAttempts: config.runtime.maxConcurrentAttempts,
        // T8: debug reserved capacity on the graph lane (debug runs execute here).
        ...(config.runtime.maxConcurrentDebugAttempts !== null
          ? { maxConcurrentDebugAttempts: config.runtime.maxConcurrentDebugAttempts }
          : {}),
        ...(config.runtime.leaseRenewIntervalMs !== null
          ? { leaseRenewIntervalMs: config.runtime.leaseRenewIntervalMs }
          : {}),
        principalScope: true,
        resolver: d.workflowGraphResolver,
        revalidator: d.workflowGraphResolver,
        instructions: d.workflowGraphResolver,
        history: createRunHistoryReader(runStore),
        // Graph agent nodes assemble through the same site as the ordinary
        // loop (prepareGraphAgentModel → assembleModelCall), so the advisory
        // capacity port applies identically.
        ...(catalogStore && modelPolicy
          ? {
              modelCapacity: createAssemblyModelCapacity({
                store: catalogStore,
                policy: modelPolicy
              })
            }
          : {}),
        defaultExecutionKind: () => 'legacy',
        onObservation: recordRunObservation,
        onDispatchSettled: () => later.kickSessionLane(),
        approvalPolicy: createSessionToolApprovalPolicy({
          runs: new PgRunStore(pool!),
          officeUse: (invocation) =>
            authorizeOfficeUse(postgresEngine(pool!, { detached: true }), invocation),
          sessionOwnedTools: () => [
            ...creatorSessionOwnedTools(d.creatorRegistry),
            ...(d.optimizationServices ? optimizationSessionOwnedTools(d.optimizationServices) : [])
          ],
          permissions: new CapabilityPermissions(pool!, runtime.harness.capabilityCatalog.list)
        }),
        pool: pool!,
        models: catalogStore!,
        workspaceId: scope.workspaceId,
        agentPins: d.workflowAgentPins,
        ...(agentSessionDebug ? { agentDebug: agentSessionDebug } : {}),
        // US11: each submitted graph run becomes the root run of its
        // execution's unified Session (see the ref above for the ordering).
        sessionProjection: {
          projectSubmittedExecution: (input) => {
            const target = workflowSessionProjectionRef.current;
            if (!target) return Promise.resolve();
            return target.projectSubmittedExecution(input);
          }
        },
        // T5: sandbox-pinned graph specs map to the composed sandbox lane.
        sandbox: sandboxLane
      })
    });
    d.workflowRunsHost = runtime.context.workflowRuns;
    startupCleanup.borrow('workflow-runs', () => d.workflowRunsHost!.runs.quiesce());
  }
  /** P14/F06: the workflow_executions claim/reconcile runtime (routes + pump). */
  const workflowRuntime: PgWorkflowRuntime | null = d.workflowRunsHost?.runtime ?? null;
  // T4: bind the sub-task lane now that the workflow runtime exists. The
  // runtime structurally satisfies WorkflowSubtaskPort (findSubtask/
  // createSubtask/subtaskStatus/countSubtasks beside its own requestCancel —
  // SQL stays in one owner), so the target admitted at assembly gains its
  // execution surface here; without a workflow lane the ref stays null and
  // every workflow.task dispatch refuses 'workflow_task_unavailable' (fail
  // closed, never a silently dropped capability).
  if (workflowRuntime) {
    workflowRuntimeRef.current = workflowRuntime;
    workflowSubtasksRef.current = workflowRuntime;
  }
  // P12 → US11 (全入口收敛): the inbound channel plane admits into real
  // conversations through the UNIFIED session surface — one neutral Session
  // per channel conversation (alias 'channel'), one input per message with
  // the deterministic token channel:{session}:{requestKey}, conversationId =
  // inputId, and the per-message run located from the ledger by its
  // session-input idempotency key. The channels fiber mounts BEFORE the
  // session block composes, so the bridge is a lazy holder assigned at the
  // session block tail (the sessionSurfaceResourcesRef idiom). Without a
  // pool there is no session surface: the starter falls back to the unwired
  // stub and the launcher stays null (admission-only profile) — bounded
  // failure, never a fake admission.
  const boundSessionEntryRef: { current: BoundSessionEntry | null } = { current: null };
  const channelSessionBridge: {
    current: { sessions: SessionService; store: SessionStore } | null;
  } = { current: null };
  // The factory below runs at plugin apply — BEFORE the session block
  // composes — so every channel-port object resolves the bridge PER CALL
  // (the officeVersionPropagation getter idiom). Until the bridge lands the
  // ports fail bounded channel_unavailable; without a pool they never land
  // and the inbound plane is admission-only (launcher/routes null).
  const channelSessionStarter: { current: SessionChannelConversationStarter | null } = {
    current: null
  };
  const channelSessionLauncher: { current: SessionChannelRunLauncher | null } = {
    current: null
  };
  const resolveChannelLauncher = (): SessionChannelRunLauncher | null => {
    if (channelSessionLauncher.current) return channelSessionLauncher.current;
    if (!channelSessionBridge.current || !pool) return null;
    channelSessionLauncher.current = new SessionChannelRunLauncher({
      pool,
      scope,
      onError: (error) =>
        app.log.warn({ err: error }, 'Channel watcher failed; durable reconciliation will retry')
    });
    return channelSessionLauncher.current;
  };
  const channelConversationStarter: ConversationStarter = {
    startConversation: (request) => {
      const bridge = channelSessionBridge.current;
      if (!bridge) {
        return Promise.reject(
          new ChannelError('channel_unavailable', 'messaging: channel is unavailable')
        );
      }
      let starter = channelSessionStarter.current;
      if (starter === null) {
        starter = new SessionChannelConversationStarter({
          sessions: bridge.sessions,
          store: bridge.store,
          scope
        });
        channelSessionStarter.current = starter;
      }
      return starter.startConversation(request);
    }
  };
  const channelLedgerLauncher: RunLauncher & RunOutcomeReader = {
    launch: (request, completion) => {
      const launcher = resolveChannelLauncher();
      if (!launcher) {
        return Promise.reject(
          new ChannelError('channel_unavailable', 'messaging: channel is unavailable')
        );
      }
      return launcher.launch(request, completion);
    },
    outcome: (request) => {
      const launcher = resolveChannelLauncher();
      if (!launcher) {
        return Promise.reject(
          new ChannelError('channel_unavailable', 'messaging: channel is unavailable')
        );
      }
      return launcher.outcome(request);
    }
  };
  const channelsFiber = await composition.mount({
    name: '@keeco/channels',
    plugin: {
      ...createChannelsPlugin((ctx) => {
        const reconciler =
          channelRouteStore && channelCompletion
            ? new RunCompletionReconciler(
                channelRouteStore,
                channelLedgerLauncher,
                channelCompletion
              )
            : null;
        const dispatcher =
          channelOutboundStore && channelCipher
            ? new OutboundDispatcher(channelOutboundStore, channelCipher, {
                get: (provider) => ctx.channelRegistry.registry.sender(provider) ?? undefined
              })
            : null;
        return {
          closeLauncher: () => channelSessionLauncher.current?.close() ?? Promise.resolve(),
          dispatcher,
          reconciler,
          onError: (phase, error) =>
            monitor.record({
              layer: 'L3',
              level: 'error',
              component: 'channels',
              name: `${phase}.tick_failed`,
              message: error instanceof Error ? error.message : 'Channel scan failed'
            }),
          inbound: {
            ...(routingIdentity ? { routingIdentity } : {}),
            identities: options.channelIdentities ?? channelIdentityResolver,
            conversations: options.channelConversations ?? channelConversationStarter,
            launcher:
              channelCompletion && reconciler
                ? (options.channelLauncher ?? channelLedgerLauncher)
                : null,
            completion: channelCompletion,
            routes: reconciler,
            outbound: channelOutbound,
            statusNotice: config.channels?.statusNoticeEnabled ?? true,
            admissionLimiter: channelAdmissionLimiter,
            onWarn: (message, context) => app.log.warn(context, message)
          }
        };
      }),
      inject: ['channelRegistry']
    }
  });
  const channelsHost = runtime.context.channels;
  startupCleanup.borrow('channels', () => channelsHost.close());
  const channelInbound = channelsHost.inbound;
  const currentChannelRegistry = () => runtime.context.channelRegistry?.registry ?? null;
  const currentChannelInbound = () => runtime.context.channels?.inbound ?? null;
  // Core memory (P16 batch 2): self + collaboration memory snapshots and CAS
  // updates over identity/agent/Session memory columns. Database-
  // backed only; without a pool the routes stay unmounted (honest 404).
  if (pool) {
    runtime.context.effect(
      () =>
        runtime.agentContext.addContributor(
          taskWorkingStateContributor(
            runStore,
            new SqlWorkingCheckpointStore(postgresEngine(pool, { detached: true }))
          )
        ),
      'task-working-context'
    );

    runtime.context.effect(
      () =>
        runtime.agentContext.addContributor(
          createTaskContinuationContributor(
            postgresEngine(pool, { detached: true }),
            (source) => readResourceIdentity(pool, source),
            runStore
          )
        ),
      'task-continuation-context'
    );
    runtime.context.effect(
      () => runtime.agentContext.addContributor(currentLocationContributor(pool)),
      'current-location'
    );
    // Phase 2 (2026-10-09): bounded project description + material index for
    // the OWNER of a session's personal project. Shared participants resolve
    // null inside the contributor; no material bytes ever enter context here.
    runtime.context.effect(
      () =>
        runtime.agentContext.addContributor(
          projectContextContributor(pgProjectContextSource(pool))
        ),
      'project-context'
    );
    // Phase 3: bounded workspace facts (AGENTS.md index, branch, dirty count,
    // last command) for the owner's project sessions. Separate from the
    // material snapshot: these facts legitimately change with every command,
    // so identity is project + agents-file index only.
    runtime.context.effect(
      () =>
        runtime.agentContext.addContributor(
          projectWorkspaceContributor(pgProjectWorkspaceFactsSource(pool))
        ),
      'project-workspace'
    );
    runtime.context.effect(
      () =>
        runtime.agentContext.addInputGuard(scopedMemoryLineageGuard(pool, runStore, coreMemory!)),
      'memory-lineage'
    );
  }
  if (pool) {
    d.memoryFiber = await composition.mount(
      runtimePluginControls!.registration(
        'keeco.memory',
        memoryRegistration({
          core: async () => coreMemory!.reopen(),
          async start(ctx) {
            await ctx.plugin(
              createMemoryContextPlugin({
                memory: coreMemory!,
                composer: runtime.agentContext,
                queryFor: async (request) =>
                  (await runStore.getRun(request.runId))?.input.prompt ?? ''
              })
            );
            ctx.effect(
              () => runtime.agentContext.addContributor(memoryWriteContributor(coreMemory!)),
              'memory-write-context'
            );
          }
        })
      )
    );
    if (!runtime.context.get('memory')) {
      coreMemory!.close();
      await coreMemory!.drain();
    }
    // One reference port serves ordinary execution and native generations.
    // Providers register once on agentContext; native generation disposal
    // retracts its adapter without releasing the borrowed composer.
    // Current memory and its authorization must not be skipped on retrieval failure.
    runtime.harness.registerContextEntries([
      {
        kind: 'trusted-section',
        name: 'keeco-platform-identity',
        order: -900,
        trust: 'platform-trusted',
        text: 'You are operating inside the KeeCo execution platform. Platform, workspace and file permissions are enforced server-side; identity, tenant and installation facts come only from the sealed execution context and can never be set through tool arguments.'
      },
      {
        kind: 'references',
        composer: runtime.agentContext,
        requestFor: nativeReferenceRequest(
          createLedgerNativeRunResolver(postgresEngine(pool, { detached: true }), runStore)
        ),
        timeoutMs: config.runtime.context?.contributorTimeoutMs ?? 10_000,
        required: true
      }
    ]);
  }
  // Matter (协作事项, P16 batch 6/7a): board, members, memory, workspace and
  // collaboration binding surfaces. Database-backed only; without a pool the
  // routes stay unmounted (honest 404), like the legacy module.
  const matter = pool
    ? new MatterHistoryReader(new MatterHistoryStore(postgresEngine(pool, { detached: true })))
    : null;
  registerCordisAdmission(app, () => [
    ...runtime.healthIssues(),
    ...composition.healthIssues(accountIdentityFiber ? ['keeco-account-identity'] : [])
  ]);
  if (projectRepositories) app.addHook('preClose', () => projectRepositories.dispose());
  if (projectRepositoryClones) app.addHook('preClose', () => projectRepositoryClones.dispose());
  const streams = new Set<() => void>();
  // Single-flight execution pump (R09): interval ticks, HTTP submit/rewind
  // kicks and legacy-WS command kicks all funnel through one pass, so a slow
  // model call can never stack overlapping dispatch loops. A kick while a pass
  // is in flight schedules exactly one follow-up. Runs live in the ledger, so
  // they keep advancing regardless of client connections — a disconnect never
  // implicitly cancels a task.
  let pumpRunning = false;
  let pumpAgain = false;
  let pumpClosing = false;
  let pumpSettled: Promise<void> = Promise.resolve();
  // US04: the unified-session convergence lane, built later (pool-gated) and
  // drained by every pump pass after the agent-runtime loop.
  let sessionScheduler: SessionScheduler | null = null;
  let sessionActivityRefresh:
    ((scope: { tenantId: string }, sessionId: string) => Promise<void>) | null = null;
  // US06: the goal-continuation lane — due goals become controlled inputs
  // through the SAME admission (deterministic wake tokens), never a side loop.
  let sessionGoalContinuation: SessionGoalContinuation | null = null;
  // US11: the delegation lane — wakes pending joins whose waitFor targets
  // settled and converges dispatched children (DC06). Built with the session
  // block, drained by the same single-flight pump.
  let sessionDelegationPump: SessionDelegationPump | null = null;
  let sessionSurfaceRecovery: GenuiSurfacePort | null = null;
  let sessionDeliveryRecovery: SessionDelivery | null = null;
  let sessionDocumentRepair: (() => Promise<number>) | null = null;
  // EC-06b: the cloud delegation-target recovery pass — built with the
  // pool-gated session block, drained by the same single-flight lane.
  let sessionDelegationTargetRecovery: (() => Promise<void>) | null = null;
  const runPass = async (): Promise<void> => {
    await adoptRecoverableApiRuns();
    try {
      await service.recover();
      await service.dispatchReady();
    } catch (error) {
      monitor.record({
        layer: 'L3',
        level: 'error',
        component: 'agent-runtime',
        name: 'dispatch.tick_failed',
        message: error instanceof Error ? error.message : 'dispatcher tick failed'
      });
    }
    // P14/F06: the workflow lane drain — CAS-claim pending workflow
    // executions into the ledger (idempotently: the durable
    // `workflow:{executionId}` key means a repeated pass can never create a
    // second run), then advance the graph service's own runs and project
    // terminal state / cancel markers back onto the executions.
    if (workflowRuntime && d.workflowRunsHost) {
      try {
        await workflowRuntime.pump();
        await d.workflowRunsHost.runs.recover();
        await d.workflowRunsHost.runs.dispatchReady();
        await workflowRuntime.reconcileTerminal();
      } catch (error) {
        monitor.record({
          layer: 'L3',
          level: 'error',
          component: 'agent-runtime',
          name: 'workflow_dispatch.tick_failed',
          message: error instanceof Error ? error.message : 'workflow dispatch tick failed'
        });
      }
    }
  };
  return {
    agentRunFiber,
    agentRunHost,
    service,
    workflowSessionProjectionRef,
    workflowRuntime,
    boundSessionEntryRef,
    channelSessionBridge,
    channelsFiber,
    channelInbound,
    currentChannelRegistry,
    currentChannelInbound,
    matter,
    streams,
    get pumpRunning() {
      return pumpRunning;
    },
    set pumpRunning(value) {
      pumpRunning = value;
    },
    get pumpAgain() {
      return pumpAgain;
    },
    set pumpAgain(value) {
      pumpAgain = value;
    },
    get pumpClosing() {
      return pumpClosing;
    },
    set pumpClosing(value) {
      pumpClosing = value;
    },
    get pumpSettled() {
      return pumpSettled;
    },
    set pumpSettled(value) {
      pumpSettled = value;
    },
    get sessionScheduler() {
      return sessionScheduler;
    },
    set sessionScheduler(value) {
      sessionScheduler = value;
    },
    get sessionActivityRefresh() {
      return sessionActivityRefresh;
    },
    set sessionActivityRefresh(value) {
      sessionActivityRefresh = value;
    },
    get sessionGoalContinuation() {
      return sessionGoalContinuation;
    },
    set sessionGoalContinuation(value) {
      sessionGoalContinuation = value;
    },
    get sessionDelegationPump() {
      return sessionDelegationPump;
    },
    set sessionDelegationPump(value) {
      sessionDelegationPump = value;
    },
    get sessionSurfaceRecovery() {
      return sessionSurfaceRecovery;
    },
    set sessionSurfaceRecovery(value) {
      sessionSurfaceRecovery = value;
    },
    get sessionDeliveryRecovery() {
      return sessionDeliveryRecovery;
    },
    set sessionDeliveryRecovery(value) {
      sessionDeliveryRecovery = value;
    },
    get sessionDocumentRepair() {
      return sessionDocumentRepair;
    },
    set sessionDocumentRepair(value) {
      sessionDocumentRepair = value;
    },
    get sessionDelegationTargetRecovery() {
      return sessionDelegationTargetRecovery;
    },
    set sessionDelegationTargetRecovery(value) {
      sessionDelegationTargetRecovery = value;
    },
    runPass
  };
}

/** @internal */
export type ExecutionScope = ConnectionsAndProjectsScope &
  Awaited<ReturnType<typeof composeExecution>>;
