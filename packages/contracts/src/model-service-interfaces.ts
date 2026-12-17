export type ModelCredentialKind = 'api-key' | 'oauth2-access-token' | 'access-key-pair';
export type ModelCredentialPurpose = 'inference' | 'administration';

export const modelConnectionTextKeys = [
  'credentialHelp',
  'modelIdHelp',
  'modelIdPlaceholder'
] as const;
export type ModelConnectionTextKey = (typeof modelConnectionTextKeys)[number];

export interface ModelCredentialOption {
  readonly id: string;
  readonly label: string;
  /** The label in other interface languages, by language tag. */
  readonly labels?: Readonly<Record<string, string>>;
  readonly kind: ModelCredentialKind;
  readonly purpose: ModelCredentialPurpose;
}

export type ModelApiKeyAuthentication =
  | { readonly scheme: 'bearer'; readonly header: 'authorization' }
  | { readonly scheme: 'api-key'; readonly header: 'x-api-key' | 'x-goog-api-key' | 'api-key' };

function apiKey(header: 'x-api-key' | 'x-goog-api-key'): ModelApiKeyAuthentication {
  return { scheme: 'api-key', header };
}

const bearer = { scheme: 'bearer', header: 'authorization' } as const;
const anthropicHeaders = { 'anthropic-version': '2023-06-01' } as const;

export function modelProtocolAuthentication(
  protocol: string,
  authentication?: 'bearer'
): ModelApiKeyAuthentication {
  if (authentication === 'bearer') return bearer;
  protocol = protocol.trim().toLowerCase();
  if (protocol === 'anthropic.messages') return apiKey('x-api-key');
  if (protocol.startsWith('gemini.')) return apiKey('x-goog-api-key');
  return bearer;
}

export function adapterAuthentication(
  header: import('./model-operation-schema.js').ModelAdapterDeclaration['authentication']
): ModelApiKeyAuthentication {
  return !header || header === 'bearer' ? bearer : { scheme: 'api-key', header };
}

export function modelApiKeyHeaders(auth: ModelApiKeyAuthentication, key: string) {
  return { [auth.header]: auth.scheme === 'bearer' ? `Bearer ${key}` : key };
}

export function modelProtocolHeaders(protocol: string): Readonly<Record<string, string>> {
  return protocol.trim().toLowerCase() === 'anthropic.messages' ? anthropicHeaders : {};
}

export const modelDirectoryProtocols = {
  'ark.language-models': {
    protocol: 'openai.chat',
    path: '/models',
    method: 'GET',
    configurationOnly: true,
    pagination: { mode: 'single' }
  },
  'openai.models': {
    protocol: 'openai.chat',
    method: 'GET',
    path: '/models',
    pagination: { mode: 'single' }
  },
  'anthropic.models': {
    protocol: 'anthropic.messages',
    method: 'GET',
    path: '/models',
    pagination: { mode: 'cursor', request: 'after_id', response: 'last_id', more: 'has_more' }
  },
  'gemini.models': {
    protocol: 'gemini.generate_content',
    method: 'GET',
    path: '/models',
    pagination: { mode: 'cursor', request: 'pageToken', response: 'nextPageToken' }
  }
} as const;

export type ModelDirectoryProtocol = keyof typeof modelDirectoryProtocols;

export const modelCatalogQueries = {
  'ark.base-models': {
    method: 'GET',
    path: '/models',
    scope: 'foundation-models',
    credentialKind: 'api-key',
    credentialPurpose: 'inference',
    authentication: bearer,
    response: 'foundation-models',
    pagination: { mode: 'single' },
    execution: 'gateway'
  },
  'ark.inference-endpoints': {
    administrationBaseUrl: 'https://ark.cn-beijing.volcengineapi.com',
    method: 'POST',
    path: '/',
    query: { Action: 'ListEndpoints', Version: '2024-01-01' },
    requestEncoding: 'json',
    scope: 'inference-endpoints',
    credentialKind: 'access-key-pair',
    credentialPurpose: 'administration',
    authentication: { scheme: 'volcengine-hmac-sha256', service: 'ark', region: 'cn-beijing' },
    response: 'inference-endpoints',
    pagination: {
      mode: 'page',
      request: 'PageNumber',
      size: 'PageSize',
      total: 'Result.TotalCount'
    },
    execution: 'gateway'
  }
} as const;

