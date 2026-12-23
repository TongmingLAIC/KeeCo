import { mountMemoryOrganization } from '../core-memory.js';
import { CapabilityPermissions } from '@keeco/execution-plane';
import { resolveSessionPluginComposition } from '../cordis-session-binding.js';
import { PluginUnavailableError } from '../plugin-errors.js';
import { AccountMergeStore } from '@keeco/identity';
import { postgresEngine } from '@keeco/storage';
import type { FastifyRequest } from 'fastify';
import { registerAccountContextRoutes } from '../account-contexts.js';
import { registerEnterpriseAccess } from '../enterprise-access.js';
import { httpExecutionPrincipal } from '../execution-binding.js';
import { registerImportRoutes } from '../imports.js';
import { readSessionToken } from '../session-auth.js';
import { registerTeamSpaceRoutes } from '../team-spaces.js';
import { DeviceAccess } from '@keeco/identity';
import { AccountClaimStore, PgSessionAdmission, type SqlSessionStore } from '@keeco/session';
import { registerConnectionTransportRoutes } from '../connection-transport.js';
import { createIdentityClaimView } from '../identity-claim-view.js';
import { registerWebDeviceAccess } from '../web-device-access.js';
import { registerWebDeviceAuthorization } from '../web-device-authorization.js';
import { registerSecuritySurface } from '../composition/web/security-surface.js';
import { registerSystemStatusSurface } from '../composition/web/system-surface.js';
import type { LifecycleScope } from './lifecycle.js';

