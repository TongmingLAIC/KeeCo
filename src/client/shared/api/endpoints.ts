import type { ModelUsageHistoryPage, ModelUsageHistoryQuery } from '@keeco/contracts/model-usage';
import type { LanguageProtocol } from '@keeco/contracts/language-protocol';
import {
  apiBaseUrl,
  apiCommand,
  apiErrorFromResponse,
  apiQuery,
  apiRemove,
  apiRequest,
  apiResponse,
  apiUpdate,
  apiUpsert
} from '@keeco/shared/api/client';
import type { ClientApp } from '@keeco/shared/api/clientApp';
import { ApiError } from '@keeco/shared/api/errors';
import { createClientIdempotencyKey } from '@keeco/shared/api/idempotency';
import type {
  AccountContextsResponse,
  AccountQuota,
  ActivateLoginRequest,
  APIKeyGovernanceView,
  AppNotificationsResponse,
  AppNotificationReadReceipt,
  AuditEntry,
  AuditQueryParams,
  AuthorizedModel,
  AuthorizedModelAuthoringView,
  AuthorizedModelRevisionView,
  BillingCalibration,
  CatalogView,
  ChangePasswordRequest,
  ChangePasswordResponse,
  CollaborationPluginCatalogView,
  CreateCatalogRequest,
  CreateGatewayAPIKeyRequest,
  CreateGatewayAPIKeyResponse,
  CreateGlobalTagRequest,
  CreateGrantRequest,
  CreateLoginHostRequest,
  CreateProviderRequest,
  CreateTenantAPIKeyRequest,
  CreateTenantRequest,
  CreateUserRequest,
  CreateUserResponse,
  DefaultInitialPasswordStatus,
  DingTalkAuthConfigResponse,
  DingTalkCallbackRequest,
  DiscoverProviderModelsRequest,
  EnableProviderModelResult,
  DiscoverProviderModelsResponse,
  EmailOTPSendRequest,
  EmailOTPVerifyRequest,
  EmailOTPVerifyResponse,
  EnterpriseAuthProvider,
  EnterpriseAuthSettings,
  ExchangeRate,
  ExternalIdentityListResponse,
  FeedbackRecordView,
  FeishuAuthConfigResponse,
  FeishuCallbackRequest,
  ForgotPasswordRequest,
  ForgotPasswordResponse,
  GatewayKeyModel,
  GatewayAPIKeyView,
  GatewayLLMContextPage,
  GatewayLLMContextQuery,
  GatewayRequestTrace,
  GatewayRequestTraceList,
  GatewayRequestTraceQuery,
  GatewayRequestTraceStatistics,
  GatewaySecurityPolicyView,
  GlobalTagView,
  GlobalTagQuery,
  GlobalTagsResponse,
  GrantView,
  HostOAuthProvider,
  HostOAuthSettings,
  ImportProviderBillRequest,
  ListResponse,
  LoginEventDTO,
  LoginEventQuery,
  LoginHost,
  LoginRequest,
  LoginResponse,
  MemberDeliveryResponse,
  MembersGovernanceView,
  MeResponse,
  ModelProtocol,
  ModelSpecView,
  MonthlyQuota,
  NotificationChannelType,
  ObservabilityAlertActionRequest,
  ObservabilitySummary,
  OpsActionRequest,
  OpsActionResult,
  OpsCapacitySchedulingPage,
  OpsInstancesRuntimePage,
  OpsObservabilityAlertsPage,
  OpsRuntimeEventsPage,
  OrgSyncResult,
  OrgSyncStrategy,
  PlatformEnterpriseOAuthSettings,
  ProtocolRouteGraph,
  ProtocolRouteGraphVerifyResult,
  ProtocolSpecView,
  ProviderBill,
  ProviderKind,
  ProviderProtocolCheckEvidence,
  ProviderProtocolCheckResult,
  ProviderRouteMutationRequest,
  ProviderRouteView,
  ProviderView,
  PublicLoginConfig,
  QuotaActionRequest,
  QuotaPolicy,
  QuotaRisk,
  QuotaUsageResetRequest,
  RoleGovernanceView,
  RotateTenantAPIKeyRequest,
  RuntimeModelPreferenceView,
  SandboxDetail,
  SandboxDiagnosticBundle,
  SandboxFleetOperationPlan,
  SandboxFleetPage,
  SandboxRepairPreview,
  SelfMaasCatalogView,
  SelfMaasProviderView,
  ServiceAccountView,
  SetDefaultInitialPasswordRequest,
  SSOCertificateRotationResult,
  SSOGovernanceView,
  SSOSyncDryRunResult,
  SSOTestResult,
  SubmitFeedbackRequest,
  SuspendTenantRequest,
  SyncExchangeRateRequest,
  TableQueryParams,
  TeamGovernanceNode,
  TeamMembersRequest,
  TeamRequest,
  TenantAPIKeyCreatedResponse,
  TenantAPIKeyView,
  TenantDTO,
  TenantGovernanceConfig,
  TenantQuota,
  UpdateCatalogRequest,
  UpdateEnterpriseAuthSettingsRequest,
  UpdateGatewaySecurityPolicyRequest,
  UpdateGlobalTagRequest,
  UpdateHostOAuthRequest,
  UpdateLoginHostRequest,
  UpdatePlatformEnterpriseOAuthRequest,
  UpdateProviderRequest,
  UpdateRuntimeModelPreferenceRequest,
  UpdateTenantGovernanceConfigRequest,
  UpdateTenantQuotaRequest,
  UpdateTenantRequest,
  UpdateUserRolesRequest,
  UpdateUserRolesResponse,
  UpsertModelSpecRequest,
  UpsertNotificationChannelRequest,
  UpsertQuotaPolicyRequest,
  UpsertServiceAccountRequest,
  UsageExportDetail,
  UsageExportJob,
  UsageQueryParams,
  UsageRecalculationJob,
  UsageStatisticsMeta,
  UsageSummary,
  UserDTO,
  UserSecurityResult,
  WorkspaceSandboxStatus
} from '@keeco/shared/api/types';
import { asQuery, asTableQuery } from '@keeco/shared/api/queryParams';

// ---- Auth ----

