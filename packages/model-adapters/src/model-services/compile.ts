import { packageIconSource, parseResourceIcon } from '@keeco/contracts';
import { isSetupLanguageProtocol } from '@keeco/contracts/language-protocol';
import {
  assertModelOperationSchema,
  isModelAdapterModule,
  isModelAdapterRequestPath,
  validAdapterOptions,
  modelAdapterQuerySchema,
  isModelAdapterPath,
  type ModelAdapterDeclaration,
  type ModelOperationDescription
} from '@keeco/contracts/model-operation-schema';
import {
  modelCatalogQueries,
  modelDirectoryProtocols,
  modelRequestUsageProtocols,
  modelConnectionTextKeys,
  modelUsageProtocols,
  type ModelConnectionTextKey,
  type ModelCredentialOption
} from '@keeco/contracts/model-service-interfaces';
import {
  modelRouteParameterProfilesSchema,
  validEffortDiscovery
} from '@keeco/contracts/omniroute/model-parameters';
import type {
  ModelEndpointConnection,
  ModelRouteWire,
  ModelServicePresentation,
  ModelServiceRegistration,
  RegisteredModelEndpoint,
  RegisteredModelService,
  RegisteredModelServiceRoute
} from '@keeco/contracts/omniroute/model-service-setup';
import {
  normalizedProviderEndpoint,
  runtimeProviderBase
} from '@keeco/contracts/provider-endpoint';
import { sha256Hex } from '@keeco/contracts/sha256';
import { z } from 'zod';
import {
  lookupProtocol,
  PROTOCOL_CATALOG,
  protocolContracts,
  type ProtocolDescriptor
} from '../providers/catalog.js';
import { parameterProfileOf } from '../providers/parameters.js';
import { builtinAdapterModules } from './adapter-modules.generated.js';

type Named<T> = Readonly<Record<string, T>>;
type Localized<Field extends string = 'title'> = Named<Partial<Record<Field, string>>>;

interface DeclaredEndpoint {
  readonly baseUrl: string;
  readonly title?: string;
  readonly i18n?: Localized;
  readonly aliases?: readonly string[];
  readonly credentialOptions: readonly string[];
  readonly connection?: ModelEndpointConnection;
}

interface DeclaredQuery {
  readonly version: string;
  readonly protocol: string;
  readonly endpoint: string;
  readonly credential: string;
}

interface DeclaredRoute {
  readonly endpoint: string;
  readonly protocol: string;
  readonly operations: Named<string>;
  readonly operationSchemas?: Named<ModelOperationDescription>;
  readonly adapter?: ModelAdapterDeclaration;
  readonly discovery:
    | { readonly mode: 'manual' }
    | { readonly mode: 'list'; readonly protocol: string; readonly endpoint?: string };
  readonly wire?: ModelRouteWire;
  readonly parameterProfiles?: RegisteredModelServiceRoute['parameterProfiles'];
  readonly discoverEffort?: true;
  readonly setup?: Omit<NonNullable<RegisteredModelServiceRoute['setup']>, 'label'>;
}

interface ModelServiceSpec {
  readonly credentials: Named<
    Partial<Omit<ModelCredentialOption, 'id' | 'labels'>> & { readonly i18n?: Localized<'label'> }
  >;
  readonly endpoints: Named<DeclaredEndpoint>;
  readonly services: Named<{ readonly routes: Named<DeclaredRoute> }>;
  readonly presentation?: ModelServicePresentation;
  readonly modelQueries?: Named<DeclaredQuery>;
  readonly usageQueries?: Named<DeclaredQuery>;
  readonly requestUsage?: DeclaredQuery;
}

interface QueryCodec {
  readonly scope: string;
  readonly credentialKind: string;
  readonly credentialPurpose: string;
  readonly administrationBaseUrl?: string;
}

