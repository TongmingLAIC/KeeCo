import type { LanguageProtocol } from '@keeco/contracts/language-protocol';
import { PROVIDER_MODEL_CAPABILITIES, type ProviderModelCapability } from '@keeco/contracts';
import {
  connectionModelService,
  connectionModelServiceRoute,
  connectionModelServiceSetup,
  matchModelServiceRoute,
  modelServiceBinding,
  modelServiceRoutesForEndpoint
} from '@keeco/contracts/omniroute/model-service-setup';
import {
  adapterAuthentication,
  modelApiKeyHeaders,
  modelDirectoryProtocols,
  modelProtocolAuthentication,
  modelProtocolHeaders,
  modelProviderQueryProtocols,
  type ModelApiKeyAuthentication,
  type ModelProviderFoundationModel,
  type ModelProviderModelDirectory,
  type ModelProviderQueryProtocol,
  type ModelProviderQueryResult,
  type ModelProviderSpendSnapshot,
  type ModelServiceQuery
} from '@keeco/contracts/model-service-interfaces';
import {
  normalizedProviderEndpoint,
  runtimeProviderBase
} from '@keeco/contracts/provider-endpoint';
import { decodeUtf8Bytes } from '@keeco/contracts/utf8';
import { modelAdapterSource } from '@keeco/model-adapters/model-services/compile';
import { runModelAdapter } from '@keeco/model-adapters/providers/adapter-sandbox';
import { MODEL_ADAPTER_MAX_BYTES } from '@keeco/contracts/model-operation-schema';
import { readResponseLimited } from '@keeco/model-adapters/providers/http';
import type { ModelCatalogStore } from './catalog/port.js';
import type {
  CatalogActor,
  DiscoveredModel,
  DiscoveredEffort,
  ModelProviderTransportOptions,
  ProtocolCheckRecord,
  ProviderRecord,
  ProviderProbePort
} from './catalog/types.js';
import { CatalogError, providerDiscoveryProtocol } from './catalog/types.js';
import { ProviderCredentialResolver } from './credentials.js';
import { readProviderAdministration } from './provider-administration.js';

type FetchLike = typeof fetch;

interface ProbeSpec {
  readonly path: string;
  readonly method: 'GET' | 'POST';
  readonly body?: Record<string, unknown>;
}

/**
 * Minimal handshakes per language protocol, matching the endpoint paths the
 * runtime adapters actually call. A non-404 answer (even 401) proves the
 * endpoint exists; 404 marks endpointExists=false.
 */
const PROBES: Readonly<Record<string, ProbeSpec>> = {
  'openai.chat': {
    path: '/chat/completions',
    method: 'POST',
    body: { model: 'probe', max_tokens: 1, messages: [{ role: 'user', content: 'ping' }] }
  },
  'ark.chat': {
    path: '/chat/completions',
    method: 'POST',
    body: { model: 'probe', max_tokens: 1, messages: [{ role: 'user', content: 'ping' }] }
  },
  'openai.responses': {
    path: '/responses',
    method: 'POST',
    body: { model: 'probe', max_output_tokens: 1, input: 'ping' }
  },
  'anthropic.messages': {
    path: '/messages',
    method: 'POST',
    body: { model: 'probe', max_tokens: 1, messages: [{ role: 'user', content: 'ping' }] }
  },
  'gemini.generate_content': { path: '/models', method: 'GET' }
};

function probeFor(protocol: string, baseUrl: string): { spec: ProbeSpec; url: string } {
  const spec = PROBES[protocol.trim().toLowerCase()];
  if (!spec)
    throw new CatalogError(
      'modelhub_protocol_unsupported',
      400,
      `protocol ${protocol} has no probe endpoint`
    );
  return { spec, url: `${runtimeProviderBase(protocol, baseUrl)}${spec.path}` };
}

