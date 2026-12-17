import type {
  ModelAdapterDeclaration,
  ModelOperationDescription
} from '../model-operation-schema.js';
import { isSetupLanguageProtocol, type LanguageProtocol } from '../language-protocol.js';
import {
  modelDirectoryProtocols,
  type ModelConnectionTextKey,
  type ModelCredentialOption,
  type ModelDirectoryProtocol,
  type ModelServiceModelQuery,
  type ModelServiceRequestUsageQuery,
  type ModelServiceUsageQuery
} from '../model-service-interfaces.js';
import { normalizedProviderEndpoint, runtimeProviderBase } from '../provider-endpoint.js';
import type { ModelParameterProfile } from './model-parameters.js';
import {
  builtinModelServiceIds,
  builtinModelServiceRegistrations
} from './model-service-setup.generated.js';

export type {
  ModelConnectionTextKey,
  ModelDirectoryProtocol
} from '../model-service-interfaces.js';

/** Identities of the Model services the host ships; a renamed declaration fails to compile. */
export type BuiltinModelServiceId = keyof typeof builtinModelServiceIds;
export type ModelServiceEndpointId<Service extends BuiltinModelServiceId> =
  (typeof builtinModelServiceIds)[Service]['endpoints'][number];
export type ModelServiceSetupId<Service extends BuiltinModelServiceId = BuiltinModelServiceId> =
  (typeof builtinModelServiceIds)[Service]['setups'][number];

/** Connection form content the host renders for an endpoint; a declaration supplies data only. */
export interface ModelEndpointConnection extends Partial<Record<ModelConnectionTextKey, string>> {
  /** HTTPS page where a member obtains the endpoint's API key. */
  readonly credentialUrl?: string;
  /** HTTPS page listing the models the endpoint serves. */
  readonly documentationUrl?: string;
  readonly i18n?: Readonly<Record<string, Partial<Record<ModelConnectionTextKey, string>>>>;
}

export interface RegisteredModelEndpoint {
  readonly title?: string;
  readonly titles?: LocalizedText;
  readonly id: string;
  readonly baseUrl: string;
  readonly aliases: readonly string[];
  readonly credentials: readonly ModelCredentialOption[];
  readonly connection?: ModelEndpointConnection;
}

/** Wire behaviour a route declares for an endpoint whose server departs from its protocol. */
export interface ModelRouteWire {
  readonly authentication?: 'bearer';
  readonly outputTokens?: 'max_tokens' | 'max_completion_tokens';
  /** Models whose chat `reasoning_content` is published reasoning, not replay-only data. */
  readonly chatReasoningModels?: readonly string[];
  /** Models whose chat tool history is sent as content blocks. */
  readonly contentBlockToolHistoryModels?: readonly string[];
  /** Models retried once after a structured pre-stream parameter refusal the server issues intermittently. */
  readonly retryParameterRefusalModels?: readonly string[];
  /** A model-id prefix the server adds and the route removes before matching declared models. */
  readonly modelPrefix?: string;
}

export interface ModelServicePresentation {
  /** Brand mark the host draws for the service. */
  readonly mark?: string;
  /** An image the service ships, as a data URL; it takes precedence over the mark. */
  readonly icon?: string;
  /** Featured services lead the connection directory. */
  readonly featured?: boolean;
}

/** Text in other interface languages, by language tag. */
export type LocalizedText = Readonly<Record<string, string>>;

export interface RegisteredModelService {
  readonly id: string;
  readonly name: string;
  readonly title: string;
  readonly titles?: LocalizedText;
  readonly version: string;
  /** sha256 of what a saved connection sends: addresses, credentials, routes and queries, not text. */
  readonly digest: string;
  readonly source: 'builtin' | 'installed';
  readonly presentation?: ModelServicePresentation;
  readonly endpoints: readonly RegisteredModelEndpoint[];
  readonly modelQueries: readonly ModelServiceModelQuery[];
  readonly usageQueries: readonly ModelServiceUsageQuery[];
  readonly requestUsage?: ModelServiceRequestUsageQuery;
}

