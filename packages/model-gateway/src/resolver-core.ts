/**
 * Pure catalog-resolution core (phase 5b R1 split, 2026-10-23).
 *
 * Everything the catalog application service and default-model resolution
 * need: the authorization policy port, the tenant-scoped default policy, and
 * identifier → authorized-binding resolution. This module is deliberately
 * Node-free and adapter-free — its only imports are the catalog store port,
 * the catalog record types and the pure protocol and Model service registries —
 * so non-Node closures (the mobile trusted bundle) load the SAME resolution
 * and authorization rules the desktop gateway runs. The ModelClient binding
 * and dispatch half stays in `resolver.ts`; that module re-exports this core
 * so every existing import path keeps working unchanged.
 */
import {
  isLanguageProtocol,
  lookupProtocol,
  supportsEmbeddingTranslation,
  supportsVideoTranslation
} from '@keeco/model-adapters/providers/catalog';
import {
  connectionModelService,
  connectionModelServiceRoute,
  modelServiceBinding,
  type ModelServiceConnection
} from '@keeco/contracts/omniroute/model-service-setup';
import { sessionParameters, type SessionParameters } from './catalog/model-parameters.js';
import type { ModelCatalogStore } from './catalog/port.js';
import { syncModelServicePolicy } from './model-service-policy.js';
import type { ModelRecord, ProviderRecord, RouteRecord } from './catalog/types.js';
import { CatalogError } from './catalog/types.js';

/** Who wants the model: a runtime principal is always a concrete tenant user. */
export interface ModelPrincipal {
  readonly serviceAccountId?: string;
  readonly accountAuthentication?: import('@keeco/agent-protocol').ExecutionPrincipal['accountAuthentication'];
  readonly tenantId: string;
  readonly userId: string;
}

/** Authorization port: decides whether a principal may use a catalog model. */
export interface ModelAccessPolicy {
  readonly personalModelOrigin?: 'local-personal' | 'cloud-personal';
  /** Live resource subjects. Membership adds capabilities without changing the caller. */
  subjects?(principal: ModelPrincipal): Promise<readonly ModelPrincipal[]>;
  isEnterpriseResource?(model: ModelRecord): Promise<boolean>;
  canUse(principal: ModelPrincipal, model: ModelRecord): Promise<boolean>;
}

/**
 * Tenant-scoped default policy: platform models (owner null) are open to every
 * tenant user; private models need the owner or a live grant whose subject
 * matches that user or tenant. This is the P03 fixture — P01/P00 may replace it.
 */
export class TenantScopeModelAccessPolicy implements ModelAccessPolicy {
  constructor(
    private readonly store: ModelCatalogStore,
    private readonly resolveSubjects?: (
      principal: ModelPrincipal
    ) => Promise<readonly ModelPrincipal[]>,
    private readonly enterpriseResource?: (model: ModelRecord) => Promise<boolean>,
    private readonly resourceAllowed?: (
      principal: ModelPrincipal,
      model: ModelRecord
    ) => Promise<boolean>,
    readonly personalModelOrigin: 'local-personal' | 'cloud-personal' = 'cloud-personal'
  ) {}

  isEnterpriseResource(model: ModelRecord): Promise<boolean> {
    return this.enterpriseResource?.(model) ?? Promise.resolve(false);
  }

  subjects(principal: ModelPrincipal): Promise<readonly ModelPrincipal[]> {
    return this.resolveSubjects ? this.resolveSubjects(principal) : Promise.resolve([principal]);
  }

  async canUse(principal: ModelPrincipal, model: ModelRecord): Promise<boolean> {
    const subjects = (await this.subjects(principal)).filter(
      (subject) => subject.tenantId === model.tenantId
    );
    if (!subjects.length) return false;
    if (this.resourceAllowed && !(await this.resourceAllowed(principal, model))) return false;
    if (model.ownerUserId === null) return true;
    if (subjects.some((subject) => subject.userId === model.ownerUserId)) return true;
    const grants = await this.store.listGrants(model.tenantId);
    return grants.some(
      (grant) =>
        grant.tenantId === model.tenantId &&
        grant.modelCatalogId === model.id &&
        grant.status === 'active' &&
        subjects.some(
          (subject) =>
            (grant.scope === 'tenant' && grant.subjectId === subject.tenantId) ||
            (grant.scope === 'user' && grant.subjectId === subject.userId)
        )
    );
  }
}

