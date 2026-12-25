import { keyAccess, keyCatalog } from '../gateway-key-models.js';
import { PEER_RELAY_PROTOCOL } from '@keeco/connections';
import {
  BrokerResultSink,
  BrokerStaging,
  NodeCapabilitiesCache,
  NodeDispatchExecutor,
  PairingAuthority,
  SqlControlPlaneSettlements,
  SqlPairingStore
} from '@keeco/interaction-node';
import { readInstalledModelServicesFrom } from '@keeco/model-gateway';
import { RemoteBrowserProvider } from '@keeco/browser-use';
import { hostBundleRestoreFilter } from '../builtin-bundles.js';
import {
  registerInteractionNodeAdminRoutes,
  revokePairedNodesOfDevice
} from '../interaction-node-admin.js';
import { registerInteractionNodeBrokerRoute } from '../interaction-node-broker.js';
import { reconcileNodeBusinessEffect } from '../interaction-node-recovery.js';
import {
  INTERACTION_NODE_PATH,
  INTERACTION_NODE_PROTOCOL,
  registerInteractionNodeRoute
} from '../interaction-node-ws.js';
import { INTERACTION_VIEW_PROTOCOL } from '../interaction-ws.js';
import { isPeerRelayPath, registerPeerRelayRoutes } from '../peer-relay.js';
import staticFiles from '@fastify/static';
import websocket from '@fastify/websocket';
import { PgRunStore } from '@keeco/agent-runtime';
import { AsrError } from '@keeco/asr';
import { LoginDeviceError, bindLoginDevice, hashSessionToken } from '@keeco/identity';
import { GatewaySecurityPolicyService } from '@keeco/model-gateway';
import { postgresEngine } from '@keeco/storage';
import { randomUUID } from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import { createServer } from 'node:http';
import { sep } from 'node:path';
import type { Duplex } from 'node:stream';
import { ASR_STREAM_PROTOCOL } from '../asr.js';
import { gatewayKeyAdmission } from '../gateway.js';
import {
  registerRealtimeGateway,
  MODEL_REALTIME_KEY_PATH,
  MODEL_REALTIME_PATH,
  MODEL_REALTIME_PROTOCOL
} from '../gateway-realtime.js';
import {
  SqlCompositionPublicationStore,
  compositionArtifactVerifier,
  executionCompositionScope
} from '@keeco/plugins';
import { createUpgradeBridge, registerDevUiProxy } from '../devUi.js';
import { registerDocumentationRedirects } from '../documentation.js';
import { prepareMountedPublishedApiAdmission } from '../published-admission.js';
import { trustedApiCodesFor } from '../trusted-api-code.js';
import { acceptsHtml, isServicePath } from '../ui.js';
import { DeviceAccess } from '@keeco/identity';
import {
  recordSystemSurfaceWarnings,
  registerMonitorStream
} from '../composition/web/system-surface.js';
import type { ProductRoutesScope } from './product-routes.js';

