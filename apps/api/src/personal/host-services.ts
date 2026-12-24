import { createAppWeavePlugin } from '@keeco/plugins/appweave';
import { currentHostPlatform } from '@keeco/connections';
import { AppWeaveHost } from '@keeco/plugins/appweave/host/generated-plugins';
import { appweaveTools } from '@keeco/plugins/appweave/host/tools';
import { codexSkillFramework } from '@keeco/plugins/external-agents';
import { createKleinPlugin } from '@keeco/plugins/klein';
import { kleinProjection } from '@keeco/plugins/klein/projection';
import { KleinPluginHost } from '@keeco/plugins/klein/host/generated-plugins';
import { kleinTools } from '@keeco/plugins/klein/host/tools';
import { KleinWorkflowHost } from '@keeco/plugins/klein/host/workflow';
import { createKnowledgeSubscriptionPlugin } from '@keeco/plugins/knowledge-subscription';
import { KnowledgeSubscriptionPlans } from '@keeco/plugins/knowledge-subscription/host/plans';
import {
  KnowledgeSubscriptionHost,
  knowledgeTools
} from '@keeco/plugins/knowledge-subscription/host/service';
import { openLocalLinkeeMem } from '@keeco/plugins/memory/host/local-client';
import { createNotificationsPlugin } from '@keeco/plugins/notifications';
import { createProjectsResourcePlugin } from '@keeco/plugins/projects';
import { createSessionsResourcePlugin } from '@keeco/plugins/sessions';
import { IntegrationFailure } from '@keeco/plugins/skills/host/snapshots';
import {
  createPersonalTodosPlugin,
  deliverTodoReminders,
  startTodoReminderPump
} from '@keeco/plugins/todos';
import { DNSAddressResolver, SafeWebTransport } from '@keeco/websearch';
import { openFrameworkMcpRegistry } from '../framework-mcp-registry.js';
import { registerFrameworkSkillRoutes } from '../framework-skill-routes.js';
import { FrameworkSkills } from '../framework-skills.js';
import { installGeneratedBundle } from '../generated-bundle.js';
import {
  gatewayTtsSynthesize,
  gatewayTtsSynthesizeTimeline,
  resolveGatewayTts,
  speechDiagnosticOf
} from '../gateway-tts.js';
import { pluginHostErrorCode, pluginHostErrorLogFields } from '../plugin-host-capabilities.js';
import { registerKnowledgePlanRoutes } from '../knowledge-subscription-routes.js';
import { registerKnowledgeTtsModelsRoute } from '../knowledge-subscription-routes.js';
import { localMcpListenerScan } from '../local-mcp-discovery.js';
import { localNotificationsAuthority } from '../local-notifications-authority.js';
import { localTodosAuthority } from '../local-todos-authority.js';
import { PluginBrowserHost } from '../plugin-browser-host.js';
import type { PluginEngineCall } from '../plugin-engine-host.js';
import { PluginEngineHost } from '../plugin-engine-host.js';
import { PluginUnavailableError } from '../plugin-errors.js';
import { registerPluginMcpSharing } from '../plugin-mcp-sharing.js';
import { producerToolContext } from '../producer-tools.js';
import type { ProducerToolContext } from '@keeco/plugins/composition/producer-contracts';
import { sharedMemoryMcp } from '../shared-memory-mcp.js';
import { sharedPersonalPluginTools } from '../shared-personal-plugin-tools.js';
import { AsrError } from '@keeco/asr';
import type { Principal } from '@keeco/contracts';
import { SessionTitleGeneration, createPersonalLocalExecutionPump } from '@keeco/execution-plane';
import { openSqliteHighlights } from '@keeco/highlights';
import { createLocalOwnerPrincipalPlugin } from '@keeco/identity';
import { PersonalLocalModelAccessPolicy, ProviderCredentialResolver } from '@keeco/model-gateway';
import { PersonalContacts, createPersonalContactsPlugin } from '@keeco/plugins/directory';
import {
  DesktopExternalAgentDiscovery,
  createNativeAgentCatalogPlugin,
  projectExternalActivity
} from '@keeco/plugins/external-agents';
import { applyNotificationsSchema, applyResidentAgentsSchema } from '@keeco/local-schema';
import { NotificationService, SqlNotificationStore } from '@keeco/plugins/notifications';
import { createLocalProjectFoldersPlugin } from '@keeco/plugins/projects';
import { openSqliteProjects } from '@keeco/plugins/sessions';
import {
  nodeStatFs,
  resolveWorkspaceMinFreeBytes,
  selectWorkspaceRoot
} from '@keeco/storage/local';
import { sqliteEngine } from '@keeco/storage/driver';
import { createSpeechPlugin } from '@keeco/plugins/speech';
import type { FastifyRequest } from 'fastify';
import { homedir as terminalHomeDirectory, userInfo } from 'node:os';
import { delimiter, join, resolve as resolvePath } from 'node:path';
import process from 'node:process';
import { type LocalActor } from '../app-core.js';
import { readHostBundle } from '../builtin-bundles.js';
import { DocumentHostAttachments } from '../document-attachments.js';
import { residentAgentStore as createResidentAgentStore } from '../resident-agent-store.js';
import { openLocalOwnerItems } from '../local-owner-items.js';
import { mountLocalAsr } from '../local-asr.js';
import { localModelGovernance } from '../local-data-models.js';
import { registerLocalWebsocket } from '../local-websocket.js';
import { readSessionToken } from '../session-auth.js';
import {
  registerRealtimeGateway,
  MODEL_REALTIME_PATH,
  MODEL_REALTIME_PROTOCOL
} from '../gateway-realtime.js';
import { localDirectoryAuthority } from '../local-directory-authority.js';
import { createLocalPluginEngines } from '../local-plugin-engines.js';
import { createLocalPerformanceReader } from '../local-performance.js';
import { registerLocalProductRoutes } from '../local-product-routes.js';
import { CommunityModelHub } from '../community-model-hub.js';
import { registerPersonalContactRoutes } from '../personal-contacts.js';
import { PersonalTodos } from '../personal-todos.js';
import { type ProtocolAgentRegistry } from '../protocol-agent-registry.js';
import { CatalogSpeechModels, listTtsSpeechModels } from '../speech-models.js';
import type { IdentityScope } from './identity.js';