/** A model the service declares it serves, with the capabilities it declares for it. */
export interface KnownModel {
  readonly id: string;
  readonly vision?: boolean;
  readonly audio?: boolean;
  readonly video?: boolean;
  readonly tools?: boolean;
  readonly reasoning?: boolean;
  readonly contextLength?: number;
}

export interface RegisteredModelServiceRoute {
  readonly id: string;
  readonly baseUrl: string;
  readonly protocol: string;
  readonly operations: Readonly<Record<string, string>>;
  readonly adapter?: ModelAdapterDeclaration & { readonly digest: string };
  readonly operationSchemas?: Readonly<Record<string, ModelOperationDescription>>;
  readonly wire?: ModelRouteWire;
  readonly parameterProfiles?: readonly {
    readonly models: readonly string[];
    readonly profile: ModelParameterProfile;
  }[];
  readonly discoverEffort?: true;
  readonly modelService: {
    readonly id: string;
    readonly name: string;
    readonly version: string;
    readonly endpoint: string;
    readonly discovery:
      | { readonly mode: 'manual' }
      | {
          readonly mode: 'list';
          readonly protocol: ModelDirectoryProtocol;
          readonly endpoint: string;
          readonly baseUrl: string;
        };
  };
  readonly setup?: {
    readonly order: number;
    readonly label: string;
    readonly labels?: LocalizedText;
    readonly suggestedModel?: string;
    readonly models?: readonly KnownModel[];
  };
}

export interface ModelServiceRegistration {
  readonly service: RegisteredModelService;
  readonly routes: readonly RegisteredModelServiceRoute[];
}

export interface SetupProvider {
  readonly id: string;
  readonly label: string;
  readonly labels?: LocalizedText;
  readonly baseUrl: string;
  readonly protocol: LanguageProtocol;
  readonly suggestedModel?: string;
  readonly models?: readonly KnownModel[];
  readonly modelService: RegisteredModelServiceRoute['modelService'];
  readonly presentation?: ModelServicePresentation;
  readonly credentials?: readonly ModelCredentialOption[];
  readonly connection?: ModelEndpointConnection;
}

export class ModelServiceConflictError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ModelServiceConflictError';
  }
}

/** One scope's registered services. Every endpoint address belongs to exactly one endpoint. */
export class ModelServiceCatalog {
  readonly services: readonly RegisteredModelService[];
  readonly routes: readonly RegisteredModelServiceRoute[];
  readonly setupProviders: readonly SetupProvider[];
  private readonly endpointsByAddress = new Map<
    string,
    { service: RegisteredModelService; endpoint: RegisteredModelEndpoint }
  >();

  constructor(registrations: readonly ModelServiceRegistration[]) {
    const setupIds = new Set<string>();
    const targets = new Set<string>();
    for (const { service, routes } of registrations) {
      for (const endpoint of service.endpoints)
        for (const address of new Set([endpoint.baseUrl, ...endpoint.aliases])) {
          const prior = this.endpointsByAddress.get(address);
          if (prior && (prior.service.id !== service.id || prior.endpoint.id !== endpoint.id))
            throw new ModelServiceConflictError(
              `${service.id} claims an endpoint address of ${prior.service.id}`
            );
          this.endpointsByAddress.set(address, { service, endpoint });
        }
      for (const route of routes) {
        if (route.setup) {
          if (setupIds.has(route.id))
            throw new ModelServiceConflictError(`${service.id} repeats setup ${route.id}`);
          setupIds.add(route.id);
        }
        const target = `${route.baseUrl}\n${route.protocol}`;
        if (targets.has(target))
          throw new ModelServiceConflictError(`${service.id} repeats ${route.protocol}`);
        targets.add(target);
      }
    }
    if (new Set(registrations.map(({ service }) => service.id)).size !== registrations.length)
      throw new ModelServiceConflictError('A Model service is registered twice');
    this.services = registrations.map(({ service }) => service);
    this.routes = registrations.flatMap(({ routes }) => routes);
    const presentation = new Map(registrations.map(({ service }) => [service.id, service]));
    this.setupProviders = this.routes
      .flatMap(({ id, baseUrl, protocol, modelService, setup }) => {
        if (!setup || !isSetupLanguageProtocol(protocol)) return [];
        const { order, ...rest } = setup;
        const service = presentation.get(modelService.id);
        const marks = service?.presentation;
        const endpoint = service?.endpoints.find(({ id }) => id === modelService.endpoint);
        const connection = endpoint?.connection;
        const credentials = endpoint?.credentials;
        return [
          {
            order,
            preset: {
              id,
              baseUrl,
              protocol,
              modelService,
              ...rest,
              ...(marks && { presentation: marks }),
              ...(credentials?.length ? { credentials } : {}),
              ...(connection && { connection })
            }
          }
        ];
      })
      .sort(
        (left, right) => left.order - right.order || left.preset.id.localeCompare(right.preset.id)
      )
      .map(({ preset }) => preset);
  }