export const authApi = {
  getAuthMode: () =>
    apiQuery<{ mode: 'managed' | 'local-host' | 'local-default' }>('/api/public/v1/auth-mode', {
      unauthenticated: true
    }),
  localHost: () =>
    apiCommand<Extract<import('@keeco/contracts').PrincipalView, { kind: 'local-owner' }>>(
      '/api/v1/auth/local-host',
      {},
      { unauthenticated: true, headers: { 'x-keeco-local-bootstrap': '1' } }
    ),
  localDefault: () =>
    apiCommand<{ accountId: string }>(
      '/api/v1/auth/local-default',
      {},
      {
        unauthenticated: true,
        headers: { 'x-keeco-local-bootstrap': '1' }
      }
    ),
  getLoginConfig: () =>
    apiQuery<PublicLoginConfig>('/api/public/v1/login-config', { unauthenticated: true }),
  login: (body: LoginRequest) =>
    apiCommand<LoginResponse>('/api/v1/auth/login', body, { unauthenticated: true }),
  activate: (body: ActivateLoginRequest) =>
    apiCommand<LoginResponse>('/api/v1/auth/active', body, { unauthenticated: true }),
  sendEmailOTP: (body: EmailOTPSendRequest) =>
    apiCommand<void>('/api/center/v1/auth/email-otp/send', body, { unauthenticated: true }),
  verifyEmailOTP: (body: EmailOTPVerifyRequest) =>
    apiCommand<EmailOTPVerifyResponse>('/api/center/v1/auth/email-otp/verify', body, {
      unauthenticated: true
    }),
  dingtalkConfig: () =>
    apiQuery<DingTalkAuthConfigResponse>('/api/center/v1/auth/dingtalk/config', {
      unauthenticated: true
    }),
  dingtalkAuthorizeUrl: (state: string) =>
    `${apiBaseUrl()}/api/center/v1/auth/dingtalk/authorize?state=${encodeURIComponent(state)}`,
  dingtalkCallback: (body: DingTalkCallbackRequest) =>
    apiCommand<LoginResponse>('/api/center/v1/auth/dingtalk/callback', body, {
      unauthenticated: true
    }),
  feishuConfig: () =>
    apiQuery<FeishuAuthConfigResponse>('/api/center/v1/auth/feishu/config', {
      unauthenticated: true
    }),
  feishuAuthorizeUrl: (state: string) =>
    `${apiBaseUrl()}/api/center/v1/auth/feishu/authorize?state=${encodeURIComponent(state)}`,
  feishuCallback: (body: FeishuCallbackRequest) =>
    apiCommand<LoginResponse>('/api/center/v1/auth/feishu/callback', body, {
      unauthenticated: true
    }),
  feishuComplete: (
    body:
      | { flowToken: string; action: 'bind'; email: string; password: string }
      | { flowToken: string; action: 'register'; confirm: true }
  ) =>
    apiCommand<LoginResponse>('/api/center/v1/auth/feishu/complete', body, {
      unauthenticated: true
    }),
  wecomAuthorizeUrl: (state: string) =>
    `${apiBaseUrl()}/api/center/v1/auth/wecom/authorize?state=${encodeURIComponent(state)}`,
  wecomCallback: (body: FeishuCallbackRequest) =>
    apiCommand<LoginResponse>('/api/center/v1/auth/wecom/callback', body, {
      unauthenticated: true
    }),
  listMyExternalIdentities: () =>
    apiQuery<ExternalIdentityListResponse>('/api/self/v1/external-identities'),
  unbindMyExternalIdentity: (provider: string) =>
    apiRemove<void>('/api/self/v1/external-identities/delete', { query: { provider: provider } }),
  forgotPassword: (body: ForgotPasswordRequest) =>
    apiCommand<ForgotPasswordResponse>('/api/center/v1/auth/forgot-password', body, {
      unauthenticated: true
    }),
  changePassword: (body: ChangePasswordRequest) =>
    apiCommand<ChangePasswordResponse>('/api/center/v1/auth/change-password', body),
  /** Logout: backend clears the HttpOnly session cookie. Best-effort. */
  logout: () => apiCommand<void>('/api/center/v1/auth/logout', undefined),
  /** `tolerate401` keeps an expired token alive long enough for the app to react. */
  meCenter: (options?: { tolerate401?: boolean; clientApp?: ClientApp }) =>
    apiQuery<MeResponse>('/api/center/v1/me', { ...options, inheritTenantScope: false }),
  /** Session identity used by login processing and bootstrap. */
  me: (options?: { tolerate401?: boolean; clientApp?: ClientApp }) => authApi.meCenter(options),
  meTenant: () => apiQuery<MeResponse>('/api/v1/me'),
  workContexts: () =>
    apiQuery<AccountContextsResponse>('/api/v1/account/contexts', { tolerate401: true }),
  selfProfile: () => apiQuery<MeResponse>('/api/self/v1/profile')
};

export const loginHostsApi = {
  list: () => apiQuery<{ items: LoginHost[] }>('/api/center/v1/settings/login-hosts'),
  get: (hostId: string) =>
    apiQuery<LoginHost>('/api/center/v1/settings/login-hosts/detail', {
      query: { hostId: hostId }
    }),
  create: (body: CreateLoginHostRequest) =>
    apiCommand<LoginHost>('/api/center/v1/settings/login-hosts', body),
  update: (hostId: string, body: UpdateLoginHostRequest) =>
    apiUpdate<LoginHost>('/api/center/v1/settings/login-hosts/update', body, {
      query: { hostId: hostId }
    }),
  getOAuth: (hostId: string, provider: HostOAuthProvider) =>
    apiQuery<HostOAuthSettings>('/api/center/v1/settings/login-hosts/oauth/detail', {
      query: { hostId: hostId, provider: provider }
    }),
  updateOAuth: (hostId: string, provider: HostOAuthProvider, body: UpdateHostOAuthRequest) =>
    apiUpdate<HostOAuthSettings>('/api/center/v1/settings/login-hosts/oauth/update', body, {
      query: { hostId: hostId, provider: provider }
    }),
  /** Shareable Feishu AppLink that opens this host's bot conversation. */
  feishuBotLink: () =>
    apiQuery<{ appId: string; botOpenId: string; link: string }>(
      '/api/center/v1/integrations/feishu/bot-link'
    )
};