/** A parsed `kind: Model` resource; the manifest parser has already applied the schema. */
export interface ModelServiceResource {
  readonly id: string;
  readonly adapterModules?: Named<string>;
  readonly metadata: {
    readonly name: string;
    readonly version: string;
    readonly title?: string;
    /** Resolved to an inline image before compiling; a package path is read by the caller. */
    readonly icon?: string;
    readonly i18n?: Localized;
  };
  readonly spec: ModelServiceSpec;
}

export class ModelServiceDeclarationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ModelServiceDeclarationError';
  }
}

function fail(message: string): never {
  throw new ModelServiceDeclarationError(message);
}

// Registrations travel to clients. Installed code belongs only to the live route object.
const adapterSources = new WeakMap<RegisteredModelServiceRoute, string>();

export function modelAdapterSource(route: RegisteredModelServiceRoute): string | undefined {
  return route.adapter
    ? (adapterSources.get(route) ?? builtinAdapterModules[route.adapter.digest])
    : undefined;
}

const adapterPath = z.string().refine(isModelAdapterPath);
const multipartAdapters = new Set([
  'openai.images.edits',
  'openai.images.variations',
  'openai.audio.transcriptions',
  'openai.audio.translations'
]);
const parameterName = z.string().regex(/^[a-zA-Z][a-zA-Z0-9_]{0,63}$/);
const adapterSchema = z.strictObject({
  requestEncoding: z.enum(['multipart', 'form']).optional(),
  binary: z.literal('audio').optional(),
  modelQuery: z.literal('model').optional(),
  inputSampleRate: z.literal(24000).optional(),
  queryCredential: z.literal('apikey').optional(),
  clientId: z.literal('anonymous').optional(),
  query: modelAdapterQuerySchema.optional(),
  sockets: z
    .record(
      z.string().regex(/^[a-z][a-z0-9-]{0,63}$/),
      z.strictObject({
        path: adapterPath,
        modelQuery: z.literal('model').optional(),
        query: modelAdapterQuerySchema.optional()
      })
    )
    .optional(),
  headers: z
    .strictObject({
      'X-Runway-Version': z.literal('2024-11-06').optional(),
      'X-DashScope-Async': z.literal('enable').optional(),
      'OpenAI-Beta': z.literal('realtime=v1').optional(),
      'anthropic-version': z.literal('2023-06-01').optional()
    })
    .optional(),
  module: z.string().refine(isModelAdapterModule),
  path: z.string().refine(isModelAdapterRequestPath),
  directoryPath: adapterPath.optional(),
  video: z
    .strictObject({
      statusPath: adapterPath,
      filePath: adapterPath.optional(),
      statusMethod: z.literal('POST').optional(),
      statusField: parameterName.optional(),
      statusQuery: parameterName.optional(),
      cancelPath: adapterPath.optional(),
      contentPath: adapterPath.optional(),
      contentSuffix: z.literal('content').optional()
    })
    .optional(),
  protocol: z
    .string()
    .max(127)
    .regex(/^[a-z][a-z0-9]*(?:[._-][a-z0-9]+)*$/),
  authentication: z.enum(['bearer', 'x-api-key', 'api-key', 'x-goog-api-key']).optional(),
  stream: z.enum(['sse', 'json']).optional(),
  poll: z
    .strictObject({
      path: adapterPath,
      method: z.literal('GET').optional(),
      filePath: adapterPath.optional(),
      query: parameterName.optional(),
      intervalMs: z.number().int().min(500).max(30000),
      maxAttempts: z.number().int().min(1).max(60)
    })
    .optional()
});