  service(id: string) {
    return this.services.find((service) => service.id === id);
  }

  /** A connection reaches a registered endpoint when the address the runtime calls is registered. */
  private runtimeAddress(base: string, protocol: string) {
    return this.endpointsByAddress.get(runtimeProviderBase(protocol, base));
  }

  private adapterEndpoint(base: string) {
    const exact = this.endpointsByAddress.get(base);
    if (
      exact &&
      this.routesForEndpoint(exact.service.id, exact.endpoint.id).some((route) => route.adapter)
    )
      return exact;
  }

  matchEndpoint(baseUrl?: string) {
    const base = normalizedProviderEndpoint(baseUrl);
    if (!base) return undefined;
    const exact = this.adapterEndpoint(base);
    if (exact)
      return {
        ...exact,
        match: exact.endpoint.baseUrl === base ? ('exact' as const) : ('alias' as const)
      };
    for (const { protocol, modelService, adapter } of this.routes) {
      if (adapter) continue;
      const registration = this.runtimeAddress(base, protocol);
      if (
        registration?.service.id === modelService.id &&
        registration.endpoint.id === modelService.endpoint
      )
        return {
          ...registration,
          match: registration.endpoint.baseUrl === base ? ('exact' as const) : ('alias' as const)
        };
    }
  }

  routesForEndpoint(serviceId: string, endpointId: string) {
    return this.routes.filter(
      ({ modelService }) => modelService.id === serviceId && modelService.endpoint === endpointId
    );
  }

  matchRoute(baseUrl: string | undefined, protocol: string) {
    const base = normalizedProviderEndpoint(baseUrl);
    if (!base) return;
    const exact = this.adapterEndpoint(base);
    if (exact) {
      const adapter = this.routesForEndpoint(exact.service.id, exact.endpoint.id).find(
        (route) => route.protocol === protocol && route.adapter
      );
      if (adapter) return adapter;
    }
    const registered = this.runtimeAddress(base, protocol);
    if (registered)
      return this.routesForEndpoint(registered.service.id, registered.endpoint.id).find(
        (route) => route.protocol === protocol && !route.adapter
      );
  }

  matchSetup(baseUrl?: string, protocol?: string) {
    const registered = this.matchEndpoint(baseUrl);
    if (!registered) return undefined;
    const matches = this.setupProviders.filter(
      (setup) =>
        setup.modelService.id === registered.service.id &&
        setup.modelService.endpoint === registered.endpoint.id &&
        (protocol === undefined || setup.protocol === protocol)
    );
    return matches.length === 1 ? matches[0] : undefined;
  }
}

const shippedCatalog = new ModelServiceCatalog(builtinModelServiceRegistrations);

interface ScopeState {
  readonly builtin: readonly ModelServiceRegistration[];
  readonly installed: readonly ModelServiceRegistration[];
  readonly disabled: ReadonlySet<string>;
  readonly catalog: ModelServiceCatalog;
  /** The disabled services, which still claim their addresses so no connection reaches them. */
  readonly withheld: ModelServiceCatalog;
}

const scopes = new Map<string, ScopeState>();
let local: ScopeState | undefined;
let revision = 0;
const listeners = new Set<() => void>();