export const channelBindingsApi = {
  /** Issue a single-use, ten-minute binding code for channel-only providers. */
  issue: (provider: 'wechat' | 'telegram') =>
    apiCommand<{ provider: string; code: string; expiresInSeconds: number }>(
      '/api/self/v1/channel-bindings/issue',
      { provider }
    )
};

export const feedbackApi = {
  submit: (body: SubmitFeedbackRequest) =>
    apiCommand<FeedbackRecordView>('/api/self/v1/feedback', body)
};

// ---- Employee notifications ----

export const notificationsApi = {
  list: (params?: { limit?: number; connectionId?: string }) =>
    params?.connectionId
      ? apiCommand<AppNotificationsResponse>('/api/v1/account/resources/todos', {
          connectionId: params.connectionId,
          input: { action: 'notifications', limit: params.limit ?? 20 }
        })
      : apiQuery<AppNotificationsResponse>('/api/v1/notifications', { query: asQuery(params) }),
  markRead: (id: string, connectionId?: string) =>
    connectionId
      ? apiCommand<AppNotificationReadReceipt>('/api/v1/account/resources/todos', {
          connectionId,
          input: { action: 'notification-read', id }
        })
      : apiCommand<AppNotificationReadReceipt>(
          `/api/v1/notifications/${encodeURIComponent(id)}/read`,
          {}
        )
};

// ---- Identity: tenants (center) ----

/** The platform wire preserves PostgreSQL bigint strings for older callers. */
function centerQuotaNumbers(quota: TenantQuota): TenantQuota {
  const result = { ...quota };
  for (const key of [
    'monthlyTokenLimit',
    'monthlyCostLimitCents',
    'memberMonthlyTokenLimit',
    'memberMonthlyCostLimitCents'
  ] as const) {
    const value = Number(quota[key]);
    if (!Number.isSafeInteger(value) || value < 0) throw new ApiError(503, '配额超出可编辑范围');
    result[key] = value;
  }
  return result;
}

export const tenantsApi = {
  list: (params?: TableQueryParams & { status?: string; id?: string }) =>
    apiQuery<ListResponse<TenantDTO>>('/api/center/v1/tenants', { query: asQuery(params) }),
  create: (body: CreateTenantRequest) => apiCommand<TenantDTO>('/api/center/v1/tenants', body),
  update: (id: string, body: UpdateTenantRequest) =>
    apiUpdate<TenantDTO>('/api/center/v1/tenants/update', body, { query: { id: id } }),
  governanceConfig: (id: string) =>
    apiQuery<TenantGovernanceConfig>('/api/center/v1/tenants/governance-config', {
      query: { id: id }
    }),
  updateGovernanceConfig: (id: string, body: UpdateTenantGovernanceConfigRequest) =>
    apiUpdate<TenantGovernanceConfig>('/api/center/v1/tenants/governance-config/update', body, {
      query: { id: id }
    }),
  quota: (id: string) =>
    apiQuery<TenantQuota>('/api/center/v1/tenants/quota', { query: { id: id } }).then(
      centerQuotaNumbers
    ),
  updateQuota: (id: string, body: UpdateTenantQuotaRequest) =>
    apiUpdate<TenantQuota>('/api/center/v1/tenants/quota/update', body, { query: { id: id } }).then(
      centerQuotaNumbers
    ),
  suspend: (id: string, body: SuspendTenantRequest) =>
    apiCommand<{ id: string; status: string }>('/api/center/v1/tenants/suspend', { ...body, id })
};

// ---- Identity: users (tenant) ----

export const identityGovernanceApi = {
  members: () => apiQuery<MembersGovernanceView>('/api/v1/identity/members-governance'),
  roles: () => apiQuery<RoleGovernanceView>('/api/v1/identity/roles-governance'),
  sso: () => apiQuery<SSOGovernanceView>('/api/v1/identity/sso-governance'),
  teams: () => apiQuery<ListResponse<TeamGovernanceNode>>('/api/v1/teams'),
  createTeam: (body: TeamRequest) => apiCommand<TeamGovernanceNode>('/api/v1/teams', body),
  updateTeam: (id: string, body: Partial<TeamRequest>) =>
    apiUpdate<TeamGovernanceNode>('/api/v1/teams/update', body, { query: { teamId: id } }),
  deleteTeam: (id: string) =>
    apiRemove<{ id: string; status: string }>('/api/v1/teams/delete', {
      query: { teamId: id }
    }),
  moveTeamMembers: (teamId: string, body: TeamMembersRequest) =>
    apiCommand<{ teamId: string; memberCount: number }>('/api/v1/teams/members', body, {
      query: { teamId: teamId }
    }),
  removeTeamMember: (teamId: string, userId: string) =>
    apiRemove<{ teamId: string; userId: string }>('/api/v1/teams/members/delete', {
      query: { teamId: teamId, userId: userId }
    }),
  testSso: (provider: EnterpriseAuthProvider) =>
    apiCommand<SSOTestResult>('/api/v1/settings/enterprise-auth/test', undefined, {
      query: { provider: provider }
    }),
  syncSsoDryRun: (provider: EnterpriseAuthProvider) =>
    apiCommand<SSOSyncDryRunResult>('/api/v1/settings/enterprise-auth/sync-dry-run', undefined, {
      query: { provider: provider }
    }),
  previewOrgSync: (
    provider: 'feishu' | 'dingtalk',
    strategy: OrgSyncStrategy = 'merge',
    targetTeamId = ''
  ) =>
    apiCommand<OrgSyncResult>(
      '/api/v1/org/sync/preview',
      { strategy, confirmReplace: false, targetTeamId },
      {
        query: { provider },
        headers: { 'Idempotency-Key': createClientIdempotencyKey('org-sync-preview') }
      }
    ),
  applyOrgSync: (
    provider: 'feishu' | 'dingtalk',
    strategy: OrgSyncStrategy = 'merge',
    confirmReplace = false,
    snapshotDigest = '',
    targetTeamId = ''
  ) =>
    apiCommand<OrgSyncResult>(
      '/api/v1/org/sync/apply',
      { strategy, confirmReplace, snapshotDigest, targetTeamId },
      {
        query: { provider },
        headers: { 'Idempotency-Key': createClientIdempotencyKey('org-sync-apply') }
      }
    ),
  importOrgWorkbook: (
    file: File,
    apply: boolean,
    strategy: OrgSyncStrategy = 'merge',
    confirmReplace = false,
    externalOrgId = '',
    snapshotDigest = '',
    targetTeamId = ''
  ) => {
    const body = new FormData();
    body.append('file', file, file.name);
    body.append('strategy', strategy);
    body.append('confirmReplace', String(confirmReplace));
    body.append('externalOrgId', externalOrgId);
    body.append('snapshotDigest', snapshotDigest);
    body.append('targetTeamId', targetTeamId);
    return apiRequest<OrgSyncResult>(
      apply ? '/api/v1/org/import/apply' : '/api/v1/org/import/preview',
      {
        method: 'POST',
        rawBody: body,
        headers: { 'Idempotency-Key': createClientIdempotencyKey('org-import') }
      }
    );
  },
  rotateSsoCertificate: (provider: EnterpriseAuthProvider) =>
    apiCommand<SSOCertificateRotationResult>(
      '/api/v1/settings/enterprise-auth/rotate-certificate',
      undefined,
      { query: { provider: provider } }
    ),
  disableSso: (provider: EnterpriseAuthProvider) =>
    apiCommand<EnterpriseAuthSettings>('/api/v1/settings/enterprise-auth/disable', undefined, {
      query: { provider: provider }
    }),
  /** 下载与后端解析契约一致的 Excel 导入模板（部门/人员/角色）。 */
  downloadOrgImportTemplate: async () => {
    const response = await apiResponse('/api/v1/org/import/template', { method: 'GET' });
    if (!response.ok) throw await apiErrorFromResponse(response);
    const url = URL.createObjectURL(await response.blob());
    const link = document.createElement('a');
    link.href = url;
    link.download = 'org-import-template.xlsx';
    document.body.append(link);
    try {
      link.click();
    } finally {
      link.remove();
      window.setTimeout(() => URL.revokeObjectURL(url), 1000);
    }
  }
};