/** Trusted personal host; model API endpoints may still be remote. */
export class PersonalLocalModelAccessPolicy extends TenantScopeModelAccessPolicy {
  override readonly personalModelOrigin = 'local-personal' as const;
}

/** The catalog searches only currently authorized memberships; exact UUID wins
 * across all of them. Ambiguous aliases cannot silently select a company. */
export async function modelCandidates(
  store: ModelCatalogStore,
  policy: ModelAccessPolicy,
  principal: ModelPrincipal,
  identifier: string,
  exactOnly = false
): Promise<ModelRecord[]> {
  const subjects = (await policy.subjects?.(principal)) ?? [principal];
  const tenants = [...new Set(subjects.map((subject) => subject.tenantId))];
  const exact = (
    await Promise.all(tenants.map((tenantId) => store.getModel(tenantId, identifier)))
  ).filter((model): model is ModelRecord => model !== null);
  if (exact.length || exactOnly) return exact;
  const matches = (
    await Promise.all(tenants.map((tenantId) => store.findModelsByIdentifier(tenantId, identifier)))
  ).flat();
  const allowed: ModelRecord[] = [];
  for (const model of matches)
    if (model.status === 'enabled' && (await policy.canUse(principal, model))) allowed.push(model);
  if (allowed.length > 1)
    throw new CatalogError('modelhub_invalid_request', 400, 'Select an exact model catalog ID');
  return allowed.length ? allowed : matches;
}

/** A fully resolved, authorized model binding — everything but the credential. */
export interface AuthorizedModelBinding extends SessionParameters {
  /** Authorized member of the resource owner, for resource billing only. */
  readonly resourcePrincipal?: ModelPrincipal;
  readonly model: ModelRecord;
  readonly route: RouteRecord;
  readonly provider: ProviderRecord;
}

/**
 * Resolve an identifier (public model_id or any legacy id) to an authorized
 * binding: identifier → enabled model → policy check → routes in priority
 * order → provider active with a stored credential. Fails closed with typed
 * errors (404 unknown, 403 unauthorized, 503 no usable route).
 */
export async function resolveAuthorizedModel(
  store: ModelCatalogStore,
  policy: ModelAccessPolicy,
  principal: ModelPrincipal,
  identifier: string,
  protocol?: string,
  allowLanguageTranslation = false
): Promise<AuthorizedModelBinding> {
  // The existing frontend submits the catalog UUID from /models/available,
  // while older callers submit model_id or a legacy alias. An exact catalog
  // identity takes precedence so a coincidental alias cannot redirect it.
  const matches = await modelCandidates(store, policy, principal, identifier);
  const enabled = matches.filter((model) => model.status === 'enabled');
  if (enabled.length === 0)
    throw new CatalogError('modelhub_not_found', 404, `model ${identifier} not found`);
  const model = await firstAuthorized(enabled, policy, principal);
  if (!model)
    throw new CatalogError(
      'model_not_authorized',
      403,
      `model ${identifier} exists but is not available to this user`
    );
  return resolveModelRoute(
    store,
    model,
    protocol,
    await resourcePrincipalOf(policy, principal, model),
    allowLanguageTranslation
  );
}

/** Exact catalog selection for publication and execution; aliases are not identities. */
export async function resolveAuthorizedModelById(
  store: ModelCatalogStore,
  policy: ModelAccessPolicy,
  principal: ModelPrincipal,
  catalogId: string,
  protocol?: string,
  allowLanguageTranslation = false
): Promise<AuthorizedModelBinding> {
  const model = (await modelCandidates(store, policy, principal, catalogId, true))[0];
  if (!model || model.status !== 'enabled' || !(await policy.canUse(principal, model))) {
    throw new CatalogError('modelhub_not_found', 404, 'Model not found');
  }
  return resolveModelRoute(
    store,
    model,
    protocol,
    await resourcePrincipalOf(policy, principal, model),
    allowLanguageTranslation
  );
}

