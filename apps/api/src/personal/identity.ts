import { configurationDeprecations } from '@keeco/config';
import {
  ConnectorConnectionInteractions,
  ConnectorToolPreparation,
  ConnectorToolTarget,
  createConnectorRunAuthorityPlugin
} from '@keeco/execution-plane';
import {
  LocalOwnerManagementAuthority,
  type LocalManagementAuthentication,
  ManagementSessionService,
  openSqliteHostManagementSessions
} from '@keeco/identity';
import {
  AppStoreError,
  openSqliteAppStoreCredentialReferences
} from '@keeco/plugin-platform/resources';
import { createLinkeeCommunityPlugin, defaultCommunity } from '@keeco/plugins/linkee-community';
import { hostManagementAuthentication } from '../host-management-authentication.js';
import { LocalBootstrapProofs } from '../local-host-auth.js';
import type { HostManagement, ManagementTx } from '../management.js';
import { openConsoleReleases } from '../console-releases.js';
import { ensureApplicationLoginHost } from '../management-bootstrap.js';
import { managementRequestContext } from '../management-credentials.js';
import { LocalPluginCredentialAuthority } from '../plugin-credential-authority.js';
import { PluginUnavailableError } from '../plugin-errors.js';
import { managementStorage } from '../storage/management-storage.js';
import { catalogUsageLabels } from '../storage/usage-statistics-hosts.js';
import { resolveCalendarProductApps } from '@keeco/config';
import { ConnectorInvokeError } from '@keeco/connections';
import { RepositorySubmissions, repositorySubmissionsTable } from '@keeco/repository-hosting';
import { migrateLocalOwnerTables } from '@keeco/identity';
import { localRunLedger } from '../local-run-ledger.js';
import { createConnectionsToolsPlugin } from '@keeco/plugins/connections';
import { createGiteeProviderPlugin } from '@keeco/plugins/gitee';
import { createGithubProviderPlugin } from '@keeco/plugins/github';
import { ProjectError } from '@keeco/plugins/sessions';
import type { FastifyRequest } from 'fastify';
import { existsSync } from 'node:fs';
import { basename, dirname, join, resolve as resolvePath } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createLocalHttpApp } from '../app-core.js';
import { registerCordisAdmission } from '../cordis-admission.js';
import { registerLocalResourceVersions } from '../local-resource-directory.js';
import { SqliteExternalAppContainers } from '../plugin-resource-external-containers.js';
import { readSessionToken } from '../session-auth.js';
import type { RuntimeScope } from './runtime.js';
import { productDomains } from '../shared-domains.js';

