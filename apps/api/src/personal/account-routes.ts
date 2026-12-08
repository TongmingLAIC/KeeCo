import { createGovernedVideoGateway } from '@keeco/execution-plane';
import {
  ModelDescriptorRevisionService,
  modelCheckRequest,
  startVideoGatewayPump
} from '@keeco/model-gateway';
import { ModelPublicationSource } from '@keeco/plugins/composition';
import { registerNativeMediaRoutes } from '../gateway-native.js';
import { createPeerConnectivityPlugin } from '../local-peer-relay.js';
import { managementRequestContext } from '../management-credentials.js';
import { localModelStoreAuthority } from '../model-store-authority.js';
import { PluginUnavailableError } from '../plugin-errors.js';
import type { Principal } from '@keeco/contracts';
import { createGovernedAdHocModelCall } from '@keeco/execution-plane';
import { openSqliteAccountConnections } from '@keeco/identity';
import { PersonalLocalModelAccessPolicy, ProviderCredentialResolver } from '@keeco/model-gateway';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { homedir as terminalHomeDirectory, userInfo } from 'node:os';
import { mountLocalArtifactRoutes } from '../app-core.js';
import { registerDeviceDiscoveryRoutes } from '../device-discovery.js';
import { registerLocalAccountConnection } from '../local-account-connection.js';
import { registerLocalAccountResources } from '../local-account-resources.js';
import { mountLocalAgentAttachments } from '../local-agent-attachments.js';
import { localDataGateway, localModelGovernance } from '../local-data-models.js';
import { localFileArtifacts, readLocalReport } from '../local-file-artifacts.js';
import { unavailableHostFeatures } from '../host-feature-availability.js';
import { ArkModelConnection } from '@keeco/plugins/volcengine-ark/service';
import { registerPeerConnectionRoutes } from '../peer-connections.js';
import { nativeRuntimeModeReadiness } from '../runtime-modes.js';
import { readSessionToken } from '../session-auth.js';
import { registerSyncTransportRoutes } from '../sync-transport.js';
import { mountLocalDelegation } from '../local-delegation.js';
import type { SessionRoutesScope } from './session-routes.js';
import { catalogActorOf } from '../shared-domains.js';