function compileAdapter(
  resource: ModelServiceResource,
  adapter: ModelAdapterDeclaration | undefined,
  descriptor: ProtocolDescriptor,
  where: string
) {
  if (!adapter) {
    if (
      descriptor.role === 'extension' ||
      descriptor.transport === 'websocket' ||
      descriptor.id === 'video.generations'
    )
      fail('Expected a model adapter in ' + where);
    return;
  }
  if (
    !adapterSchema.safeParse(adapter).success ||
    !validAdapterOptions(adapter, descriptor.id) ||
    (descriptor.encoding !== 'json' && !multipartAdapters.has(descriptor.id)) ||
    (descriptor.response === 'binary' && descriptor.id !== 'openai.audio.speech') ||
    (descriptor.role === 'video' && descriptor.id !== 'video.generations') ||
    (descriptor.id === 'video.generations') !== Boolean(adapter.video) ||
    (adapter.directoryPath && descriptor.role !== 'language') ||
    (adapter.stream && descriptor.role !== 'language') ||
    (adapter.poll && !['extension', 'image', 'audio'].includes(descriptor.role))
  )
    fail('Unsupported model adapter in ' + where);
  const source = resource.adapterModules?.[adapter.module];
  if (
    typeof source !== 'string' ||
    !source.trim() ||
    source.includes('\0') ||
    new TextEncoder().encode(source).byteLength > 64 * 1024
  )
    fail('Missing or invalid adapter module in ' + where);
  return { source, declaration: { ...adapter, digest: 'sha256:' + sha256Hex(source) } };
}

const reservedOperations = new Set([
  'model.media',
  'model.extension',
  ...PROTOCOL_CATALOG.flatMap(protocolContracts)
]);

function checkRouteOperations(route: DeclaredRoute, descriptor: ProtocolDescriptor, where: string) {
  const entries = Object.entries(route.operations);
  if (!entries.length) fail('Expected model operations in ' + where);
  if (descriptor.role !== 'extension' && route.operationSchemas)
    fail('Only extension routes declare operation schemas in ' + where);
  for (const [name, version] of entries) {
    if (descriptor.role === 'extension') {
      if (
        !name.startsWith('model.') ||
        reservedOperations.has(name) ||
        !Object.hasOwn(route.operationSchemas ?? {}, name)
      )
        fail('Expected a new model.* operation and its schema in ' + where);
    } else if (version !== '1.0.0' || !protocolContracts(descriptor).includes(name))
      fail('Expected host-implemented operation contracts in ' + where);
  }
  for (const [name, schema] of Object.entries(route.operationSchemas ?? {})) {
    if (!Object.hasOwn(route.operations, name) || !schema.description?.trim())
      fail('Expected a declared operation and description in ' + where);
    if (
      (schema.path !== undefined && !isModelAdapterRequestPath(schema.path)) ||
      (schema.requestEncoding !== undefined &&
        !['multipart', 'form'].includes(schema.requestEncoding))
    )
      fail('Expected a fixed operation path for ' + name + ' in ' + where);
    try {
      assertModelOperationSchema(schema.input);
      assertModelOperationSchema(schema.output);
    } catch {
      fail('Invalid input or output schema for ' + name + ' in ' + where);
    }
  }
}

function compileParameterProfiles(route: DeclaredRoute, role: string, where: string) {
  if (!validEffortDiscovery(role, route))
    fail('Expected discoverEffort with openai.models on the openai.chat endpoint in ' + where);
  if (route.parameterProfiles === undefined) return;
  const parsed = modelRouteParameterProfilesSchema.safeParse(route.parameterProfiles);
  if (role !== 'language' || !parsed.success)
    fail('Expected valid parameterProfiles on a language route in ' + where);
  for (const { profile } of route.parameterProfiles) {
    try {
      parameterProfileOf(route.protocol, { parameterProfile: profile });
    } catch {
      fail('Invalid parameterProfiles for ' + route.protocol + ' in ' + where);
    }
  }
  return parsed.data;
}

function credentialOption(
  id: string,
  credentials: ModelServiceSpec['credentials']
): ModelCredentialOption {
  const value = credentials[id];
  if (!value?.label) fail('Expected a declared credential: ' + id);
  return {
    id,
    label: value.label,
    ...localized('labels', value.i18n, 'label'),
    kind: value.kind ?? 'api-key',
    purpose: value.purpose ?? 'inference'
  };
}

function localized<Key extends string, Field extends string = 'title'>(
  key: Key,
  i18n: Localized<Field> | undefined,
  field = 'title' as Field
) {
  const entries = Object.entries(i18n ?? {}).flatMap(([language, text]) => {
    const value = text[field]?.trim();
    return value ? [[language, value] as const] : [];
  });
  return entries.length
    ? ({ [key]: Object.fromEntries(entries) } as Record<Key, Record<string, string>>)
    : {};
}