export const usersApi = {
  list: (params?: TableQueryParams & { status?: string }) =>
    apiQuery<ListResponse<UserDTO>>('/api/v1/users', { query: asTableQuery(params) }),
  create: (body: CreateUserRequest) => apiCommand<CreateUserResponse>('/api/v1/users', body),
  delivery: (id: string) =>
    apiQuery<MemberDeliveryResponse>('/api/v1/users/delivery', { query: { id: id } }),
  updateRoles: (id: string, body: UpdateUserRolesRequest) =>
    apiUpdate<UpdateUserRolesResponse>('/api/v1/users/roles/update', body, {
      query: { id: id }
    }),
  suspend: (id: string) =>
    apiCommand<{ id: string; status: string }>('/api/v1/users/suspend', undefined, {
      query: { id: id }
    }),
  restore: (id: string) =>
    apiCommand<{ id: string; status: string }>('/api/v1/users/restore', undefined, {
      query: { id: id }
    }),
  resetPassword: (id: string) =>
    apiCommand<UserSecurityResult>('/api/v1/users/reset-password', undefined, {
      query: { id: id }
    }),
  clearLoginFailures: (id: string) =>
    apiCommand<{ userId: string; cleared: boolean }>(
      '/api/v1/users/clear-login-failures',
      undefined,
      { query: { id: id } }
    ),
  delete: (id: string) =>
    apiRemove<{ id: string; status: string }>('/api/v1/users/delete', { query: { id: id } })
};

export const loginEventsApi = {
  list: (params?: LoginEventQuery) =>
    apiQuery<ListResponse<LoginEventDTO>>('/api/v1/login-events', {
      query: asQuery(params)
    })
};

// ---- Tenant settings ----

export const enterpriseAuthApi = {
  list: () => apiQuery<ListResponse<EnterpriseAuthSettings>>('/api/v1/settings/enterprise-auth'),
  update: (provider: EnterpriseAuthProvider, body: UpdateEnterpriseAuthSettingsRequest) =>
    apiUpdate<EnterpriseAuthSettings>('/api/v1/settings/enterprise-auth/update', body, {
      query: { provider: provider }
    }),
  getPlatformFeishu: () =>
    apiQuery<PlatformEnterpriseOAuthSettings>('/api/center/v1/settings/enterprise-auth/feishu'),
  updatePlatformFeishu: (body: UpdatePlatformEnterpriseOAuthRequest) =>
    apiUpdate<PlatformEnterpriseOAuthSettings>(
      '/api/center/v1/settings/enterprise-auth/feishu/update',
      body
    ),
  listEmailDomains: () => apiQuery<{ domains: string[] }>('/api/v1/settings/email-domains'),
  replaceEmailDomains: (domains: string[]) =>
    apiUpsert<{ domains: string[] }>('/api/v1/settings/email-domains/upsert', { domains })
};

export const defaultInitialPasswordApi = {
  status: () => apiQuery<DefaultInitialPasswordStatus>('/api/v1/settings/default-initial-password'),
  set: (body: SetDefaultInitialPasswordRequest) =>
    apiUpsert<DefaultInitialPasswordStatus>(
      '/api/v1/settings/default-initial-password/upsert',
      body
    )
};

export const serviceAccountsApi = {
  governance: () => apiQuery<APIKeyGovernanceView>('/api/v1/service-accounts/governance'),
  create: (body: UpsertServiceAccountRequest) =>
    apiCommand<ServiceAccountView>('/api/v1/service-accounts', body),
  update: (id: string, body: UpsertServiceAccountRequest) =>
    apiUpdate<ServiceAccountView>('/api/v1/service-accounts/update', body, {
      query: { id: id }
    }),
  copyKey: (serviceAccountId: string, id: string) =>
    apiCommand<{ token: string }>('/api/v1/service-accounts/api-keys/copy', {
      id,
      serviceAccountId
    }),
  createKey: (serviceAccountId: string, body: CreateTenantAPIKeyRequest) =>
    apiCommand<TenantAPIKeyCreatedResponse>('/api/v1/service-accounts/api-keys', body, {
      query: { id: serviceAccountId }
    }),
  rotateKey: (id: string, body: RotateTenantAPIKeyRequest = {}) =>
    apiCommand<TenantAPIKeyCreatedResponse>('/api/v1/service-accounts/api-keys/rotate', body, {
      query: { id: id }
    }),
  revokeKey: (id: string) =>
    apiRemove<TenantAPIKeyView>('/api/v1/service-accounts/api-keys/delete', {
      query: { id: id }
    })
};