function scopeState(
  shipped: readonly ModelServiceRegistration[],
  installed: readonly ModelServiceRegistration[],
  disabled: readonly string[]
): ScopeState {
  const off = new Set(disabled);
  const shippedIds = new Set(shipped.map(({ service }) => service.id));
  for (const { service } of installed)
    if (service.source !== 'installed' || shippedIds.has(service.id))
      throw new ModelServiceConflictError(`${service.id} is not an installable registration`);
  const all = [...shipped, ...installed];
  return {
    builtin: shipped,
    installed,
    disabled: off,
    catalog: new ModelServiceCatalog(all.filter(({ service }) => !off.has(service.id))),
    withheld: new ModelServiceCatalog(all.filter(({ service }) => off.has(service.id)))
  };
}

/**
 * Registered Model services per scope. A server scope is a tenant id; the client keeps one
 * unnamed scope, filled from the services its account may use. Without configuration a scope
 * holds the built-in services.
 */
export const modelServiceDirectory = {
  catalog(scope?: string): ModelServiceCatalog {
    return (scope === undefined ? local : scopes.get(scope))?.catalog ?? shippedCatalog;
  },
  /** The host's services, disabled ones included. */
  builtin(scope?: string): readonly ModelServiceRegistration[] {
    return (
      (scope === undefined ? local : scopes.get(scope))?.builtin ?? builtinModelServiceRegistrations
    );
  },
  installed(scope?: string): readonly ModelServiceRegistration[] {
    return (scope === undefined ? local : scopes.get(scope))?.installed ?? [];
  },
  disabled(scope?: string): ReadonlySet<string> {
    return (scope === undefined ? local : scopes.get(scope))?.disabled ?? new Set();
  },
  /**
   * Replace a scope's installed and disabled services. Only the client scope takes the host's
   * services from the host it talks to. Throws without changing the scope on conflict.
   */
  configure(
    scope: string | undefined,
    input: {
      builtin?: readonly ModelServiceRegistration[];
      installed?: readonly ModelServiceRegistration[];
      disabled?: readonly string[];
    }
  ) {
    if (scope !== undefined && input.builtin)
      throw new ModelServiceConflictError('A server scope uses the services this host ships');
    const current = scope === undefined ? local : scopes.get(scope);
    const next = scopeState(
      input.builtin ?? current?.builtin ?? builtinModelServiceRegistrations,
      input.installed ?? current?.installed ?? [],
      input.disabled ?? [...(current?.disabled ?? [])]
    );
    if (scope === undefined) local = next;
    else scopes.set(scope, next);
    revision += 1;
    for (const listener of listeners) listener();
  },
  revision: () => revision,
  subscribe(listener: () => void) {
    listeners.add(listener);
    return () => listeners.delete(listener);
  }
};

export function registeredModelServices(scope?: string) {
  return modelServiceDirectory.catalog(scope).services;
}

export function setupProviders(scope?: string) {
  return modelServiceDirectory.catalog(scope).setupProviders;
}

/** The models a setup preset declares, in declaration order. */
export function knownModelIds(setupId: string, scope?: string): readonly string[] {
  return (
    setupProviders(scope)
      .find(({ id }) => id === setupId)
      ?.models?.map(({ id }) => id) ?? []
  );
}

export function matchModelServiceEndpoint(baseUrl?: string, scope?: string) {
  return modelServiceDirectory.catalog(scope).matchEndpoint(baseUrl);
}

/** The disabled service that claims an address; a connection to it is refused, custom or not. */
export function disabledModelServiceEndpoint(baseUrl?: string, scope?: string) {
  return (scope === undefined ? local : scopes.get(scope))?.withheld.matchEndpoint(baseUrl);
}

/** The registration a connection was saved against. `null` is a connection to an unregistered address. */
export interface ModelServicePin {
  readonly id: string;
  readonly endpoint: string;
  readonly version: string;
  /** Absent on a connection pinned before digests were recorded. */
  readonly digest?: string;
}

export interface ModelServiceConnection {
  readonly baseUrl: string;
  /** The scope whose registrations apply; absent on the client. */
  readonly tenantId?: string;
  /** Absent only on a connection saved before registrations were recorded. */
  readonly modelService?: ModelServicePin | null;
}

export function pinModelService(baseUrl?: string, scope?: string): ModelServicePin | null {
  const registered = matchModelServiceEndpoint(baseUrl, scope);
  return registered
    ? {
        id: registered.service.id,
        endpoint: registered.endpoint.id,
        version: registered.service.version,
        digest: registered.service.digest
      }
    : null;
}

