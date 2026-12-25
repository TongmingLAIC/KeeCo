import { z } from 'zod';
import { type DataClass } from './authorization.js';

/**
 * 连接器注册表的数据契约（2026-10-30 身份、设备与连接器的插件设计 §4.3–§4.4）。
 *
 * 这里只放纯数据和 Zod 模式，前端按它们渲染通用连接对话框；带函数的
 * 运行时接口（`ProviderDefinition.hooks`、`ConnectorDefinition.invoke`、
 * `AuthMethodDefinition.begin`）在 `@keeco/connections` 服务包中。
 */

export const AUTH_METHOD_IDS = [
  'device-code',
  'oauth-pkce',
  'client-credentials',
  'secret-input',
  'cli',
  'mcp'
] as const;
export type AuthMethodId = (typeof AUTH_METHOD_IDS)[number];

export const providerAppTypeSchema = z.enum(['product', 'enterprise', 'personal']);
export type ProviderAppType = z.infer<typeof providerAppTypeSchema>;

export const clientTypeSchema = z.enum(['public', 'confidential']);
export type ClientType = z.infer<typeof clientTypeSchema>;

export const CONNECTOR_CAPABILITY_PREFIX = 'connector.';

/** Parses the capability ID shared by connector admission, approval and dispatch. */
export function parseConnectorCapability(
  capabilityId: string
): { connectorId: string; operationId: string } | null {
  if (!capabilityId.startsWith(CONNECTOR_CAPABILITY_PREFIX)) return null;
  const rest = capabilityId.slice(CONNECTOR_CAPABILITY_PREFIX.length);
  const dot = rest.indexOf('.');
  if (dot <= 0 || dot === rest.length - 1) return null;
  const connectorId = rest.slice(0, dot);
  const operationId = rest.slice(dot + 1);
  if (operationId.includes('.')) return null;
  return { connectorId, operationId };
}

/** 提供方端点与出站来源白名单；出站网关只放行 `origins` 内的目标。 */
export interface ProviderEndpoints {
  readonly authorize?: string;
  readonly token?: string;
  readonly deviceCode?: string;
  readonly revoke?: string;
  readonly origins: readonly string[];
}

/** 范围目录条目：标题 + 触达的数据类别。 */
export interface ProviderScopeInfo {
  readonly title: string;
  readonly dataClasses: readonly DataClass[];
}

/** 数据部分清单；前端用它渲染提供方详情与应用表单。 */
export interface ProviderManifest {
  readonly id: string;
  readonly title: string;
  readonly appTypes: readonly ProviderAppType[];
  readonly clientTypes: readonly ClientType[];
  /** 按优先级排列；`connections` 选第一个已注册且 `available()` 为真的。 */
  readonly authMethods: readonly AuthMethodId[];
  /** Default true. Explicit false supports secret-input without an OAuth application. */
  readonly applicationRequired?: boolean;
  /** Provider-owned fields consumed by the shared secret-input method. */
  readonly secretInput?: {
    readonly fields: readonly {
      readonly name: string;
      readonly label: string;
      readonly secret: boolean;
    }[];
  };
  readonly scopes: Readonly<Record<string, ProviderScopeInfo>>;
  /** Authentication lifecycle scopes (e.g. refresh), shown alongside operation scopes
   * before provider consent. They never authorize additional connector operations. */
  readonly authorizationScopes?: readonly string[];
  /** Complete lifecycle-scope override for a selected method. An empty array removes
   * the default; absent methods inherit authorizationScopes. Operation scopes remain separate. */
  readonly authorizationScopesByMethod?: Readonly<Record<string, readonly string[]>>;
  readonly endpoints: ProviderEndpoints;
}

/** Only a trusted operation can identify a conflict scope and an authoritative reconciliation tool. */
export interface BusinessOperationDeclaration {
  readonly scope: string;
  readonly objectFields: readonly string[];
  /** Empty when the provider offers no authoritative reconciliation operation. */
  readonly checkTool: string;
  readonly check?: true;
}

