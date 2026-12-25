import { collaborationBridge } from '../collaboration-bridge.js';
import localBundles, {
  type PersonalBundle
} from '@keeco/plugins/composition/bindings/personal.bundle';
import { resourceOperation } from '@keeco/plugins/composition/resource-policy';
import { creationPackage } from '../keeco-creation-materials.js';
import { desktopSystemBundles } from '../desktop-system-factories.generated.js';
import { desktopNotificationSync } from '../desktop-notification-plugin.js';
import { verifyConnectionInstance } from '@keeco/execution-plane';
import type { FastifyRequest } from 'fastify';
import type { StandardActor } from '@keeco/plugin-platform';
import { AppStoreError } from '@keeco/plugin-platform/resources';
import { mountDesktopFilePlugins } from '../desktop-file-plugins.js';
import { agendaCapabilityRoute, agendaSnapshotRoute } from '@keeco/contracts/agenda-routes';
import { desktopSearchPredecessor } from '@keeco/plugins/composition';
import { memoryHost } from '@keeco/plugins/composition/libraries/memory-host';

import { hostedLinkeeMem } from '../local-hosted-linkeemem.js';
import { localAgendaAuthority } from '../local-agenda-authority.js';
import { localFeishuAgenda } from '../local-feishu-agenda.js';
import { detectMcpClientInstallations, frameworkMcpConnections } from '../local-mcp-discovery.js';
import { localMeetingAudio } from '../local-meeting-audio.js';
import { localMeetingAuthority } from '../local-meeting-authority.js';
import {
  localMaterialAccess,
  localMaterialPublication,
  sessionMaterialGuards
} from '../local-material-access.js';
import materialContributions, {
  type PersonalMaterial,
  type MaterialGuard
} from '@keeco/plugins/composition/bindings/personal.material';
import { requestOwner } from '../host.js';
import { newEntityId } from '@keeco/ids';
import { recentRegistryCalls } from '../mcp-registry-calls.js';
import { browsableMemoryLibraries } from '../memory-library-content.js';
import { nativePluginHostPeers } from '../native-plugin-runtime.js';
import { PluginUnavailableError } from '../plugin-errors.js';
import {
  installedSystemCalendar,
  systemCalendarSource,
  registerInstalledSystemCalendarRoutes
} from '../plugin-system-calendar.js';
import { ConnectedPeerSessions } from '@keeco/connections';
import connectionContributions, {
  type PersonalConnection,
  type PersonalCalendars
} from '@keeco/plugins/composition/bindings/personal.connection';
import {
  releasePluginDeclaration,
  storedBuiltinPackageName,
  type Principal
} from '@keeco/contracts';
import {
  SqliteCapabilityPermissionStorage,
  createGoalModelBudgetResolver,
  createGovernedAdHocModelCall
} from '@keeco/execution-plane';
import { ModelServiceOwner, readInstalledModelServicesFrom } from '@keeco/model-gateway';
import {
  ModelCatalogService,
  PersonalLocalModelAccessPolicy,
  ProviderCredentialResolver,
  ProviderProbe
} from '@keeco/model-gateway';
import type { LocalRunLedger } from '@keeco/plugin-platform';
import { applyMeetingAgendaSchema, applyMeetingSchema } from '@keeco/local-schema';

import type {
  DesktopExternalAgentSetup,
  ExternalAgentStore
} from '@keeco/plugins/composition/libraries/external-protocol';

import { effectiveRole } from '@keeco/session';
import { sqliteEngine } from '@keeco/storage/driver';
import { join } from 'node:path';
import process from 'node:process';
import { type LocalActor } from '../app-core.js';
import {
  hostRosters,
  initializeHostBundle,
  readHostBundle,
  restoreLocalBundleResources,
  supportsHostPlatform
} from '../builtin-bundles.js';
import { cordisInventory } from '../cordis-inventory.js';
import { registerNativeCapability } from '../cordis-native-services.js';

import { retireKeeWorkspace } from '../kee-workspace-retirement.js';
import { mountLocalBuiltinTools } from '../local-builtin-tools.js';
import { isConnectedModel } from '../local-connected-models.js';
import { localModelGovernance } from '../local-data-models.js';
import { mountLocalDocumentFiles } from '../local-document-files.js';
import { mountLocalFeishuCalendars } from '../local-feishu-calendars.js';
import { LocalFolderRunLedger } from '../local-folder-write-recovery.js';
import { localStandardAuthority } from '../local-plugin-authority.js';
import { openLocalPluginHost } from '../local-plugin-platform.js';
import { localPluginPolicy } from '../local-plugin-policy.js';
import { createLocalSkillService } from '../local-skills.js';
import { mountMeetingAgenda, scheduleProvider } from '../meeting-agenda.js';
import { modelProvider, modelRoutingStore, mountModelRouting } from '../model-routing.js';
import { projectApplicationGuardOf } from '../project-application-policy.js';
import {
  SessionApplicationUnavailable,
  sessionApplicationGuardOf
} from '../session-application-policy.js';
import { sessionMeetings, recordProvider } from '../session-meetings.js';
import type { SessionResourcesScope } from './session-resources.js';

/** Declared by a later part; read only once that part has run. */
type Later = {
  sessionService: import('@keeco/session').SessionService;
  messageLedger: LocalRunLedger;
};