export const gatewaySecurityApi = {
  get: () => apiQuery<GatewaySecurityPolicyView>('/api/v1/gateway/security-policy'),
  update: (body: UpdateGatewaySecurityPolicyRequest) =>
    apiUpsert<GatewaySecurityPolicyView>('/api/v1/gateway/security-policy/upsert', body)
};

// ---- Modelhub: providers ----

export const providersApi = {
  list: (params?: TableQueryParams & { kind?: ProviderKind; status?: string }) =>
    apiQuery<ListResponse<ProviderView>>('/api/v1/model-providers', {
      query: asQuery(params)
    }),
  create: async (body: CreateProviderRequest) =>
    (await apiCommand<{ data: ProviderView }>('/api/v1/model-providers', body)).data,
  discoverModels: (body: DiscoverProviderModelsRequest) =>
    apiCommand<DiscoverProviderModelsResponse>('/api/v1/model-providers/discover-models', body),
  enableModels: (
    enterpriseId: string,
    body: {
      providerId: string;
      teamId?: string;
      protocol: LanguageProtocol;
      upstreamModelIds: string[];
    }
  ) =>
    apiCommand<{ results: EnableProviderModelResult[] }>('/api/v1/model-providers/enable', body, {
      query: { enterpriseId }
    }),
  checkModels: (id: string) =>
    apiCommand<DiscoverProviderModelsResponse>('/api/v1/model-providers/models/check', undefined, {
      query: { id: id }
    }),
  listProtocolChecks: (id: string, limit = 50) =>
    apiQuery<ListResponse<ProviderProtocolCheckEvidence>>(
      '/api/v1/model-providers/protocol-checks',
      { query: { limit, id: id } }
    ),
  checkProtocol: (id: string, protocol: ModelProtocol) =>
    apiCommand<ProviderProtocolCheckResult>('/api/v1/model-providers/protocols/check', undefined, {
      query: { id: id, protocol: protocol }
    }),
  update: async (id: string, body: UpdateProviderRequest) =>
    (
      await apiUpdate<{ data: ProviderView }>('/api/v1/model-providers/update', body, {
        query: { id }
      })
    ).data,
  delete: (id: string) =>
    apiRemove<{ id: string; status: string }>('/api/v1/model-providers/delete', {
      query: { id: id }
    })
};

// ---- Modelhub: catalog ----

export const modelAssetsApi = {
  listModels: () => apiQuery<ListResponse<ModelSpecView>>('/api/v1/model-specs'),
  listProtocols: () => apiQuery<ListResponse<ProtocolSpecView>>('/api/v1/protocol-specs')
};

export const platformModelSpecsApi = {
  list: () => apiQuery<ListResponse<ModelSpecView>>('/api/center/v1/model-specs'),
  create: (body: UpsertModelSpecRequest) =>
    apiCommand<ModelSpecView>('/api/center/v1/model-specs', body),
  update: (id: string, body: UpsertModelSpecRequest) => {
    const query = platformModelSpecQuery(id);
    return apiUpdate<ModelSpecView>('/api/center/v1/model-specs/update', body, { query });
  },
  delete: (id: string) => {
    const query = platformModelSpecQuery(id);
    return apiRemove<{ id: string; status: string }>('/api/center/v1/model-specs/delete', {
      query
    });
  }
};

function platformModelSpecQuery(id: string): { vendor: string; model: string } {
  const separator = id.indexOf('/');
  if (separator <= 0 || separator === id.length - 1 || id.indexOf('/', separator + 1) !== -1) {
    throw new Error('Model spec ID must use vendor/model format.');
  }
  const vendor = id.slice(0, separator);
  const model = id.slice(separator + 1);
  return { vendor, model };
}

export const catalogApi = {
  grantedDetail: async (id: string) =>
    (
      await apiQuery<{ data: CatalogView & { ownerUserId: string | null } }>(
        '/api/v1/models/detail',
        {
          query: { id }
        }
      )
    ).data,
  list: (
    params?: TableQueryParams & { providerId?: string; status?: string; modelSource?: string }
  ) => apiQuery<ListResponse<CatalogView>>('/api/v1/models', { query: asQuery(params) }),
  create: async (body: CreateCatalogRequest) =>
    (await apiCommand<{ data: CatalogView }>('/api/v1/models', body)).data,
  update: async (id: string, body: UpdateCatalogRequest) =>
    (await apiUpdate<{ data: CatalogView }>('/api/v1/models/update', body, { query: { id } })).data,
  listRoutes: (id: string) =>
    apiQuery<ListResponse<ProviderRouteView>>('/api/v1/models/routes', {
      query: { id: id }
    }),
  createRoute: (id: string, body: ProviderRouteMutationRequest) =>
    apiCommand<ProviderRouteView>('/api/v1/models/routes', body, { query: { id: id } }),
  updateRoute: (routeId: string, body: ProviderRouteMutationRequest) =>
    apiUpdate<ProviderRouteView>('/api/v1/model-routes/update', body, {
      query: { routeId: routeId }
    }),
  deleteRoute: (routeId: string) =>
    apiRemove<void>('/api/v1/model-routes/delete', { query: { routeId: routeId } }),
  delete: (id: string) =>
    apiRemove<{ id: string; status: string }>('/api/v1/models/delete', {
      query: { id: id }
    }),
  getProtocolRouteGraph: (id: string) =>
    apiQuery<ProtocolRouteGraph>('/api/v1/models/protocol-route-graph', {
      query: { id: id }
    }),
  putProtocolRouteGraph: (id: string, body: ProtocolRouteGraph) =>
    apiUpsert<ProtocolRouteGraph>('/api/v1/models/protocol-route-graph/upsert', body, {
      query: { id: id }
    }),
  verifyProtocolRouteGraph: (id: string, body?: ProtocolRouteGraph) =>
    apiCommand<ProtocolRouteGraphVerifyResult>('/api/v1/models/protocol-route-graph/verify', body, {
      query: { id: id }
    })
};

