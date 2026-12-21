import { desktopSystemBundles } from '../desktop-system-factories.generated.js';
import { desktopNotificationSync } from '../desktop-notification-plugin.js';
import { verifyConnectionInstance } from '@keeco/execution-plane';
import type { FastifyRequest } from 'fastify';
import type { StandardActor } from '@keeco/plugin-platform';
import { AppStoreError } from '@keeco/plugin-platform/resources';
import { mountDesktopFilePlugins } from '../desktop-file-plugins.js';
import {
  calendarPackage,
  calendarProjection,
  createCalendarResourcePlugin
} from '@keeco/plugins/calendar';
import { agendaCapabilityRoute, agendaSnapshotRoute } from '@keeco/contracts/agenda-routes';
import {
  FEISHU_APP_REVISION,
  authMethodRegistration,
  desktopSearchPredecessor
} from '@keeco/plugins/composition';
import { memoryProjection } from '@keeco/plugins/memory';
import { hostedLinkeeMem } from '../local-hosted-linkeemem.js';
import { createMemoryServerHost } from '@keeco/plugins/memory/host/server';
import { localAgendaAuthority } from '../local-agenda-authority.js';
import { localFeishuAgenda } from '../local-feishu-agenda.js';
import { detectMcpClientInstallations, frameworkMcpConnections } from '../local-mcp-discovery.js';
import { localMeetingAudio, meetingSessionGuards } from '../local-meeting-audio.js';
import { localMeetingAuthority } from '../local-meeting-authority.js';
import { localWhiteboardAuthority } from '../local-whiteboard-authority.js';
import { localWhiteboardMaterial } from '../local-whiteboard-material.js';
import { requestOwner } from '../host.js';
import { newEntityId } from '@keeco/ids';
import { recentRegistryCalls } from '../mcp-registry-calls.js';
import { browsableMemoryLibraries } from '../memory-library-content.js';
import { nativePluginHostPeers } from '../native-plugin-runtime.js';
import { PluginUnavailableError } from '../plugin-errors.js';
import {
  installedSystemCalendar,
  registerInstalledSystemCalendarRoutes
} from '../plugin-system-calendar.js';
import { ConnectedPeerSessions } from '@keeco/connections';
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
import {
  applyMeetingAgendaSchema,
  applyWhiteboardSchema,
  applyMeetingSchema
} from '@keeco/local-schema';
import {
  createAgendaMeetingPort,
  createAgendaStore,
  createMeetingAgendaPlugin
} from '@keeco/plugins/agenda';
import { DesktopExternalAgentSetup, openExternalAgentStore } from '@keeco/plugins/external-agents';
import { createFeishuAppAuthMethod, createFeishuPlugin } from '@keeco/plugins/feishu';
import {
  createMeetingPlugin,
  createMeetingStore,
  meetingProjection,
  createMeetingTaskPort,
  interruptLocalMeetings
} from '@keeco/plugins/meeting';
import { effectiveRole } from '@keeco/plugins/sessions';
import { createTencentMeetingConnectionPlugin } from '@keeco/plugins/tencent-meeting';
import { createWhiteboardStore, createWhiteboardPlugin } from '@keeco/plugins/whiteboard';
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
import { mountFeishuConnection } from '../feishu-connection.js';
import { retireKeeWorkspace } from '../kee-workspace-retirement.js';
import { mountLocalBuiltinTools } from '../local-builtin-tools.js';
import { isConnectedModel } from '../local-connected-models.js';
import { localModelGovernance } from '../local-data-models.js';
import { mountLocalDocumentFiles } from '../local-document-files.js';
import { mountLocalFeishuCalendars } from '../local-feishu-calendars.js';
import { LocalFolderRunLedger } from '../local-folder-write-recovery.js';
import { openLocalPluginHost } from '../local-plugin-platform.js';
import { localPluginPolicy } from '../local-plugin-policy.js';
import { createLocalSkillService } from '../local-skills.js';
import { mountMeetingAgenda } from '../meeting-agenda.js';
import { modelRoutingStore, mountModelRouting } from '../model-routing.js';
import { projectApplicationGuardOf } from '../project-application-policy.js';
import {
  SessionApplicationUnavailable,
  sessionApplicationGuardOf
} from '../session-application-policy.js';
import { sessionMeetings } from '../session-meetings.js';
import { mountTencentMeetingConnection } from '../tencent-meeting-connection.js';
import { mountWhiteboards } from '../whiteboards.js';
import type { SessionResourcesScope } from './session-resources.js';