/** @internal */
export async function composeApplications(d: SessionResourcesScope) {
  const {
    host,
    agendaPlugin,
    app,
    artifacts,
    authorityCeilingSource,
    businessPermissions,
    calendarPlugin,
    catalogRouteRefresh,
    catalogServices,
    commandPlugins,
    config,
    connectionCoreStore,
    connectorRuns,
    credentialStore,
    delegationBilling,
    desktopAgents,
    deviceTrust,
    externalSkillPackages,
    feishuPlugin,
    frameworkCodexProfile,
    frameworkHome,
    frameworkMcpRegistry,
    frameworkSkills,
    hostInstallationIds,
    hostPlatform,
    installedApplicationSources,
    browserWorkflows,
    layout,
    localFolders,
    localProviderFetch,
    meetingPlugin,
    memoryTarget,
    meta,
    options,
    pluginBrowser,
    pluginMcpSharing,
    projects,
    projectsPlugin,
    readPersonalArtifact,
    remoteCloudLinks,
    resolveActor,
    resolveCommunity,
    runtimePluginControls,
    scanMcpListeners,
    secrets,
    sessions,
    sessionsPlugin,
    sharedPlugins
  } = d;
  const later = d as unknown as Later;
  const localService =
    <T>(read: () => T | undefined, plugin: typeof agendaPlugin | null) =>
    async (request?: FastifyRequest) => {
      if (!plugin) return undefined;
      const current = read();
      const actor = request?.localActor;
      if (current || !actor) return current;
      const binding = await plugin.resolve({
        tenantId: actor.tenantId,
        subjectId: actor.userId,
        subjectKind: 'user'
      });
      return binding ? read() : undefined;
    };
  const materialProviders: readonly PersonalMaterial[] = materialContributions;
  const guards = new Map<string, MaterialGuard>();
  const owner = () => d.owners.current();
  for (const contribution of materialProviders) {
    const { domain } = contribution;
    if (!domain || guards.has(domain)) throw new Error('invalid_material_provider');
    const admission = d.personalPlugins.authority(domain);
    const guard = await contribution.install({
      ...localMaterialPublication(domain, d.database, artifacts, meta, owner),
      app,
      context: d.runtime.context,
      admission,
      mount: async (registration) => {
        await d.runtime.composition.mountAll([registration]);
      },
      policy: async (ownerId, capability, action) => {
        const actor = await resolveActor();
        if (!actor || actor.ownerId !== ownerId)
          throw Object.assign(new Error('材料权限服务暂不可用。'), { statusCode: 503 });
        return businessPermissions.withApplicationPolicy(actor.userId, capability, action);
      },
      activate: async (request) => {
        const actor = request.localActor;
        return (
          !!actor &&
          !!(await admission.resolve({
            tenantId: actor.tenantId,
            subjectId: actor.userId,
            subjectKind: 'user'
          }))
        );
      },
      unavailable: (label) => new PluginUnavailableError(label),
      account: (request) => requestOwner(request)?.id,
      authorizeSession: async (request, sessionId) => {
        const actor = request.localActor!;
        const scope = { tenantId: actor.tenantId };
        const store = d.runtime.context.personalLocalSessions.store;
        const session = await store.getSession(scope, sessionId);
        const role = effectiveRole(
          await store.listMemberships(scope, sessionId),
          'human',
          actor.userId
        );
        if (
          !session ||
          session.lifecycle !== 'open' ||
          !role ||
          !['owner', 'editor'].includes(role)
        )
          throw Object.assign(new Error('当前会话不可编辑。'), { statusCode: 403 });
      },
      withFileImport: async (request, action) => {
        const actor = request.localActor,
          principal = (request as { keecoPrincipal?: Principal | null }).keecoPrincipal;
        if (!localFileAdmission || !actor || principal?.kind !== 'local-owner')
          throw new Error('material_file_import_required');
        return localFileAdmission({ kind: 'human', principal }, actor, 'files.import', {}, () =>
          action(actor)
        );
      }
    });
    guards.set(domain, guard);
  }
  const materialAccess = localMaterialAccess({ db: d.database, meta, owner, guards });
  Object.defineProperty(d, 'materialAccess', {
    value: materialAccess,
    enumerable: true,
    configurable: true,
    writable: true
  });
  const meetingSkillService = d.runtime.context.personalLocalRuns
    ? await createLocalSkillService(d.database, artifacts, externalSkillPackages)
    : undefined;
  const generateOwnerText = async (
    actor: LocalActor,
    modelIdentifier: string,
    prompt: string,
    auditRequestId: string,
    signal: AbortSignal,
    revalidate: () => Promise<void>,
    responseFormat?: 'json_object'
  ) => {
    if (isConnectedModel(modelIdentifier))
      return (
        (await d.connectedModels.completeText(actor, modelIdentifier, {
          instruction: '',
          prompt,
          signal,
          ...(responseFormat ? { responseFormat } : {}),
          beforeDispatch: revalidate
        })) ?? ''
      );
    const catalog = catalogServices.get()?.catalog;
    if (!catalog || !secrets) throw new Error('Owner model unavailable');
    const call = createGovernedAdHocModelCall({
      goalBudget: createGoalModelBudgetResolver({
        runs: {
          getRun: async (id) => d.runtime.context.personalLocalRuns?.store.getRun(id) ?? null
        },
        admission: d.runtime.context.personalLocalSessions.admission,
        goals: d.runtime.context.personalLocalSessions.store
      }),
      ...(await localModelGovernance(d.database)),

      store: catalog,
      policy: new PersonalLocalModelAccessPolicy(catalog, async (principal) => [principal]),
      credentials: new ProviderCredentialResolver(await secrets.box()),
      ...(delegationBilling.billing ? { wrap: delegationBilling.billing.wrap } : {})
    });
    const result = await call({
      ...actor,
      modelIdentifier,
      generate: {
        transcript: [{ role: 'user', content: prompt }],
        tools: [],
        stream: false,
        signal,
        auditRequestId,
        ...(responseFormat ? { responseFormat } : {}),
        beforeDispatch: revalidate
      }
    });
    return result;
  };
  const generateDefaultOwnerText = async (
    actor: LocalActor,
    prompt: string,
    requestId: string,
    signal: AbortSignal,
    revalidate: () => Promise<void>,
    responseFormat?: 'json_object'
  ) => {
    if (!secrets) throw new Error('owner_model_unavailable');
    const catalog = catalogServices.get()?.catalog;
    if (!catalog) throw Object.assign(new Error('请先配置默认会话模型。'), { statusCode: 503 });
    const credentials = new ProviderCredentialResolver(await secrets.box());
    const policy = new PersonalLocalModelAccessPolicy(catalog, async (principal) => [principal]);
    const models = new ModelCatalogService(
      catalog,
      credentials,
      new ProviderProbe({ store: catalog, credentials, fetchImpl: localProviderFetch }),
      policy
    );
    const selected = await d.connectedModels.defaultView(
      { ...actor, admin: false },
      models,
      catalog
    );
    if (!selected.available || !selected.effectiveModelId)
      throw Object.assign(new Error('请先在模型设置中配置可用的默认会话模型。'), {
        statusCode: 409
      });
    const result = await generateOwnerText(
      actor,
      selected.effectiveModelId,
      prompt,
      requestId,
      signal,
      revalidate,
      responseFormat
    );
    return typeof result === 'string' ? result : (result.content ?? '');
  };
  const sessionPluginPolicy = localPluginPolicy({
    plugin: () => sessionsPlugin,
    owner: () => d.owners.current(),
    permissions: businessPermissions,
    unavailable: () => new SessionApplicationUnavailable()
  });
  const sessionApplicationGuard = sessionApplicationGuardOf(sessionPluginPolicy);
  Object.defineProperty(d, 'sessionApplicationGuard', {
    value: sessionApplicationGuard,
    enumerable: true,
    configurable: true,
    writable: true
  });
  await retireKeeWorkspace(d.database);
  const cloudPeerSessions = new ConnectedPeerSessions({
    links: remoteCloudLinks,
    credentials: deviceTrust,
    verifyInstance: (link) =>
      verifyConnectionInstance(link, options.outboundEnrollment?.fetchImpl ?? fetch),
    fetchImpl: options.outboundEnrollment?.fetchImpl ?? fetch
  });
  const records = recordProvider();
  const meetingApplication = localMeetingAuthority({
    plugin: () => meetingPlugin,
    owner: () => d.owners.current(),
    fence: async () => {
      await d.database.query('SELECT 1');
    },
    policy: async (ownerId, capability, action) => {
      const actor = await resolveActor();
      if (!actor || actor.ownerId !== ownerId)
        throw Object.assign(new Error('会议权限服务暂不可用。'), { statusCode: 503 });
      return businessPermissions.withApplicationPolicy(actor.userId, capability, action);
    }
  });
  await applyMeetingSchema(d.database);
  if (records) {
    await records.recover(sqliteEngine(d.database));
    await d.runtime.composition.mountAll([
      records.register({
        application: meetingApplication,
        ...(options.meetingOrganizeBatchMs === undefined
          ? {}
          : { organizeBatchMs: options.meetingOrganizeBatchMs }),
        commitGuard: (actor, sessionId, write, action, selection) =>
          d.database.withCommitGuard(
            [
              ...sessionMaterialGuards(actor, sessionId, write),
              ...(selection
                ? [
                    {
                      sql: "SELECT session_id FROM session_meetings WHERE session_id=? AND owner_id=? AND json_extract(body,'$.id')=? AND json_extract(body,'$.revision')=?",
                      params: [sessionId, actor.ownerId!, selection.meetingId, selection.revision],
                      expectRows: 1
                    }
                  ]
                : [])
            ],
            action
          ),
        ...(meetingSkillService ? { skills: meetingSkillService } : {}),
        engine: sqliteEngine(d.database),
        sessions: d.runtime.context.personalLocalSessions.store,
        sessionProjects: (actor, ids) => projects.sessionProjects(actor, ids),
        verifyAudio: (actor, id) => d.sessionAttachments.metadata(actor, id),
        ...(secrets
          ? {
              whisper: async (meetingActor, request) => {
                const actor = await resolveActor();
                if (!actor || !actor.ownerId || actor.ownerId !== meetingActor.ownerId)
                  throw Object.assign(new Error('当前设备无权读取此会议。'), { statusCode: 403 });
                const result = await generateOwnerText(
                  actor,
                  request.modelId,
                  request.prompt,
                  newEntityId(),
                  request.signal,
                  request.revalidate
                );
                return typeof result === 'string'
                  ? { text: result }
                  : {
                      text: result.content ?? '',
                      ...(result.usage?.totalTokens ? { tokens: result.usage.totalTokens } : {})
                    };
              }
            }
          : {}),
        tasks: {
          service: () => later.sessionService,
          ledger: () => later.messageLedger,
          admission: d.runtime.context.personalLocalSessions.admission,
          runs: () => d.runtime.context.personalLocalRuns?.store,
          workspaceId: config.runtime.workspaceId,
          ceiling: async (actor) => {
            if (!actor.ownerId) throw new Error('local_owner_required');
            const result = await authorityCeilingSource.ceiling({
              subject: { kind: 'local-owner', ownerId: actor.ownerId },
              workspaceId: config.runtime.workspaceId
            });
            if (!result.ok) throw Object.assign(new Error(result.message), { statusCode: 403 });
            return { ...result.facts };
          }
        }
      })
    ]);
  }
  const connections: readonly PersonalConnection[] = connectionContributions;
  const calendarConnections = new Map<string, PersonalCalendars>();
  if (credentialStore && connectionCoreStore) {
    for (const contribution of connections) {
      const registration = contribution.registration?.({
        controls: runtimePluginControls,
        platform: options.hostProfile ?? 'desktop',
        directory: join(layout.root, 'integrations'),
        localOrigin: config.identity.localOrigin!,
        option: (key) => options[key],
        configuration: (key) => config[key],
        ...(options.hostKey?.resolveSystemProxy
          ? { resolveSystemProxy: (url: string) => options.hostKey!.resolveSystemProxy!(url) }
          : {}),
        actor: async () => {
          const actor = await resolveActor();
          return actor?.ownerId ? { ...actor, ownerId: actor.ownerId } : null;
        }
      });
      if (!registration) continue;
      const mounted = await d.runtime.composition.mountAll([registration]);
      if (!mounted.size) continue;
      const calendars = contribution.calendars?.(d.runtime.context);
      if (calendars) calendarConnections.set(contribution.id, calendars);
    }
  }
  if (
    credentialStore &&
    connectionCoreStore &&
    d.resourceCredentialAuthority &&
    options.hostProfile !== 'mobile'
  )
    await mountLocalFeishuCalendars(app, {
      runtime: d.runtime,
      credentialStore,
      credentialAuthority: d.resourceCredentialAuthority,
      connectionCore: connectionCoreStore,
      feishuPlugin,
      agendaPlugin,
      feishuActive: () =>
        d.pluginPlatform?.hostBundles?.lifetime(feishuPlugin.packageKey).active === true,
      permissions: () => d.localPermissions,
      applicationSources: installedApplicationSources
    });
  const desktopFilePlugins = await mountDesktopFilePlugins({
    platform: hostPlatform,
    composition: d.runtime.composition,
    channel: options.hostProfile === 'mobile' ? undefined : options.hostKey,
    authority: d.localHostPlugin,
    installationId: (key) => hostInstallationIds.get(key),
    owner: () => d.owners.current(),
    store: () => d.pluginPlatform?.store
  });
  const calendar = systemCalendarSource();
  if (calendar && options.hostKey?.systemCalendar && options.hostProfile !== 'mobile') {
    const port: import('@keeco/contracts').SystemCalendarPort = (request) =>
      options.hostKey!.systemCalendar!(request);
    await d.runtime.composition.mountAll([calendar.registration(port)]);
    registerInstalledSystemCalendarRoutes(app, {
      principalOf: (request) =>
        (request as { keecoPrincipal?: Principal | null }).keecoPrincipal ?? null,
      invoke: installedSystemCalendar({
        port,
        plugin: calendarPlugin,
        owner: () => d.owners.current(),
        authorize: async (principal, request, task) => {
          if (request.action === 'status') return task();
          if (principal.kind !== 'local-owner')
            throw Object.assign(new Error('plugin_forbidden'), { statusCode: 403 });
          const decision = await d.runtime.context.authorization.authorize({
            principal,
            action: 'application.invoke',
            resource: { type: 'agenda', id: principal.ownerId, scope: principal.scope },
            context: { operation: `system-calendar.${request.action}` }
          });
          if (decision.effect !== 'allow')
            throw Object.assign(new Error('plugin_forbidden'), { statusCode: 403 });
          return localPluginPolicy({
            plugin: () => agendaPlugin,
            owner: () => d.owners.current(),
            permissions: businessPermissions,
            unavailable: () => new PluginUnavailableError()
          }).withApplicationPolicy(principal.scope.userId, resourceOperation('readAgenda'), task);
        }
      })
    });
  }
  const schedule = scheduleProvider();
  if (schedule) {
    const {
      register: agendaRegistration,
      store: createAgendaStore,
      sessions: createAgendaMeetingPort
    } = schedule;
    await applyMeetingAgendaSchema(d.database);
    const syncReminders = options.hostKey?.syncAgendaReminders?.bind(options.hostKey);
    const reminderDelivery =
      syncReminders && d.desktopSystem.notifications
        ? desktopNotificationSync(d.desktopSystem.notifications, syncReminders)
        : hostPlatform === 'linux'
          ? syncReminders
          : undefined;
    const agendaStore = createAgendaStore(sqliteEngine(d.database), { personalCalendar: true });
    const installedAgenda =
      collaborationBridge()?.calendar(d.runtime.context.pluginResources)?.active &&
      d.resourceCredentialAuthority &&
      connectorRuns
        ? await localFeishuAgenda({
            store: d.runtime.context.pluginResources,
            credentials: d.resourceCredentialAuthority,
            containers: () => d.runtime.context.pluginResourceExternalContainers,
            runs: connectorRuns.store,
            invocation: () => d.runtime.context.connections.invocation,
            authorization: d.runtime.context.authorization,
            owner: () => d.owners.current(),
            policy: localPluginPolicy({
              plugin: () => agendaPlugin,
              owner: () => d.owners.current(),
              permissions: businessPermissions,
              unavailable: () => new AppStoreError('app_store_host_unavailable')
            }).withApplicationPolicy,
            coordinate: (key, task) => d.database.coordinate(key, task)
          })
        : undefined;
    const agendaAuthority = await localAgendaAuthority({
      ...(installedAgenda ? { withInstalledSource: installedAgenda.withInstalledSource } : {}),
      policy: async (ownerId, capability, task) => {
        const actor = await resolveActor();
        if (!actor || actor.ownerId !== ownerId) throw new Error('agenda_owner_required');
        return businessPermissions.withApplicationPolicy(actor.userId, capability, task);
      },
      database: d.database,
      store: agendaStore,
      plugin: () => agendaPlugin,
      authorization: d.runtime.context.authorization,
      owner: () => d.owners.current()
    });
    await d.runtime.composition.mountAll([
      agendaRegistration({
        ...agendaAuthority,
        ...(installedAgenda ? { externalCalendars: installedAgenda.externalCalendars } : {}),
        backgroundInvocation: async () => {
          const owner = await d.owners.current();
          if (!owner) throw new Error('local_owner_required');
          const ceiling = await authorityCeilingSource.ceiling({
            subject: { kind: 'local-owner', ownerId: owner.ownerId },
            workspaceId: config.runtime.workspaceId
          });
          if (!ceiling.ok || !ceiling.facts.localOwnerAuthentication)
            throw new Error('local_owner_required');
          return {
            kind: 'background',
            principal: {
              ...ceiling.facts.localOwnerAuthentication,
              scope: { tenantId: owner.tenantId, userId: owner.userId }
            }
          };
        },
        manualLocalOnly: true,
        ...(credentialStore ? { calendarConnections } : {}),
        calendarAccount: async () => (await resolveActor())?.ownerId ?? null,
        ...(secrets
          ? {
              parseText: async (
                accountId: string,
                prompt: string,
                requestId: string,
                signal: AbortSignal,
                revalidate: () => Promise<void>
              ) => {
                const actor = await resolveActor();
                if (!actor || actor.ownerId !== accountId)
                  throw Object.assign(new Error('当前设备无权解析此日程。'), { statusCode: 403 });
                return generateDefaultOwnerText(actor, prompt, requestId, signal, revalidate);
              }
            }
          : {}),
        store: agendaStore,
        ...(reminderDelivery
          ? {
              reminders: {
                account: async () => (await resolveActor())?.ownerId ?? null,
                sync: reminderDelivery
              }
            }
          : {}),
        meeting: createAgendaMeetingPort({
          ownerKind: 'local-owner',
          projects,
          sessions: d.runtime.context.personalLocalSessions.store,
          actor: resolveActor,
          workspaceId: config.runtime.workspaceId,
          ...(options.hostKey?.openMeetingUrl
            ? {
                openExternal: (url: string, meetingCode?: string) =>
                  options.hostKey!.openMeetingUrl!(url, meetingCode)
              }
            : {})
        }),
        validateAccount: async (accountId) => {
          const current = await resolveActor();
          if (!current || current.ownerId !== accountId)
            throw Object.assign(new Error('当前设备无权访问此日程。'), { statusCode: 403 });
        }
      })
    ]);
    const agendaService = localService(() => schedule.current(d.runtime.context), agendaPlugin);
    mountMeetingAgenda(
      app,
      (request) => {
        const path = request.routeOptions.url;
        // Project lookups and reminder checks must not install an unused agenda.
        return agendaService(
          path === agendaSnapshotRoute.path || path === agendaCapabilityRoute.path
            ? request
            : undefined
        );
      },
      (request) => requestOwner(request)?.id,
      (request) => {
        const principal = (request as { keecoPrincipal?: Principal | null }).keecoPrincipal;
        return principal && principal.kind !== 'agent-run' ? { kind: 'human', principal } : null;
      }
    );
  }
  if (connectionCoreStore)
    for (const contribution of connections)
      contribution.routes?.(
        app,
        d.runtime.context,
        (request) => requestOwner(request)?.id,
        async (request) => {
          const actor = request.localActor;
          if (!actor) return false;
          return !!(await d.personalPlugins
            .authority(contribution.id)
            .resolve({ tenantId: actor.tenantId, subjectId: actor.userId, subjectKind: 'user' }));
        }
      );
  const meetingAudio = localMeetingAudio({
    db: d.database,
    meta,
    artifacts,
    sessions: sessions.store,
    owner: () => d.owners.current(),
    application: records
      ? meetingApplication
      : async () => {
          throw new PluginUnavailableError('会议插件');
        }
  });
  Object.defineProperty(d, 'meetingAudio', {
    value: meetingAudio,
    enumerable: true,
    configurable: true,
    writable: true
  });
  const meetings = sessionMeetings(
    host,
    localService(() => records?.current(d.runtime.context), meetingPlugin)
  );
  if (records) d.product.sessionMeetings(meetings);
  Object.defineProperty(d, 'meetings', {
    value: meetings,
    enumerable: true,
    configurable: true,
    writable: true
  });
  let attachmentParsing:
    | Pick<
        Awaited<ReturnType<typeof mountLocalDocumentFiles>>,
        'extractAttachmentText' | 'understandAttachment'
      >
    | undefined;
  let externalSetup: DesktopExternalAgentSetup | undefined;
  let externalStore: ExternalAgentStore | undefined;
  Object.defineProperty(d, 'externalStore', {
    get: () => externalStore,
    set: (value) => {
      externalStore = value;
    },
    enumerable: true,
    configurable: true
  });
  let localFileAdmission: import('@keeco/files').FileAdmission | undefined;
  let localFolderRunLedger: LocalFolderRunLedger | undefined;
  let localPermissionStorage: SqliteCapabilityPermissionStorage | undefined;
  let projectApplicationGuard:
    import('@keeco/session/portable').ProjectApplicationGuard | undefined;
  let restoreBrowserPage:
    Awaited<ReturnType<typeof mountLocalBuiltinTools>>['browserPages']['restore'] | undefined;
  const snapshotReadiness = () =>
    d.runtime.context.get('workspaceExecution') &&
    d.runtime.context.get('codingSandbox')?.readiness;
  // Register before restoring installed bundles so the installation owns the routing lifetime.
  let localModelRouting: import('@keeco/execution-plane').SessionModelSelectionPort | undefined;
  let localModelService: ModelCatalogService | undefined;
  if (secrets) {
    const catalog = d.runtime.context.personalLocalModelCatalog.catalog;
    const credentials = new ProviderCredentialResolver(await secrets.box());
    const modelService = new ModelCatalogService(
      catalog,
      credentials,
      new ProviderProbe({ store: catalog, credentials, fetchImpl: localProviderFetch }),
      new PersonalLocalModelAccessPolicy(catalog, async (principal) => [principal]),
      // B04 parity: a provider change hot-swaps the governed route set for
      // subsequent dispatches (in-flight requests keep the registration
      // they resolved, C08.12). The holder is unfilled on hosts without the
      // A2 bridge — the catalog then serves reads/writes only, as before.
      () => catalogRouteRefresh.refresh?.()
    );
    localModelService = modelService;
    if (modelProvider)
      localModelRouting = await mountModelRouting({
        composition: d.runtime.composition,
        enabled: async () =>
          !!modelProvider &&
          d.pluginPlatform?.hostBundles?.lifetime(modelProvider.packageKey).active === true,
        app,
        context: d.runtime.context,
        store: await modelRoutingStore({ sqlite: d.database }),
        decisionCatalog: modelService,
        actor: async (request) => {
          const actor = request.localActor;
          if (!actor?.ownerId) throw new Error('authentication_required');
          return { ...actor, ownerId: actor.ownerId, admin: false };
        },
        executionActor: async (request) => {
          const actor = await resolveActor();
          if (
            !actor?.ownerId ||
            request.principal.subject.kind !== 'user' ||
            request.principal.subject.id !== actor.userId ||
            request.principal.tenantId !== actor.tenantId
          )
            throw new Error('authentication_required');
          return { ...actor, ownerId: actor.ownerId, admin: false };
        },
        models: async (actor) => [
          ...(await modelService.listModelsForUser(actor, 'execution', 'language')),
          ...(await d.connectedModels.views(
            { tenantId: actor.tenantId, userId: actor.userId! },
            'language'
          ))
        ],
        defaultModel: (actor) => d.connectedModels.defaultView(actor, modelService, catalog)
      });
  }
  type DesktopBundleName =
    (typeof hostRosters.desktop)[number] | (typeof desktopAgents)[number]['definition']['provider'];
  const mobileProfile = new Set<string>(hostRosters.mobile);
  const hostBundles = (
    await Promise.all(
      [...hostRosters.desktop, ...desktopAgents.map(({ definition }) => definition.provider)].map(
        async (name: DesktopBundleName) => {
          const bundle = await readHostBundle(name, { deferFileDecoding: true });
          if (options.hostProfile === 'mobile') {
            const visible = bundle.desktopMobileCatalog
              ? bundle.desktopMobileCatalog === 'visible'
              : mobileProfile.has(name);
            if (!visible) return;
            if (!supportsHostPlatform(bundle, hostPlatform))
              return { ...bundle, hostRequirement: 'desktop-host' as const };
          }
          if (d.unavailableProducers.has(name))
            return { ...bundle, hostRequirement: 'desktop-host' as const };
          return bundle;
        }
      )
    )
  ).filter((bundle) => bundle !== undefined);
  const startup: readonly PersonalBundle[] = localBundles;
  const firstStart = new Set<string>();
  const everyStart = new Set<string>();
  for (const policy of startup) {
    if (
      policy.initiallyDisabled ||
      (policy.activationKey &&
        !(await d.runtimePluginControls.authorizationSnapshot(policy.activationKey)))
    )
      d.initiallyDisabled.add(policy.packageKey);
    if (policy.prepareOnStart) everyStart.add(policy.packageKey);
    if (policy.prepareOnFirstStart) firstStart.add(policy.packageKey);
  }
  const preparing = new Map<string, Promise<void>>();
  const prepareLocalBundle = async (actor: StandardActor, packageKey: string) => {
    const service = d.pluginPlatform?.service;
    const bundle = hostBundles.find((bundle) => bundle.supply.packageKey === packageKey);
    if (!bundle || !service || hostInstallationIds.has(packageKey)) return;
    const key = JSON.stringify([actor.tenantId, actor.subjectId, packageKey]);
    const pending = preparing.get(key);
    if (pending) return pending;
    const operation = (async () => {
      const available = d.runtime.composition.snapshot();
      const acquirable =
        supportsHostPlatform(bundle, hostPlatform) &&
        bundle.entries.every((entry) =>
          available.some((row) => row.id === entry.id && row.name === entry.name && row.registered)
        );
      const enabled = !d.initiallyDisabled.has(bundle.supply.packageKey) && acquirable;
      const installation = await initializeHostBundle(service, actor, bundle, {
        enabled,
        recoverSystemCleanup: acquirable
      });
      if (installation.observedState === 'tombstoned') return;
      const state = await service.inspect(actor, installation.id);
      if (d.pluginPlatform?.hostBundles?.binding(state.revision))
        hostInstallationIds.set(packageKey, installation.id);
    })().finally(() => preparing.delete(key));
    preparing.set(key, operation);
    return operation;
  };
  let releaseModelServices: (() => void) | undefined;
  app.addHook('onClose', async () => releaseModelServices?.());
  const restoreLocalBundles = async (
    service: Parameters<typeof initializeHostBundle>[0],
    actor: StandardActor
  ) => {
    options.onStartupStage?.('builtin-apps');
    await restoreLocalBundleResources(service, actor, hostBundles);
    await service.restoreProcessResources(['model-service']);
    const releasePrevious = releaseModelServices;
    releaseModelServices = readInstalledModelServicesFrom(service);
    releasePrevious?.();
    // An existing installation, including a tombstone, is a persisted user choice.
    const known = await service.listInstallations(actor, 'bundle-host');
    const initialized = known.some(
      ({ installation }) =>
        installation.scopeKind === 'user' && installation.scopeId === actor.subjectId
    );
    if (!initialized) for (const key of firstStart) await prepareLocalBundle(actor, key);
    for (const key of everyStart) await prepareLocalBundle(actor, key);
    const installed = await service.listInstallations(actor, 'bundle-host');
    // Carry the previous search choice forward before upgrading the combined
    // files bundle. Its replacement no longer declares the search operation.
    const searchKey = desktopFilePlugins?.pathSearch?.packageKey;
    const previous = searchKey && desktopSearchPredecessor(searchKey);
    if (
      searchKey &&
      previous &&
      installed.some(
        ({ installation, revision }) =>
          installation.scopeKind === 'user' &&
          installation.scopeId === actor.subjectId &&
          storedBuiltinPackageName(revision.packageKey) === previous &&
          releasePluginDeclaration(revision)?.capabilities.some(
            (op) => op.id === 'local.paths.search'
          )
      )
    )
      await prepareLocalBundle(actor, searchKey);
    for (const { installation, revision, control } of installed) {
      if (
        installation.scopeKind !== 'user' ||
        installation.scopeId !== actor.subjectId ||
        installation.observedState === 'tombstoned'
      )
        continue;
      const packageKey = storedBuiltinPackageName(revision.packageKey);
      if (hostInstallationIds.has(packageKey)) continue;
      const bundle = d.pluginPlatform?.hostBundles?.binding(revision);
      // Only remember the identity. Uses still check live admission, and upgrades,
      // interrupted activations and missing manifest bindings still go through provisioning.
      if (
        bundle &&
        installation.observedState === 'active' &&
        control.phase === 'idle' &&
        (!bundle.supply.files.some((file) => file.path === 'keeco.yaml') ||
          (revision.manifestIndex &&
            control.manifestBindings?.some((binding) => binding.packageId === revision.packageId)))
      ) {
        hostInstallationIds.set(packageKey, installation.id);
        continue;
      }
      await prepareLocalBundle(actor, packageKey);
    }
  };
  const existingMemoryClient = (actor: StandardActor, id: string, url: string) =>
    d.localMcp?.existingMemoryClient(actor, id, url) ?? Promise.resolve(id);
  const memoryManagement = memoryHost?.memoryManagement;
  const hostedMemory =
    memoryHost && memoryTarget
      ? hostedLinkeeMem(
          join(layout.pluginsDir, memoryHost.managedMemory.directory),
          frameworkHome,
          () => d.localMcp
        )
      : undefined;
  if (hostedMemory) app.addHook('onClose', () => hostedMemory.close());
  const memoryServer =
    memoryHost && pluginMcpSharing && memoryTarget && hostedMemory
      ? memoryHost.createMemoryServerHost({
          target: memoryTarget,
          hosted: hostedMemory,
          listener: pluginMcpSharing,
          currentOwner: () => d.owners.current(),
          coordinate: d.database.coordinate.bind(d.database),
          scan: scanMcpListeners,
          existingClient: existingMemoryClient,
          availableComponents: async (actor) =>
            d.localMcp?.owner.availableComponents({
              ...actor,
              workspaceId: config.runtime.workspaceId,
              source: 'trusted-local'
            }),
          connectionIssue: async (actor, id, url) =>
            d.localMcp?.memoryConnectionIssue(actor, id, url),
          connect: async (actor, id, url, consent, version) =>
            d.localMcp?.connectMemory(actor, id, url, consent, version),
          available: () => !!d.localMcp,
          legacyCoreActive: async () =>
            !!memoryManagement && (await runtimePluginControls.view(memoryManagement.key)).active,
          restoreFailed: (error, step) => {
            const { code } = (error ?? {}) as { code?: unknown };
            app.log.warn(
              {
                step,
                code: typeof code === 'string' && /^[a-z0-9_]+$/i.test(code) ? code : undefined
              },
              'Could not restore the installed LinkeeMem service'
            );
          }
        })
      : undefined;

  const openPluginPlatform = async (
    resourceOwners: NonNullable<Parameters<typeof openLocalPluginHost>[0]['owners']> = {}
  ) => {
    d.pluginPlatform = await openLocalPluginHost({
      product: d.product,
      ...(options.hostProfile !== 'mobile'
        ? { directory: { root: layout.pluginsDir, owner: resolveActor } }
        : {}),
      workspaceId: config.runtime.workspaceId,
      runtimeControls: runtimePluginControls,
      mcpRegistry: {
        outbound: (actor) =>
          recentRegistryCalls(
            d.runtime.context.personalLocalRuns ? d.database : null,
            d.localMcp?.owner,
            config.runtime.workspaceId,
            actor
          ),
        ...(pluginMcpSharing && frameworkMcpRegistry
          ? {
              local: async (ownerId: string) => ({
                ...(await scanMcpListeners()),
                sources: await frameworkMcpRegistry.list(ownerId),
                pluginClientNames: await pluginMcpSharing.clientConfigNames(ownerId),
                calls: await pluginMcpSharing.recentCalls(ownerId)
              }),
              installations: async () =>
                detectMcpClientInstallations(
                  (await d.externalDiscovery?.scan()) ?? [],
                  frameworkHome,
                  process.env.PATH ?? ''
                ),
              framework: (framework: import('@keeco/contracts').McpFramework) =>
                frameworkMcpConnections(frameworkHome, frameworkCodexProfile, framework)
            }
          : {}),
        discovery: config.mcp?.discovery,
        embedded: () => d.localTools?.embeddedMcpServices() ?? []
      },
      standardHosts: {
        ...(memoryServer ? { memoryServer } : {}),
        browsableMemoryLibraries: (actor: StandardActor) =>
          browsableMemoryLibraries(d.localMcp?.session, actor, 'trusted-local')
      },
      prepareLocalBundle,
      onBuiltinInstalled: (key, id) => {
        hostInstallationIds.set(key, id);
        d.desktopSystem.installed(key);
      },
      managedOffers: [
        ...d.pluginContributions.map((contribution) => contribution.offer),
        {
          key: creationPackage.packageKey,
          agentPlugin: creationPackage,
          scope: async () => 'user' as const,
          available: async () =>
            d.runtime.composition
              .snapshot()
              .some((entry) => entry.id === creationPackage.packageKey && !!entry.registered),
          catalog: { publisher: 'KeeCo', developer: 'KeeCo', purpose: 'agents' }
        }
      ],
      community: resolveCommunity,
      cordisInventory: (actor) =>
        cordisInventory({
          runtime: d.runtime,
          actor,
          bundles: hostBundles,
          processVisible: true,
          session: d.localBundles
        }),
      app,
      sharedMcpPackages: sharedPlugins.map((p) => p.key),
      skillOrigins: async (request) =>
        request.localActor && frameworkSkills
          ? frameworkSkills.installationOrigins(request.localActor)
          : [],
      connectedMcp: async (actor) =>
        (await d.localMcp?.owner.availableComponents({
          tenantId: actor.tenantId,
          workspaceId: config.runtime.workspaceId,
          subjectKind: actor.subjectKind,
          subjectId: actor.subjectId,
          source: 'http-session'
        })) ?? [],
      connectionSource: async (actor, provider, revision) => {
        const owner = await d.owners.current();
        if (!owner || owner.userId !== actor.subjectId || owner.tenantId !== actor.tenantId)
          return undefined;
        const source = await d.runtime.context.pluginResources.catalog.findSource(
          { kind: 'local-owner', id: owner.ownerId },
          'keeco.native-descriptions',
          provider,
          revision
        );
        return source?.source && source.item.head.versionId === source.source.versionId
          ? source.item.id
          : undefined;
      },
      database: d.database,
      artifacts: () => artifacts,
      native: {
        host: d.runtime.harness,
        root: layout.pluginsDir,
        hostPeers: await nativePluginHostPeers(),
        access: {
          withArtifactRead: (p, id, task) =>
            readPersonalArtifact({ userId: p.subjectId, tenantId: p.tenantId }, id, task),
          connections: () => d.runtime.context.connections,
          principalOf: (id) => d.agendaPrincipalOf(id)
        },
        services: async (context, request, catalog, files, browserKind) => [
          ...pluginBrowser.services(
            context,
            request,
            catalog,
            browserKind,
            browserKind === 'page' &&
              catalog &&
              JSON.parse(new TextDecoder().decode(catalog)).schema === 'mcp.runtime/2'
              ? await browserWorkflows?.mount(files ?? [])
              : undefined
          ),
          ...(files
            ? (
                await Promise.all(
                  [...d.producers.values()].map(
                    (producer) => producer.services?.(context, request.publicationId, files) ?? []
                  )
                )
              ).flat()
            : [])
        ],
        modelClient: () => d.localPluginModelClient,
        registerCapability: (request, tenantId) =>
          registerNativeCapability(d.runtime.harness, request, tenantId, (name) =>
            d.localBundles?.target.describeCapability?.(name)
          )
      },
      hostBundles: {
        bundles: hostBundles,
        composition: d.runtime.composition,
        platform: hostPlatform,
        offerProbe(domain) {
          if (
            !Object.hasOwn(desktopSystemBundles, domain) ||
            desktopSystemBundles[domain as keyof typeof desktopSystemBundles] !== 'desktop'
          )
            return;
          // Only factories mounted for this OS can probe the native host. Disabled ones remain discoverable.
          return (
            d.desktopSystem.offerProbe(domain) ??
            desktopFilePlugins?.offerProbe(domain) ??
            (async () => false)
          );
        }
      },
      owners: {
        'session-command': commandPlugins,
        'model-service': new ModelServiceOwner(),
        ...resourceOwners
      },
      customMcpPrograms: () => d.localMcp?.customMcpPrograms ?? [],
      onService: (service) => {
        d.standardPluginService = service;
        commandPlugins.setService(service);
        d.localMcp?.setService(service);
      },
      publisher: () => null,
      ports: () => ({}),
      resolveActor: async (request) =>
        request.localActor
          ? {
              tenantId: request.localActor.tenantId,
              subjectId: request.localActor.userId,
              subjectKind: 'user'
            }
          : null,
      authority: (store) =>
        localStandardAuthority(store, () => d.owners.current(), config.runtime.workspaceId),
      authorizeRun: async (actor, runId) => {
        const owner = await d.owners.current();
        const runs = d.runtime.context.personalLocalRuns;
        const run = await runs?.store.getRun(runId);
        const principal = run?.binding?.principal;
        return (
          !!owner &&
          owner.userId === actor.subjectId &&
          owner.tenantId === actor.tenantId &&
          actor.subjectKind === 'user' &&
          run?.status === 'running' &&
          run.workspaceId === config.runtime.workspaceId &&
          principal?.tenantId === actor.tenantId &&
          principal.subject.kind === 'user' &&
          principal.subject.id === actor.subjectId &&
          (!run.input.sessionContext ||
            (await runs?.store.revalidateSessionRun?.(run.id))?.ok === true)
        );
      }
    });
    await memoryServer?.restore(d.pluginPlatform.service);
    return d.pluginPlatform;
  };
  if (options.hostProfile !== 'mobile') {
    projectApplicationGuard = projectApplicationGuardOf(
      localPluginPolicy({
        owner: () => d.owners.current(),
        permissions: businessPermissions,
        plugin: () => projectsPlugin,
        unavailable: () =>
          Object.assign(new Error('项目暂不可用，请重试。'), {
            statusCode: 409,
            applicationPublicMessage: '项目暂不可用，请重试。'
          })
      })
    );
    localFolders?.attachApplicationGuard(projectApplicationGuard);
  }
  return {
    schedule,
    generateOwnerText,
    materialAccess,
    materialProviders,
    enterpriseLink: localService(() => d.runtime.context.get('enterpriseLink'), d.starmapPlugin),
    peerConnections: localService(() => d.runtime.context.get('peerConnections'), d.starmapPlugin),
    meetingSkillService,
    sessionPluginPolicy,
    sessionApplicationGuard,
    cloudPeerSessions,
    records,
    meetingAudio,
    meetings,
    get attachmentParsing() {
      return attachmentParsing;
    },
    set attachmentParsing(value) {
      attachmentParsing = value;
    },
    get externalSetup() {
      return externalSetup;
    },
    set externalSetup(value) {
      externalSetup = value;
    },
    get externalStore() {
      return externalStore;
    },
    set externalStore(value) {
      externalStore = value;
    },
    get localFileAdmission() {
      return localFileAdmission;
    },
    set localFileAdmission(value) {
      localFileAdmission = value;
    },
    get localFolderRunLedger() {
      return localFolderRunLedger;
    },
    set localFolderRunLedger(value) {
      localFolderRunLedger = value;
    },
    get localPermissionStorage() {
      return localPermissionStorage;
    },
    set localPermissionStorage(value) {
      localPermissionStorage = value;
    },
    get projectApplicationGuard() {
      return projectApplicationGuard;
    },
    set projectApplicationGuard(value) {
      projectApplicationGuard = value;
    },
    get restoreBrowserPage() {
      return restoreBrowserPage;
    },
    set restoreBrowserPage(value) {
      restoreBrowserPage = value;
    },
    snapshotReadiness,
    desktopFilePlugins,
    get localModelRouting() {
      return localModelRouting;
    },
    set localModelRouting(value) {
      localModelRouting = value;
    },
    get localModelService() {
      return localModelService;
    },
    set localModelService(value) {
      localModelService = value;
    },
    hostBundles,
    restoreLocalBundles,
    prepareLocalBundle,
    hostedMemory,
    memoryServer,
    openPluginPlatform
  };
}

/** @internal */
export type ApplicationsScope = SessionResourcesScope &
  Awaited<ReturnType<typeof composeApplications>>;