// ---- Global tags ----

export const tagsApi = {
  list: (params?: GlobalTagQuery) =>
    apiCommand<GlobalTagsResponse>('/api/v1/tags/list', undefined, {
      query: asQuery(params)
    }),
  create: (body: CreateGlobalTagRequest) => apiCommand<GlobalTagView>('/api/v1/tags', body),
  update: (id: string, body: UpdateGlobalTagRequest) =>
    apiUpdate<GlobalTagView>('/api/v1/tags/update', body, { query: { id: id } }),
  delete: (id: string) =>
    apiRemove<{ id: string; status: string }>('/api/v1/tags/delete', { query: { id: id } })
};

// ---- Modelhub: grants ----

type GrantResponse = Omit<GrantView, 'status'> & {
  status: 'active' | 'revoked' | GrantView['status'];
};

// The catalog wire uses active/revoked; shared management views use enabled/disabled.
const grantView = (grant: GrantResponse): GrantView => ({
  ...grant,
  status: grant.status === 'active' || grant.status === 'enabled' ? 'enabled' : 'disabled'
});

export const grantsApi = {
  list: async () => {
    const response = await apiQuery<ListResponse<GrantResponse>>('/api/v1/model-grants');
    return { ...response, data: response.data.map(grantView) };
  },
  create: async (body: CreateGrantRequest) =>
    grantView((await apiCommand<{ data: GrantResponse }>('/api/v1/model-grants', body)).data),
  delete: async (id: string) =>
    (
      await apiRemove<{ data: { id: string; status: string } }>('/api/v1/model-grants/delete', {
        query: { id }
      })
    ).data
};

// ---- Modelhub: self authorized models ----

export const selfModelsApi = {
  listCatalog: () =>
    apiQuery<ListResponse<AuthorizedModel>>('/api/self/v1/models', { query: { operation: 'all' } }),
  list: () => apiQuery<ListResponse<AuthorizedModel>>('/api/self/v1/models'),
  listExecution: async () => {
    try {
      return await apiQuery<ListResponse<AuthorizedModel>>('/api/self/v1/models', {
        query: { view: 'execution' }
      });
    } catch (error) {
      // Allow the frontend to roll out before the API without hiding auth,
      // connectivity or other validation failures behind another request.
      if (
        error instanceof ApiError &&
        error.status === 400 &&
        (error.body as { code?: string } | undefined)?.code === 'model_list_view_invalid'
      ) {
        return apiQuery<ListResponse<AuthorizedModel>>('/api/self/v1/models');
      }
      throw error;
    }
  },
  /** Agent/Workflow studio picker: include authorized shared execution models. */
  listAuthoring: async () => {
    const response = await apiQuery<
      ListResponse<
        Omit<AuthorizedModelAuthoringView, 'modelCatalogId' | 'providerName'> & {
          id?: string;
          modelCatalogId?: string;
          providerName?: string;
        }
      >
    >('/api/self/v1/models', {
      query: { view: 'execution' }
    });
    return {
      ...response,
      data: response.data.flatMap((model) => {
        const modelCatalogId = model.modelCatalogId || model.id;
        return modelCatalogId
          ? [{ ...model, modelCatalogId, providerName: model.providerName ?? '' }]
          : [];
      })
    } satisfies ListResponse<AuthorizedModelAuthoringView>;
  },
  get: (modelId: string) =>
    apiQuery<AuthorizedModel>('/api/self/v1/models/detail', { query: { modelId: modelId } }),
  listRevisions: (modelId: string) =>
    apiQuery<ListResponse<AuthorizedModelRevisionView>>('/api/self/v1/models/revisions', {
      query: { modelId: modelId }
    }),
  capturePublicationRevision: (modelCatalogId: string) =>
    apiCommand<{
      modelId: string;
      catalogId: string;
      ingressProtocol: string;
      revisionDigest: string;
      routeRevisionDigest: string;
      policyDigest: string;
    }>(`/api/v1/models/${encodeURIComponent(modelCatalogId)}/publication-revisions`, {}),
  getProtocolRouteGraph: (modelId: string) =>
    apiQuery<ProtocolRouteGraph>('/api/self/v1/models/protocol-route-graph', {
      query: { modelId: modelId }
    })
};

export const selfMaasProvidersApi = {
  testConnection: async (body: {
    providerId: string;
    upstreamModelId: string;
    protocol: 'openai.chat' | 'anthropic.messages';
  }) =>
    (
      await apiCommand<{ data: ProviderProtocolCheckResult }>(
        '/api/self/v1/maas/providers/test-connection',
        body
      )
    ).data,
  list: () => apiQuery<ListResponse<SelfMaasProviderView>>('/api/self/v1/maas/providers'),
  discoverModels: (providerId: string, protocol?: LanguageProtocol) =>
    apiCommand<DiscoverProviderModelsResponse>('/api/self/v1/maas/providers/discover-models', {
      providerId,
      ...(protocol ? { protocol } : {})
    }),
  create: async (body: CreateProviderRequest) =>
    (await apiCommand<{ data: SelfMaasProviderView }>('/api/self/v1/maas/providers', body)).data,
  update: async (id: string, body: UpdateProviderRequest) =>
    (
      await apiUpdate<{ data: SelfMaasProviderView }>('/api/self/v1/maas/providers/update', body, {
        query: { id: id }
      })
    ).data,
  delete: async (id: string) =>
    (
      await apiRemove<{ data: { id: string; status: string } }>(
        '/api/self/v1/maas/providers/delete',
        {
          query: { id: id }
        }
      )
    ).data
};

export const selfMaasModelAssetsApi = {
  listModels: () => apiQuery<ListResponse<ModelSpecView>>('/api/self/v1/maas/model-specs'),
  listProtocols: () => apiQuery<ListResponse<ProtocolSpecView>>('/api/self/v1/maas/protocol-specs')
};