/** @internal */
export async function mountAccountRoutes(d: SessionRoutesScope) {
  const {
    actorResolution,
    app,
    artifacts,
    catalogServices,
    config,
    connections,
    delegation,
    delegationBilling,
    deviceTrust,
    documentAccess,
    handoffs,
    host,
    layout,
    localOwnerView,
    managementAuthority,
    managementStores,
    meta,
    options,
    outboundSealer,
    projects,
    readConnectionToken,
    repositoryDns,
    repositoryOAuthConfigs,
    resolveActor,
    sandbox,
    secrets,
    sessions,
    submissionWake,
    syncRuntime,
    videoJobs
  } = d;
  const requestFilesAuthority = (request: FastifyRequest) => {
    const principal = (request as { keecoPrincipal?: Principal | null }).keecoPrincipal;
    if (!d.localFileAdmission || principal?.kind !== 'local-owner')
      throw Object.assign(new Error('文件服务暂不可用。'), {
        statusCode: 503,
        applicationPublicMessage: '文件服务暂不可用。'
      });
    return { admission: d.localFileAdmission, invocation: { kind: 'human' as const, principal } };
  };
  mountLocalArtifactRoutes(app, {
    service: artifacts,
    forRequest: (request, actor) => {
      const { admission, invocation } = requestFilesAuthority(request);
      return localFileArtifacts(artifacts, meta, admission, invocation, actor);
    },
    withReportRead: (request, actor, id, read) => {
      const { admission, invocation } = requestFilesAuthority(request);
      return readLocalReport(meta, admission, invocation, actor, id, read);
    }
  });
  mountLocalAgentAttachments(
    app,
    artifacts,
    meta,
    d.attachmentParsing?.extractAttachmentText,
    async (request, actor, capability, args, action) => {
      const principal = (request as { keecoPrincipal?: Principal | null }).keecoPrincipal;
      if (!d.localFileAdmission || principal?.kind !== 'local-owner')
        throw Object.assign(new Error('文件服务暂不可用。'), {
          statusCode: 503,
          applicationPublicMessage: '文件服务暂不可用。'
        });
      const attachmentId = args['attachmentId'];
      const work = () =>
        d.localFileAdmission!({ kind: 'human', principal }, actor, capability, args, action);
      return typeof attachmentId === 'string'
        ? d.whiteboardMaterial.read(actor, attachmentId, () =>
            d.meetingAudio.read(actor, attachmentId, work)
          )
        : work();
    },
    (request, actor, id, action) =>
      documentAccess(
        actor,
        'read',
        async () => {
          const principal = (request as { keecoPrincipal?: Principal | null }).keecoPrincipal;
          if (!d.localFileAdmission || principal?.kind !== 'local-owner')
            throw Object.assign(new Error('附件解析缺少本机所有者。'), {
              statusCode: 403,
              applicationPublicMessage: '附件解析缺少本机所有者。'
            });
          await d.localFileAdmission(
            { kind: 'human', principal },
            actor,
            'files.read',
            { attachmentId: id },
            async () => {}
          );
        },
        action
      ),
    (request, actor, attachment, publish, consume) =>
      d.meetingAudio.publish(
        actor,
        (request.query ?? {}) as Record<string, unknown>,
        attachment,
        publish,
        async (result) => {
          const id = result.artifactId ?? result.id;
          await d.synchronizePublishedAttachment?.(actor, id, async () => attachment.content);
          return consume({ ...result, id });
        }
      )
  );
  // /me (A05 desktop request): the frozen frontend's AuthContext probes
  // /api/center/v1/me (authApi.me) right after login; without it a logged-in
  // local-default session still renders as signed-out. Same principal as
  // every other local surface — the singleton actor — with the identity
  // domain's own user row supplying the presentation facts. The alias pair
  // mirrors the cloud's meHandler exactly (one handler, two spellings); no
  // self/center semantics live in the path.
  const meHandler = async (request: FastifyRequest, reply: FastifyReply) => {
    const actor = request.localActor;
    if (!actor?.ownerId) {
      return reply.code(401).send({
        error: {
          code: 'AUTHENTICATION_REQUIRED',
          message: '请重新打开 KeeCo。',
          requestId: request.id
        }
      });
    }
    const owner = await d.owners.current();
    if (!owner || owner.ownerId !== actor.ownerId) return reply.code(401).send();
    const unified = await localOwnerView(request);
    return {
      ...(await d.owners.view(owner)),
      ...(unified?.kind === 'local-owner' ? unified : {}),
      scope: { tenantId: actor.tenantId, userId: actor.userId },
      productSurface: 'application' as const,
      managementAvailable: options.hostProfile !== 'mobile',
      roles: options.hostProfile === 'mobile' ? [] : ['system_admin'],
      unavailableFeatures: unavailableHostFeatures(app)
    };
  };
  app.get('/api/v1/me', meHandler);
  app.get('/api/center/v1/me', meHandler);
  if (secrets) {
    const catalog = d.runtime.context.personalLocalModelCatalog.catalog;
    const modelService = d.localModelService!;
    d.product.runtimeModes({
      resolveReadiness: async (actor) =>
        nativeRuntimeModeReadiness(
          (Boolean(d.localTools) &&
            (
              await modelService.listModelsForUser(
                { ...actor, admin: false },
                'execution',
                'language'
              )
            ).length > 0) ||
            (await d.connectedModels.list(actor)).length > 0
        )
    });
    const modelSourceAuthority = localModelStoreAuthority(resolveActor);
    const modelDescriptors = new ModelDescriptorRevisionService(catalog);
    const modelStoreSource = new ModelPublicationSource(
      d.runtime.context.pluginResources.catalog,
      modelDescriptors,
      modelSourceAuthority
    );
    d.runtime.context.pluginResources.attachModelSource(modelStoreSource);
    d.product.modelStorePublication({
      source: modelStoreSource,
      descriptors: modelDescriptors,
      authority: modelSourceAuthority,
      services: d.runtime.context.pluginResources,
      current: () => d.runtime.context.pluginResources,
      actor: catalogActorOf(host, async () => false)
    });
    let videoGateway = d.localVideoGateway;
    if (secrets) {
      const credentials = new ProviderCredentialResolver(await secrets.box());
      const nativeCall = await localDataGateway(d.database, catalog, credentials);
      videoGateway ??= createGovernedVideoGateway({
        store: catalog,
        credentials,
        policy: new PersonalLocalModelAccessPolicy(catalog, async (principal) => [principal]),
        jobs: videoJobs,
        artifacts,
        graphs: managementStores.modelGraphs,
        ...(await localModelGovernance(d.database))
      });
      registerNativeMediaRoutes(
        app,
        '/api/self/v1/gateway',
        async (request, reply) => {
          if (!request.localActor) {
            reply.code(401).send({ error: { code: 'authentication_required' } });
            return null;
          }
          return request.localActor;
        },
        { nativeCall, videoGateway }
      );
      let stopVideoPump: (() => Promise<void>) | undefined;
      app.addHook('onReady', async () => {
        stopVideoPump = startVideoGatewayPump(videoGateway!);
      });
      app.addHook('onClose', async () => {
        await stopVideoPump?.();
      });
    }
    const isolatedDesktop =
      options.hostKey &&
      options.hostProfile !== 'mobile' &&
      terminalHomeDirectory() === layout.root &&
      terminalHomeDirectory() !== userInfo().homedir;
    d.product.modelCatalog({
      ...(videoGateway ? { videoGateway } : {}),
      ...(isolatedDesktop ? { arkConnection: new ArkModelConnection() } : {}),
      service: modelService,
      graphs: managementStores.modelGraphs,
      validateGrantSubject: async (actor, scope, subjectId) => {
        if (scope === 'tenant') return subjectId === actor.tenantId;
        if (scope !== 'user') return false;
        return (
          (
            await d.database.query(
              "SELECT 1 FROM identity_users WHERE id=? AND tenant_id=? AND status='active'",
              [subjectId, actor.tenantId]
            )
          ).rows.length > 0
        );
      },
      sourceAuthor: modelSourceAuthority.author,
      checkModel: async (actor, identifier, signal) => {
        const principal = { tenantId: actor.tenantId, userId: actor.userId! };
        if (identifier.startsWith('connected/')) {
          await d.connectedModels.completeText(principal, identifier, {
            instruction: 'Reply with OK only.',
            prompt: 'Check model availability.',
            signal
          });
          return;
        }
        if (!secrets) throw new Error('model_credentials_unavailable');
        const invoke = createGovernedAdHocModelCall({
          store: catalog,
          policy: new PersonalLocalModelAccessPolicy(catalog, async (who) => [who]),
          credentials: new ProviderCredentialResolver(await secrets.box()),
          ...(await localModelGovernance(d.database))
        });
        await invoke({
          ...principal,
          modelIdentifier: identifier,
          ...modelCheckRequest(signal)
        });
      },
      revisions: d.localAgents?.models ?? null,
      // Saved narration voices are keyed by the catalog model id; a deleted
      // speech model's voices can never be matched again, so they are forgotten.
      onSpeechModelRemoved: async (request, modelId) => {
        const owner = request.localActor;
        if (owner) await d.knowledgePlans?.forgetSpeechModel(owner, modelId);
      },
      connected: {
        list: (actor, operation) =>
          d.connectedModels.views({ tenantId: actor.tenantId, userId: actor.userId! }, operation),
        defaultView: (actor) => d.connectedModels.defaultView(actor, modelService, catalog),
        saveDefault: (actor, identifier) =>
          d.connectedModels.saveDefault(actor, identifier, catalog)
      },
      resolveActor: catalogActorOf(host, async (request) => {
        const scope = managementRequestContext.getStore()?.scope;
        return (
          !!scope &&
          managementAuthority.permits(
            scope,
            request.routeOptions.url?.startsWith('/api/v1/model-grants')
              ? 'model.grant'
              : 'model.manage'
          )
        );
      })
    });
  } else {
    d.product.runtimeModes({
      resolveReadiness: () => nativeRuntimeModeReadiness(false)
    });
  }
  d.product.connectors({
    repositoryOAuth: {
      configs: repositoryOAuthConfigs,
      hosting: {
        github: { ...repositoryDns, ...options.repositoryHosting?.github },
        gitee: { ...repositoryDns, ...options.repositoryHosting?.gitee }
      }
    },
    connections,
    projects,
    readToken: readConnectionToken,
    // 新连接面（§6）接管 GET /api/v1/connections 并并入旧行。
    omitListRoute: true
  });
  // P1 production outbound enrollment (2026-10-18): the WRITE half of the
  // same durable registry the delegation dispatch reads. Session-gated by
  // app-core (no public exemption); the credential facts — generation,
  // expiry, target tenant — are the target's pairing answer, never the
  // caller's claims. A missing sealer surfaces here as the store's typed
  // OUTBOUND_SECRETS_UNAVAILABLE after a successful remote consume, reported
  // with `remoteConsumed: true` (see outbound-enrollment.ts).
  d.product.outboundEnrollment({
    requireActive: () => {
      if (!d.runtime.context.get('enterpriseLink'))
        throw new PluginUnavailableError('KeeCo 企业连接');
    },
    credentials: deviceTrust,
    localOrigin: config.identity.localOrigin!,
    ...(options.outboundEnrollment?.fetchImpl === undefined
      ? {}
      : { fetchImpl: options.outboundEnrollment.fetchImpl }),
    ...(options.outboundEnrollment?.timeoutMs === undefined
      ? {}
      : { timeoutMs: options.outboundEnrollment.timeoutMs })
  });
  registerLocalAccountConnection(app, {
    flow: () => {
      if (!d.runtime.context.enterpriseLink) throw new PluginUnavailableError('KeeCo 企业连接');
      return d.runtime.context.enterpriseLink;
    },
    actor: host.actor,
    coordinate: (work) => d.database.coordinate('account-connection', work)
  });
  registerDeviceDiscoveryRoutes(app, {
    actor: host.actor,
    discovery: () =>
      d.runtime.context.peerConnections ? d.runtime.context.deviceDiscovery : undefined
  });
  if (outboundSealer) {
    await d.runtime.context.plugin(
      createPeerConnectivityPlugin({
        links: openSqliteAccountConnections(d.database, outboundSealer),
        credentials: deviceTrust,
        database: d.database
      })
    );
  }
  registerPeerConnectionRoutes(app, {
    actor: host.actor,
    token: (request) => readSessionToken(request.headers.cookie, config.identity.cookieName) ?? '',
    vaultAvailable: () => Boolean(outboundSealer),
    service: () => d.runtime.context.get('peerConnections')?.service
  });
  registerLocalAccountResources(app, {
    links: openSqliteAccountConnections(d.database, outboundSealer),
    credentials: deviceTrust,
    actor: host.actor,
    ...(options.outboundEnrollment?.fetchImpl
      ? { fetchImpl: options.outboundEnrollment.fetchImpl }
      : {})
  });
  // C-batch transport surface (§9.2): the local-default session cookie names
  registerSyncTransportRoutes(app, {
    service: syncRuntime.service,
    handoffStore: handoffs,
    status: syncRuntime.status,
    resolvePrincipal: (request) => {
      const actor = request.localActor;
      if (!actor) throw new Error('Sync transport reached without a local session');
      return {
        tenantId: actor.tenantId,
        principal: { type: 'user', id: actor.userId }
      };
    }
  });

  await mountLocalDelegation({
    app,
    config,
    database: d.database,
    runtime: d.runtime,
    options,
    state: delegation,
    billing: delegationBilling,
    outboundSealer,
    handoffs,
    deviceTrust,
    sessions,
    resolveActor,
    actorResolution,
    capabilityAvailable: (id) =>
      [d.localTools, d.localMcp?.target, d.localData?.target, sandbox.target].some((t) =>
        t?.canExecute(id)
      ),
    attachments: d.sessionAttachments,
    attachmentParser: () => d.attachmentParsing,
    documentAccess,
    cancelBridgedRun: async (id) => {
      await d.bridge?.orchestrator.cancelBridgedRun(id);
    },
    kick: (id) => {
      submissionWake.wake?.(id);
    },
    catalog: () => catalogServices.get()?.catalog ?? null
  });

  await d.product.mount();
  // Listener port (A05 desktop startup protocol, frozen 2026-10-18): the host
  // allocates a loopback port, writes it into the config as BOTH
  // server.port and identity.localOrigin (same value), and probes
  // /health/ready on it. The local entry honors an EXPLICIT origin port
  // only — an origin without a port (or none at all) keeps the historical
  // ephemeral bind, because the schema's server.port default (4310) is the
  // CLOUD gateway's port and a bare local host must never squat it.
  const originPort = (() => {
    const origin = config.identity?.localOrigin;
    if (!origin) return 0;
    const parsed = URL.parse(origin);
    if (!parsed) throw new Error('Invalid local origin URL');
    return parsed.port === '' ? 0 : Number(parsed.port);
  })();
  if (originPort !== 0 && config.server?.port !== undefined && config.server.port !== originPort) {
    await app.close();
    throw new Error(
      `local_origin_port_mismatch: identity.localOrigin port ${originPort} and server.port ${config.server.port} disagree — the local host refuses to serve one origin while advertising another`
    );
  }
  await app.listen({ host: '127.0.0.1', port: originPort });
  const address = app.server.address();
  const port = typeof address === 'object' && address !== null ? address.port : 0;
  if (originPort !== 0 && port !== originPort) {
    // Belt-and-braces: listen() either binds the exact requested port or
    // throws — anything else here means the socket layer lied to us.
    await app.close();
    throw new Error(
      `local_origin_port_mismatch: bound port ${port} differs from the configured origin port ${originPort}`
    );
  }
  app.log.info({ port, dataRoot: layout.root }, 'personal-local runtime listening');

  let closing: Promise<void> | undefined;
  return {
    port,
    get closing() {
      return closing;
    },
    set closing(value) {
      closing = value;
    }
  };
}

/** @internal */
export type AccountRoutesScope = SessionRoutesScope &
  Awaited<ReturnType<typeof mountAccountRoutes>>;
