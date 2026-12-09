import { registerTenantMirrorRoutes } from './tenant-mirrors.js';
import { registerLongtailRoutes } from './longtail.js';
import { registerOpsRoutes } from './ops.js';
import type { OpsStore } from './storage/ops-store.js';
import { registerAdminRoutes } from './admin-surfaces.js';
import type { AdminDirectoryStore } from './storage/admin-directory-store.js';
import type { MonthlyQuotaAdminStore } from './storage/monthly-quota-admin-store.js';
import type { OrganizationTeamStore } from './storage/organization-team-store.js';
import {
  registerEnterpriseAuthRoutes,
  type EnterpriseAuthRouteOptions
} from './enterprise-auth.js';
import { registerUsageStatisticsRoutes, type UsageStatisticsOptions } from './usage-statistics.js';
import { BrandingService, type BrandingServiceDeps } from '@keeco/branding';
import { registerBrandingRoutes } from './branding.js';
import { registerLoginHostRoutes, type LoginHostRouteOptions } from './login-hosts.js';
import { registerTagsRoutes, type TagsRoutesOptions } from './tags.js';
import { registerAdminAuditRoutes } from './admin-audit.js';
import type { AdminAuditStore } from './storage/admin-audit-store.js';
import { managementRequestContext } from './management-credentials.js';
import { registerServiceMonitorRoutes } from './ops-service-monitor.js';
import type { DatabaseMonitor } from '@keeco/storage';
import type { FastifyInstance } from 'fastify';
import { registerManagementCredentials } from './management-credentials.js';
import { registerTenantRoutes, type TenantRouteOptions } from './tenants.js';

/** Shared management composition. Authentication and persistence are injected;
 * this module never branches on database engine, host type or frontend. */
export function registerManagementApplication<A, Tx>(
  app: FastifyInstance,
  options: {
    ops: OpsStore;
    usage: UsageStatisticsOptions;
    teams: OrganizationTeamStore<Tx>;
    directory: AdminDirectoryStore;
    monthly: MonthlyQuotaAdminStore<Tx>;
    credentials: Parameters<typeof registerManagementCredentials<A>>[1];
    tenants: TenantRouteOptions;
    databaseMonitor: DatabaseMonitor;
    audit: AdminAuditStore;
    branding: Pick<BrandingServiceDeps, 'store' | 'hostResolver' | 'audit' | 'transactor'>;
    tags: TagsRoutesOptions;
    loginHosts?: Pick<LoginHostRouteOptions, 'store' | 'secrets'>;
    enterpriseAuth: EnterpriseAuthRouteOptions['enterpriseAuth'];
    orgSyncProvider?: EnterpriseAuthRouteOptions['orgSyncProvider'];
  }
) {
  const authorizePlatform = async (
    actor: { tenantId: string; userId: string },
    permission: string
  ) => {
    const scope = managementRequestContext.getStore()?.scope;
    return (
      !!scope &&
      scope.tenantId === '' &&
      scope.userId === actor.userId &&
      !!options.tenants.authorizePlatform &&
      options.tenants.authorizePlatform(actor, permission)
    );
  };
  registerOpsRoutes(app, {
    store: options.ops,
    resolveActor: options.tenants.resolveActor,
    authorize: authorizePlatform
  });
  registerManagementCredentials(app, options.credentials);
  registerUsageStatisticsRoutes(app, options.usage);
  registerTenantMirrorRoutes(app, {
    database: options.databaseMonitor,
    resolveActor: options.tenants.resolveActor
  });
  registerLongtailRoutes(app, { resolveActor: options.tenants.resolveActor });
  registerTenantRoutes(app, options.tenants);
  registerAdminRoutes(app, {
    ...options.tenants,
    directory: options.directory,
    teams: options.teams,
    monthly: options.monthly
  });
  registerTagsRoutes(app, options.tags);
  const branding = new BrandingService({
    ...options.branding,
    permission: {
      authorize: async ({ tenantId, userId, permission }) =>
        tenantId === '' &&
        (await options.tenants.authorizePlatform?.({ tenantId, userId }, permission))
          ? 'allow'
          : 'deny'
    }
  });
  app.addHook('onClose', async () => {
    branding.close();
    await branding.drain();
  });
  registerBrandingRoutes(app, {
    service: branding,
    resolveActor: (request) => {
      const actor = options.tenants.resolveActor(request);
      return actor
        ? { ...actor, ipAddress: request.ip, userAgent: request.headers['user-agent'] ?? '' }
        : null;
    }
  });
  if (options.loginHosts)
    registerLoginHostRoutes(app, {
      ...options.loginHosts,
      resolveActor: options.tenants.resolveActor,
      authorizePlatform: async (actor, permission) =>
        !!options.tenants.authorizePlatform && options.tenants.authorizePlatform(actor, permission)
    });
  if (options.loginHosts)
    registerEnterpriseAuthRoutes(app, {
      enterpriseAuth: options.enterpriseAuth,
      ...(options.orgSyncProvider && { orgSyncProvider: options.orgSyncProvider }),
      loginHosts: options.loginHosts.store,
      secrets: options.loginHosts.secrets,
      resolveActor: options.tenants.resolveActor,
      authorize: options.tenants.authorize,
      authorizePlatform: async (actor, permission) =>
        !!options.tenants.authorizePlatform && options.tenants.authorizePlatform(actor, permission)
    });
  registerAdminAuditRoutes(app, { ...options.tenants, store: options.audit });
  registerServiceMonitorRoutes(app, {
    database: options.databaseMonitor,
    resolveActor: options.tenants.resolveActor,
    authorize: async (actor, permission) => {
      const scope = managementRequestContext.getStore()?.scope;
      return (
        !!scope &&
        scope.tenantId === '' &&
        scope.userId === actor.userId &&
        !!options.tenants.authorizePlatform &&
        options.tenants.authorizePlatform(actor, permission)
      );
    }
  });
}