/** Only an inline image: drawing the service must not fetch from an address the author chose. */
function inlineIcon(value: string | undefined, label: string) {
  if (value === undefined) return {};
  const icon = parseResourceIcon(value);
  if (!icon || !('src' in icon) || !icon.src.startsWith('data:image/'))
    fail('Expected an inline or package icon in ' + label);
  return { icon: icon.src };
}

/** Replace a package icon path with the image it names, so the declaration carries it inline. */
export function inlinePackageIcon(
  resource: ModelServiceResource,
  files: readonly { readonly path: string; readonly content: Uint8Array }[]
): ModelServiceResource {
  const icon = parseResourceIcon(resource.metadata.icon);
  if (!icon || !('path' in icon)) return resource;
  const src = packageIconSource(files)(icon);
  if (!src) fail(`Expected the package icon ${icon.path} in ${resource.id}`);
  return { ...resource, metadata: { ...resource.metadata, icon: src } };
}

function connectionOf(declared: ModelEndpointConnection | undefined, label: string) {
  if (!declared) return {};
  const pages = (['credentialUrl', 'documentationUrl'] as const).flatMap((key) => {
    const value = declared[key];
    if (value === undefined) return [];
    if (!URL.canParse(value) || new URL(value).protocol !== 'https:')
      fail(`Expected an HTTPS ${key} in ${label}`);
    return [[key, new URL(value).href] as const];
  });
  const texts = (source: Partial<Record<ModelConnectionTextKey, string>> | undefined) =>
    modelConnectionTextKeys.flatMap((key) => {
      const value = source?.[key]?.trim();
      return value ? [[key, value] as const] : [];
    });
  const i18n = Object.entries(declared.i18n ?? {}).flatMap(([language, text]) => {
    const entries = texts(text);
    return entries.length ? [[language, Object.fromEntries(entries)] as const] : [];
  });
  const connection = Object.fromEntries([
    ...pages,
    ...texts(declared),
    ...(i18n.length ? [['i18n', Object.fromEntries(i18n)] as const] : [])
  ]) as ModelEndpointConnection;
  return Object.keys(connection).length ? { connection } : {};
}

/** Connection pins cover transport. Each execution separately seals its effective parameter profile. */
function sentByConnections(
  service: Omit<RegisteredModelService, 'digest'>,
  routes: readonly RegisteredModelServiceRoute[]
) {
  return [
    'model-service/v2',
    {
      id: service.id,
      endpoints: service.endpoints.map(({ id, baseUrl, aliases, credentials }) => ({
        id,
        baseUrl,
        aliases,
        credentials: credentials.map(({ id, kind, purpose }) => ({ id, kind, purpose }))
      })),
      modelQueries: service.modelQueries,
      usageQueries: service.usageQueries,
      requestUsage: service.requestUsage
    },
    routes.map(
      ({
        setup: _setup,
        parameterProfiles: _profiles,
        discoverEffort: _discoverEffort,
        modelService: { version: _version, ...modelService },
        ...route
      }) => ({
        ...route,
        modelService
      })
    )
  ];
}

function httpsEndpoint(baseUrl: string, label: string) {
  const url = new URL(baseUrl);
  if (url.protocol !== 'https:') fail('Expected an HTTPS model endpoint in ' + label);
  return url;
}