/** @internal */
export async function mountRealtime(d: ProductRoutesScope) {
  const {
    webBundles,
    app,
    artifacts,
    asr,
    browserUseConfig,
    browserUsePlugin,
    composition,
    config,
    databaseModelClient,
    devUi,
    deviceTrust,
    hasUI,
    interactionAttachments,
    interactionControl,
    interactionFenceOf,
    interactionGateway,
    interactionHub,
    interactionHuman,
    interactionStore,
    isCatalogAdmin,
    loginDevices,
    monitor,
    options,
    pool,
    provider,
    resourceUseGuard,
    runStore,
    runtime,
    secretsBox,
    sessionGuard,
    speechModels,
    standardPlugins,
    startedAt,
    streams,
    uiDirectory
  } = d;
  // ASR and Vite HMR share the HTTP upgrade dispatcher.
  const wsDispatch = createServer();
  await app.register(websocket, {
    options: {
      server: wsDispatch,
      handleProtocols: (protocols: Set<string>, request) =>
        (request.url?.split('?')[0] === MODEL_REALTIME_PATH ||
          request.url?.split('?')[0] === MODEL_REALTIME_KEY_PATH) &&
        protocols.has(MODEL_REALTIME_PROTOCOL)
          ? MODEL_REALTIME_PROTOCOL
          : protocols.has(ASR_STREAM_PROTOCOL)
            ? ASR_STREAM_PROTOCOL
            : protocols.has(INTERACTION_VIEW_PROTOCOL)
              ? INTERACTION_VIEW_PROTOCOL
              : protocols.has(INTERACTION_NODE_PROTOCOL)
                ? INTERACTION_NODE_PROTOCOL
                : false
    },
    // A graceful WebSocket close waits for every browser to answer the close
    // handshake. During process shutdown that can hold Fastify's underlying
    // HTTP server open past the bounded shutdown deadline. Stop admission and
    // terminate the transport here; durable state survives reconnects
    // and reconnect/replay is the recovery contract.
    preClose(done) {
      const started = performance.now();
      for (const client of this.websocketServer.clients) client.terminate();
      this.websocketServer.close((error) => {
        this.log.info(
          {
            component: 'shutdown',
            phase: 'websocket',
            durationMs: Math.round(performance.now() - started)
          },
          'Pre-close phase settled'
        );
        done(error);
      });
    }
  });
  if (d.catalogStore && d.modelPolicy && d.catalogCredentials) {
    const resources = {
      store: d.catalogStore,
      policy: d.modelPolicy,
      credentials: d.catalogCredentials,
      quotaGuard: d.quotaGuard,
      usageMeter: d.usageMeter,
      traceSink: d.traceSink,
      onError: (message: string) => app.log.warn({ component: 'model-gateway' }, message)
    };
    if (d.gatewayKeys && d.pool)
      registerRealtimeGateway(app, MODEL_REALTIME_KEY_PATH, {
        ...resources,
        resolveActor: gatewayKeyAdmission(
          d.gatewayKeys,
          keyAccess(
            d.pool,
            keyCatalog(d.catalogStore, d.modelPolicy),
            d.serviceAccounts?.authority ?? null
          )
        )
      });
    if (sessionGuard)
      registerRealtimeGateway(app, MODEL_REALTIME_PATH, {
        ...resources,
        resolveActor: async (request) => {
          const principal = request.raw.sessionPrincipal;
          if (!principal?.accountId) return null;
          return {
            tenantId: principal.user.tenantId,
            userId: principal.user.id,
            accountAuthentication: principal.accountAuthentication,
            authorizeModel: async () => {
              const live = await sessionGuard.verifyUpgrade(request.raw);
              if (
                !('principal' in live) ||
                live.principal.accountId !== principal.accountId ||
                live.principal.user.id !== principal.user.id ||
                live.principal.user.tenantId !== principal.user.tenantId
              )
                throw new Error('model_realtime_session_revoked');
            }
          };
        }
      });
  }
  const peerRelay =
    pool && deviceTrust
      ? registerPeerRelayRoutes(
          app,
          new DeviceAccess(postgresEngine(pool, { detached: true }), deviceTrust),
          config.peerRelay?.stunServers,
          (config.peerRelay?.iceServers ?? []).map((server) => ({
            urls: server.url,
            ...(server.username !== undefined ? { username: server.username } : {}),
            ...(server.credential !== undefined ? { credential: server.credential } : {})
          }))
        )
      : undefined;
  app.get('/api/v1/account/devices/presence', { websocket: true }, (socket) => {
    let alive = true;
    socket.on('pong', () => {
      alive = true;
    });
    const heartbeat = setInterval(() => {
      if (!alive) {
        socket.terminate();
        return;
      }
      alive = false;
      socket.ping();
    }, 15_000);
    heartbeat.unref();
    socket.on('close', () => clearInterval(heartbeat));
    socket.on('error', () => {
      clearInterval(heartbeat);
      socket.terminate();
    });
  });
  // ASR streaming relay (P15 batch 4): one authenticated connection bridges
  // browser PCM audio to the tenant/user-configured upstream provider.
  d.registerDeviceSpeech?.();
  if (asr) {
    d.product.asrStream({
      allowEnterpriseBinding: true,
      validateLegacyStream: async (actor) => {
        if (pool && (await new GatewaySecurityPolicyService(pool).get(actor.tenantId)).dlpEnabled)
          throw new AsrError(
            'asr_invalid',
            '此转写资源启用了内容检查，实时音频暂不支持该检查，已停止向模型发送。'
          );
      },
      service: asr,
      models: speechModels,
      resolveActor: async (request) => {
        const principal = request.raw.sessionPrincipal;
        // Trusted-local profile (no identity) falls back to the legacy
        // placeholder scope, same rule as the runtime channel.
        return {
          tenantId: principal?.user.tenantId ?? config.runtime.tenantId,
          userId: principal?.user.id ?? 'legacy-web',
          ...(principal?.accountAuthentication
            ? { accountAuthentication: principal.accountAuthentication }
            : {}),
          admin: principal ? await isCatalogAdmin(principal.user) : true
        };
      }
    });
  }
  // Interaction live lanes (WP06): the upgrade guard above admits the
  // keeco.interaction-view.v1 subprotocol only with a verified session;
  // admission/backpressure/control rules live in @keeco/interaction-view.
  d.product.interactionView({
    gateway: interactionGateway,
    control: interactionControl,
    hub: interactionHub,
    fenceOf: interactionFenceOf,
    // Revocation gate for ESTABLISHED watches (2026-10-16): the lane
    // re-verifies enterprise use throttled on the frame path — a live WS
    // watch stops delivering when the authority behind the resource dies,
    // instead of riding its ticket until reconnect. Personal (unsealed)
    // resources pass the guard by construction.
    ...(interactionHuman
      ? {
          verifyResourceUse: (accountId: string, resourceId: string) =>
            resourceUseGuard({ subjectId: accountId, resourceId }).then(
              (verdict) => !('refused' in verdict)
            )
        }
      : {}),
    resolveSubjectId: (request) => {
      const principal = request.raw.sessionPrincipal;
      if (!principal) throw new Error('Interaction view route reached without a session principal');
      // AGENTS.md accountId 边界: lanes admit by the authoritative account
      // the session layer resolved — never the legacy user id. Refuse
      // explicitly when absent.
      if (!principal.accountId)
        throw new Error('Interaction view route reached without an authoritative accountId');
      return principal.accountId;
    }
  });
  // Remote node endpoint (WP10, design §14): same explicit browserUse
  // opt-in as the provider, keyed by its authority domain. Nodes
  // authenticate with the pairing-credential hello, not user sessions —
  // the upgrade branch below deliberately bypasses the session guard.
  // With a database + master key, pairing state is DURABLE: challenges,
  // credentials and receipt settlements live in PG (migration 0264) and
  // the credential secret is SecretsBox-sealed with the node id as AAD.
  // Without either, the authority stays process-local — an API restart
  // revokes every paired node (they re-pair), the honest fail-closed
  // default, recorded in the monitor below.
  let interactionNodeMounted = false;
  if (browserUseConfig) {
    let pairingStore: SqlPairingStore | null = null;
    let pgSettlements: SqlControlPlaneSettlements | null = null;
    if (pool && secretsBox) {
      pairingStore = new SqlPairingStore(postgresEngine(pool, { detached: true }), {
        seal: (nodeId, secret) => secretsBox.encrypt(secret, Buffer.from(nodeId, 'utf8')),
        open: (nodeId, sealed) => secretsBox.decrypt(sealed, Buffer.from(nodeId, 'utf8'))
      });
      pgSettlements = new SqlControlPlaneSettlements(
        postgresEngine(pool, { detached: true }),
        browserUseConfig.authorityDomain
      );
    }
    const nodeAuthority = new PairingAuthority(undefined, pairingStore ?? undefined);
    if (pairingStore) await nodeAuthority.hydrate();
    // WP12 step 2: the live entitlement set reads this authority — assigned
    // here because the mount (and its pairing store) composes after the
    // browser-use plugin above.
    d.pairingAuthorityForEntitlement = nodeAuthority;
    // The other half of the onPaired pairing: blocking a login device
    // (identity route, registered far above) now revokes this account's
    // node credentials keyed to that device — closing a live node's
    // command path (verifyDelegation checks revokedAt on every envelope)
    // instead of leaving it to separate manual revocation. Best-effort:
    // the block stays durable whatever happens here.
    d.blockedDeviceNodeRevoker = (input) =>
      revokePairedNodesOfDevice(nodeAuthority, input, {
        now: Date.now(),
        onWarn: (message) => {
          app.log.warn(message);
        }
      });
    // The dispatch consumer (§14): promise-oriented execute over the node
    // sessions — envelope minted once on the session, receipt routed back
    // through this fan-in. Remote PROVIDERS are WP08/WP11; until they
    // compose, the dispatcher is wired and tested but unconsumed.
    const nodeDispatcher = new NodeDispatchExecutor();
    const nodeRegistry = registerInteractionNodeRoute(app, {
      authority: nodeAuthority,
      authorityDomain: browserUseConfig.authorityDomain,
      ...(pgSettlements ? { settlements: pgSettlements } : {}),
      onReceipt: (message) => nodeDispatcher.acceptReceipt(message),
      onUnacknowledgedEffect: (effect) =>
        reconcileNodeBusinessEffect(
          interactionStore,
          effect,
          (alias) => browserUsePlugin?.router.nodeOf(alias) ?? null
        )
    });
    nodeDispatcher.bindRegistry(nodeRegistry);
    registerInteractionNodeAdminRoutes(app, {
      authority: nodeAuthority,
      authorityDomain: browserUseConfig.authorityDomain,
      // Pairing reuses the account's device domain (design §14: no separate
      // Browser-only account entry): the paired node becomes a login device
      // keyed by the pairing's deviceId. Bookkeeping only — the credential
      // is the node's auth; a failed bind logs and never undoes pairing.
      ...(pool
        ? {
            onPaired: async (paired) => {
              try {
                await postgresEngine(pool, { detached: true }).transact((tx) =>
                  bindLoginDevice(
                    tx,
                    paired.claims.accountId,
                    {
                      ip: paired.ip,
                      userAgent: paired.userAgent ?? null,
                      deviceKey: paired.claims.deviceId
                    },
                    new Date().toISOString(),
                    hashSessionToken
                  )
                );
              } catch (error) {
                // A blocked device must REFUSE the pairing, not merely skip
                // its bookkeeping: let the consume route see the rejection
                // (it revokes the fresh credential and answers 403). Every
                // other bind failure stays best-effort by design.
                if (error instanceof LoginDeviceError) throw error;
                app.log.warn(
                  `paired node ${paired.claims.nodeId} could not be bound into the account device domain: ${
                    error instanceof Error ? error.message : String(error)
                  }`
                );
              }
            }
          }
        : {})
    });
    interactionNodeMounted = true;
    if (!pairingStore) {
      monitor.record({
        layer: 'L3',
        level: 'warn',
        component: 'interaction-node',
        name: 'authority.in_memory',
        message:
          'Node pairing credentials are process-local (no database-backed credential store in this profile): an API restart revokes all paired nodes'
      });
    }
    // WP11 remote-provider slice: the args/results broker beside the WS
    // link, plus the business consumption path — a RemoteBrowserProvider
    // per reported alias, registered into the browser-use router the
    // moment the node's own capability facts arrive. Without the composed
    // service (provider-less profile) the broker stays absent too: a node
    // could pair and push, but nothing would consume it — refuse honestly
    // at the route instead of accepting pushes into the void.
    if (browserUsePlugin) {
      const brokerStaging = new BrokerStaging();
      const brokerResults = new BrokerResultSink();
      const nodeCapabilities = new NodeCapabilitiesCache(
        300_000,
        () => Date.now(),
        (nodeId, reports) => {
          for (const report of reports) {
            const registered = browserUsePlugin.router.registerRemote({
              alias: report.providerId,
              nodeId,
              provider: new RemoteBrowserProvider({
                nodeId,
                providerId: report.providerId,
                dispatch: nodeDispatcher,
                staging: brokerStaging,
                results: brokerResults,
                capabilities: nodeCapabilities,
                bindingOf: async (resourceId) => {
                  const activation = await interactionStore.currentActivation(resourceId);
                  return activation === null
                    ? null
                    : { activationId: activation.id, generation: Number(activation.generation) };
                }
              })
            });
            if (registered.status === 'refused')
              app.log.warn(
                `remote provider alias ${report.providerId} of node ${nodeId} not registered: ${registered.reason}`
              );
          }
        }
      );
      registerInteractionNodeBrokerRoute(app, {
        authority: nodeAuthority,
        staging: brokerStaging,
        results: brokerResults,
        capabilities: nodeCapabilities,
        ...(interactionAttachments ? { attachments: interactionAttachments } : {}),
        authorizeResourceUse: (input) => browserUsePlugin.service.resourceUseGuard(input)
      });
      // §14 step 4: short-term qualification pushes keep live nodes inside
      // their freshness window (a node stops admitting NEW commands without
      // one — fail-closed by design). 60s cadence under a 120s window.
      const qualificationTick = setInterval(() => {
        for (const nodeId of nodeRegistry.nodeIds()) {
          nodeRegistry.sessionFor(nodeId)?.pushQualification(Date.now() + 90_000);
        }
      }, 60_000);
      qualificationTick.unref?.();
      app.addHook('onClose', () => clearInterval(qualificationTick));
    } else {
      app.log.warn(
        'interaction nodes mount without the browser-use service (provider-less profile): the broker route stays absent and remote providers are not consumed'
      );
    }
  }
  const bridgeUpgrade = devUi ? createUpgradeBridge(devUi) : null;
  /** The subprotocols a client offered on the wire, split and trimmed. */
  const offeredProtocols = (header: string | string[] | undefined): string[] =>
    (Array.isArray(header) ? header.join(',') : (header ?? ''))
      .split(',')
      .map((entry) => entry.trim());
  const onUpgrade = (request: IncomingMessage, socket: Duplex, head: Buffer): void => {
    if (isServicePath(request.url ?? '/')) {
      if (
        peerRelay &&
        isPeerRelayPath(request.url ?? '') &&
        offeredProtocols(request.headers['sec-websocket-protocol']).includes(PEER_RELAY_PROTOCOL)
      ) {
        peerRelay.upgrade(request, socket, head);
        return;
      }
      // Remote node connections (WP10 §14): subprotocol required, but the
      // node authenticates with its pairing credential (hello possession
      // proof inside the session), never a user session cookie — so the
      // session gate below does not apply to this path on purpose.
      if (
        interactionNodeMounted &&
        request.url?.split('?')[0] === INTERACTION_NODE_PATH &&
        offeredProtocols(request.headers['sec-websocket-protocol']).includes(
          INTERACTION_NODE_PROTOCOL
        )
      ) {
        wsDispatch.emit('upgrade', request, socket, head);
        return;
      }
      if (
        d.gatewayKeys &&
        request.url?.split('?')[0] === MODEL_REALTIME_KEY_PATH &&
        request.headers['sec-websocket-protocol'] === MODEL_REALTIME_PROTOCOL
      ) {
        wsDispatch.emit('upgrade', request, socket, head);
        return;
      }
      if (
        d.registerDeviceSpeech &&
        request.url?.split('?')[0] === '/api/v1/device-resources/speech' &&
        offeredProtocols(request.headers['sec-websocket-protocol']).includes(ASR_STREAM_PROTOCOL)
      ) {
        wsDispatch.emit('upgrade', request, socket, head);
        return;
      }
      // ws upgrades protocol-less clients unconditionally (handleProtocols
      // only runs when the client offered one), so the legacy-subprotocol
      // requirement is enforced here, before the websocket router.
      const offered = offeredProtocols(request.headers['sec-websocket-protocol']);
      if (
        request.url?.split('?')[0] !== '/api/v1/account/devices/presence' &&
        !(
          request.url?.split('?')[0] === MODEL_REALTIME_PATH &&
          offered.includes(MODEL_REALTIME_PROTOCOL)
        ) &&
        !offered.includes(ASR_STREAM_PROTOCOL) &&
        !offered.includes(INTERACTION_VIEW_PROTOCOL)
      ) {
        socket.destroy();
        return;
      }
      // Session gate (S2): when identity is active the upgrade needs a
      // valid session cookie and a same-origin Origin header; rejected
      // sockets get a plain HTTP status before destruction.
      if (!sessionGuard) {
        wsDispatch.emit('upgrade', request, socket, head);
        return;
      }
      void sessionGuard
        .verifyUpgrade(request)
        .then(async (result) => {
          if (socket.destroyed) return;
          if ('principal' in result) {
            // Hand the verified principal (and its raw token, so the socket
            // layer can re-resolve the session for the connection's
            // lifetime) to the websocket router so legacy commands act as
            // the session user, not a claimed identity.
            if (loginDevices && !(await loginDevices.track(result.sessionToken, socket))) return;
            request.sessionPrincipal = result.principal;
            request.sessionToken = result.sessionToken;
            wsDispatch.emit('upgrade', request, socket, head);
            return;
          }
          const statusText = result.status === 403 ? 'Forbidden' : 'Unauthorized';
          socket.write(`HTTP/1.1 ${result.status} ${statusText}\r\nConnection: close\r\n\r\n`);
          socket.destroy();
        })
        .catch(() => {
          if (!socket.destroyed) socket.destroy();
        });
    } else if (bridgeUpgrade) {
      bridgeUpgrade.handle(request, socket, head);
    } else {
      socket.destroy();
    }
  };
  app.server.on('upgrade', onUpgrade);
  app.addHook('preClose', async () => {
    const started = performance.now();
    app.server.off('upgrade', onUpgrade);
    await bridgeUpgrade?.close();
    app.log.info(
      {
        component: 'shutdown',
        phase: 'upgrade-router',
        durationMs: Math.round(performance.now() - started)
      },
      'Pre-close phase settled'
    );
  });

  recordSystemSurfaceWarnings(monitor, {
    hasPool: Boolean(pool),
    hasSecrets: Boolean(secretsBox),
    yamlModelOverride: Boolean(config.models?.default && databaseModelClient),
    modelConfigured: Boolean(databaseModelClient || provider)
  });
  registerMonitorStream(app, { monitor, streams });
  registerDocumentationRedirects(app);
  if (devUi) {
    registerDevUiProxy(app, devUi);
    monitor.record({
      layer: 'L5',
      level: 'info',
      component: 'api',
      name: 'ui.dev_proxy',
      message: `Serving the client dev server through the gateway (${devUi.host})`
    });
  } else if (hasUI)
    await app.register(staticFiles, {
      root: uiDirectory,
      dotfiles: 'deny',
      cacheControl: false,
      // Vite hashes every file under assets/, so its bytes never change at a URL.
      setHeaders: (reply, path) => {
        reply.header(
          'cache-control',
          path.startsWith(uiDirectory + sep + 'assets' + sep)
            ? 'public, max-age=31536000, immutable'
            : 'no-cache'
        );
      },
      allowedPath: (_pathName, _root, request) => !isServicePath(request.url)
    });
  app.setNotFoundHandler((request, reply) => {
    const pathname = request.url.split('?')[0]!;
    const reserved = isServicePath(pathname) || /^\/assets(\/|$)/.test(pathname);
    const navigation =
      (request.method === 'GET' || request.method === 'HEAD') &&
      acceptsHtml(request.headers.accept);
    if (
      !devUi &&
      hasUI &&
      navigation &&
      !reserved &&
      !pathname.split('/').some((part) => part.includes('.'))
    ) {
      return reply.header('cache-control', 'no-store').sendFile('index.html');
    }
    return reply
      .code(404)
      .send({ error: { code: 'NOT_FOUND', message: 'Route not found', requestId: request.id } });
  });
  // Published-composition admission: verify the Loader composition this
  // process ALREADY mounted above — every startup fiber, including the five
  // late pool-gated mounts (tags/websearch/conversion/governed-keys/a2a),
  // is mounted by this point, so the verified snapshot is the complete one —
  // against the stored publication: the mountedEntries argument is the
  // process's OWN resolved startup entries (runtime.compositionProfile), so
  // any drift between what mounted and what was published fails the stage-1
  // entry comparison; the live snapshot check then confirms every published
  // entry is an active Fiber. Trusted first-party code and pinned artifact
  // bytes are verified the same way. Verification precedes the claim, so a
  // drifted process never becomes an owner. The owner id is unique per boot
  // so an unconfirmed claim left by a crashed predecessor cannot block this
  // boot; the lease renews on a timer inside the admission object.
  if (options.publishedCompositionId && pool && artifacts) {
    const publications = new SqlCompositionPublicationStore(
      postgresEngine(pool, { detached: true })
    );
    const profile = await publications.get(options.publishedCompositionId);
    if (!profile)
      throw new Error(
        `Published composition ${options.publishedCompositionId} is not in the publication store`
      );
    // The mounted truth is what THIS process resolved from its config and
    // opened the composition with — never a copy derived from the stored
    // publication, which would make the entry comparison a tautology.
    const mountedEntries = runtime.compositionProfile.entries;
    const admission = await prepareMountedPublishedApiAdmission({
      store: publications,
      profile,
      mountedEntries,
      composition,
      modules: await trustedApiCodesFor(mountedEntries),
      verifyArtifact: compositionArtifactVerifier(artifacts),
      scope: executionCompositionScope(config.runtime.tenantId, config.runtime.workspaceId),
      ownerId: `api:${randomUUID()}`,
      leaseTtlMs: Math.min(config.runtime.leaseTtlMs, 300_000),
      onLeaseLost: () => {
        monitor.record({
          layer: 'L4',
          level: 'error',
          component: 'plugin-platform',
          name: 'composition.lease_lost',
          message: 'Published API lease lost; exiting for supervisor restart'
        });
        process.exitCode = 1;
        setTimeout(() => process.exit(1), 5_000).unref();
        void app.close().catch(() => {});
      }
    });
    d.publishedAdmission = admission;
    // Bind the fenced receipt to the Run ledger before it accepts its first
    // Run: every submission transaction re-checks this exact owner row
    // (scope, publication, owner, fence, state, lease) inside the same
    // transaction that writes the Run, so a process whose admission died
    // can never admit another Run.
    if (runStore instanceof PgRunStore)
      runStore.bindPublishedApiOwner({
        ownerId: admission.claim.ownerId,
        fence: admission.claim.fence,
        role: 'api'
      });
    // The market release card shows the publication's first-save time; a
    // missing timestamp falls back to this process's start.
    d.publishedMarketRelease = {
      profile,
      createdAt: (await publications.savedAt(profile.publicationId)) ?? startedAt
    };
    // startupCleanup has already been handed off by this point, so the
    // lifecycle is owned entirely by the app hooks and the late-phase
    // catch: the preClose fence drains (beginClose), the onClose receipt
    // confirms the release, and a failure anywhere after this line runs
    // app.close() in the catch below — the claim never leaks past the
    // lease TTL either way.
  }

  await d.product.mount();
  if (standardPlugins) {
    await standardPlugins.restoreProcessResources(
      ['bundle-host'],
      hostBundleRestoreFilter(webBundles)
    );
    await standardPlugins.restoreProcessResources(['model-service']);
    const releaseModelServices = readInstalledModelServicesFrom(standardPlugins);
    app.addHook('onClose', async () => releaseModelServices());
  }
  await app.ready();
  if (!runtime.harness.activeGeneration)
    monitor.record({
      layer: 'L4',
      level: 'info',
      component: 'agent-runs',
      name: 'route.sealed_execution_disabled',
      message:
        'This API process provides admission only for sealed publications; matching workers own sealed execution claims'
    });
  monitor.record({
    layer: 'L5',
    level: 'info',
    component: 'api',
    name: 'platform.ready',
    message: 'KeeCo foundation initialized'
  });
  return {};
}

/** @internal */
export type RealtimeScope = ProductRoutesScope & Awaited<ReturnType<typeof mountRealtime>>;