/** @internal */
export async function mountPublicRoutes(d: LifecycleScope) {
  const {
    accountIdentity,
    accountParticipation,
    agentPluginCatalog,
    apiRouteRun,
    apiRunOrchestrator,
    apiToolApprovals,
    app,
    composition,
    config,
    connectionInteractions,
    connectionService,
    coreMemory,
    devUi,
    deviceTrust,
    hasTenantPermission,
    importStore,
    isCatalogAdmin,
    monitor,
    nativePluginAdmission,
    pluginPlatform,
    pool,
    runStore,
    runtime,
    scope,
    service,
    sessionCatalog,
    status,
    teamSpaces
  } = d;
  await registerSecuritySurface(app, {
    publisher: config.downloadPublisher ?? null,
    downloadWebOrigin: config.server.downloadWebOrigin,
    devUi
  });
  registerSystemStatusSurface(app, { status, monitor });
  /**
   * Transport token: the Authorization bearer when present, else the session
   * cookie. The routes hand it to the identity port, which owns every proof
   * (`acs_` account sessions for operator faces; device keys and lease
   * tokens for the transport faces) — this reader only selects the carrier.
   */
  const readConnectionToken = (request: FastifyRequest): string | null => {
    const header = request.headers.authorization;
    return typeof header === 'string' && header.startsWith('Bearer ')
      ? header.slice('Bearer '.length)
      : readSessionToken(request.headers.cookie, config.identity.cookieName);
  };
  // Connection-transport family (interfaces §9.3): pairing issue/revoke/
  // consume, the credential swap and status, and the transport lease. Each
  // face authenticates with its OWN proof; the session guard below exempts
  // exactly these paths so a pre-session device can reach the port.
  //
  // The routes read the port from the CORDIS REGISTRY
  // (`connections.managementPort('devices')`, which throws when the
  // connector is not registered), so they mount under exactly the same
  // condition as the devices connector above — never on a service whose
  // registry lacks the port.
  // §9.7 IdentityClaimState view, cloud host (A02 R48 ruling 2026-10-18):
  // the SAME `createIdentityClaimView` factory the desktop entry mounts —
  // semantics live once, this composition supplies only its PG facts. The
  // subject is the route's authenticated session principal (the transport
  // passes the request through); no account on that session ⇒ the typed
  // 503, exactly the desktop "no local default account" answer.
  // G5 cloud merge port (A01 wiring, spec §2.5): ONE instance serves both
  // consumers — the account-merge REST face on the connection transport and
  // the identity-claim view's terminal fact. The token resolver is the
  // existing account identity authority, never a second parser.
  const cloudAccountMerge =
    pool && accountIdentity
      ? new AccountMergeStore(postgresEngine(pool, { detached: true }), async (token) => {
          const resolved = await accountIdentity.resolve(token);
          return resolved ? { accountId: resolved.authentication.accountId } : null;
        })
      : null;
  const cloudIdentityClaim =
    pool && cloudAccountMerge
      ? (() => {
          const accountMerge = cloudAccountMerge;
          const claims = new AccountClaimStore(postgresEngine(pool, { detached: true }));
          return {
            view: (request: FastifyRequest) =>
              createIdentityClaimView({
                actor: async () => {
                  const principal = request.sessionPrincipal;
                  if (!principal) return null;
                  // Spec §2.6 names `sessionPrincipal.accountId`: the
                  // participation-selected account of THIS session.
                  const accountId = principal.accountId;
                  return {
                    tenantId: principal.user.tenantId,
                    ...(accountId === undefined ? {} : { accountId })
                  };
                },
                accountMerge,
                claims
              })()
          };
        })()
      : null;
  if (d.webConnection?.connectors && connectionService && deviceTrust && accountIdentity)
    registerConnectionTransportRoutes(app, {
      connections: connectionService,
      ...(cloudAccountMerge ? { accountMerge: cloudAccountMerge } : {}),
      ...(cloudIdentityClaim ? { identityClaim: cloudIdentityClaim } : {}),
      readToken: readConnectionToken
    });
  if (pool && deviceTrust && accountIdentity)
    registerWebDeviceAccess(app, {
      accounts: accountIdentity,
      devices: deviceTrust,
      access: new DeviceAccess(postgresEngine(pool, { detached: true }), deviceTrust),
      readCookie: (request) => readSessionToken(request.headers.cookie, config.identity.cookieName)
    });
  if (pool && accountIdentity && deviceTrust)
    registerWebDeviceAuthorization(app, {
      admitDevicePlugin: async (proof) => {
        if (!nativePluginAdmission || !d.webConnection?.connectors)
          throw new PluginUnavailableError();
        const use = await nativePluginAdmission.resolve(proof, 'starmap');
        return (client) => nativePluginAdmission.check(client, use, true);
      },
      pool,
      accounts: accountIdentity,
      access: new DeviceAccess(postgresEngine(pool, { detached: true }), deviceTrust),
      readCookie: (request) => readSessionToken(request.headers.cookie, config.identity.cookieName)
    });
  if (pool && accountIdentity) registerEnterpriseAccess(app);
  // P1 production outbound enrollment (2026-10-18): the WRITE half of the
  // same durable registry delegation dispatch reads. The credential facts —
  // generation, expiry, target tenant — are the target's pairing answer,
  // never the caller's claims.
  if (deviceTrust)
    d.product.outboundEnrollment({
      requireActive: async (request) => {
        const proof =
          request.accountPrincipal?.authentication ??
          request.sessionPrincipal?.accountAuthentication;
        if (!proof || proof.kind !== 'account-session') {
          throw Object.assign(new Error('plugin_account_session_required'), { statusCode: 403 });
        }
        if (!nativePluginAdmission || !d.webConnection?.connectors || !accountIdentity)
          throw new PluginUnavailableError();
        await nativePluginAdmission.resolve(proof, 'starmap');
      },
      credentials: deviceTrust,
      localOrigin:
        config.identity.localOrigin ??
        `http://${config.server.host.includes(':') ? `[${config.server.host}]` : config.server.host}:${config.server.port}`
    });
  if (accountParticipation) registerAccountContextRoutes(app, accountParticipation);
  if (pool)
    d.product.capabilityPermissions(
      new CapabilityPermissions(pool, runtime.harness.capabilityCatalog.list),
      hasTenantPermission,
      nativePluginAdmission
        ? {
            workspaceId: config.runtime.workspaceId,
            plugins: nativePluginAdmission,
            requestable: sessionCatalog.requestable
          }
        : undefined
    );
  if (coreMemory) {
    await mountMemoryOrganization(runtime.context);
    d.product.coreMemory(() => coreMemory.core, runtime.context);
  }

  if (teamSpaces) registerTeamSpaceRoutes(app, teamSpaces);
  const peerRunRoutes: import('../runs.js').RunRoutesOptions = {
    ...(connectionInteractions ? { connectionInteractions } : {}),
    ...(pool
      ? {
          capabilityPermissions: new CapabilityPermissions(
            pool,
            runtime.harness.capabilityCatalog.list
          )
        }
      : {}),
    genui: runtime.context.genui,
    ...(apiRouteRun ? { routeRun: apiRouteRun } : {}),
    // P11/V94 (审批继续): the same durable approval rows, on the read/decide
    // surface — bridged asks merge beside the legacy run_calls approvals and
    // decisions route to the port (digest-guarded, DB-clock expiry).
    ...(apiToolApprovals ? { bridgedApprovals: apiToolApprovals } : {}),
    // P11/V94: same-process cancel convergence for bridge-served runs —
    // the orchestrator stops the agent loop and releases its bookkeeping
    // after the ledger cancel has flipped the row (the cross-process side
    // converges through the beginDispatch run-not-running refusal).
    ...(apiRunOrchestrator
      ? {
          cancelBridgedRun: (runId: string) => apiRunOrchestrator.cancelBridgedRun(runId),
          retryModel: (runId, attemptId, binding) =>
            apiRunOrchestrator.retryModel(runId, attemptId, binding)
        }
      : {}),
    onApprovalDecided: async (run) => {
      const sessionId = run.input.sessionContext?.sessionId;
      if (!sessionId || !d.sessionActivityRefresh) return;
      await d.sessionActivityRefresh({ tenantId: run.tenantId }, sessionId);
    },

    service,
    store: runStore,
    scope,
    monitor,
    kickExecution: d.kickExecution,
    // E01: the run binds to the session principal — server-derived, never
    // accepted from the body. Trusted-local keeps the binding-free profile.
    principalOf: (request) =>
      request.sessionPrincipal ? httpExecutionPrincipal(request.sessionPrincipal, scope) : null
  };
  d.product.runs(peerRunRoutes);
  registerImportRoutes(app, {
    store: importStore,
    monitor,
    pluginPlatform,
    resolveActor: async (request) => {
      const principal = request.sessionPrincipal;
      if (!principal)
        throw new Error('Ecosystem register route reached without a session principal');
      return {
        tenantId: principal.user.tenantId,
        userId: principal.user.id,
        admin: await isCatalogAdmin(principal.user)
      };
    }
  });
  d.product.agentPlugins({
    catalog: agentPluginCatalog,
    cordis: d.readCordisCatalog,
    authorize: (actor, permission) =>
      hasTenantPermission({ id: actor.userId, tenantId: actor.tenantId }, permission),
    resolveActor: (request) => {
      const principal = request.sessionPrincipal;
      if (!principal) throw new Error('Agent plugin route reached without a session principal');
      return { tenantId: principal.user.tenantId, userId: principal.user.id, admin: false };
    }
  });
  d.product.sessionPlugins({
    search: sessionCatalog,
    catalog: agentPluginCatalog,
    cordis: d.readCordisCatalog,
    workspaceId: scope.workspaceId,
    compose: async (actor, plugins) => {
      if (!d.nativeTextOptions) throw new Error('会话插件装配服务不可用。');
      const resolved = await resolveSessionPluginComposition(
        d.nativeTextOptions,
        d.targets,
        {
          tenantId: actor.tenantId,
          workspaceId: scope.workspaceId,
          subject: { kind: 'user', id: actor.userId },
          source: 'http-session',
          delegatedBy: null
        },
        plugins,
        d.readCordisCatalog,
        composition,
        d.standardMcpSession,
        d.bundleSession
      );
      return {
        entries: resolved.composition.map((row) => ({
          ...row.entry,
          inject: row.inject,
          provide: row.provide
        }))
      };
    }
  });
  // Session is the single product conversation root. The old aggregate's
  // tables and compatibility service mounts have been removed.
  // Unified neutral Session surface (US03+US04): T1 admission, T2 evidence
  // and T3 control over the 0164 tables, plus the convergence lane that
  // projects run settlements, delivers steers onto bridged runs, re-queues
  // crashed scheduled deliveries and resumes queued inputs. Without a database the routes stay
  // unregistered; no in-memory product session pretends to be durable.
  // Execution reaches the ledger through the SAME AgentRunService via the
  // port adapter: no second engine. Steer onto a legacy-loop run stays
  // deferred evidence until that run settles (legacy has no mid-run input
  // seam by design); steer onto a bridged run this process holds delivers
  // through the orchestrator's fenced input protocol.
  // US11 native-execution entry: the runtime-trigger block below sits in a
  // sibling if-branch, so it reaches the unified session surfaces through
  // this ref (assigned a few lines down, same pool gate — the assignment
  // strictly precedes the trigger construction during bootstrap).
  const unifiedGenuiSurfacesRef: {
    current: { store: SqlSessionStore; admission: PgSessionAdmission } | null;
  } = { current: null };
  return {
    readConnectionToken,
    peerRunRoutes,
    unifiedGenuiSurfacesRef
  };
}

/** @internal */
export type PublicRoutesScope = LifecycleScope & Awaited<ReturnType<typeof mountPublicRoutes>>;
