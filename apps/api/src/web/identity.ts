import type { Fiber } from '@keeco/cordis';
import type { IdentityAuthorizationService } from '@keeco/identity';
import type { PgRunLedgerPort } from '@keeco/plugin-platform';
import type { SessionResources } from '@keeco/plugins/sessions';
import { postgresEngine } from '@keeco/storage';
import { type OfficeHost } from '../app.js';
import {
  assembleGatewayKeys,
  assembleModelCatalogCore,
  assembleModelCatalogService
} from '../composition/web/model-catalog-assembly.js';
import { assemblePluginPlatform } from '../composition/web/plugin-platform-assembly.js';
import {
  createCatalogAdminChecker,
  createSkillAuthorizer,
  createTenantPermissionChecker,
  registerPrincipalResolution
} from '../composition/web/request-identity.js';
import { requestPrincipal, type Host } from '../host.js';
import { type OfficeExecutorBinding } from '../office-invoker.js';
import { accountPersonalWorkspace } from '../session-recommendations.js';
import { productDomains } from '../shared-domains.js';
import type { FoundationScope } from './foundation.js';

/** Declared by a later part; read only once that part has run. */
type Later = {
  resourceAuthorization: IdentityAuthorizationService | null;
  apiRunLedger: PgRunLedgerPort | null;
  apiRunBindingReader: {
    loadRunBinding: (runId: string) => Promise<{
      tenantId: string;
      workspaceId: string;
      binding: import('@keeco/agent-runtime').ExecutionBinding | null;
    } | null>;
  } | null;
};

/** @internal */
export async function composeIdentity(d: FoundationScope) {
  const {
    accountParticipation,
    app,
    config,
    monitor,
    options,
    pool,
    runStore,
    runtime,
    startupCleanup
  } = d;
  const later = d as unknown as Later;
  // Identity applies to every Web route, including hosts without artifact storage.
  const principalService = runtime.context.principal ?? null;
  if (principalService) registerPrincipalResolution(app, principalService);
  const hasTenantPermission = createTenantPermissionChecker(() => later.resourceAuthorization);
  const actor: Host['actor'] = (request) => {
    const user = request.sessionPrincipal?.user;
    return user ? { tenantId: user.tenantId, userId: user.id } : null;
  };
  const permits: Host['permits'] = (actor, permission) =>
    hasTenantPermission({ id: actor.userId, tenantId: actor.tenantId }, permission);
  // A management credential rewrites the session user to its scope, so the directory judges both.
  const host: Host = {
    engine: pool ? postgresEngine(pool, { detached: true }) : null,
    workspaceId: config.runtime.workspaceId,
    actor,
    principal: requestPrincipal,
    permits,
    manager: actor,
    manages: permits,
    personalWorkspace: pool
      ? accountPersonalWorkspace(postgresEngine(pool, { detached: true }))
      : async () => false
  };
  const isCatalogAdmin = createCatalogAdminChecker(hasTenantPermission);
  const authorizeSkill = createSkillAuthorizer({ accountParticipation, hasTenantPermission });
  const modelCatalogCore = assembleModelCatalogCore({ pool, config });
  await modelCatalogCore.catalogStore?.pinModelServiceRegistrations();
  const modelCatalog = assembleModelCatalogService({
    core: modelCatalogCore,
    config,
    modelProviderFetch: options.modelProviderFetch,
    runStore,
    runLedger: () => later.apiRunLedger,
    runBindingReader: () => later.apiRunBindingReader,
    harness: runtime.harness,
    agentContext: () => runtime.agentContext
  });
  const { gatewayKeyStore, gatewayKeys } = assembleGatewayKeys({
    pool,
    config,
    secretsBox: modelCatalogCore.secretsBox
  });
  let officeRuntime: OfficeExecutorBinding | null = null;
  let officeFiber: Fiber | null = null;
  let officeHost: OfficeHost | null = null;
  // Session-integration targets assigned once the unified session surface
  // composes; until then, or without a database, both are no-ops.
  let sessionSurfaceResourcesRef: SessionResources | null = null;
  let officeVersionPropagation:
    | ((commit: {
        documentId: string;
        previousVersion: number;
        version: number;
        digest: string;
        actor: import('@keeco/document').DocumentActor;
        receiptRef: string;
        partial: boolean;
      }) => Promise<void>)
    | null = null;
  const { pluginPlatformStore, pluginPlatform, installationLifecycle, installedToolDefinition } =
    await assemblePluginPlatform({
      pool,
      config,
      harness: runtime.harness,
      monitor,
      startupCleanup,
      governedModelClient: () => modelCatalogCore.catalogGovernedClient.current
    });
  return {
    product: productDomains(app, host),
    hasTenantPermission,
    host,
    isCatalogAdmin,
    authorizeSkill,
    ...modelCatalogCore,
    modelCatalog,
    gatewayKeyStore,
    gatewayKeys,
    get officeRuntime() {
      return officeRuntime;
    },
    set officeRuntime(value) {
      officeRuntime = value;
    },
    get officeFiber() {
      return officeFiber;
    },
    set officeFiber(value) {
      officeFiber = value;
    },
    get officeHost(): OfficeHost | null {
      return officeHost;
    },
    set officeHost(value: OfficeHost | null) {
      officeHost = value;
    },
    get sessionSurfaceResourcesRef() {
      return sessionSurfaceResourcesRef;
    },
    set sessionSurfaceResourcesRef(value) {
      sessionSurfaceResourcesRef = value;
    },
    get officeVersionPropagation() {
      return officeVersionPropagation;
    },
    set officeVersionPropagation(value) {
      officeVersionPropagation = value;
    },
    pluginPlatformStore,
    pluginPlatform,
    installationLifecycle,
    installedToolDefinition
  };
}

/** @internal */
export type IdentityScope = FoundationScope & Awaited<ReturnType<typeof composeIdentity>>;