/** Declared by a later part; read only once that part has run. */
type Later = {
  meetings: {
    withAction<T>(
      request: FastifyRequest,
      subjectId: string,
      selection: import('@keeco/contracts').MeetingActionSelection,
      consume: (
        point: import('@keeco/contracts').MeetingDigest['actions'][number],
        origin: import('@keeco/contracts').MeetingActionPosition
      ) => Promise<T>
    ): Promise<T>;
    notices(
      actor: import('@keeco/plugins/meeting').MeetingActor,
      sessionId: string
    ): Promise<readonly import('@keeco/contracts').MeetingContextNotice[]>;
    context(
      actor: import('@keeco/plugins/meeting').MeetingActor,
      sessionId: string
    ): Promise<readonly string[]>;
  };
  sessionAttachments: {
    publish: (
      actor: import('@keeco/document').DocumentActor,
      attachment: import('@keeco/document').DocumentAttachmentBytes<Buffer<ArrayBufferLike>>
    ) => Promise<import('@keeco/document').DocumentAttachmentBytes<Buffer<ArrayBufferLike>>>;
    read: (
      actor: Parameters<DocumentHostAttachments['read']>[0],
      id: string
    ) => Promise<import('@keeco/document').DocumentAttachmentBytes<Buffer<ArrayBufferLike>>>;
    find: (
      actor: Parameters<DocumentHostAttachments['read']>[0],
      id: string
    ) => Promise<import('@keeco/document').DocumentAttachmentBytes<Buffer<ArrayBufferLike>> | null>;
    metadata: (
      actor: Parameters<DocumentHostAttachments['metadata']>[0],
      id: string
    ) => Promise<{
      id: string;
      artifactId: string;
      importKey: string;
      name: string;
      mediaType: string;
      sizeBytes: number;
      digest: string;
    }>;
    openReader: (
      actor: Parameters<DocumentHostAttachments['openReader']>[0],
      id: string,
      context?: Parameters<DocumentHostAttachments['openReader']>[2]
    ) => Promise<{
      reader: {
        close: () => Promise<void>;
        next: () => Promise<IteratorResult<Uint8Array<ArrayBufferLike>, unknown>>;
      };
      metadata: {
        id: string;
        artifactId: string;
        importKey: string;
        name: string;
        mediaType: string;
        sizeBytes: number;
        digest: string;
      };
    }>;
  };
  sessionTitleGeneration: SessionTitleGeneration | undefined;
  externalStore: import('@keeco/plugins/external-agents').ExternalAgentStore | undefined;
};