export const modelUsageProtocols = {
  'openrouter.key': {
    method: 'GET',
    path: '/key',
    scope: 'api-key',
    credentialKind: 'api-key',
    credentialPurpose: 'inference',
    authentication: bearer,
    response: 'spend-snapshot',
    periods: { timezone: 'UTC', weekStartsOn: 'monday' },
    pagination: { mode: 'single' },
    execution: 'gateway'
  },
  'openai.organization.usage': {
    administrationBaseUrl: 'https://api.openai.com/v1',
    method: 'GET',
    path: '/organization/usage/completions',
    scope: 'organization',
    credentialKind: 'api-key',
    credentialPurpose: 'administration',
    authentication: bearer,
    response: 'usage-buckets',
    window: { from: 'start_time', to: 'end_time', encoding: 'unix-seconds' },
    pagination: { mode: 'cursor', request: 'page', response: 'next_page', more: 'has_more' },
    execution: 'gateway'
  },
  'anthropic.organization.usage': {
    administrationBaseUrl: 'https://api.anthropic.com/v1',
    method: 'GET',
    path: '/organizations/usage_report/messages',
    scope: 'organization',
    credentialKind: 'api-key',
    credentialPurpose: 'administration',
    authentication: apiKey('x-api-key'),
    headers: { 'anthropic-version': '2026-10-21' },
    response: 'usage-buckets',
    window: { from: 'starting_at', to: 'ending_at', encoding: 'rfc3339' },
    pagination: { mode: 'cursor', request: 'page', response: 'next_page', more: 'has_more' },
    execution: 'gateway'
  }
} as const;

/** Per-request usage a server reports after the call, read to reconcile metered usage. */
export const modelRequestUsageProtocols = {
  'sophnet.request-usage': {
    method: 'GET',
    path: '/usages/detail',
    scope: 'request',
    credentialKind: 'api-key',
    credentialPurpose: 'inference',
    authentication: bearer,
    response: 'request-usage',
    pagination: { mode: 'single' },
    execution: 'gateway'
  }
} as const;

export const modelProviderQueryProtocols = { ...modelCatalogQueries, ...modelUsageProtocols };
export type ModelProviderQueryProtocol = keyof typeof modelProviderQueryProtocols;
export type ModelRequestUsageProtocol = keyof typeof modelRequestUsageProtocols;

export interface ModelServiceQuery<
  Protocol extends ModelProviderQueryProtocol | ModelRequestUsageProtocol =
    ModelProviderQueryProtocol
> {
  readonly id: string;
  readonly version: string;
  readonly protocol: Protocol;
  readonly endpoint: string;
  readonly baseUrl: string;
  readonly credential: ModelCredentialOption;
}

export type ModelServiceModelQuery = ModelServiceQuery<keyof typeof modelCatalogQueries>;
export type ModelServiceUsageQuery = ModelServiceQuery<keyof typeof modelUsageProtocols>;
export type ModelServiceRequestUsageQuery = ModelServiceQuery<ModelRequestUsageProtocol>;

export interface ModelProviderFoundationModel {
  readonly id: string;
  readonly name?: string;
  readonly version?: string;
  readonly domain?: string;
  readonly lifecycleStatus?: string;
  readonly inputModalities?: readonly string[];
  readonly outputModalities?: readonly string[];
  readonly contextWindow?: number;
  readonly maxInputTokens?: number;
  readonly maxOutputTokens?: number;
}

export interface ModelProviderModelDirectory {
  readonly source: 'provider';
  readonly providerId: string;
  readonly queryId: string;
  readonly scope: 'foundation-models';
  readonly models: readonly ModelProviderFoundationModel[];
}

export interface ModelProviderSpendSnapshot {
  readonly source: 'provider';
  readonly providerId: string;
  readonly queryId: string;
  readonly scope: 'api-key';
  readonly unit: 'credit';
  readonly total: string;
  readonly daily: string | null;
  readonly weekly: string | null;
  readonly monthly: string | null;
}

/** Supplied for one authorized POST only, never a property of a saved connection. */
export type ModelProviderAdministrationRequest =
  | { readonly adminKey: string; readonly from: string; readonly to: string }
  | {
      readonly accessKeyId: string;
      readonly secretAccessKey: string;
      readonly projectName?: string;
    };