/** Declared by a later part; read only once that part has run. */
type Later = {
  sessionService: import('@keeco/plugins/sessions').SessionService;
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
    kleinWorkflows,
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
    requireNativeService,
    resolveActor,
    resolveCommunity,
    runtimePluginControls,
    scanMcpListeners,
    secrets,
    sessions,
    sessionsPlugin,
    sharedPlugins,
    whiteboardPlugin
  } = d;
  const later = d as unknown as Later;
  const localService =
    <K extends 'whiteboard' | 'meeting' | 'meetingAgenda' | 'feishuConnection' | 'enterpriseLink'>(
      name: K,
      plugin: typeof agendaPlugin
    ) =>
    async (request?: FastifyRequest) => {
      const current = d.runtime.context.get(name);
      const actor = request?.localActor;
      if (current || !actor) return current;
      const binding = await plugin.resolve({
        tenantId: actor.tenantId,
        subjectId: actor.userId,
        subjectKind: 'user'
      });
      return binding ? d.runtime.context.get(name) : undefined;
    };
  const whiteboardApplication = localWhiteboardAuthority({
    plugin: () => whiteboardPlugin,
    owner: () => d.owners.current(),
    fence: async () => {
      await d.database.query('SELECT 1');
    },
    policy: async (ownerId, capability, action) => {
      const actor = await resolveActor();
      if (!actor || actor.ownerId !== ownerId)
        throw Object.assign(new Error('白板权限服务暂不可用。'), { statusCode: 503 });
      return businessPermissions.withApplicationPolicy(actor.userId, capability, action);
    }
  });
  await applyWhiteboardSchema(d.database);
  await d.runtime.composition.mountAll([
    {
      name: '@keeco/plugins/whiteboard',
      plugin: createWhiteboardPlugin(createWhiteboardStore(sqliteEngine(d.database)), {
        application: (actor, permission, action) =>
          d.database.withReadConsumerGuard(() => whiteboardApplication(actor, permission, action)),
        session: async (actor, write, action) => {
          const owner = await d.owners.current();
          if (!owner || owner.ownerId !== actor.ownerId || !actor.sessionId)
            throw new Error('whiteboard_session_required');
          return d.database.withCommitGuard(
            meetingSessionGuards(owner, actor.sessionId, write),
            async () => {
              await d.database.query('SELECT 1');
              const result = await action();
              await d.database.query('SELECT 1');
              return result;
            }
          );
        },
        snapshot: async (actor, board, action) => {
          const owner = await d.owners.current();
          if (!owner || owner.ownerId !== actor.ownerId)
            throw new Error('whiteboard_owner_changed');
          const guards: import('@keeco/storage').SqliteStatement[] = [
            {
              sql: 'SELECT 1 FROM whiteboards WHERE id=? AND owner_id=? AND version=?',
              params: [board.id, actor.ownerId, board.version],
              expectRows: 1
            }
          ];
          if (actor.source === 'agent') {
            if (!actor.sessionId || !actor.scopeId) throw new Error('whiteboard_scope_required');
            guards.push(...meetingSessionGuards(owner, actor.sessionId, false), {
              sql: "SELECT 1 FROM whiteboards b,json_each(b.body,'$.scopes') s WHERE b.id=? AND json_extract(s.value,'$.id')=? AND json_extract(s.value,'$.sessionId')=? AND json_extract(s.value,'$.expiresAt')>strftime('%Y-%m-%dT%H:%M:%fZ','now')",
              params: [board.id, actor.scopeId, actor.sessionId],
              expectRows: 1
            });
          }
          return d.database.withCommitGuard(guards, async () => {
            const value = await action();
            await d.database.query('SELECT 1');
            return value;
          });
        }
      })
    }
  ]);
  const whiteboardMaterial = localWhiteboardMaterial({
    db: d.database,
    artifacts,
    meta,
    owner: () => d.owners.current(),
    service: () => requireNativeService('whiteboard'),
    application: whiteboardApplication
  });
  Object.defineProperty(d, 'whiteboardMaterial', {
    value: whiteboardMaterial,
    enumerable: true,
    configurable: true,
    writable: true
  });
  mountWhiteboards(
    app,
    localService('whiteboard', whiteboardPlugin),
    (request) => requestOwner(request)?.id,
    async (request, sessionId) => {
      const actor = request.localActor!;
      const scope = { tenantId: actor.tenantId };
      const store = d.runtime.context.personalLocalSessions.store;
      const session = await store.getSession(scope, sessionId);
      const role = effectiveRole(
        await store.listMemberships(scope, sessionId),
        'human',
        actor.userId
      );
      if (!session || session.lifecycle !== 'open' || !role || !['owner', 'editor'].includes(role))
        throw Object.assign(new Error('当前会话不可编辑。'), { statusCode: 403 });
    },
    async (request, id, input) => {
      const actor = request.localActor!,
        principal = (request as { keecoPrincipal?: Principal | null }).keecoPrincipal;
      if (!localFileAdmission || principal?.kind !== 'local-owner')
        throw new Error('whiteboard_file_import_required');
      return localFileAdmission({ kind: 'human', principal }, actor, 'files.import', {}, () =>
        whiteboardMaterial.publish(actor, id, input)
      );
    }
  );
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
  await interruptLocalMeetings(sqliteEngine(d.database));
  await d.runtime.composition.mountAll([
    {
      name: '@keeco/plugins/meeting',
      projection: meetingProjection,
      plugin: createMeetingPlugin({
        application: meetingApplication,
        ...(options.meetingOrganizeBatchMs === undefined
          ? {}
          : { organizeBatchMs: options.meetingOrganizeBatchMs }),
        commitGuard: (actor, sessionId, write, action, selection) =>
          d.database.withCommitGuard(
            [
              ...meetingSessionGuards(actor, sessionId, write),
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
        store: createMeetingStore(sqliteEngine(d.database)),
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
        tasks: createMeetingTaskPort({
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
        })
      })
    }
  ]);
  if (credentialStore)
    await d.runtime.composition.mountAll([
      {
        name: '@keeco/plugins/feishu',
        plugin: createFeishuPlugin({
          appAuth: authMethodRegistration(
            '@keeco/connections/auth-client-credentials',
            createFeishuAppAuthMethod(),
            runtimePluginControls
          ).plugin,
          kind: 'desktop',
          ...(options.hostKey?.resolveSystemProxy
            ? { resolveSystemProxy: (url: string) => options.hostKey!.resolveSystemProxy!(url) }
            : {}),
          connection: {
            ...(options.feishuConnectionApi ? { api: options.feishuConnectionApi } : {}),
            localOrigin: config.identity.localOrigin!,
            actor: async () => {
              const actor = await resolveActor();
              return actor?.ownerId ? { ...actor, ownerId: actor.ownerId } : null;
            }
          }
        })
      }
    ]);
  if (credentialStore && d.resourceCredentialAuthority && options.hostProfile !== 'mobile')
    await mountLocalFeishuCalendars(app, {
      runtime: d.runtime,
      credentialStore,
      credentialAuthority: d.resourceCredentialAuthority,
      connectionCore: connectionCoreStore,
      feishuPlugin,
      agendaPlugin,
      feishuActive: () =>
        d.pluginPlatform?.hostBundles?.lifetime('@keeco/plugins/feishu').active === true,
      permissions: () => d.localPermissions,
      applicationSources: installedApplicationSources
    });
  if (credentialStore)
    await d.runtime.composition.mount({
      name: '@keeco/plugins/tencent-meeting',
      plugin: createTencentMeetingConnectionPlugin({
        root: join(layout.root, 'integrations', 'tencent-meeting-cli'),
        ...(options.agendaTencentCliDriver ? { driver: options.agendaTencentCliDriver } : {}),
        actor: async () => {
          const actor = await resolveActor();
          return actor?.ownerId ? { ...actor, ownerId: actor.ownerId } : null;
        }
      })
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
  if (options.hostKey?.systemCalendar && options.hostProfile !== 'mobile') {
    const port: import('@keeco/contracts').SystemCalendarPort = (request) =>
      options.hostKey!.systemCalendar!(request);
    await d.runtime.composition.mountAll([
      {
        name: calendarPackage,
        projection: calendarProjection,
        plugin: createCalendarResourcePlugin({
          // The adapter is installed with the host port. Calendar operations report OS availability.
          service: port
        })
      }
    ]);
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
          }).withApplicationPolicy(principal.scope.userId, 'agenda.events.read', task);
        }
      })
    });
  }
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
    d.runtime.context.pluginResources.feishuHost && d.resourceCredentialAuthority && connectorRuns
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
  const currentFeishu = () => {
    const service = d.runtime.context.get('feishuConnection');
    if (!service) throw new PluginUnavailableError('飞书');
    return service;
  };
  await d.runtime.composition.mountAll([
    {
      name: '@keeco/plugins/agenda',
      plugin: createMeetingAgendaPlugin({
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
        ...(credentialStore
          ? {
              feishu: {
                status: (...args) => currentFeishu().status(...args),
                calendars: (...args) => currentFeishu().calendars(...args),
                read: (...args) => currentFeishu().read(...args),
                assertConnection: (...args) => currentFeishu().assertConnection(...args)
              },
              tencentCli: d.runtime.context.tencentMeetingConnection.cli,
              tencentMeeting: d.runtime.context.tencentMeetingConnection.calendar
            }
          : {}),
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
    }
  ]);
  mountTencentMeetingConnection(
    app,
    () => d.runtime.context.tencentMeetingConnection,
    (request) => requestOwner(request)?.id
  );
  mountFeishuConnection(
    app,
    localService('feishuConnection', feishuPlugin),
    (request) => requestOwner(request)?.id
  );
  const agendaService = localService('meetingAgenda', agendaPlugin);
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
  const meetingAudio = localMeetingAudio({
    db: d.database,
    meta,
    artifacts,
    sessions: sessions.store,
    owner: () => d.owners.current(),
    application: meetingApplication
  });
  Object.defineProperty(d, 'meetingAudio', {
    value: meetingAudio,
    enumerable: true,
    configurable: true,
    writable: true
  });
  const meetings = sessionMeetings(host, localService('meeting', meetingPlugin));
  d.product.sessionMeetings(meetings);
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
  let externalStore: Awaited<ReturnType<typeof openExternalAgentStore>> | undefined;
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
    import('@keeco/plugins/projects').ProjectApplicationGuard | undefined;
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
    localModelRouting = await mountModelRouting({
      composition: d.runtime.composition,
      enabled: async () =>
        d.pluginPlatform?.hostBundles?.lifetime('@keeco/plugins/model-routing').active === true,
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
  // The shipped plugins the manifests admit on desktop; 'desktop' ones stay out of the mobile profile.
  const desktopBundleProfiles = {
    data: 'every',
    todos: 'every',
    notifications: 'every',
    documents: 'every',
    directory: 'every',
    whiteboard: 'every',
    meeting: 'every',
    agenda: 'every',
    sessions: 'every',
    projects: 'every',
    ...desktopSystemBundles,
    starmap: 'every',
    'permission-control': 'every',
    'system-one': 'platform',
    monitor: 'desktop',
    'model-routing': 'every',
    feishu: 'desktop',
    github: 'desktop',
    gitee: 'desktop',
    'linkee-community': 'desktop',
    'tencent-meeting': 'desktop',
    appweave: 'desktop',
    'knowledge-subscription': 'desktop',
    klein: 'desktop'
  } satisfies Record<(typeof hostRosters.desktop)[number], 'every' | 'desktop' | 'platform'>;
  const desktopBundleNames = (profile: 'every' | 'desktop') =>
    (Object.keys(desktopBundleProfiles) as (keyof typeof desktopBundleProfiles)[]).filter(
      (name) => desktopBundleProfiles[name] === profile
    );
  const hostBundles = await Promise.all(
    [
      ...desktopBundleNames('every'),
      ...desktopAgents.map(({ definition }) => definition.provider),
      ...(options.hostProfile === 'mobile' ? [] : desktopBundleNames('desktop'))
    ].map(async (name) => {
      const bundle = await readHostBundle(name, { deferFileDecoding: true });
      const needsDesktop =
        options.hostProfile === 'mobile' &&
        bundle.platforms.length === 1 &&
        bundle.platforms[0] === 'desktop';
      if (needsDesktop || (name === 'klein' && !d.kleinPlugins))
        return { ...bundle, hostRequirement: 'desktop-host' as const };
      return bundle;
    })
  );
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
      // First-time use of the bundled news sources starts with the user's Enable action.
      const enabled =
        bundle.supply.packageKey !== '@keeco/plugins/model-routing' &&
        (bundle.supply.packageKey !== '@keeco/plugins/knowledge-subscription' ||
          !!config.knowledgeSubscription) &&
        acquirable;
      const installation = await initializeHostBundle(service, actor, bundle, {
        syncShippedRevision: true,
        enabled,
        recoverSystemCleanup: acquirable
      });
      hostInstallationIds.set(packageKey, installation.id);
    })().finally(() => preparing.delete(key));
    preparing.set(key, operation);
    return operation;
  };
  const restoreLocalBundles = async (
    service: Parameters<typeof initializeHostBundle>[0],
    actor: StandardActor
  ) => {
    options.onStartupStage?.('builtin-apps');
    await restoreLocalBundleResources(service, actor, hostBundles);
    await service.restoreProcessResources(['model-service']);
    readInstalledModelServicesFrom(service);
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
      const bundle = hostBundles.find((item) => item.supply.packageKey === packageKey);
      // Only remember the identity. Uses still check live admission, and upgrades,
      // interrupted activations and missing manifest bindings still go through provisioning.
      if (
        bundle?.supply.digest === revision.digest &&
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
  const hostedMemory = memoryTarget
    ? hostedLinkeeMem(join(layout.pluginsDir, 'linkeemem'), frameworkHome, () => d.localMcp)
    : undefined;
  if (hostedMemory) app.addHook('onClose', () => hostedMemory.close());
  const memoryServer =
    pluginMcpSharing && memoryTarget && hostedMemory
      ? createMemoryServerHost({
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
            (await runtimePluginControls.view(memoryProjection.key)).active,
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
      ...(memoryServer
        ? {
            memoryServer
          }
        : {}),
      prepareLocalBundle,
      onBuiltinInstalled: (key, id) => {
        hostInstallationIds.set(key, id);
        d.desktopSystem.installed(key);
      },
      managedOffers: d.pluginContributions.map((contribution) => contribution.offer),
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
      feishuCalendarSource: async (actor) => {
        const owner = await d.owners.current();
        if (!owner || owner.userId !== actor.subjectId || owner.tenantId !== actor.tenantId)
          return undefined;
        const source = await d.runtime.context.pluginResources.catalog.findSource(
          { kind: 'local-owner', id: owner.ownerId },
          'keeco.native-descriptions',
          'feishu',
          FEISHU_APP_REVISION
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
              ? await kleinWorkflows.mount(files ?? [])
              : undefined
          ),
          ...(d.appweavePlugins && files
            ? await d.appweavePlugins.services(context, request.publicationId, files)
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
      browsableMemoryLibraries: (actor) =>
        browsableMemoryLibraries(d.localMcp?.session, actor, 'trusted-local'),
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
      authority: (store) => ({
        authorize: async (actor, _action, target) => {
          const owner = await d.owners.current();
          if (
            !owner ||
            actor.subjectKind !== 'user' ||
            actor.subjectId !== owner.userId ||
            actor.tenantId !== owner.tenantId
          )
            return false;
          const permitted = (scope: { scopeKind?: string; scopeId?: string | null }) =>
            !scope.scopeKind ||
            scope.scopeKind === 'tenant' ||
            (scope.scopeKind === 'user' && scope.scopeId === actor.subjectId) ||
            (scope.scopeKind === 'workspace' && scope.scopeId === config.runtime.workspaceId);
          if (!permitted(target)) return false;
          if (!target.installationId) return true;
          const installation = await store.installationScope(actor.tenantId, target.installationId);
          return !!installation && permitted(installation);
        }
      }),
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
    whiteboardMaterial,
    starmap: localService('enterpriseLink', d.starmapPlugin),
    meetingSkillService,
    sessionPluginPolicy,
    sessionApplicationGuard,
    cloudPeerSessions,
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