async function resourcePrincipalOf(
  policy: ModelAccessPolicy,
  principal: ModelPrincipal,
  model: ModelRecord
): Promise<ModelPrincipal | undefined> {
  const subjects = (await policy.subjects?.(principal)) ?? [principal];
  const subject = subjects.find((member) => member.tenantId === model.tenantId);
  if (!subject)
    throw new CatalogError(
      'model_not_authorized',
      403,
      'Resource membership is no longer available'
    );
  return subject.tenantId === principal.tenantId && subject.userId === principal.userId
    ? undefined
    : { tenantId: subject.tenantId, userId: subject.userId };
}

export async function resolveModelRoute(
  store: ModelCatalogStore,
  model: ModelRecord,
  protocol?: string,
  resourcePrincipal?: ModelPrincipal,
  allowLanguageTranslation = false
): Promise<AuthorizedModelBinding> {
  const routes = (await store.listRoutes(model.tenantId, model.id)).filter(
    (route) => route.status === 'enabled'
  );
  const configuredProtocols = [...new Set(routes.map((route) => route.protocol))].sort();
  const matchesProtocol = (upstream: string) =>
    protocol
      ? compatibleNativeProtocol(protocol, upstream) ||
        supportsEmbeddingTranslation(protocol, upstream) ||
        supportsVideoTranslation(protocol, upstream) ||
        (allowLanguageTranslation && isLanguageProtocol(protocol) && isLanguageProtocol(upstream))
      : isLanguageProtocol(upstream);
  const unregisteredProtocols = new Set<string>();
  let unavailableService = false;
  await syncModelServicePolicy(store, model.tenantId);
  for (const route of routes) {
    const provider = await store.getProvider(model.tenantId, route.providerId);
    if (!provider) continue;
    if (provider.status !== 'active') continue;
    if (!provider.credentialRef) continue;
    if (!matchesProtocol(route.protocol)) continue;
    // A connection to a service the tenant disabled or no longer has installed is not used.
    if (modelServiceBinding(provider)?.state === 'unavailable') {
      unavailableService = true;
      continue;
    }
    if (!protocolAllowsProvider(route.protocol, provider)) {
      unregisteredProtocols.add(route.protocol);
      continue;
    }
    return {
      model,
      route,
      provider,
      ...(resourcePrincipal ? { resourcePrincipal } : {}),
      ...(await sessionParameters(store, provider, route, model.protocolCapabilities))
    };
  }
  const protocolMismatch =
    protocol && configuredProtocols.length > 0 && !configuredProtocols.some(matchesProtocol);
  const publicDetails = protocolMismatch
    ? {
        reason: 'protocol_mismatch',
        requiredProtocol: protocol,
        configuredProtocols
      }
    : unregisteredProtocols.size
      ? { reason: 'endpoint_not_registered', protocols: [...unregisteredProtocols].sort() }
      : unavailableService
        ? { reason: 'model_service_unavailable' }
        : undefined;
  throw new CatalogError(
    protocolMismatch ? 'model_protocol_mismatch' : 'model_route_unavailable',
    protocolMismatch ? 400 : 503,
    `model ${model.modelId} has no enabled route to an active credentialed provider`,
    publicDetails
  );
}

/** These two names share the same wire protocol; no other implicit translation. */
export function compatibleNativeProtocol(ingress: string, upstream: string): boolean {
  return (
    ingress === upstream ||
    (['openai.chat', 'ark.chat'].includes(ingress) &&
      ['openai.chat', 'ark.chat'].includes(upstream))
  );
}

export function protocolAllowsProvider(
  protocol: string,
  provider: ModelServiceConnection
): boolean {
  const registration = connectionModelService(provider);
  if (provider.modelService && !registration) return false;
  const route = connectionModelServiceRoute(provider, protocol);
  if (route?.adapter || registration?.service.source === 'installed')
    return (
      !!route &&
      !!provider.modelService &&
      provider.modelService.digest === registration?.service.digest
    );
  return !lookupProtocol(protocol)?.registeredEndpoint || !!route;
}

async function firstAuthorized(
  models: readonly ModelRecord[],
  policy: ModelAccessPolicy,
  principal: ModelPrincipal
): Promise<ModelRecord | null> {
  for (const model of models) {
    if (await policy.canUse(principal, model)) return model;
  }
  return null;
}