export interface ModelProviderOrganizationUsage {
  readonly source: 'provider';
  readonly providerId: string;
  readonly queryId: string;
  readonly scope: 'organization';
  readonly buckets: readonly {
    readonly from: string;
    readonly to: string;
    /** Includes cache reads and writes for both providers. */
    readonly inputTokens: number;
    readonly outputTokens: number;
    readonly cacheReadTokens: number;
    readonly cacheWriteTokens: number;
    readonly requests: number | null;
  }[];
}

export interface ModelProviderEndpointDirectory {
  readonly source: 'provider';
  readonly providerId: string;
  readonly queryId: string;
  readonly scope: 'inference-endpoints';
  readonly endpoints: readonly {
    readonly id: string;
    readonly name?: string;
    readonly status?: string;
    readonly model?: string;
    readonly version?: string;
    readonly projectName?: string;
  }[];
}

export type ModelProviderQueryResult =
  | ModelProviderSpendSnapshot
  | ModelProviderModelDirectory
  | ModelProviderOrganizationUsage
  | ModelProviderEndpointDirectory;

export interface ModelProviderWireOperation {
  readonly requestIdField?: string;
  readonly operation: string;
  readonly method: 'GET' | 'POST' | 'DELETE' | 'WebSocket';
  readonly path: string;
  readonly query?: Readonly<Record<string, string>>;
  readonly requestEncoding?: 'json' | 'multipart' | 'form';
  readonly responseEncodings: readonly ('json' | 'sse' | 'binary')[];
  readonly billable: boolean;
}

export interface ModelProviderInterfaceRoute {
  readonly id: string;
  readonly protocol: string;
  readonly role: string;
  readonly contracts: Readonly<Record<string, string>>;
  readonly adapterProtocol?: string;
  readonly operationSchemas?: Readonly<
    Record<string, import('./model-operation-schema.js').ModelOperationDescription>
  >;
  readonly baseUrl: string;
  readonly authentication:
    ModelApiKeyAuthentication | { readonly scheme: 'query'; readonly parameter: 'apikey' };
  readonly headers: Readonly<Record<string, string>>;
  readonly execution: 'request' | 'task' | 'websocket';
  readonly wireOperations: readonly ModelProviderWireOperation[];
  readonly discovery:
    | { readonly mode: 'manual' }
    | {
        readonly mode: 'list';
        readonly endpoint: string;
        readonly baseUrl: string;
        readonly path: string;
        readonly method: 'GET';
        readonly protocol: ModelDirectoryProtocol;
        readonly authentication: ModelApiKeyAuthentication;
        readonly headers: Readonly<Record<string, string>>;
        readonly pagination: (typeof modelDirectoryProtocols)[ModelDirectoryProtocol]['pagination'];
      };
}

export interface ModelProviderInterfaces {
  readonly providerId: string;
  readonly identity:
    | { readonly match: 'custom' }
    | {
        /** `changed`: the recorded registration no longer claims this address; `unavailable`: it is not installed or is disabled. */
        readonly match: 'changed' | 'unavailable';
        readonly recorded: {
          readonly id: string;
          readonly endpoint: string;
          readonly version: string;
        };
      }
    | {
        readonly match: 'exact' | 'alias';
        readonly id: string;
        readonly version: string;
        readonly endpoint: string;
        readonly credentials: readonly ModelCredentialOption[];
      };
  readonly routes: readonly ModelProviderInterfaceRoute[];
  readonly modelQueries: readonly ModelProviderQueryInterface<keyof typeof modelCatalogQueries>[];
  readonly usageQueries: readonly ModelProviderQueryInterface<keyof typeof modelUsageProtocols>[];
  readonly requestUsage?: ModelServiceRequestUsageQuery & {
    readonly interface: (typeof modelRequestUsageProtocols)[ModelRequestUsageProtocol];
    readonly availability: 'automatic' | 'connection-required' | 'host-unavailable';
  };
}

export type ModelProviderQueryInterface<Protocol extends ModelProviderQueryProtocol> =
  ModelServiceQuery<Protocol> & {
    readonly interface: (typeof modelProviderQueryProtocols)[Protocol];
    readonly availability:
      'configured' | 'connection-required' | 'host-unavailable' | 'credential-required';
  };