/** 操作清单；企业按 `resourceType` 写策略，网关按 `dataClasses` 执行义务。 */
export interface OperationManifest {
  readonly id: string;
  readonly title: string;
  /** Purpose and setup requirements offered during tool discovery. */
  readonly description?: string;
  readonly activity?: import('./session-activity.js').SessionActivityAction;
  readonly version: string;
  readonly effect: 'none' | 'idempotent' | 'external-unknown';
  readonly businessOperation?: BusinessOperationDeclaration;
  readonly requiredScopes: readonly string[];
  /** In addition to requiredScopes, one complete group must be granted. Groups
   * are ordered from the preferred least-privilege consent to broader alternatives. */
  readonly requiredScopeAlternatives?: readonly (readonly string[])[];
  /** Only a provider-verified authentication identity may satisfy this restriction. */
  readonly credentialIdentities?: readonly ('user' | 'app')[];
  readonly dataClasses: readonly DataClass[];
  readonly resourceType: string;
  readonly inputSchema: Record<string, unknown>;
  readonly outputSchema?: Record<string, unknown>;
  readonly timeoutMs: number;
}

/** Same scope selection for consent, preparation and dispatch. Existing grants
 * can satisfy a broader alternative without requesting a new narrow scope. */
export function operationScopes(
  operation: Pick<OperationManifest, 'requiredScopes' | 'requiredScopeAlternatives'>,
  granted: readonly string[] = []
): string[] {
  const alternatives = operation.requiredScopeAlternatives;
  if (
    alternatives !== undefined &&
    (!alternatives.length || alternatives.some((group) => !group.length))
  )
    throw new Error('operation_scope_alternatives_invalid');
  const selected = alternatives?.reduce((best, candidate) =>
    candidate.filter((scope) => !granted.includes(scope)).length <
    best.filter((scope) => !granted.includes(scope)).length
      ? candidate
      : best
  );
  return [...new Set([...operation.requiredScopes, ...(selected ?? [])])];
}

/** 连接器宿主要求；不满足时照常挂载，状态为“此设备不可用”。 */
export interface HostRequirements {
  readonly platform?: readonly string[];
  readonly arch?: readonly string[];
  readonly cli?: { readonly name: string; readonly versionRange: string };
}

/** 授权步骤；通用连接对话框按 `kind` 渲染，不按提供方硬编码。 */
export const authStepSchema = z.discriminatedUnion('kind', [
  // The auth engine supplies the attempted app and requested scopes separately.
  // Confirmation carries disclosure only, never credentials or asserted grants.
  z.strictObject({
    kind: z.literal('confirm'),
    title: z.string().trim().min(1).max(120),
    description: z.string().trim().min(1).max(2000)
  }),
  z.strictObject({ kind: z.literal('open-url'), url: z.string().min(1) }),
  z.strictObject({
    kind: z.literal('show-code'),
    userCode: z.string().min(1),
    verificationUri: z.string().min(1),
    intervalSec: z.number().int().min(1),
    expiresAt: z.string().min(1)
  }),
  z.strictObject({
    kind: z.literal('secret-form'),
    fields: z
      .array(
        z.strictObject({
          name: z.string().min(1),
          label: z.string().min(1),
          secret: z.boolean()
        })
      )
      .min(1)
  }),
  z.strictObject({
    kind: z.literal('run-cli'),
    command: z.string().min(1),
    status: z.enum(['waiting', 'running'])
  }),
  z.strictObject({ kind: z.literal('waiting') })
]);
export type AuthStep = z.infer<typeof authStepSchema>;

export const authAttemptStatusSchema = z.enum([
  'pending',
  'completed',
  'failed',
  'cancelled',
  'expired'
]);
export type AuthAttemptStatus = z.infer<typeof authAttemptStatusSchema>;

/** 授权尝试的公开视图；秘密永远不出现。 */
export const authAttemptViewSchema = z.strictObject({
  attemptId: z.string().min(1),
  providerId: z.string().min(1),
  appId: z.string().nullable(),
  authMethod: z.string().min(1),
  requestedScopes: z.array(z.string().min(1)),
  connectionId: z.string().nullable(),
  status: authAttemptStatusSchema,
  step: authStepSchema.nullable(),
  failureCode: z.string().nullable(),
  expiresAt: z.string().nullable(),
  returnTo: z.string().nullable()
});
export type AuthAttemptView = z.infer<typeof authAttemptViewSchema>;

/** `continueAuth` 的输入；按当前步骤的种类提交安全输入。 */
export const authStepInputSchema = z.union([
  z.strictObject({ kind: z.literal('confirm') }),
  z.strictObject({ kind: z.literal('secrets'), values: z.record(z.string(), z.unknown()) }),
  z.strictObject({ kind: z.literal('callback'), query: z.record(z.string(), z.unknown()) }),
  z.strictObject({ kind: z.literal('cli-completed') })
]);
export type AuthStepInput = z.infer<typeof authStepInputSchema>;