/** @internal */
export async function composeIdentity(d: RuntimeScope) {
  const {
    catalogServices,
    config,
    connectionCoreStore,
    credentialStore,
    feishuPlugin,
    host,
    localExecutionPrincipal,
    options,
    repositoryDns,
    repositoryOAuthConfigs,
    resolveActor,
    secrets,
    sessions,
    status
  } = d;
  if (credentialStore) {
    const mountedConnections = d.runtime.context.connections;
    if (!mountedConnections.management) throw new Error('connection_management_unavailable');
    d.resourceCredentialAuthority = new LocalPluginCredentialAuthority({
      database: d.database,
      store: await openSqliteAppStoreCredentialReferences(d.database),
      credentials: credentialStore,
      core: connectionCoreStore,
      management: mountedConnections.management,
      registry: mountedConnections.registry,
      refresh: (request) =>
        mountedConnections.refreshCoordinator?.refresh(request) ?? Promise.resolve(null),
      catalog: d.runtime.context.pluginResources.catalog,
      principal: async (requested) => {
        const owner = await d.owners.current();
        if (
          !owner ||
          requested.kind !== 'local-owner' ||
          requested.id !== owner.ownerId ||
          d.runtime.context.connections !== mountedConnections ||
          !mountedConnections.available
        )
          return null;
        const accepted = await localExecutionPrincipal(owner);
        const proof = accepted.localOwnerAuthentication;
        return {
          kind: 'local-owner',
          ownerId: owner.ownerId,
          deviceId: owner.deviceId,
          scope: { tenantId: owner.tenantId, userId: owner.userId },
          proof: proof.proof
        };
      }
    });
    d.runtime.context.pluginResources.attachSecrets({
      authorize: (owner, refs, uses) =>
        d.resourceCredentialAuthority!.authorizeReferences(owner, refs, uses)
    });
    if (options.hostProfile !== 'mobile') {
      const authority = d.resourceCredentialAuthority;
      await d.runtime.composition.mount({
        name: '@keeco/plugins/feishu/calendar-containers',
        plugin: {
          name: 'keeco-feishu-calendar-containers',
          inject: ['pluginResources'],
          provide: ['pluginResourceExternalContainers'],
          async apply(ctx) {
            const containers = await SqliteExternalAppContainers.open(
              d.database,
              ctx.pluginResources.installations,
              authority,
              credentialStore,
              async (requested, task) => {
                const current = await d.owners.current();
                if (
                  !current ||
                  requested.kind !== 'local-owner' ||
                  current.ownerId !== requested.id
                )
                  throw new AppStoreError('app_store_forbidden');
                const actor = {
                  tenantId: current.tenantId,
                  subjectId: current.userId,
                  subjectKind: 'user' as const
                };
                const binding = await feishuPlugin.resolve(actor);
                if (!binding) throw new PluginUnavailableError('飞书');
                return feishuPlugin.withCommit(actor, binding, task);
              }
            );
            ctx.effect(() => () => containers.close());
            ctx.provide('pluginResourceExternalContainers', containers);
          }
        }
      });
    }
  }
  // §7.1.6 生成作用域的工具目录：按平台事实过滤的连接器操作清单。
  await d.runtime.composition.mount({
    name: '@keeco/connections/tools',
    plugin: createConnectionsToolsPlugin({
      registry: () => d.runtime.context.connections?.registry ?? null,
      host: () => d.localHostFacts
    })
  });
  if (options.hostProfile !== 'mobile')
    await d.runtime.composition.mountAll([
      {
        name: '@keeco/plugins/linkee-community',
        plugin: createLinkeeCommunityPlugin(
          config.pluginCommunity ?? defaultCommunity,
          credentialStore
        )
      }
    ]);
  if (credentialStore) {
    await d.database.migrate('repository-submissions', 1, [{ sql: repositorySubmissionsTable }]);
    await migrateLocalOwnerTables(d.database, 'repository_submissions', [
      { table: 'repository_pull_submissions', legacyColumn: 'account_id', ownerColumn: 'owner_id' }
    ]);
    const submissions = new RepositorySubmissions(d.database, 'sqlite');
    const clone = options.hostKey?.chooseProjectDirectory
      ? async (input: import('@keeco/plugins/project-files').RepositoryCloneStart) => {
          try {
            return await d.runtime.context.localRepositoryClones.start(input);
          } catch (error) {
            if (error instanceof ProjectError)
              throw new ConnectorInvokeError('repository_clone_failed', error.message);
            throw error;
          }
        }
      : undefined;
    const cloneJobs: import('@keeco/repository-hosting').RepositoryHostingOptions['cloneJobs'] =
      clone
        ? {
            list: (actor) => d.runtime.context.localRepositoryClones.list(actor),
            get: (actor, id) => d.runtime.context.localRepositoryClones.get(actor, id),
            cancel: (actor, id) => d.runtime.context.localRepositoryClones.cancel(actor, id),
            reviewRecovery: (id, authority) =>
              d.runtime.context.localRepositoryClones.reviewRecovery(id, authority),
            recover: (id, revision, authority) =>
              d.runtime.context.localRepositoryClones.recover(id, revision, authority)
          }
        : undefined;
    const push: import('@keeco/repository-hosting').RepositoryPushHost | undefined = options.hostKey
      ?.chooseProjectDirectory
      ? {
          review: (input) => d.runtime.context.localRepositoryPushes.review(input),
          push: (input) => d.runtime.context.localRepositoryPushes.push(input),
          fetch: (input) => d.runtime.context.localRepositoryPushes.fetch(input),
          integrateReview: (input) =>
            d.runtime.context.localRepositoryPushes.integrateReview(input),
          integrate: (input) => d.runtime.context.localRepositoryPushes.integrate(input),
          compare: (input) => d.runtime.context.localRepositoryPushes.compare(input),
          patch: (input) => d.runtime.context.localRepositoryPushes.patch(input),
          verify: (input) => d.runtime.context.localRepositoryPushes.verify(input),
          list: (input) => d.runtime.context.localRepositoryPushes.list(input)
        }
      : undefined;
    await d.runtime.composition.mount({
      name: '@keeco/plugins/github',
      plugin: createGithubProviderPlugin({
        ...repositoryDns,
        ...options.repositoryHosting?.github,
        ...(repositoryOAuthConfigs.github && { oauth: repositoryOAuthConfigs.github }),
        submissions,
        ...(clone && cloneJobs ? { clone, cloneJobs } : {}),
        ...(push ? { push } : {})
      })
    });
    await d.runtime.composition.mount({
      name: '@keeco/plugins/gitee',
      plugin: createGiteeProviderPlugin({
        ...repositoryDns,
        ...options.repositoryHosting?.gitee,
        ...(repositoryOAuthConfigs.gitee && { oauth: repositoryOAuthConfigs.gitee }),
        submissions,
        ...(clone && cloneJobs ? { clone, cloneJobs } : {}),
        ...(push ? { push } : {})
      })
    });
  }
  const connections = d.runtime.context.connections.service;
  const connectorRuns = d.runtime.context.personalLocalRuns;
  const connectorFiles: Pick<
    import('@keeco/execution-plane').ConnectorToolTargetOptions,
    'attachmentsFor'
  > = {};
  const localExecutionOwnerActive = async (
    principal: import('@keeco/agent-runtime').ExecutionPrincipal
  ) => {
    if (!principal.localOwnerAuthentication || principal.accountAuthentication) return false;
    const current = await d.owners.current().catch(() => null);
    return (
      !!current &&
      current.ownerId === principal.localOwnerAuthentication.ownerId &&
      current.deviceId === principal.localOwnerAuthentication.deviceId &&
      current.tenantId === principal.tenantId &&
      current.userId === principal.subject.id
    );
  };
  const connectionActorActive = async (
    principal: import('@keeco/agent-runtime').ExecutionPrincipal
  ) => !principal.peerAccess && (await localExecutionOwnerActive(principal));
  if (connectorRuns) {
    const authority = createConnectorRunAuthorityPlugin({
      store: connectorRuns.store,
      hostAuthority: 'device',
      proofActive: connectionActorActive,
      application: async (request, run) =>
        (await d.localApplicationInvocation?.evaluate(request, run)) ?? false
    });
    d.agendaPrincipalOf = authority.principalOf;
    await d.runtime.composition.mount({
      name: '@keeco/execution-plane/connector-run-authority',
      plugin: authority.plugin
    });
    d.localConnectionPreparation = new ConnectorToolPreparation({
      store: connectorRuns.store,
      invocation: authority.invocationOf,
      principalOf: authority.principalOf
    });
    d.localConnectionInteractions = new ConnectorConnectionInteractions({
      store: connectorRuns.store,
      ledger: localRunLedger(d.database),
      invocation: authority.invocationOf,
      principalOf: authority.principalOf,
      actorActive: connectionActorActive
    });
    d.localConnectorTarget = new ConnectorToolTarget({
      store: connectorRuns.store,
      attachmentsFor: (...args) => connectorFiles.attachmentsFor?.(...args),
      connections: () => connections,
      connectionInvocation: authority.invocationOf,
      connectionPrincipalOf: (facts) => authority.principalOf(facts.runId)
    });
  }
  const readConnectionToken = (request: FastifyRequest): string | null => {
    const header = request.headers.authorization;
    return typeof header === 'string' && header.startsWith('Bearer ')
      ? header.slice('Bearer '.length)
      : readSessionToken(request.headers.cookie, config.identity.cookieName);
  };
  // Vendor paths are relative to the API entry. In a desktop package only
  // the backend lives under Resources/backend, with the UI beside it.
  const moduleDir = dirname(fileURLToPath(new URL('../local-entry.js', import.meta.url)));
  const backendRoot = resolvePath(moduleDir, '../../..');
  const client = join(
    basename(backendRoot) === 'backend' ? dirname(backendRoot) : backendRoot,
    'dist/client'
  );
  const staticRoot =
    options.staticRoot ?? (existsSync(join(client, 'index.html')) ? client : undefined);
  const calendarProductApps = resolveCalendarProductApps(config.calendarConnections);
  const bootstrapProofs = new LocalBootstrapProofs();
  const shutdownUpgrades = new AbortController();
  const app = await createLocalHttpApp({
    shutdownSignal: shutdownUpgrades.signal,
    ...(config.downloadPublisher ? { downloadPublisher: config.downloadPublisher } : {}),
    bootstrapProofs,
    loggingLevel: config.logging.level,
    host: '127.0.0.1',
    origin: config.identity.localOrigin!,
    ...(calendarProductApps.outlook
      ? {
          callbackOrigins: [
            {
              origin: config.identity.localOrigin!.replace('127.0.0.1', 'localhost'),
              path: '/integrations/meeting-agenda/outlook/callback'
            }
          ]
        }
      : {}),
    cookie: { name: config.identity.cookieName, secure: config.identity.cookieSecure },
    status,
    owners: d.owners,
    resolveActor,
    ...(config.dev?.ui ? { devUi: config.dev.ui } : {}),
    ...(staticRoot === undefined ? {} : { staticRoot })
  });
  const product = productDomains(app, d.host);
  for (const warning of configurationDeprecations(config)) app.log.warn(warning);
  if (options.hostProfile !== 'mobile')
    await registerLocalResourceVersions(app, d.database, resolveActor);
  registerCordisAdmission(app, () => d.runtime.healthIssues());
  const managementStores = await managementStorage(
    { engine: 'sqlite', database: d.database },
    { usageLabels: catalogUsageLabels(() => catalogServices.get()?.catalog ?? null) }
  );
  await ensureApplicationLoginHost(managementStores.loginHosts, config.identity.localOrigin!);
  const managementAuthority = new LocalOwnerManagementAuthority(
    () => d.owners.current(),
    async () =>
      (await managementStores.tenants.list({ status: 'active' })).map((tenant) => ({
        id: String(tenant.id),
        name: String(tenant.name),
        ...(typeof tenant.kind === 'string' ? { kind: tenant.kind } : {})
      }))
  );
  let management: HostManagement<
    LocalManagementAuthentication,
    ManagementTx<typeof managementStores>
  > | null = null;
  if (options.hostProfile !== 'mobile') {
    const managementSessions = new ManagementSessionService(
      await openSqliteHostManagementSessions(d.database),
      managementAuthority,
      async () => []
    );
    management = {
      stores: managementStores,
      sessions: managementSessions,
      releases: openConsoleReleases(),
      tagPermits: async ({ permission }) => {
        const scope = managementRequestContext.getStore()?.scope;
        return !!scope && managementSessions.permits(scope, permission);
      },
      usage: {
        resolveActor: (request) => {
          const scope = managementRequestContext.getStore()?.scope;
          const actor = scope ?? request.localActor;
          return actor ? { id: actor.userId, tenantId: actor.tenantId } : null;
        },
        authorize: async (actor, permission) => {
          if (permission === 'usage.view_self') {
            const owner = await d.owners.current();
            return owner?.userId === actor.id && owner.tenantId === actor.tenantId;
          }
          return host.manages({ tenantId: actor.tenantId, userId: actor.id }, permission);
        },
        authorizePlatform: (userId) => host.manages({ tenantId: '', userId }, 'tenant.manage')
      },
      loginHostSecrets: () => secrets.box(),
      credentials: hostManagementAuthentication(d.owners, config.identity.cookieName, (scope) =>
        managementAuthority.permits(scope, 'workspace.access')
      ),
      tenants: {
        authorize: async (_actor, permission) => {
          const scope = managementRequestContext.getStore()?.scope;
          return !!scope && managementSessions.permits(scope, permission);
        },
        authorizePlatform: async (_actor, permission) => {
          const scope = managementRequestContext.getStore()?.scope;
          return !!scope && scope.tenantId === '' && managementSessions.permits(scope, permission);
        }
      }
    };
    product.sessionMonitor({ store: sessions.store });
    // Enterprise codes only exist where the account plane can redeem them
    // (web deployments with a database). The personal-local host keeps the
    // route family mounted with a null service, so every endpoint answers an
    // explicit 503 identity_unavailable instead of a bare 404 — the console
    // can then explain the absence instead of blaming management permission.
    product.enterpriseCodes(null);
  }
  return {
    product,
    connections,
    connectorRuns,
    connectorFiles,
    localExecutionOwnerActive,
    connectionActorActive,
    readConnectionToken,
    moduleDir,
    bootstrapProofs,
    shutdownUpgrades,
    app,
    managementStores,
    managementAuthority,
    management
  };
}

/** @internal */
export type IdentityScope = RuntimeScope & Awaited<ReturnType<typeof composeIdentity>>;