export const selfMaasCatalogApi = {
  list: () => apiQuery<ListResponse<SelfMaasCatalogView>>('/api/self/v1/maas/models'),
  create: async (body: CreateCatalogRequest) =>
    (await apiCommand<{ data: SelfMaasCatalogView }>('/api/self/v1/maas/models', body)).data,
  update: async (id: string, body: UpdateCatalogRequest) =>
    (
      await apiUpdate<{ data: SelfMaasCatalogView }>('/api/self/v1/maas/models/update', body, {
        query: { id: id }
      })
    ).data,
  delete: async (id: string) =>
    (
      await apiRemove<{ data: { id: string; status: string } }>('/api/self/v1/maas/models/delete', {
        query: { id: id }
      })
    ).data
};

// ---- MaaS gateway API keys ----

export const gatewayAPIKeysApi = {
  list: () => apiQuery<ListResponse<GatewayAPIKeyView>>('/api/self/v1/gateway/api-keys'),
  models: () => apiQuery<ListResponse<GatewayKeyModel>>('/api/self/v1/gateway/api-keys/models'),
  copy: (id: string) =>
    apiCommand<{ token: string }>('/api/self/v1/gateway/api-keys/copy', {}, { query: { id } }),
  transfer: (id: string) =>
    apiCommand<{ ticket: string; expiresAt: string }>(
      '/api/self/v1/gateway/api-keys/transfer',
      {},
      { query: { id } }
    ),
  cancelTransfer: (id: string, ticket: string) =>
    apiCommand<{ cancelled: boolean }>(
      '/api/self/v1/gateway/api-keys/transfer/cancel',
      { ticket },
      { query: { id }, keepalive: true }
    ),
  rotate: (id: string) =>
    apiCommand<GatewayAPIKeyView>('/api/self/v1/gateway/api-keys/rotate', {}, { query: { id } }),
  create: (body: CreateGatewayAPIKeyRequest) =>
    apiCommand<CreateGatewayAPIKeyResponse>('/api/self/v1/gateway/api-keys', body),
  delete: (id: string) =>
    apiRemove<GatewayAPIKeyView>('/api/self/v1/gateway/api-keys/delete', { query: { id: id } }),
  revoke: (id: string) =>
    apiRemove<GatewayAPIKeyView>('/api/self/v1/gateway/api-keys/delete', { query: { id: id } })
};

export const runtimeModelPreferenceApi = {
  update: async (body: UpdateRuntimeModelPreferenceRequest) =>
    (
      await apiUpdate<{ data: RuntimeModelPreferenceView }>(
        '/api/self/v1/runtime/model-preference/update',
        body
      )
    ).data
};

export const sessionPluginCatalogApi = {
  get: () => apiQuery<CollaborationPluginCatalogView>('/api/v1/session-plugins')
};

export const collaborationPluginCatalogApi = sessionPluginCatalogApi;

// ---- Usage ----

export const usageApi = {
  selfHistory: (params: ModelUsageHistoryQuery, signal?: AbortSignal) =>
    apiQuery<ModelUsageHistoryPage>('/api/self/v1/usage/history', {
      query: asQuery(params),
      signal
    }),
  platformStatistics: (params?: UsageQueryParams) =>
    apiQuery<UsageSummary>('/api/center/v1/usage/statistics', { query: asQuery(params) }),
  tenantStatistics: (params?: UsageQueryParams) =>
    apiQuery<UsageSummary>('/api/v1/usage/statistics', { query: asQuery(params) }),
  selfStatistics: (params?: UsageQueryParams) =>
    apiQuery<UsageSummary>('/api/self/v1/usage/statistics', { query: asQuery(params) }),
  health: (params?: UsageQueryParams) =>
    apiQuery<UsageStatisticsMeta>('/api/v1/usage/health', { query: asQuery(params) }),
  recalculate: (body: { from: string; to: string; modelCatalogIds?: string[] }) =>
    apiCommand<UsageRecalculationJob>('/api/v1/usage/recalculations', body),
  createExport: (body: { scope?: string; filters?: Record<string, unknown> }) =>
    apiCommand<UsageExportJob>('/api/v1/usage/exports', body),
  exportDetail: (id: string) =>
    apiQuery<UsageExportDetail>('/api/v1/usage/exports/detail', { query: { id: id } }),
  requestTraces: (params?: GatewayRequestTraceQuery) =>
    apiQuery<GatewayRequestTraceList>('/api/v1/usage/request-traces', {
      query: asQuery(params)
    }),
  requestTraceStatistics: (params?: GatewayRequestTraceQuery) =>
    apiQuery<GatewayRequestTraceStatistics>('/api/v1/usage/request-traces/statistics', {
      query: asQuery(params)
    }),
  requestTrace: (id: string) =>
    apiQuery<GatewayRequestTrace>('/api/v1/usage/request-traces/detail', {
      query: { requestId: id }
    }),
  selfRequestTrace: (id: string) =>
    apiQuery<GatewayRequestTrace>('/api/self/v1/usage/request-traces/detail', {
      query: { requestId: id }
    }),
  llmContext: (id: string, params?: GatewayLLMContextQuery) =>
    apiQuery<GatewayLLMContextPage>('/api/v1/usage/request-traces/llm-context', {
      query: { ...asQuery(params), requestId: id }
    })
};

// ---- Billing ----

export const billingApi = {
  providerBills: (month?: string) =>
    apiQuery<ListResponse<ProviderBill>>('/api/v1/billing/provider-bills', {
      query: asQuery({ month })
    }),
  importProviderBill: (body: ImportProviderBillRequest) =>
    apiCommand<ProviderBill>('/api/v1/billing/provider-bills', body),
  calibrations: (month?: string) =>
    apiQuery<ListResponse<BillingCalibration>>('/api/v1/billing/calibrations', {
      query: asQuery({ month })
    }),
  exchangeRates: (limit?: number) =>
    apiQuery<ListResponse<ExchangeRate>>('/api/v1/billing/exchange-rates', {
      query: asQuery({ limit })
    }),
  syncExchangeRate: (body?: SyncExchangeRateRequest) =>
    apiCommand<ExchangeRate>('/api/v1/billing/exchange-rates/sync', body ?? {})
};

// ---- Quota ----

export const catalogDefaultApi = {
  get: () => apiQuery<{ modelCatalogId: string | null }>('/api/v1/models/catalog-default'),
  set: (modelCatalogId: string) =>
    apiUpdate<{ modelCatalogId: string | null }>('/api/v1/models/catalog-default', {
      modelCatalogId
    })
};