/**
 * A connection is registered only while its recorded service and endpoint still claim its
 * address, so neither a manifest change nor an uninstall moves a saved connection elsewhere.
 */
export function connectionModelService(connection: ModelServiceConnection) {
  const current = matchModelServiceEndpoint(connection.baseUrl, connection.tenantId);
  const pin = connection.modelService;
  if (pin === undefined) return current;
  if (current && pin && current.service.id === pin.id && current.endpoint.id === pin.endpoint)
    return current;
}

/**
 * `upgraded`: still registered, by a different revision of the service.
 * `changed`: the service no longer claims this connection's address for that endpoint.
 * `unavailable`: the service is not installed or is disabled in this scope.
 */
export type ModelServiceBinding = ModelServicePin & {
  readonly state: 'registered' | 'upgraded' | 'changed' | 'unavailable';
};

export function modelServiceBinding(
  connection: ModelServiceConnection
): ModelServiceBinding | null {
  const pin =
    connection.modelService === undefined
      ? pinModelService(connection.baseUrl, connection.tenantId)
      : connection.modelService;
  if (!pin) {
    const withheld = disabledModelServiceEndpoint(connection.baseUrl, connection.tenantId);
    return withheld
      ? {
          id: withheld.service.id,
          endpoint: withheld.endpoint.id,
          version: withheld.service.version,
          digest: withheld.service.digest,
          state: 'unavailable'
        }
      : null;
  }
  const current = connectionModelService(connection);
  const state = current
    ? current.service.digest === pin.digest
      ? 'registered'
      : 'upgraded'
    : modelServiceDirectory.catalog(connection.tenantId).service(pin.id)
      ? 'changed'
      : 'unavailable';
  return { ...pin, state };
}

export function connectionModelServiceRoute(connection: ModelServiceConnection, protocol: string) {
  const registered = connectionModelService(connection);
  if (!registered) return undefined;
  const route = matchModelServiceRoute(connection.baseUrl, protocol, connection.tenantId);
  if (
    route?.modelService.id === registered.service.id &&
    route.modelService.endpoint === registered.endpoint.id
  )
    return route;
}

export function connectionModelServiceSetup(connection: ModelServiceConnection, protocol?: string) {
  return connectionModelService(connection)
    ? matchModelServiceSetup(connection.baseUrl, protocol, connection.tenantId)
    : undefined;
}

export function modelServiceRoutesForEndpoint(
  serviceId: string,
  endpointId: string,
  scope?: string
) {
  return modelServiceDirectory.catalog(scope).routesForEndpoint(serviceId, endpointId);
}

export function matchModelServiceRoute(
  baseUrl: string | undefined,
  protocol: string,
  scope?: string
) {
  return modelServiceDirectory.catalog(scope).matchRoute(baseUrl, protocol);
}

/** Directory rules apply to the declared endpoint and protocol. */
export function matchModelServiceSetup(baseUrl?: string, protocol?: string, scope?: string) {
  return modelServiceDirectory.catalog(scope).matchSetup(baseUrl, protocol);
}

function registeredDiscovery(baseUrl?: string, protocol?: string, scope?: string) {
  const route = protocol
    ? matchModelServiceRoute(baseUrl, protocol, scope)
    : matchModelServiceSetup(baseUrl, undefined, scope);
  return route?.modelService.discovery;
}

export function requiresManualModelRegistration(
  baseUrl?: string,
  protocol?: string,
  scope?: string
): boolean {
  return registeredDiscovery(baseUrl, protocol, scope)?.mode === 'manual';
}

/** A configuration-only directory is read while configuring a connection, not on model selection. */
export function readsModelDirectoryOnSelection(
  baseUrl?: string,
  protocol?: string,
  scope?: string
): boolean {
  const discovery = registeredDiscovery(baseUrl, protocol, scope);
  if (!discovery) return true;
  return (
    discovery.mode === 'list' &&
    !('configurationOnly' in modelDirectoryProtocols[discovery.protocol])
  );
}

/** The wire behaviour of the registered route a connection calls, if any. */
export function modelRouteWire(connection: ModelServiceConnection, protocol: string) {
  return connectionModelServiceRoute(connection, protocol)?.wire;
}