/** @internal */
export async function composeHostServices(d: IdentityScope) {
  const {
    app,
    artifacts,
    businessPermissions,
    catalogServices,
    commandPlugins,
    config,
    connectionCoreStore,
    connections,
    credentialStore,
    delegationBilling,
    desktopAgents,
    deviceTrust,
    directoryPlugin,
    feishuPlugin,
    knowledgePlugin,
    layout,
    localExecutionPrincipal,
    moduleDir,
    notificationPlugin,
    options,
    outboundSealer,
    ownerSettings,
    resolveActor,
    runtimePluginControls,
    sandbox,
    secrets,
    sessions,
    todoPlugin,
    workspacePlugins
  } = d;
  const later = d as unknown as Later;
  // 2026-10-30 设计 §4.1/§6：本机所有者主体 + 新连接面 + /auth/local-host。
  // 仅解析受信宿主的所有者事实；不创建客户端账号。
  await d.runtime.composition.mount({
    name: '@keeco/identity/local-owner-principal',
    plugin: createLocalOwnerPrincipalPlugin({
      owner: async () => {
        const actor = await resolveActor();
        const owner = await d.owners.current();
        if (!actor?.ownerId || !owner || actor.ownerId !== owner.ownerId) return null;
        return {
          ownerId: actor.ownerId,
          deviceId: owner.deviceId,
          deviceName: owner.deviceName,
          scope: { tenantId: actor.tenantId, userId: actor.userId }
        };
      },
      accountLinks: async () => {
        const owner = await d.owners.current();
        return owner ? (await d.owners.view(owner)).accountLinks : [];
      }
    })
  });
  {
    const principalService = d.runtime.context.principal;
    const keecoPrincipalOf = (request: FastifyRequest): Principal | null => {
      const cached = (request as { keecoPrincipal?: Principal | null }).keecoPrincipal;
      return cached ?? null;
    };
    app.addHook('onRequest', async (request: FastifyRequest) => {
      const address = request.socket.remoteAddress ?? '';
      const facts = {
        url: request.url,
        method: request.method,
        headers: request.headers,
        loopback:
          address === '127.0.0.1' ||
          address === '::1' ||
          address === '::ffff:127.0.0.1' ||
          address === '',
        trustedHostChannel:
          typeof request.headers['x-keeco-host-channel'] === 'string'
            ? (request.headers['x-keeco-host-channel'] as string)
            : null,
        remoteAddress: address || null
      };
      const resolved = request.localActor
        ? await principalService.resolve(facts).catch(() => null)
        : null;
      (request as { keecoPrincipal?: Principal | null }).keecoPrincipal = resolved;
    });
    if (credentialStore) {
      const bundle = feishuPlugin;
      d.product.feishuPermissions({
        principalOf: keecoPrincipalOf,
        ...(options.hostProfile !== 'mobile'
          ? {
              backgroundTodos: async () => {
                const owner = await d.owners.current();
                if (!owner || owner.ownerId !== todoOwner.ownerId) return null;
                const binding = await bundle.context({
                  tenantId: owner.tenantId,
                  subjectKind: 'user',
                  subjectId: owner.userId
                });
                if (!binding) return null;
                const proof = await localExecutionPrincipal(owner);
                return {
                  principal: {
                    ...proof.localOwnerAuthentication,
                    scope: { tenantId: owner.tenantId, userId: owner.userId }
                  },
                  installationId: binding.installationId,
                  service: todoService
                };
              }
            }
          : {}),
        connections: d.runtime.context.connections,
        core: connectionCoreStore,
        credentials: credentialStore,
        authorization: d.runtime.context.authorization,
        egress: d.runtime.context.egress,
        capture: async (principal, id) => {
          const actor = {
            tenantId: principal.scope.tenantId,
            subjectId: principal.scope.userId,
            subjectKind: 'user' as const
          };
          const binding = await bundle.resolve(actor, id);
          if (!binding) throw new PluginUnavailableError('飞书');
          return () => bundle.assert(actor, binding);
        }
      });
    }
    d.product.connections({
      connections: d.runtime.context.connections,
      principalOf: keecoPrincipalOf,
      prepareConnection: (_, actor, provider) => d.prepareConnectionProvider(actor, provider),
      legacyList: async (scope) => {
        const rows = await connections.listServices(scope.tenantId, scope.userId);
        return rows as unknown as Record<string, unknown>[];
      }
    });
  }
  // 取代 /auth/local-default 的宿主边界事实（§6）：回环/受信通道内的
  // 前端引导时获取当前主体视图；未引导完成时如实 401。
  const localOwnerView = async (request: FastifyRequest) => {
    const principal = (request as { keecoPrincipal?: Principal | null }).keecoPrincipal ?? null;
    if (!principal) return null;
    return d.runtime.context.principal.view(principal).catch(() => null);
  };
  app.addHook('onClose', () => commandPlugins.close());
  app.addHook('onClose', () => sandbox.close());
  const readPerformance = createLocalPerformanceReader(layout);
  app.get('/api/v1/system/local-performance', async (request, reply) => {
    if (!request.localActor?.ownerId) return reply.code(401).send();
    return readPerformance();
  });
  // The desktop backend has an isolated HOME. Framework integrations use the owner's OS profile.
  const frameworkHome =
    options.userTerminalHome ?? (options.hostKey ? userInfo().homedir : terminalHomeDirectory());
  const frameworkCodexProfile = config.personal?.codexSkillProfile ?? join(frameworkHome, '.codex');
  const frameworkSkills =
    options.hostProfile === 'mobile'
      ? undefined
      : new FrameworkSkills(
          d.database,
          layout.root,
          [
            codexSkillFramework(
              frameworkHome,
              frameworkCodexProfile,
              [
                process.env.PATH ?? '',
                join(frameworkHome, '.local', 'bin'),
                join(frameworkHome, '.npm-global', 'bin')
              ].join(delimiter)
            )
          ],
          () => {
            if (!d.pluginPlatform) throw new IntegrationFailure('插件服务暂不可用。', 503);
            return d.pluginPlatform.service;
          },
          artifacts,
          options.hostKey?.chooseProjectDirectory
            ? () => options.hostKey!.chooseProjectDirectory!()
            : undefined,
          () => d.localSkills?.service,
          async (bundle, actor, packageId) => {
            const authority = bundle === 'documents' ? d.documentsPlugin : d.meetingPlugin;
            const binding = await authority.resolve(actor, undefined, 'installed');
            if (!binding || binding.packageId !== packageId)
              throw new IntegrationFailure('请先启用对应版本的插件。', 409);
            const catalog = d.runtime.context.get(
              bundle === 'documents' ? 'officeSkills' : 'meetingSkills'
            );
            if (!catalog) throw new IntegrationFailure('技能服务暂不可用。', 503);
            await authority.withCommit(actor, binding, () => catalog.ensure(actor.tenantId));
          }
        );
  await frameworkSkills?.initialize();
  registerFrameworkSkillRoutes(app, frameworkSkills);
  d.product.pluginResources({
    calendarSource: async (owner) =>
      (
        await d.runtime.context
          .get('pluginResources')
          ?.catalog.findSource(owner, 'keeco.native-descriptions', 'feishu', '')
      )?.item.id,
    external: () => d.runtime.context.get('pluginResources')?.externalPublication,
    service: () => d.runtime.context.pluginResources?.management,
    preparationTarget: async (owner, host) => {
      const current = await d.owners.current();
      const actualHost = options.hostProfile === 'mobile' ? 'mobile' : 'desktop';
      if (
        !current ||
        owner.kind !== 'local-owner' ||
        owner.id !== current.ownerId ||
        host !== actualHost
      )
        return null;
      return { kind: 'local-device', host: actualHost, hostId: current.deviceId };
    }
  });
  if (config.modelHub) d.product.communityModelHub(new CommunityModelHub(config.modelHub));
  d.product.telemetry({ monitor: d.runtime.monitor });
  registerLocalProductRoutes(app, {
    brandingAvailable: options.hostProfile !== 'mobile',
    cookieName: config.identity.cookieName,
    asrAvailable: secrets !== null,
    creatorAvailable: secrets !== null && Boolean(d.runtime.context.personalLocalRuns),
    optimizationAvailable: secrets !== null && Boolean(d.runtime.context.personalLocalRuns),
    agentsAvailable: secrets !== null && Boolean(d.runtime.context.personalLocalRuns)
  });
  if (secrets) {
    await d.runtime.composition.mount({
      name: '@keeco/plugins/speech',
      plugin: createSpeechPlugin({ secrets })
    });
    const speechCatalog = d.runtime.context.personalLocalModelCatalog.catalog;
    const modelOptions = {
      ...(await localModelGovernance(d.database)),
      store: speechCatalog,
      policy: new PersonalLocalModelAccessPolicy(speechCatalog, async (principal) => [principal]),
      credentials: new ProviderCredentialResolver(await secrets.box())
    };
    const speechModels = new CatalogSpeechModels({
      ...modelOptions,
      ...(options.speechModelDial ? { dial: options.speechModelDial } : {})
    });
    const ttsList = (actor: LocalActor) =>
      listTtsSpeechModels(
        {
          store: speechCatalog,
          policy: new PersonalLocalModelAccessPolicy(speechCatalog, async (principal) => [
            principal
          ])
        },
        { tenantId: actor.tenantId, userId: actor.userId }
      );
    d.ttsSpeechList = ttsList;
    await mountLocalAsr(app, {
      product: d.product,
      validateLegacyStream: async (actor) => {
        if (
          (await speechCatalog.getSecurityPolicy((actor.modelPrincipal ?? actor).tenantId))
            .dlpEnabled
        )
          throw new AsrError(
            'asr_invalid',
            '此转写资源启用了内容检查，实时音频暂不支持该检查，已停止向模型发送。'
          );
      },
      models: {
        list: async (actor) => [
          ...(await speechModels.list(actor)),
          ...(await d.connectedModels.speechModels(actor))
        ],
        open: async (actor, modelId) =>
          (
            await d.runtime.context.speech.ownStream(async () => ({
              client: await (modelId.startsWith('connected/')
                ? d.connectedModels.openSpeech(actor, modelId)
                : speechModels.open(actor, modelId))
            }))
          ).client
      },
      service: () => d.runtime.context.speech,
      cookieName: config.identity.cookieName,
      resolve: (token) => d.owners.resolve(token)
    });
    registerLocalWebsocket(app, MODEL_REALTIME_PATH, MODEL_REALTIME_PROTOCOL);
    app.register(async (routes) => {
      registerRealtimeGateway(routes, MODEL_REALTIME_PATH, {
        ...modelOptions,
        resolveActor: async (request) => {
          const actor = request.localActor;
          const token = readSessionToken(request.headers.cookie, config.identity.cookieName);
          if (!request.headers.origin || !actor?.ownerId || !token) return null;
          return {
            tenantId: actor.tenantId,
            userId: actor.userId,
            authorizeModel: async () => {
              if ((await d.owners.resolve(token))?.owner.ownerId !== actor.ownerId)
                throw new Error('model_realtime_session_revoked');
            }
          };
        }
      });
    });
  }
  // P1 repair (A02 request 3, 2026-10-18): the one-shot legacy-plaintext
  // sweep over the outbound registry. Idempotent and per-row CAS-guarded
  // (sealed rows are never rewritten, a crash mid-run converges on the next
  // boot), audited one row at a time, and it deletes nothing: the plaintext
  // is replaced by the authenticated ciphertext of the SAME secret. Failures
  // do not abort the host — the affected rows keep refusing
  // OUTBOUND_CREDENTIAL_UNSEALED until a later boot seals them, which is the
  // honest state, never a plaintext read.
  if (outboundSealer !== undefined) {
    try {
      const sealedLegacy = await deviceTrust.sealLegacyOutboundCredentials();
      if (sealedLegacy.sealed > 0)
        app.log.info(
          { sealed: sealedLegacy.sealed, alreadySealed: sealedLegacy.alreadySealed },
          'outbound credentials sealed under the active host key'
        );
    } catch (error) {
      app.log.warn({ err: error }, 'outbound credential sealing migration deferred');
    }
  }
  // The session loop below owns recovery and dispatch once the Session
  // services are mounted. This standalone pump is not started.
  let executionPump: ReturnType<typeof createPersonalLocalExecutionPump> | undefined;
  if (options.admissionRuns === true && d.runtime.context.personalLocalRuns) {
    const runs = d.runtime.context.personalLocalRuns;
    executionPump = createPersonalLocalExecutionPump({
      service: {
        recover: async (limit) => {
          await d.localWorkflows?.pump();
          const agent = await runs.agent();
          return agent === null ? 0 : agent.recover(limit);
        },
        dispatchReady: async (limit) => {
          const agent = await runs.agent();
          return agent === null ? 0 : agent.dispatchReady(limit);
        }
      },
      onError: (error, phase) =>
        app.log.warn(error, `personal-local execution pump ${phase} pass failed`)
    });
  }
  // Shared tool owners, account authorization, and harness execution all use
  // this SQLite owner. Only dependencies actually mounted here are advertised.
  const projects = await openSqliteProjects(d.database);
  const supportsResidents = options.hostProfile !== 'mobile' && options.admissionRuns === true;
  if (supportsResidents) await applyResidentAgentsSchema(d.database);
  const residentAgentStore = supportsResidents
    ? createResidentAgentStore(sqliteEngine(d.database))
    : null;
  const ownerItems = residentAgentStore ? await openLocalOwnerItems(d.database) : null;
  await d.runtime.composition.mountAll([
    {
      name: '@keeco/plugins/projects',
      plugin: createProjectsResourcePlugin({
        service: projects,
        probe: async () => {
          await d.database.query('SELECT id FROM projects LIMIT 0');
        }
      })
    },
    {
      name: '@keeco/plugins/sessions',
      plugin: createSessionsResourcePlugin({
        service: sessions,
        probe: async () => {
          await d.database.query('SELECT id FROM sessions LIMIT 0');
        }
      })
    }
  ]);
  const todoAuthority = localTodosAuthority({
    plugin: () => todoPlugin,
    authorization: d.runtime.context.authorization,
    owner: () => d.owners.current(),
    policy: async (ownerId, capability, action) => {
      const actor = await resolveActor();
      if (!actor || actor.ownerId !== ownerId)
        throw Object.assign(new Error('待办权限服务暂不可用。'), { statusCode: 503 });
      return businessPermissions.withApplicationPolicy(actor.userId, capability, action);
    }
  });
  const todoService = await PersonalTodos.sqlite(d.database, todoAuthority.admission);
  app.addHook('onClose', async () => {
    todoService.dispose();
  });
  await d.runtime.composition.mountAll([
    {
      name: '@keeco/plugins/todos',
      plugin: createPersonalTodosPlugin(todoService, todoAuthority.evaluator, 'host')
    }
  ]);
  const todoOwner = (await d.owners.current())!;
  d.product.personalTodos({
    service: todoService,
    withMeetingAction: (...args) => later.meetings.withAction(...args),
    reminders: true,
    invocation: (request) => {
      const principal = (request as { keecoPrincipal?: Principal | null }).keecoPrincipal;
      return principal?.kind === 'local-owner' ? { kind: 'human', principal } : null;
    }
  });
  if (options.hostProfile !== 'mobile') {
    const directoryAuthority = localDirectoryAuthority({
      plugin: () => directoryPlugin,
      authorization: d.runtime.context.authorization,
      owner: () => d.owners.current(),
      policy: async (ownerId, capability, action) => {
        const actor = await resolveActor();
        if (!actor || actor.ownerId !== ownerId)
          throw Object.assign(new Error('通讯录权限服务暂不可用。'), {
            statusCode: 503,
            applicationPublicMessage: '通讯录权限服务暂不可用。'
          });
        return businessPermissions.withApplicationPolicy(actor.userId, capability, action);
      }
    });
    const contacts = await PersonalContacts.sqlite(d.database, directoryAuthority.admission);
    app.addHook('onClose', async () => {
      await contacts.dispose();
    });
    await d.runtime.composition.mountAll([
      {
        name: '@keeco/plugins/directory',
        plugin: createPersonalContactsPlugin(contacts, directoryAuthority.evaluator, 'host')
      }
    ]);
    registerPersonalContactRoutes(app, {
      service: contacts,
      resolve: async (request) => {
        const principal = (request as { keecoPrincipal?: Principal | null }).keecoPrincipal;
        return principal?.kind === 'local-owner'
          ? { ownerId: principal.ownerId, invocation: { kind: 'human', principal } }
          : null;
      }
    });
  }
  const notificationAuthority = localNotificationsAuthority({
    plugin: () => notificationPlugin,
    authorization: d.runtime.context.authorization,
    owner: () => d.owners.current(),
    policy: async (ownerId, capability, action) => {
      const actor = await resolveActor();
      if (!actor || actor.ownerId !== ownerId)
        throw Object.assign(new Error('通知权限服务暂不可用。'), { statusCode: 503 });
      return businessPermissions.withApplicationPolicy(actor.userId, capability, action);
    }
  });
  await applyNotificationsSchema(d.database);
  const { service: notifications, producer: notificationProducer } = NotificationService.managed(
    new SqlNotificationStore(sqliteEngine(d.database)),
    notificationAuthority.admission,
    async () => {
      await d.database.query('SELECT id FROM app_notifications LIMIT 0');
    }
  );
  app.addHook('onClose', async () => {
    notifications.dispose();
  });
  await d.runtime.composition.mountAll([
    {
      name: '@keeco/plugins/notifications',
      plugin: createNotificationsPlugin(notifications, notificationAuthority.evaluator, 'host')
    }
  ]);
  const sharedPlugins =
    options.hostProfile === 'mobile'
      ? []
      : sharedPersonalPluginTools({
          todos: todoService,
          notifications,
          todoPlugin,
          notificationPlugin
        });
  const scanMcpListeners = localMcpListenerScan(options.localMcpListeners);
  const memoryTarget =
    options.hostProfile !== 'mobile' ? await openLocalLinkeeMem(d.database) : undefined;
  const pluginMcpSharing = memoryTarget
    ? await registerPluginMcpSharing(app, {
        frameworkHome,
        codexProfile: frameworkCodexProfile,
        db: d.database,
        current: () => d.owners.current(),
        authorization: d.runtime.context.authorization,
        principal: async (owner) => ({
          ...(await localExecutionPrincipal(owner)).localOwnerAuthentication,
          kind: 'local-owner',
          scope: { tenantId: owner.tenantId, userId: owner.userId }
        }),
        memory: sharedMemoryMcp(
          d.database,
          runtimePluginControls,
          memoryTarget.serverControl,
          () => (d.runtime.context.get('memory')?.available ? d.localMemory?.core : undefined)
        ),
        plugins: sharedPlugins
      })
    : undefined;
  const frameworkMcpRegistry = pluginMcpSharing
    ? await openFrameworkMcpRegistry(d.database)
    : undefined;
  let borrowPluginBrowser:
    | (<T>(
        input: PluginEngineCall,
        task: (page: unknown, assertCurrent: () => Promise<void>) => Promise<T>
      ) => Promise<T>)
    | undefined;
  const kleinWorkflows = new KleinWorkflowHost(d.database, join(layout.root, 'mcp-workflows'));
  if (options.hostProfile !== 'mobile') await kleinWorkflows.initialize();
  const pluginBrowser = new PluginBrowserHost(
    d.database,
    () => {
      if (!d.pluginPlatform) throw Error('plugin_host_unavailable');
      return d.pluginPlatform.service;
    },
    (call, task) => {
      if (!borrowPluginBrowser) throw Error('plugin_browser_unavailable');
      return borrowPluginBrowser(call, task);
    },
    config.browserUse?.pluginStartUrls
  );
  if (options.hostProfile !== 'mobile') await pluginBrowser.initialize();
  let kleinPlugins: KleinPluginHost | undefined;
  let appweavePlugins: AppWeaveHost | undefined;
  let knowledgeHost: KnowledgeSubscriptionHost | undefined;
  const producerContributions: Awaited<ReturnType<typeof kleinTools>> = [];

  let pluginProjectSource:
    | ((input: PluginEngineCall, value: unknown) => Promise<{ projectId: string; root: string }>)
    | undefined;
  const pluginNetwork = new SafeWebTransport({
    proxyMode: config.websearch.proxyMode,
    proxyUrl: config.websearch.proxyUrl,
    noProxy: config.websearch.noProxy,
    resolver: new DNSAddressResolver(config.websearch.dnsServers),
    ...(options.hostKey?.resolveSystemProxy
      ? {
          systemProxy: async (url: string) =>
            (await options.hostKey!.resolveSystemProxy!(url)).proxyUrl
        }
      : {})
  });
  app.addHook('onClose', () => pluginNetwork.close());
  const pluginEngines =
    options.hostProfile === 'mobile'
      ? undefined
      : createLocalPluginEngines({
          dataRoot: layout.root,
          log: app.log,
          runtime: d.runtime,
          database: d.database,
          network: pluginNetwork,
          secrets,
          catalogServices,
          connectedModels: d.connectedModels,
          delegationBilling,
          ownerSettings,
          get attachments() {
            return later.sessionAttachments;
          },
          get knowledgePlans() {
            return d.knowledgePlans;
          },
          get ttsSpeechList() {
            return d.ttsSpeechList;
          },
          get kleinPlugins() {
            return kleinPlugins;
          },
          get appweavePlugins() {
            return appweavePlugins;
          },
          get knowledgeHost() {
            return knowledgeHost;
          },
          speechFetch: d.localProviderFetch,
          get pluginProjectSource() {
            return pluginProjectSource;
          },
          get borrowPluginBrowser() {
            return borrowPluginBrowser;
          },
          get localPermissions() {
            return d.localPermissions;
          },
          get sessionTitleGeneration() {
            return later.sessionTitleGeneration;
          }
        });
  if (pluginEngines) app.addHook('onClose', () => pluginEngines.close());
  let registeredAgents: ProtocolAgentRegistry | undefined;
  let externalDiscovery: DesktopExternalAgentDiscovery | undefined;
  if (pluginEngines) {
    const mountProducer = async (
      name: 'appweave' | 'klein' | 'knowledge-subscription',
      host: AppWeaveHost | KleinPluginHost | KnowledgeSubscriptionHost,
      buildTools: (
        options: ProducerToolContext & { readonly directory: string }
      ) => Awaited<ReturnType<typeof kleinTools>> | Promise<Awaited<ReturnType<typeof kleinTools>>>,
      createPlugin: typeof createAppWeavePlugin | typeof createKleinPlugin,
      guidePath: string,
      additionalGuidePaths: readonly string[] = []
    ) => {
      const bundle = await readHostBundle(name);
      const assets = await host.initialize(bundle);
      let bridge: PluginEngineHost | undefined;
      const tools = await buildTools({
        ...producerToolContext(name, {
          ...assets,
          bundle,
          host,
          bridge: () => bridge,
          authority: () => d.localApplicationInvocation,
          lifetime: () => d.runtime.context.get(name)?.signal
        }),
        // Producers that read their own sealed files resolve them beside the materialized Bundle.
        directory: assets.directory
      });
      const guides = [guidePath, ...additionalGuidePaths].map((path) => {
        const file = bundle.supply.files.find((row) => row.path === path);
        if (!file) throw Error(`${name}_guide_missing`);
        return new TextDecoder().decode(file.content);
      });
      const instructions = guides.map((text) => text.trim()).join('\n\n');
      await d.runtime.composition.mountAll([
        {
          name: bundle.supply.packageKey,
          // Klein also owns the browser view of the workflows it compiles.
          ...(name === 'klein' ? { projection: kleinProjection } : {}),
          plugin: createPlugin(
            tools.map((tool) => tool.id),
            instructions,
            () => {
              const scope = pluginEngines.fork();
              bridge = scope;
              return async () => {
                if (bridge === scope) bridge = undefined;
                await scope.close();
              };
            }
          )
        }
      ]);
      producerContributions.push(...tools);
    };
    const knowledge = new KnowledgeSubscriptionHost(
      join(layout.root, 'knowledge-subscription'),
      config.knowledgeSubscription,
      d.database
    );
    knowledgeHost = knowledge;
    await mountProducer(
      'knowledge-subscription',
      knowledge,
      (opts) =>
        knowledgeTools(
          opts,
          () => [...knowledge.networkHosts],
          () => d.knowledgePlans!,
          (plan) => Promise.resolve(knowledge.videoOrientationFor(plan))
        ),
      createKnowledgeSubscriptionPlugin,
      'skills/knowledge-subscription-plans/SKILL.md',
      [
        'skills/knowledge-subscription-sources/SKILL.md',
        'skills/knowledge-subscription-speech/SKILL.md',
        'skills/knowledge-subscription-delivery/SKILL.md'
      ]
    );
    d.knowledgePlans = new KnowledgeSubscriptionPlans(
      d.database,
      knowledge.settings,
      knowledgePlugin,
      (listing, actor, check, signal) =>
        knowledge.preview(listing, pluginNetwork, actor.tenantId, check, signal),
      () => knowledge.refreshCdnHosts()
    );
    // Voice-model saves must reference an authorized TTS route (selection,
    // not free text). Same resolver the tts-models listing route uses.
    const ttsSpeechList = d.ttsSpeechList;
    if (ttsSpeechList) {
      d.knowledgePlans.ttsModelIds = async (actor) =>
        (await ttsSpeechList(actor)).map((model) => model.modelId);
      d.knowledgePlans.ttsModels = async (actor) =>
        (await ttsSpeechList(actor)).map((model) => ({ modelId: model.modelId, name: model.name }));
    }
    // Verification synthesizes through the same authorized route a video uses, so a
    // proven narration is exactly the one the next video will speak.
    if (ttsSpeechList && secrets)
      d.knowledgePlans.verifyNarration = async (actor, modelId, voice, signal) => {
        const options = {
          ...(await localModelGovernance(d.database)),
          store: catalogServices.get()!.catalog,
          credentials: new ProviderCredentialResolver(await secrets.box()),
          principal: { tenantId: actor.tenantId, userId: actor.userId },
          // A protocol whose audio is downloaded from a URL it names uses the
          // host's own public-network channel.
          fetchMedia: d.localProviderFetch
        };
        const resolved = await resolveGatewayTts(options, modelId);
        if (!resolved) return { ok: false, reason: '所选语音模型不可用，请重新选择。' };
        // Prove the voice through whichever synthesizer the protocol declared.
        const prove = async () =>
          resolved.speechCues === 'word-timeline'
            ? gatewayTtsSynthesizeTimeline(
                options,
                resolved.binding
              )({
                text: '测试',
                model: resolved.binding.route.upstreamModelId,
                voice,
                signal
              }).then((speech) => speech.audio)
            : gatewayTtsSynthesize(
                options,
                resolved.binding
              )({
                text: '测试',
                model: resolved.binding.route.upstreamModelId,
                voice,
                signal
              }).then((speech) => speech.audio);
        try {
          const audio = await prove();
          return audio.byteLength > 0
            ? { ok: true }
            : { ok: false, reason: '语音服务没有返回音频，请换个音色再试。' };
        } catch (cause) {
          // The refusal is said in the person's terms below; the operator log
          // keeps the host-authored facts (endpoint, upstream model and voice,
          // status, the upstream's own code and sanitized message) so a failed
          // verification can be diagnosed. Never the credential or the narration.
          app.log.warn(
            {
              code: pluginHostErrorCode(cause),
              ...(pluginHostErrorLogFields(cause) as Record<string, unknown>)
            },
            'narration voice verification failed'
          );
          const status = speechDiagnosticOf(cause)?.status;
          if (status === 401) return { ok: false, reason: '密钥验证失败，请更换 API Key 后重试。' };
          if (status === 402)
            return { ok: false, reason: '模型服务的订阅或额度不可用，请检查套餐状态。' };
          if (status === 403)
            return { ok: false, reason: '当前账号无权使用这个模型，请选择已获授权的模型。' };
          if (status === 404)
            return { ok: false, reason: '找不到这个语音模型，请检查模型名称和服务地址。' };
          if (status === 400 || status === 422)
            return { ok: false, reason: '语音服务拒绝了请求，请检查模型名称和音色。' };
          if (status === 429)
            return { ok: false, reason: '语音服务限制了请求，请稍后重试或检查可用额度。' };
          if (cause instanceof Error && cause.message === 'app_host_speech_upstream_unreachable')
            return { ok: false, reason: '无法连接模型服务，请检查网络和服务地址。' };
          return { ok: false, reason: '语音模型验证失败，请检查连接或选择其他模型。' };
        }
      };
    // The page and every render path must agree on whether video is possible:
    // both consult the live settings and the files on disk, never a snapshot.
    d.knowledgePlans.videoAvailable = async () => Boolean(await knowledge.videoPaths());
    await d.knowledgePlans.initialize();
    registerKnowledgePlanRoutes(
      app,
      d.knowledgePlans,
      knowledge,
      sessions.store,
      config.runtime.workspaceId
    );
    if (d.ttsSpeechList) registerKnowledgeTtsModelsRoute(app, d.ttsSpeechList);
    if (options.hostKey?.chooseProjectDirectory) {
      kleinPlugins = new KleinPluginHost({
        installGenerated: (input) => {
          if (!d.pluginPlatform) throw Error('plugin_host_unavailable');
          return installGeneratedBundle(d.pluginPlatform.service, pluginBrowser, input);
        },
        directory: join(layout.root, 'klein'),
        ...(options.kleinToolchain ? { toolchain: options.kleinToolchain } : {})
      });
      await mountProducer(
        'klein',
        kleinPlugins,
        kleinTools,
        createKleinPlugin,
        'skills/web-app-workflow/SKILL.md'
      );
    }
    appweavePlugins = new AppWeaveHost({
      installGenerated: (input) => {
        if (!d.pluginPlatform) throw Error('plugin_host_unavailable');
        return installGeneratedBundle(d.pluginPlatform.service, pluginBrowser, input);
      },
      directory: join(layout.root, 'appweave'),
      evidenceDirectory: join(layout.root, 'application-engine-evidence'),
      browser: pluginBrowser,
      // Both the bare repository and the packaged backend keep vendored artifacts three levels above.
      vendorRoot: resolvePath(moduleDir, '../../../vendor'),
      ...(options.appweaveToolchain ? { toolchain: options.appweaveToolchain } : {})
    });
    await mountProducer(
      'appweave',
      appweavePlugins,
      appweaveTools,
      createAppWeavePlugin,
      'guides/appweave.md'
    );
  }
  d.product.notifications({
    service: notifications,
    invocation: (request) => {
      const principal = (request as { keecoPrincipal?: Principal | null }).keecoPrincipal;
      return principal?.kind === 'local-owner' ? { kind: 'human', principal } : null;
    }
  });
  const deliverLocalTodoReminders = async () => {
    const owner = await d.owners.current();
    if (!owner || owner.ownerId !== todoOwner.ownerId) return;
    // A disabled installation has no background work. Recheck on each tick so
    // enabling it resumes reminders without restarting the host.
    if (
      !(await todoPlugin.context({
        tenantId: owner.tenantId,
        subjectId: owner.userId,
        subjectKind: 'user'
      }))
    )
      return;
    const proof = await localExecutionPrincipal(owner);
    const invocation = {
      kind: 'background' as const,
      principal: {
        ...proof.localOwnerAuthentication,
        scope: { tenantId: owner.tenantId, userId: owner.userId }
      }
    };
    const current = todoService.forInvocation(invocation);
    type TodoDeliverPort = Parameters<typeof deliverTodoReminders>[0];
    const reminderPort = {
      list: (cursor?: string) => current.list(owner.ownerId, cursor),
      listPending: (cursor?: string) => current.listReminderCandidates(owner.ownerId, cursor),
      deliver: (todo: Parameters<TodoDeliverPort['deliver']>[0], sourceKey: string) =>
        d.database.withCommitGuard(
          [
            {
              sql: 'SELECT id FROM personal_todos WHERE owner_id=? AND id=? AND revision=? AND deleted=0 AND completed=0',
              params: [owner.ownerId, todo.id, todo.revision],
              expectRows: 1
            }
          ],
          async () => {
            await current.get(owner.ownerId, todo.id);
            await notificationProducer.create({
              sourceKey,
              tenantId: owner.tenantId,
              userId: owner.userId,
              title: todo.title.slice(0, 160),
              body: todo.details?.description.slice(0, 2000) ?? '',
              level: 'info',
              actionLabel: '查看待办',
              actionRoute: '/?homeView=todos&todoId=' + todo.id
            });
          }
        )
    };
    await deliverTodoReminders(reminderPort);
  };
  let stopTodoReminders: ReturnType<typeof startTodoReminderPump> | undefined;
  app.addHook('onReady', async () => {
    stopTodoReminders = startTodoReminderPump(deliverLocalTodoReminders, (error) =>
      app.log.warn({ err: error }, 'todo reminder delivery failed')
    );
  });
  app.addHook('onClose', async () => {
    await stopTodoReminders?.();
  });
  d.product.highlights({
    service: await openSqliteHighlights(d.database),
    discovery: null
  });
  const externalPluginActive = (provider: import('@keeco/contracts').ExternalAgentProvider) =>
    d.pluginPlatform?.hostBundles?.lifetime('@keeco/plugins/' + provider).active === true;
  if (options.hostKey) {
    for (const { entry } of desktopAgents.filter((item) => !item.executable)) {
      const module = await import(entry.name);
      await d.runtime.composition.mountAll([{ name: entry.name, plugin: module.default }]);
    }
    const catalogFiber = d.runtime.context.plugin(
      createNativeAgentCatalogPlugin({
        enabled: (provider) =>
          desktopAgents.some((item) => item.definition.provider === provider)
            ? externalPluginActive(provider)
            : provider !== 'kimi-work' && options.admissionRuns !== true,
        ...(options.nativeAgentLibrary ? { library: options.nativeAgentLibrary } : {}),
        db: d.database,
        projects,
        sessions: sessions.store,
        workspaceId: config.runtime.workspaceId,
        ...(config.personal?.externalAgents ? { nativeAcp: config.personal.externalAgents } : {}),
        ownedTurns: async (provider, sessionId, ref) =>
          (await later.externalStore?.forProvider(provider).ownedTurns?.(sessionId, ref)) ?? [],
        projectHistory: async (actor, sessionId, history) => {
          if (!later.externalStore) return false;
          const source = (
            await d.runtime.context.nativeAgentCatalog.links.sources(actor, 'session', [sessionId])
          )[sessionId];
          if (!source) return false;
          for (const value of history.activities ?? []) {
            const saved = await later.externalStore
              .forProvider(source.provider)
              .saveActivity(sessionId, null, value);
            if (!saved.externalCallId) await projectExternalActivity(sessions.store, actor, saved);
          }
          return true;
        }
      })
    );
    await catalogFiber;
    app.addHook('onClose', async () => {
      await catalogFiber.dispose();
    });
  }
  const nativeLibrary = d.runtime.context.nativeAgentCatalog?.library;
  const nativeCatalogLinks = d.runtime.context.nativeAgentCatalog?.links;
  if (options.hostKey?.chooseProjectDirectory) {
    // Default workspace ladder (feat/project-default-workspace): configured
    // root → D: with headroom → largest other volume → dataRoot/workspaces.
    const resolveWorkspaceRoot = async () => {
      const resolution = await selectWorkspaceRoot({
        dataRoot: layout.root,
        configuredRoot: config.personal?.workspaceRoot,
        platform: currentHostPlatform(),
        statfs: nodeStatFs,
        thresholdBytes: resolveWorkspaceMinFreeBytes(config.personal?.workspacePolicy?.minFreeBytes)
      });
      return resolution.freeBytes === null
        ? {
            root: resolution.root,
            source: resolution.source,
            thresholdBytes: resolution.thresholdBytes
          }
        : {
            root: resolution.root,
            source: resolution.source,
            freeBytes: resolution.freeBytes,
            thresholdBytes: resolution.thresholdBytes
          };
    };
    const folderFiber = d.runtime.context.plugin(
      createLocalProjectFoldersPlugin({
        db: d.database,
        projects,
        dataRoot: layout.root,
        ...(options.localPathSearchHome ? { searchHome: options.localPathSearchHome } : {}),
        pick: () => options.hostKey!.chooseProjectDirectory!(),
        resolveWorkspaceRoot
      })
    );
    await folderFiber;
    app.addHook('onClose', async () => {
      await folderFiber.dispose();
    });
  }
  if (workspacePlugins.length) {
    await d.runtime.composition.mountAll(workspacePlugins);
    app.addHook('onClose', async () => {
      for (const { id } of [...workspacePlugins].reverse())
        await d.runtime.composition.setEnabled(id, false);
    });
  }
  const localFolders = d.runtime.context.localProjectFolders;
  return {
    localOwnerView,
    frameworkHome,
    frameworkCodexProfile,
    frameworkSkills,
    get executionPump() {
      return executionPump;
    },
    set executionPump(value) {
      executionPump = value;
    },
    projects,
    ownerItems,
    residentAgentStore,
    notificationProducer,
    notifications,
    todoService,
    sharedPlugins,
    scanMcpListeners,
    memoryTarget,
    pluginMcpSharing,
    frameworkMcpRegistry,
    get borrowPluginBrowser() {
      return borrowPluginBrowser;
    },
    set borrowPluginBrowser(value) {
      borrowPluginBrowser = value;
    },
    kleinWorkflows,
    pluginBrowser,
    get kleinPlugins() {
      return kleinPlugins;
    },
    set kleinPlugins(value) {
      kleinPlugins = value;
    },
    get appweavePlugins() {
      return appweavePlugins;
    },
    set appweavePlugins(value) {
      appweavePlugins = value;
    },
    producerContributions,
    get pluginProjectSource() {
      return pluginProjectSource;
    },
    set pluginProjectSource(value) {
      pluginProjectSource = value;
    },
    pluginNetwork,
    get registeredAgents() {
      return registeredAgents;
    },
    set registeredAgents(value) {
      registeredAgents = value;
    },
    get externalDiscovery() {
      return externalDiscovery;
    },
    set externalDiscovery(value) {
      externalDiscovery = value;
    },
    externalPluginActive,
    nativeLibrary,
    nativeCatalogLinks,
    localFolders
  };
}

/** @internal */
export type HostServicesScope = IdentityScope & Awaited<ReturnType<typeof composeHostServices>>;