/** 提供方应用视图；机密客户端密钥由受信宿主保管，公开视图不含秘密。 */
export const providerAppViewSchema = z.strictObject({
  appId: z.string().min(1),
  providerId: z.string().min(1),
  appType: providerAppTypeSchema,
  clientType: clientTypeSchema,
  tenantId: z.string().nullable(),
  clientId: z.string().min(1),
  redirectUris: z.array(z.string()),
  status: z.enum(['active', 'retired'])
});
export type ProviderAppView = z.infer<typeof providerAppViewSchema>;

/** Read-only options for one persisted application and optional original connection. */
export const providerAppAuthMethodsQuerySchema = z.strictObject({
  connectionId: z.string().min(1).max(128).optional()
});
export const providerAppAuthMethodsViewSchema = z.strictObject({
  appId: z.string().min(1),
  providerId: z.string().min(1),
  connectionId: z.string().nullable(),
  methods: z.array(
    z.strictObject({
      id: z.string().min(1),
      requiredScopes: z.array(z.string().min(1)),
      available: z.boolean(),
      reason: z
        .enum([
          'host-unavailable',
          'app-unavailable',
          'secret-unavailable',
          'method-unavailable',
          'identity-mismatch'
        ])
        .nullable()
    })
  )
});
export type ProviderAppAuthMethodsView = z.infer<typeof providerAppAuthMethodsViewSchema>;

export const providerAppInputSchema = z.strictObject({
  providerId: z.string().min(1),
  appType: providerAppTypeSchema,
  clientType: clientTypeSchema,
  clientId: z.string().min(1),
  clientSecret: z.string().optional(),
  redirectUris: z.array(z.string()).default([])
});
export type ProviderAppInput = z.infer<typeof providerAppInputSchema>;

/** 授权完成后前端返回的位置；服务端只回显登记过的值。 */
export const returnToSchema = z.strictObject({
  kind: z.enum(['settings', 'session', 'plugin-detail']),
  refId: z.string().optional()
});
export type ReturnTo = z.infer<typeof returnToSchema>;

/** `connections.resolve` 的结果；`required` 携带候选连接供用户选择。 */
export const resolveResultSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('local'), connectionId: z.string().min(1) }),
  z.strictObject({
    kind: z.literal('remote'),
    connectionId: z.string().min(1),
    linkId: z.string().min(1)
  }),
  z.strictObject({
    kind: z.literal('required'),
    reason: z.enum(['none', 'choose', 'scope', 'reauth', 'provider_missing', 'host_unsupported']),
    candidates: z.array(z.unknown())
  })
]);
export type ResolveResultView = z.infer<typeof resolveResultSchema>;

/** 连接状态词表（新模型）；`revoke_pending` 是撤销失败的显式状态。 */
export const connectionLifecycleStatusSchema = z.enum([
  'active',
  'reauth_required',
  'revoke_pending',
  'revoked'
]);
export type ConnectionLifecycleStatus = z.infer<typeof connectionLifecycleStatusSchema>;

/** 连接视图（新模型索引行）；凭据版本只反映事实，不反映密文。 */
export const connectionIndexViewSchema = z.strictObject({
  displayLabel: z.string().min(1).max(500).optional(),
  connectionId: z.string().min(1),
  providerId: z.string().min(1),
  appId: z.string().nullable(),
  externalAccountId: z.string().nullable(),
  authMethod: z.string().min(1),
  grantedScopes: z.array(z.string()),
  enabledOperations: z.array(z.string()),
  status: connectionLifecycleStatusSchema,
  credentialRevision: z.number().int().min(1),
  expiresAt: z.string().nullable()
});
export type ConnectionIndexView = z.infer<typeof connectionIndexViewSchema>;

/** 连接器对一次调用结果的失败分类；结果不明沿用现有语义。 */
export interface ConnectorFailure {
  readonly code: string;
  readonly message: string;
  readonly outcome?: 'failed' | 'external-unknown';
}

/** Select the authenticated enterprise membership for connection setup in the console. */
export function connectionSetupOperation(path: string): boolean {
  return /^\/api\/v1\/connections(?:\/(?:providers|apps(?:\/[^/]+\/auth-methods)?|attempts(?:\/[^/]+(?:\/continue)?)?))?$/.test(
    path.split('?')[0]!
  );
}