export const quotaApi = {
  account: () => apiQuery<{ data: AccountQuota[] }>('/api/self/v1/account-quotas'),
  tenant: () => apiQuery<TenantQuota>('/api/v1/quota'),
  update: (body: UpdateTenantQuotaRequest) => apiUpdate<TenantQuota>('/api/v1/quota/update', body),
  self: (params?: UsageQueryParams) =>
    apiQuery<MonthlyQuota>('/api/self/v1/quota', { query: asQuery(params) }),
  risks: (month?: string) =>
    apiQuery<ListResponse<QuotaRisk>>('/api/v1/quota/risks', {
      query: asQuery({ month })
    }),
  upsertPolicy: (body: UpsertQuotaPolicyRequest) =>
    apiUpsert<QuotaPolicy>('/api/v1/quota/policies/upsert', body),
  resetUsage: (body: QuotaUsageResetRequest) =>
    apiCommand<MonthlyQuota>('/api/v1/quota/usage/reset', body),
  recordAction: (body: QuotaActionRequest) =>
    apiCommand<{ status: string }>('/api/v1/quota/actions', body)
};

// ---- Observability ----

/**
 * Tenant and platform alert disposal still answer 501
 * `business_operation_not_implemented`. The console offers a write only after
 * that route performs the write; permission is checked separately.
 */
export const observabilityAlertDisposalImplemented = false;

export const observabilityApi = {
  platformSummary: () => apiQuery<ObservabilitySummary>('/api/center/v1/observability/summary'),
  tenantSummary: () => apiQuery<ObservabilitySummary>('/api/v1/observability/summary'),
  recordPlatformAlertAction: (alertKey: string, body: ObservabilityAlertActionRequest) =>
    apiCommand<{ status: string }>('/api/center/v1/observability/alerts/actions', body, {
      query: { alertKey: alertKey }
    }),
  recordTenantAlertAction: (alertKey: string, body: ObservabilityAlertActionRequest) =>
    apiCommand<{ status: string }>('/api/v1/observability/alerts/actions', body, {
      query: { alertKey: alertKey }
    }),
  upsertPlatformNotificationChannel: (
    type: NotificationChannelType['type'],
    body: UpsertNotificationChannelRequest
  ) =>
    apiUpsert<ObservabilitySummary['notificationChannels'][number]>(
      '/api/center/v1/observability/notification-channels/upsert',
      body,
      { query: { type: type } }
    ),
  upsertTenantNotificationChannel: (
    type: NotificationChannelType['type'],
    body: UpsertNotificationChannelRequest
  ) =>
    apiUpsert<ObservabilitySummary['notificationChannels'][number]>(
      '/api/v1/observability/notification-channels/upsert',
      body,
      { query: { type: type } }
    )
};

function opsBase(scope: 'platform' | 'tenant') {
  return scope === 'platform' ? '/api/center/v1/ops' : '/api/v1/ops';
}

export const opsApi = {
  instancesRuntime: (scope: 'platform' | 'tenant') =>
    apiQuery<OpsInstancesRuntimePage>(`${opsBase(scope)}/instances-runtime`),
  capacityScheduling: (scope: 'platform' | 'tenant') =>
    apiQuery<OpsCapacitySchedulingPage>(`${opsBase(scope)}/capacity-scheduling`),
  observabilityAlerts: (scope: 'platform' | 'tenant') =>
    apiQuery<OpsObservabilityAlertsPage>(`${opsBase(scope)}/observability-alerts`),
  runtimeEvents: (scope: 'platform' | 'tenant') =>
    apiQuery<OpsRuntimeEventsPage>(`${opsBase(scope)}/runtime-events`),
  recordCapacityAction: (scope: 'platform' | 'tenant', body: OpsActionRequest) =>
    apiCommand<OpsActionResult>(`${opsBase(scope)}/capacity-scheduling/actions`, body),
  recordRuntimeEventAction: (scope: 'platform' | 'tenant', body: OpsActionRequest) =>
    apiCommand<OpsActionResult>(`${opsBase(scope)}/runtime-events/actions`, body)
};

function sandboxBase(scope: 'platform' | 'tenant') {
  return scope === 'platform' ? '/api/center/v1' : '/api/v1';
}

export const sandboxApi = {
  list: (scope: 'platform' | 'tenant', params?: { cursor?: string; limit?: number }) =>
    apiQuery<SandboxFleetPage>(`${sandboxBase(scope)}/sandboxes`, {
      query: asQuery(params)
    }),
  get: (scope: 'platform' | 'tenant', sandboxId: string) =>
    apiQuery<SandboxDetail>(`${sandboxBase(scope)}/sandboxes/detail`, { query: { sandboxId } }),
  diagnose: (scope: 'platform' | 'tenant', sandboxId: string) =>
    apiCommand<SandboxDiagnosticBundle>(`${sandboxBase(scope)}/sandboxes/diagnose`, undefined, {
      query: { sandboxId }
    }),
  previewRepair: (scope: 'platform' | 'tenant', sandboxId: string, scopeName?: string) =>
    apiCommand<SandboxRepairPreview>(`${sandboxBase(scope)}/sandboxes/repair/preview`, undefined, {
      query: { ...asQuery(scopeName ? { scope: scopeName } : undefined), sandboxId }
    }),
  fleetDryRun: (scope: 'platform' | 'tenant', params?: { limit?: number }) =>
    apiCommand<SandboxFleetOperationPlan>(
      `${sandboxBase(scope)}/sandboxes/fleet/dry-run`,
      undefined,
      {
        query: asQuery(params)
      }
    ),
  workspaceStatus: () => apiQuery<WorkspaceSandboxStatus>('/api/self/v1/workspace/sandbox')
};

// ---- Audit ----

export const auditApi = {
  center: (params?: AuditQueryParams) =>
    apiQuery<ListResponse<AuditEntry> & { hasMore: boolean }>('/api/center/v1/audit', {
      query: asQuery(params)
    }),
  tenant: (params?: AuditQueryParams) =>
    apiQuery<ListResponse<AuditEntry> & { hasMore: boolean }>('/api/v1/audit', {
      query: asQuery(params)
    })
};