function positiveCapacity(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

function firstCapacity(...values: unknown[]): number | undefined {
  return values.find(positiveCapacity);
}

/** Anthropic model lists report support as `{ supported: true }`. Absence is unknown, not a denial. */
function capabilitySupported(node: unknown) {
  if (node === true) return true;
  return (
    typeof node === 'object' &&
    node !== null &&
    (node as { supported?: unknown }).supported === true
  );
}

function record(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : {};
}

function declaredCapabilities(metadata: Record<string, unknown>): ProviderModelCapability[] {
  const capabilities = record(metadata.capabilities);
  const architecture = record(metadata.architecture);
  const supportedParameters = Array.isArray(metadata.supported_parameters)
    ? metadata.supported_parameters
    : [];
  return PROVIDER_MODEL_CAPABILITIES.filter((capability) => {
    switch (capability) {
      case 'tools':
        return capabilitySupported(capabilities.tools) || supportedParameters.includes('tools');
      case 'reasoning':
        return (
          capabilitySupported(capabilities.thinking) || supportedParameters.includes('reasoning')
        );
      case 'web-search':
        return capabilitySupported(record(capabilities.server_tools).web_search);
      default: {
        const [modality, direction] = capability.split('-');
        const modalities = architecture[`${direction}_modalities`];
        return (
          capabilitySupported(capabilities[`${modality}_${direction}`]) ||
          (capability === 'document-input' && capabilitySupported(capabilities.pdf_input)) ||
          (Array.isArray(modalities) &&
            (modalities.includes(modality) ||
              (capability === 'document-input' && modalities.includes('file'))))
        );
      }
    }
  });
}

function headersFor(protocol: string, method: ProbeSpec['method'], key: string, auth?: 'bearer') {
  return {
    ...modelApiKeyHeaders(modelProtocolAuthentication(protocol, auth), key),
    ...modelProtocolHeaders(protocol),
    ...(method === 'POST' ? { 'content-type': 'application/json' } : {})
  };
}

function adapterDirectory(
  provider: ProviderRecord,
  language: LanguageProtocol,
  signal: AbortSignal
) {
  const route = matchModelServiceRoute(provider.baseUrl, language, provider.tenantId);
  const binding = modelServiceBinding(provider);
  if (binding?.state === 'unavailable' || binding?.state === 'changed')
    throw new CatalogError('modelhub_conflict', 409, '模型服务已变更，请重新配置连接。');
  if (
    !route &&
    binding &&
    modelServiceRoutesForEndpoint(binding.id, binding.endpoint, provider.tenantId).some(
      (candidate) => candidate.adapter?.directoryPath
    )
  )
    throw new CatalogError('modelhub_protocol_unsupported', 422, '请选择此连接声明的语言协议。');
  if (!route?.adapter) return;
  const assertPinned = () => {
    if (
      provider.status !== 'active' ||
      !provider.modelService?.digest ||
      connectionModelService(provider)?.service.digest !== provider.modelService.digest
    )
      throw new CatalogError(
        'modelhub_conflict',
        409,
        '模型适配器已变更或连接已停用，请检查连接。'
      );
  };
  assertPinned();
  const { directoryPath, authentication } = route.adapter;
  if (!directoryPath) return;
  const source = modelAdapterSource(route);
  const discovery = route.modelService.discovery;
  if (
    !source ||
    discovery.mode !== 'list' ||
    discovery.protocol !== 'openai.models' ||
    discovery.endpoint !== route.modelService.endpoint
  )
    throw new CatalogError('modelhub_protocol_unsupported', 422, '模型目录适配器不可用。');
  return {
    path: directoryPath,
    authentication: adapterAuthentication(authentication),
    assertPinned,
    async decode(response: Response) {
      if (!response.ok) {
        await response.body?.cancel();
        return null;
      }
      const bytes = await readResponseLimited(response, MODEL_ADAPTER_MAX_BYTES);
      const body: unknown = JSON.parse(decodeUtf8Bytes(bytes));
      assertPinned();
      return runModelAdapter(source, 'directory', { body }, signal);
    }
  };
}

/**
 * Upstream response classification without body leakage (R02 lesson): the
 * failure kind, HTTP status, and upstream request id are safe; the body is not.
 */
function classify(status: number | null): { endpointExists: boolean; failureKind: string | null } {
  if (status === null) return { endpointExists: false, failureKind: 'network_error' };
  if (status >= 300 && status < 400)
    return { endpointExists: true, failureKind: 'redirect_refused' };
  if (status === 404) return { endpointExists: false, failureKind: 'endpoint_missing' };
  if (status === 401 || status === 403)
    return { endpointExists: true, failureKind: 'auth_rejected' };
  if (status >= 500) return { endpointExists: true, failureKind: 'upstream_error' };
  if (status >= 400) return { endpointExists: true, failureKind: 'client_error' };
  return { endpointExists: true, failureKind: null };
}

function discoveredEffort(metadata: Record<string, unknown>): DiscoveredEffort | undefined {
  const { supported_levels: levels, default_level: defaultLevel } = record(metadata.effort);
  // A directory supplies values only. It cannot choose a binding, label or request field.
  if (
    !Array.isArray(levels) ||
    !levels.length ||
    levels.length > 31 ||
    !levels.every(
      (level) =>
        typeof level === 'string' && /^[a-z][a-z0-9_-]{0,31}$/.test(level) && level !== 'none'
    ) ||
    new Set(levels).size !== levels.length
  )
    return;
  return {
    levels,
    ...(typeof defaultLevel === 'string' && levels.includes(defaultLevel) && { defaultLevel })
  };
}

function parseDiscoveredModels(
  list: unknown[],
  gemini: boolean,
  includeProtocolMetadata: boolean,
  discoverEffort: boolean
): DiscoveredModel[] {
  const models: DiscoveredModel[] = [];
  for (const entry of list) {
    if (typeof entry !== 'object' || entry === null) continue;
    const metadata = entry as Record<string, unknown>;
    if (
      gemini &&
      !(
        Array.isArray(metadata.supportedGenerationMethods) &&
        metadata.supportedGenerationMethods.includes('generateContent')
      )
    )
      continue;
    const id =
      gemini && typeof metadata.name === 'string'
        ? metadata.name.replace(/^models\//, '')
        : metadata.id;
    if (typeof id !== 'string' || id.length === 0) continue;
    const model = {
      upstreamModelId: id,
      ownedBy: typeof metadata.owned_by === 'string' ? metadata.owned_by : null
    };
    if (!includeProtocolMetadata) {
      models.push(model);
      continue;
    }
    const contextLength = gemini
      ? metadata.inputTokenLimit
      : firstCapacity(metadata.context_length, metadata.max_input_tokens, metadata.context_window);
    const maxOutputTokens = gemini
      ? metadata.outputTokenLimit
      : firstCapacity(metadata.max_output_tokens, metadata.max_tokens);
    const effort = discoverEffort ? discoveredEffort(metadata) : undefined;
    const declared = declaredCapabilities(metadata);
    if (effort && !declared.includes('reasoning')) declared.push('reasoning');
    models.push({
      ...model,
      ...(effort && { effort }),
      ...(positiveCapacity(contextLength) ? { contextLength } : {}),
      ...(positiveCapacity(maxOutputTokens) ? { maxOutputTokens } : {}),
      ...(declared.includes('image-input') ? { vision: true } : {}),
      ...(declared.includes('reasoning') ? { reasoning: true } : {}),
      ...(declared.length ? { providerCapabilities: declared } : {})
    });
  }
  return models;
}

function parseArkLanguageModels(list: unknown[]): DiscoveredModel[] {
  return list.flatMap((entry) => {
    const { id, domain, modalities, token_limits, features, context_window, max_output_tokens } =
      record(entry);
    if (typeof id !== 'string' || !id || (domain !== 'LLM' && domain !== 'VLM')) return [];
    const limits = record(token_limits);
    const contextLength = firstCapacity(limits.context_window, context_window);
    const maxOutputTokens = firstCapacity(limits.max_output_token_length, max_output_tokens);
    const inputModalities = record(modalities).input_modalities;
    const capabilities: ProviderModelCapability[] = [];
    if (Array.isArray(inputModalities)) {
      if (inputModalities.includes('image')) capabilities.push('image-input');
      if (inputModalities.includes('video')) capabilities.push('video-input');
      if (inputModalities.includes('audio')) capabilities.push('audio-input');
    }
    const tools = record(record(features).tools);
    if (tools.function_calling === true) capabilities.push('tools');
    if (tools.web_search === true) capabilities.push('web-search');
    if (record(record(features).thinking).type === 'enabled') capabilities.push('reasoning');
    return [
      {
        upstreamModelId: id,
        ownedBy: null,
        ...(contextLength === undefined ? {} : { contextLength }),
        ...(maxOutputTokens === undefined ? {} : { maxOutputTokens }),
        ...(capabilities.includes('image-input') && { vision: true }),
        ...(capabilities.includes('reasoning') && { reasoning: true }),
        ...(capabilities.length > 0 && { providerCapabilities: capabilities })
      }
    ];
  });
}

function parseFoundationModels(payload: unknown): ModelProviderFoundationModel[] {
  const data = record(payload).data;
  if (!Array.isArray(data))
    throw new CatalogError('modelhub_unavailable', 502, '供应商返回的基础模型目录格式无效。');
  const readModalities = (value: unknown) =>
    Array.isArray(value)
      ? value.filter((item): item is string => typeof item === 'string')
      : undefined;
  const models = new Map<string, ModelProviderFoundationModel>();
  for (const entry of data) {
    const metadata = record(entry);
    const { id, name, version, domain, status, modalities, token_limits } = metadata;
    if (typeof id !== 'string' || !id) continue;
    const { input_modalities, output_modalities } = record(modalities);
    const { context_window, max_input_token_length, max_output_token_length } =
      record(token_limits);
    const inputModalities = readModalities(input_modalities);
    const outputModalities = readModalities(output_modalities);
    const contextWindow = firstCapacity(context_window, metadata.context_window);
    const maxOutputTokens = firstCapacity(max_output_token_length, metadata.max_output_tokens);
    models.set(id, {
      id,
      ...(typeof name === 'string' && { name }),
      ...(typeof version === 'string' && { version }),
      ...(typeof domain === 'string' && { domain }),
      ...(typeof status === 'string' && { lifecycleStatus: status }),
      ...(inputModalities && { inputModalities }),
      ...(outputModalities && { outputModalities }),
      ...(contextWindow !== undefined && { contextWindow }),
      ...(positiveCapacity(max_input_token_length) && { maxInputTokens: max_input_token_length }),
      ...(maxOutputTokens !== undefined && { maxOutputTokens })
    });
  }
  return [...models.values()];
}

async function parseSpendJson(response: Response): Promise<unknown> {
  return JSON.parse(await response.text(), (_key, value, context?: { source?: string }) =>
    typeof value === 'number' ? context?.source : value
  ) as unknown;
}

function parseSpendSnapshot(
  payload: unknown,
  providerId: string,
  queryId: string
): ModelProviderSpendSnapshot {
  const data = record(record(payload).data);
  const amount = (value: unknown) =>
    typeof value === 'string' &&
    value.length <= 80 &&
    /^\d+(?:\.\d+)?(?:[eE][+-]?\d+)?$/.test(value)
      ? value
      : null;
  const total = amount(data.usage);
  if (total === null)
    throw new CatalogError('modelhub_unavailable', 502, '供应商未返回有效的 Key 用量。');
  return {
    providerId,
    queryId,
    source: 'provider',
    scope: 'api-key',
    unit: 'credit',
    total,
    daily: amount(data.usage_daily),
    weekly: amount(data.usage_weekly),
    monthly: amount(data.usage_monthly)
  };
}

type GatewayQueryProtocol = {
  [
    P in ModelProviderQueryProtocol
  ]: (typeof modelProviderQueryProtocols)[P]['credentialPurpose'] extends 'inference' ? P : never;
}[ModelProviderQueryProtocol];

/** The gateway sends one unpaginated GET that carries only the declared API key. */
interface GatewayQueryCodec {
  readonly method: 'GET';
  readonly path: string;
  readonly authentication: ModelApiKeyAuthentication;
  readonly pagination: { readonly mode: 'single' };
  readonly query?: never;
  readonly headers?: never;
  readonly requestEncoding?: never;
}

const gatewayQueries: {
  readonly [P in GatewayQueryProtocol]: {
    readonly codec: GatewayQueryCodec;
    decode?(response: Response): Promise<unknown>;
    read(
      payload: unknown,
      providerId: string,
      queryId: string
    ): ModelProviderSpendSnapshot | ModelProviderModelDirectory;
  };
} = {
  'ark.base-models': {
    codec: modelProviderQueryProtocols['ark.base-models'],
    read: (payload, providerId, queryId) => ({
      providerId,
      queryId,
      source: 'provider',
      scope: 'foundation-models',
      models: parseFoundationModels(payload)
    })
  },
  'openrouter.key': {
    codec: modelProviderQueryProtocols['openrouter.key'],
    decode: parseSpendJson,
    read: parseSpendSnapshot
  }
};

export interface ProviderProbeOptions extends ModelProviderTransportOptions {
  readonly store: ModelCatalogStore;
  readonly credentials: ProviderCredentialResolver;
  readonly fetchImpl: FetchLike;
  readonly timeoutMs?: number;
}

// `DiscoveredModel` moved to catalog/types.ts (the shared record layer) so
// the structural ProviderProbePort there can name it without importing this
// Node-coupled module.
export type { DiscoveredModel } from './catalog/types.js';

/**
 * Provider probing: model discovery and per-protocol
 * handshakes whose evidence lands in provider_protocol_checks. All failures
 * are sanitized to kind/status/upstream-request-id — never response bodies or
 * credential material. Implements the structural `ProviderProbePort`; the
 * catalog service accepts any conforming object.
 */
export class ProviderProbe implements ProviderProbePort {
  constructor(private readonly options: ProviderProbeOptions) {}

  get supportsAdministration() {
    return !!globalThis.crypto?.subtle;
  }

  async discoverModels(
    provider: ProviderRecord,
    protocol?: LanguageProtocol,
    onPage?: (size: number) => void
  ): Promise<DiscoveredModel[]> {
    const language = providerDiscoveryProtocol(provider, protocol);
    const signal = AbortSignal.timeout(this.options.timeoutMs ?? 15_000);
    const adapter = adapterDirectory(provider, language, signal);
    const endpoint = normalizedProviderEndpoint(provider.baseUrl) ?? provider.baseUrl;
    const base = runtimeProviderBase(language, endpoint);
    const registered =
      connectionModelServiceRoute(provider, language) ??
      (protocol === undefined ? connectionModelServiceSetup(provider) : undefined);
    const discovery = registered?.modelService.discovery;
    if (discovery?.mode === 'manual')
      throw new CatalogError(
        'modelhub_protocol_unsupported',
        422,
        '此连接请手动添加模型 ID 或推理接入点 ID。'
      );
    const fallbackDirectory =
      language === 'gemini.generate_content'
        ? 'gemini.models'
        : language === 'anthropic.messages'
          ? 'anthropic.models'
          : 'openai.models';
    const directory = modelDirectoryProtocols[discovery?.protocol ?? fallbackDirectory];
    const directoryProtocol = discovery ? directory.protocol : language;
    const gemini = directoryProtocol === 'gemini.generate_content';
    const directoryEndpoint =
      discovery && discovery.endpoint !== registered?.modelService.endpoint
        ? discovery.baseUrl
        : endpoint;
    const directoryBase = runtimeProviderBase(directoryProtocol, directoryEndpoint);
    const url = new URL(adapter ? endpoint + adapter.path : directoryBase + directory.path);
    const reportsRouteCapabilities =
      !!adapter ||
      (directoryBase === base && directoryProtocol === (registered?.protocol ?? language));
    const credential = this.options.credentials.resolve(provider);
    const headers = adapter
      ? modelApiKeyHeaders(adapter.authentication, credential)
      : headersFor(
          directoryProtocol,
          directory.method,
          credential,
          registered && 'wire' in registered ? registered.wire?.authentication : undefined
        );
    const models = new Map<string, DiscoveredModel>();
    const visited = new Set<string>();
    while (true) {
      const { json } = await this.fetchJson(
        provider,
        url.href,
        { method: directory.method, headers, redirect: 'error', signal },
        adapter?.decode
      );
      adapter?.assertPinned();
      const payload = record(json);
      const list = gemini ? payload.models : (payload.data ?? json);
      if (
        !Array.isArray(list) ||
        (adapter &&
          list.some((entry) => {
            const id = record(entry).id;
            return typeof id !== 'string' || !id.trim() || id.length > 256;
          }))
      )
        throw new CatalogError('modelhub_unavailable', 502, '供应商返回的模型列表格式无效。');
      onPage?.(list.length);
      // A sibling directory identifies available models, while capabilities belong to the inference endpoint.
      const discovered =
        discovery?.protocol === 'ark.language-models'
          ? parseArkLanguageModels(list)
          : parseDiscoveredModels(
              list,
              gemini,
              reportsRouteCapabilities,
              !!registered && 'discoverEffort' in registered && registered.discoverEffort === true
            );
      for (const model of discovered) models.set(model.upstreamModelId, model);
      const pagination = directory.pagination;
      if (pagination.mode === 'single') return [...models.values()];
      const cursor = payload[pagination.response];
      const more = 'more' in pagination ? payload[pagination.more] === true : Boolean(cursor);
      if (!more) return [...models.values()];
      if (typeof cursor !== 'string' || !cursor || visited.has(cursor))
        throw new CatalogError('modelhub_unavailable', 502, '供应商返回了无效的模型列表分页游标。');
      visited.add(cursor);
      url.searchParams.set(pagination.request, cursor);
    }
  }

  async readProviderQuery(
    provider: ProviderRecord,
    query: ModelServiceQuery,
    administration?: Parameters<NonNullable<ProviderProbePort['readProviderQuery']>>[2]
  ): Promise<ModelProviderQueryResult> {
    const registered = connectionModelService(provider);
    const declared =
      registered &&
      [...registered.service.modelQueries, ...registered.service.usageQueries].find(
        (entry) =>
          entry.id === query.id &&
          entry.protocol === query.protocol &&
          entry.version === query.version &&
          entry.endpoint === query.endpoint &&
          entry.baseUrl === query.baseUrl &&
          entry.credential.id === query.credential.id
      );
    if (
      !registered ||
      !declared ||
      provider.status !== 'active' ||
      modelServiceBinding(provider)?.state !== 'registered' ||
      declared.credential.kind !== modelProviderQueryProtocols[declared.protocol].credentialKind ||
      declared.credential.purpose !==
        modelProviderQueryProtocols[declared.protocol].credentialPurpose
    )
      throw new CatalogError('modelhub_protocol_unsupported', 422, '此查询需要有效的供应商注册。');
    if (administration) {
      if (!this.supportsAdministration)
        throw new CatalogError('modelhub_unavailable', 503, '当前宿主不支持管理查询。');
      const codec = modelProviderQueryProtocols[declared.protocol];
      if (
        codec.credentialPurpose !== 'administration' ||
        declared.endpoint === registered.endpoint.id ||
        declared.baseUrl !== codec.administrationBaseUrl
      )
        throw new CatalogError('modelhub_protocol_unsupported', 422, '此接口不接受管理凭据。');
      const signal = AbortSignal.timeout(this.options.timeoutMs ?? 15_000);
      return readProviderAdministration(
        provider.id,
        declared.id,
        codec,
        administration.request,
        async (url, init) => {
          await administration.assertCurrent();
          // Private network grants for inference never authorize a management endpoint.
          const { json } = await this.fetchJson(
            null,
            url,
            { ...init, redirect: 'error', signal },
            async (response) =>
              JSON.parse(decodeUtf8Bytes(await readResponseLimited(response, 2 * 1024 * 1024)))
          );
          return json;
        }
      );
    }
    const gateway = Object.hasOwn(gatewayQueries, query.protocol)
      ? gatewayQueries[query.protocol as GatewayQueryProtocol]
      : undefined;
    const codec = gateway?.codec;
    // The gateway runs a query only on the endpoint the connection's own registration declares it.
    if (
      !gateway ||
      !codec ||
      query.endpoint !== registered.endpoint.id ||
      query.baseUrl !== registered.endpoint.baseUrl
    )
      throw new CatalogError(
        'modelhub_protocol_unsupported',
        422,
        '此查询接口需要对应的供应商连接。'
      );
    const { json } = await this.fetchJson(
      provider,
      query.baseUrl + codec.path,
      {
        method: codec.method,
        headers: modelApiKeyHeaders(
          codec.authentication,
          this.options.credentials.resolve(provider)
        ),
        redirect: 'error',
        signal: AbortSignal.timeout(this.options.timeoutMs ?? 15_000)
      },
      gateway.decode
    );
    return gateway.read(json, provider.id, query.id);
  }

  async checkProtocol(
    actor: CatalogActor,
    provider: ProviderRecord,
    protocol: string,
    upstreamModelId?: string
  ): Promise<ProtocolCheckRecord> {
    const credential = this.options.credentials.resolve(provider);
    const { spec, url } = probeFor(protocol, provider.baseUrl);
    const body =
      spec.body !== undefined && upstreamModelId !== undefined
        ? { ...spec.body, model: upstreamModelId }
        : spec.body;
    const started = Date.now();
    let status: number | null = null;
    let upstreamRequestId: string | null = null;
    let networkFailure = false;
    try {
      const response = await this.providerFetch(provider)(url, {
        method: spec.method,
        redirect: 'error',
        headers: headersFor(
          protocol,
          spec.method,
          credential,
          matchModelServiceRoute(provider.baseUrl, protocol, provider.tenantId)?.wire
            ?.authentication
        ),
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
        signal: AbortSignal.timeout(this.options.timeoutMs ?? 15_000)
      });
      status = response.status;
      // A handshake needs only the status and headers.
      await response.body?.cancel();
      const requestId = response.headers.get('x-request-id') ?? response.headers.get('request-id');
      upstreamRequestId = requestId;
    } catch {
      networkFailure = true;
    }
    const classified = networkFailure ? classify(null) : classify(status);
    const latencyMs = Date.now() - started;
    return this.options.store.appendProtocolCheck({
      tenantId: provider.tenantId,
      providerId: provider.id,
      actorUserId: actor.userId,
      protocol,
      status: classified.failureKind === null ? 'passed' : 'failed',
      endpointPath: new URL(url).pathname,
      endpointExists: classified.endpointExists,
      statusCode: status,
      latencyMs,
      upstreamRequestId,
      failureKind: classified.failureKind
    });
  }

  private providerFetch(provider: ProviderRecord): FetchLike {
    return this.options.fetchForProvider?.(provider) ?? this.options.fetchImpl;
  }

  private async fetchJson(
    provider: ProviderRecord | null,
    url: string,
    init: RequestInit,
    decode: (response: Response) => Promise<unknown> = (response) => response.json()
  ): Promise<{ json: unknown; status: number }> {
    let response: Response;
    try {
      const fetchImpl = provider ? this.providerFetch(provider) : this.options.fetchImpl;
      response = await fetchImpl(url, {
        ...init,
        signal: init.signal ?? AbortSignal.timeout(this.options.timeoutMs ?? 15_000)
      });
    } catch (error) {
      const denied =
        error instanceof Error && 'code' in error && error.code === 'provider_permission_denied';
      throw new CatalogError(
        'modelhub_unavailable',
        502,
        denied
          ? '此供应商地址未获当前部署的出站授权。'
          : `provider endpoint unreachable: ${new URL(url).host}`
      );
    }
    let json: unknown = null;
    try {
      json = await decode(response);
    } catch {
      if (init.signal?.aborted)
        throw new CatalogError('modelhub_unavailable', 502, '供应商查询超时。');
      // Body intentionally discarded — only the shape matters, not the text.
    }
    if (!response.ok) {
      const classified = classify(response.status);
      const hint =
        classified.failureKind === 'endpoint_missing'
          ? ' Check the base URL does not include extra path segments such as /chat/completions.'
          : '';
      throw new CatalogError(
        'modelhub_unavailable',
        502,
        `provider query failed: ${classified.failureKind ?? 'http_error'} (${response.status}).${hint}`
      );
    }
    return { json, status: response.status };
  }
}