function discoveryOf(
  route: DeclaredRoute,
  endpoint: DeclaredEndpoint,
  endpoints: ModelServiceSpec['endpoints'],
  url: URL,
  label: string
): RegisteredModelServiceRoute['modelService']['discovery'] {
  const discovery = route.discovery;
  if (
    route.adapter?.directoryPath &&
    (discovery.mode !== 'list' ||
      discovery.protocol !== 'openai.models' ||
      (discovery.endpoint ?? route.endpoint) !== route.endpoint)
  )
    fail('Expected an openai.models directory on the adapter endpoint in ' + label);
  if (discovery.mode === 'manual') return { mode: 'manual' as const };
  const directoryEndpoint = discovery.endpoint ? endpoints[discovery.endpoint] : endpoint;
  if (
    !directoryEndpoint ||
    !Object.hasOwn(modelDirectoryProtocols, discovery.protocol) ||
    new URL(directoryEndpoint.baseUrl).origin !== url.origin ||
    !endpoint.credentialOptions.every((id) => directoryEndpoint.credentialOptions.includes(id))
  )
    fail('Expected a model list authorized for the route credential in ' + label);
  return {
    mode: 'list' as const,
    protocol: discovery.protocol as keyof typeof modelDirectoryProtocols,
    endpoint: discovery.endpoint ?? route.endpoint,
    baseUrl: new URL(directoryEndpoint.baseUrl).href.replace(/\/+$/, '')
  };
}

function serviceQuery<Codecs extends Named<QueryCodec>>(
  id: string,
  query: DeclaredQuery,
  codecs: Codecs,
  spec: ModelServiceSpec,
  inferenceEndpoints: ReadonlySet<string>,
  label: string
) {
  const codec = Object.hasOwn(codecs, query.protocol) ? codecs[query.protocol] : undefined;
  const endpoint = spec.endpoints[query.endpoint];
  if (!endpoint) fail(`Expected a declared endpoint in ${label}: ${id}`);
  const credential = credentialOption(query.credential, spec.credentials);
  httpsEndpoint(endpoint.baseUrl, `${label}: ${id}`);
  if (
    !codec ||
    query.version !== '1.0.0' ||
    credential.kind !== codec.credentialKind ||
    credential.purpose !== codec.credentialPurpose ||
    !endpoint.credentialOptions.includes(query.credential) ||
    (credential.purpose === 'administration'
      ? inferenceEndpoints.has(query.endpoint) ||
        endpoint.credentialOptions.length !== 1 ||
        normalizedProviderEndpoint(endpoint.baseUrl) !== codec.administrationBaseUrl
      : codec.scope !== 'request' &&
        (!inferenceEndpoints.has(query.endpoint) || endpoint.credentialOptions.length !== 1))
  )
    fail(`Unsupported query or credential binding in ${label}: ${id}`);
  return {
    id,
    version: query.version,
    protocol: query.protocol as keyof Codecs & string,
    endpoint: query.endpoint,
    baseUrl: normalizedProviderEndpoint(endpoint.baseUrl)!,
    credential
  };
}

/**
 * Compile one Model declaration against the protocols this host implements. Built-in and
 * installed declarations go through the same rules; a declaration that needs anything the host
 * does not implement is refused rather than partially registered.
 */
export function compileModelService(
  resource: ModelServiceResource,
  source: 'builtin' | 'installed'
): ModelServiceRegistration {
  const { id, metadata, spec } = resource;
  const label = id;
  const endpoints = new Map<string, RegisteredModelEndpoint>();
  const routes: RegisteredModelServiceRoute[] = [];
  const routeIds = new Set<string>();
  const targets = new Set<string>();
  for (const [modality, service] of Object.entries(spec.services)) {
    for (const [routeId, route] of Object.entries(service.routes)) {
      const where = `${label}: ${modality}.${routeId}`;
      if (routeIds.has(routeId)) fail('Expected a route ID unique within the service in ' + where);
      routeIds.add(routeId);
      const endpoint = spec.endpoints[route.endpoint];
      const descriptor = lookupProtocol(route.protocol);
      if (!endpoint || !descriptor || descriptor.role !== modality)
        fail('Expected a fixed endpoint and host-implemented operation contracts in ' + where);
      checkRouteOperations(route, descriptor, where);
      const parameterProfiles = compileParameterProfiles(route, modality, where);
      const adapter = compileAdapter(resource, route.adapter, descriptor, where);
      if (
        (descriptor.transport === 'websocket' || adapter?.declaration.video) &&
        route.discovery.mode !== 'manual'
      )
        fail('Expected manual model discovery in ' + where);
      const url = httpsEndpoint(endpoint.baseUrl, where);
      const baseUrl = normalizedProviderEndpoint(endpoint.baseUrl)!;
      const aliases = (endpoint.aliases ?? []).map((alias) => normalizedProviderEndpoint(alias)!);
      if (!adapter && ![baseUrl, ...aliases].includes(runtimeProviderBase(route.protocol, baseUrl)))
        fail('Expected the runtime address to be a registered endpoint address in ' + where);
      const credentials = endpoint.credentialOptions.map((option) =>
        credentialOption(option, spec.credentials)
      );
      if (!credentials.every(({ kind, purpose }) => kind === 'api-key' && purpose === 'inference'))
        fail('Expected an inference API key for the route in ' + where);
      const target = `${route.endpoint}\n${route.protocol}`;
      if (targets.has(target)) fail('Duplicate model endpoint and protocol in ' + where);
      targets.add(target);
      endpoints.set(route.endpoint, {
        id: route.endpoint,
        ...(endpoint.title && { title: endpoint.title, ...localized('titles', endpoint.i18n) }),
        baseUrl,
        aliases,
        credentials,
        ...connectionOf(endpoint.connection, `${label}: ${route.endpoint}`)
      });
      const setup = route.setup;
      if (setup && (!endpoint.title || !isSetupLanguageProtocol(route.protocol)))
        fail('Expected a titled language setup preset in ' + where);
      const { retryParameterRefusalModels: _retry, authentication, ...chatWire } = route.wire ?? {};
      if (
        route.wire &&
        (modality !== 'language' ||
          (authentication !== undefined &&
            (authentication !== 'bearer' || route.protocol !== 'anthropic.messages' || adapter)) ||
          (Object.keys(chatWire).length && route.protocol !== 'openai.chat'))
      )
        fail('Expected chat wire options only on an OpenAI chat route in ' + where);
      const registered: RegisteredModelServiceRoute = {
        id: routeId,
        baseUrl,
        protocol: route.protocol,
        operations: route.operations,
        ...(route.operationSchemas && { operationSchemas: route.operationSchemas }),
        ...(adapter && { adapter: adapter.declaration }),
        ...(route.wire && { wire: route.wire }),
        ...(parameterProfiles && { parameterProfiles }),
        ...(route.discoverEffort && { discoverEffort: route.discoverEffort }),
        modelService: {
          id,
          name: metadata.name,
          version: metadata.version,
          endpoint: route.endpoint,
          discovery: discoveryOf(route, endpoint, spec.endpoints, url, where)
        },
        ...(setup &&
          endpoint.title && {
            setup: {
              label: endpoint.title,
              ...localized('labels', endpoint.i18n),
              ...setup
            }
          })
      };
      if (adapter) adapterSources.set(registered, adapter.source);
      routes.push(registered);
    }
  }
  const service = {
    id,
    name: metadata.name,
    title: metadata.title ?? metadata.name,
    ...localized('titles', metadata.i18n),
    version: metadata.version,
    source,
    ...((spec.presentation || metadata.icon) && {
      presentation: {
        ...spec.presentation,
        ...inlineIcon(metadata.icon, label)
      }
    }),
    endpoints: [...endpoints.values()],
    modelQueries: Object.entries(spec.modelQueries ?? {}).map(([queryId, query]) =>
      serviceQuery(queryId, query, modelCatalogQueries, spec, new Set(endpoints.keys()), label)
    ),
    usageQueries: Object.entries(spec.usageQueries ?? {}).map(([queryId, query]) =>
      serviceQuery(queryId, query, modelUsageProtocols, spec, new Set(endpoints.keys()), label)
    ),
    ...(spec.requestUsage && {
      requestUsage: serviceQuery(
        'request-usage',
        spec.requestUsage,
        modelRequestUsageProtocols,
        spec,
        new Set(endpoints.keys()),
        label
      )
    })
  };
  const digest = `sha256:${sha256Hex(JSON.stringify(sentByConnections(service, routes)))}`;
  return { service: { ...service, digest }, routes };
}
