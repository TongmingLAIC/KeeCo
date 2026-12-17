import { matchSetupProvider } from '@keeco/contracts/omniroute/match-setup-provider';
import { readsModelDirectoryOnSelection } from '@keeco/contracts/omniroute/model-service-setup';
/** Platform queries shared by hosts. Plugin domain hooks are imported from their owning module. */
import { authSubjectId } from '@keeco/shared/auth/subject';
import { useAssetDisplay } from '@keeco/shared/assetLocalization';
import {
  useMutation,
  useQueries,
  useQuery,
  useQueryClient,
  type QueryClient,
  type UseMutationOptions
} from '@tanstack/react-query';
import { useMemo, useState } from 'react';
import type {
  AccountQuota,
  ApiError,
  APIKeyGovernanceView,
  AppNotificationReadReceipt,
  AppNotificationsResponse,
  AuditEntry,
  AuditQueryParams,
  AuthorizedModel,
  AuthorizedModelAuthoringView,
  AuthorizedModelRevisionView,
  BillingCalibration,
  CatalogView,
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
  DiscoverProviderModelsResponse,
  EnterpriseAuthProvider,
  EnterpriseAuthSettings,
  ExchangeRate,
  ExternalIdentityListResponse,
  FeedbackRecordView,
  GatewayAPIKeyView,
  GatewayLLMContextPage,
  GatewayLLMContextQuery,
  GatewayRequestTrace,
  GatewayRequestTraceList,
  GatewayRequestTraceQuery,
  GatewayRequestTraceStatistics,
  GatewaySecurityPolicyView,
  GlobalTagStatus,
  GlobalTagType,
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
  ObservabilityScope,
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
} from '@keeco/shared/api';
import {
  auditApi,
  authApi,
  billingApi,
  catalogApi,
  catalogDefaultApi,
  channelBindingsApi,
  defaultInitialPasswordApi,
  enterpriseAuthApi,
  feedbackApi,
  gatewayAPIKeysApi,
  gatewaySecurityApi,
  grantsApi,
  identityGovernanceApi,
  loginEventsApi,
  loginHostsApi,
  modelAssetsApi,
  notificationsApi,
  observabilityApi,
  opsApi,
  platformModelSpecsApi,
  providersApi,
  quotaApi,
  runtimeModelPreferenceApi,
  sandboxApi,
  selfMaasCatalogApi,
  selfMaasModelAssetsApi,
  selfMaasProvidersApi,
  selfModelsApi,
  serviceAccountsApi,
  sessionPluginCatalogApi,
  tagsApi,
  tenantsApi,
  usageApi,
  usersApi
} from '@keeco/shared/api';
import { useAuth } from '@keeco/shared/auth/useCurrentUser';
import { useHostFeature } from '@keeco/shared/host/useHostFeature';
import { type ComposerExecutionModel } from '@keeco/shared/hooks/composerModelDiscovery';
import { queryKeys } from '@keeco/shared/hooks/queryKeys';
import { unwrap, type QueryOpts } from '@keeco/shared/hooks/querySupport';

export * from './platformServiceMonitor';
export { queryKeys } from './queryKeys';
export { useModelServiceCatalog } from './modelServices';
export { useRuntimeModes } from './runtimeModes';

interface SelfModelsQueryOpts extends QueryOpts<AuthorizedModel[]> {
  scopeKey?: string;
}

function withFallbackPagination<T>(
  res: ListResponse<T>,
  params?: TableQueryParams
): ListResponse<T> {
  if (res.pagination) return res;
  return {
    data: res.data ?? [],
    pagination: {
      current: params?.page ?? 1,
      pageSize: params?.pageSize ?? res.data?.length ?? 0,
      total: res.total ?? res.data?.length ?? 0
    }
  };
}

// ---- Auth ----

export function useLogin() {
  return useMutation<LoginResponse, ApiError, LoginRequest>({
    mutationFn: (body) => authApi.login(body)
  });
}

/**
 * Current operator identity. Uses center /me (works for both system_admin and
 * tenant_admin since the token encodes the tenant). tolerate401 so an expired
 * token during bootstrap doesn't wipe the session before React can react.
 */
export function useMe(options?: QueryOpts<MeResponse>) {
  return useQuery<MeResponse, ApiError>({
    queryKey: queryKeys.auth.me,
    queryFn: () => authApi.me(),
    staleTime: 60_000,
    retry: false,
    ...options
  });
}

export function useSelfProfile(options?: QueryOpts<MeResponse>) {
  return useQuery<MeResponse, ApiError>({
    queryKey: queryKeys.auth.selfProfile,
    queryFn: () => authApi.selfProfile(),
    staleTime: 60_000,
    retry: false,
    ...options
  });
}

export function useAccountWorkContexts(userId: string | undefined, enabled = true) {
  return useQuery({
    queryKey: ['auth', 'workContexts', userId],
    queryFn: authApi.workContexts,
    enabled: enabled && Boolean(userId),
    retry: false
  });
}

export function useSubmitFeedback(
  options?: UseMutationOptions<FeedbackRecordView, ApiError, SubmitFeedbackRequest>
) {
  const qc = useQueryClient();
  return useMutation<FeedbackRecordView, ApiError, SubmitFeedbackRequest>({
    mutationFn: (body) => feedbackApi.submit(body),
    onSuccess: (...args) => {
      qc.invalidateQueries({ queryKey: queryKeys.feedback.all });
      options?.onSuccess?.(...args);
    },
    ...options
  });
}

// ---- Employee notifications ----

export function useAppNotifications(
  params?: { limit?: number; connectionId?: string },
  options?: QueryOpts<AppNotificationsResponse>
) {
  const { user, status } = useAuth();
  return useQuery<AppNotificationsResponse, ApiError>({
    queryKey: [...queryKeys.notifications.all, user?.kind, authSubjectId(user), params ?? 'latest'],
    queryFn: () => notificationsApi.list(params),
    staleTime: 30_000,
    refetchInterval: 15_000,
    ...options,
    enabled: status === 'authenticated' && !!authSubjectId(user) ? options?.enabled : false
  });
}

export function useMarkAppNotificationRead(
  options?: UseMutationOptions<AppNotificationReadReceipt, ApiError, string>,
  connectionId?: string
) {
  const qc = useQueryClient();
  return useMutation<AppNotificationReadReceipt, ApiError, string>({
    mutationFn: (id) => notificationsApi.markRead(id, connectionId),
    onSuccess: (...args) => {
      qc.invalidateQueries({ queryKey: queryKeys.notifications.all });
      options?.onSuccess?.(...args);
    },
    ...options
  });
}

// ---- Tenants (center) ----

export function useTenants(options?: QueryOpts<TenantDTO[]>) {
  return useQuery<TenantDTO[], ApiError>({
    queryKey: queryKeys.tenants,
    queryFn: async () => unwrap(await tenantsApi.list()),
    ...options
  });
}

export function useTenantsTable(
  params: TableQueryParams & { status?: string; id?: string },
  options?: QueryOpts<ListResponse<TenantDTO>>
) {
  return useQuery<ListResponse<TenantDTO>, ApiError>({
    queryKey: queryKeys.tables.tenants(params),
    queryFn: async () => withFallbackPagination(await tenantsApi.list(params), params),
    placeholderData: (previous) => previous,
    ...options
  });
}

export function useCreateTenant(
  options?: UseMutationOptions<TenantDTO, ApiError, CreateTenantRequest>
) {
  const qc = useQueryClient();
  return useMutation<TenantDTO, ApiError, CreateTenantRequest>({
    mutationFn: (body) => tenantsApi.create(body),
    onSuccess: (...args) => {
      qc.invalidateQueries({ queryKey: queryKeys.tenants });
      qc.invalidateQueries({ queryKey: queryKeys.audit.center });
      options?.onSuccess?.(...args);
    },
    ...options
  });
}

export function useUpdateTenant(
  options?: UseMutationOptions<TenantDTO, ApiError, { id: string; body: UpdateTenantRequest }>
) {
  const qc = useQueryClient();
  return useMutation<TenantDTO, ApiError, { id: string; body: UpdateTenantRequest }>({
    mutationFn: ({ id, body }) => tenantsApi.update(id, body),
    onSuccess: (...args) => {
      qc.invalidateQueries({ queryKey: queryKeys.tenants });
      qc.invalidateQueries({ queryKey: queryKeys.audit.center });
      options?.onSuccess?.(...args);
    },
    ...options
  });
}

type SuspendTenantMutationInput = { id: string; body: SuspendTenantRequest };

export function useSuspendTenant(
  options?: UseMutationOptions<{ id: string; status: string }, ApiError, SuspendTenantMutationInput>
) {
  const qc = useQueryClient();
  return useMutation<{ id: string; status: string }, ApiError, SuspendTenantMutationInput>({
    mutationFn: ({ id, body }) => tenantsApi.suspend(id, body),
    onSuccess: (...args) => {
      qc.invalidateQueries({ queryKey: queryKeys.tenants });
      qc.invalidateQueries({ queryKey: queryKeys.audit.center });
      options?.onSuccess?.(...args);
    },
    ...options
  });
}

export function useCenterTenantGovernanceConfig(
  id: string | null | undefined,
  options?: QueryOpts<TenantGovernanceConfig>
) {
  return useQuery<TenantGovernanceConfig, ApiError>({
    queryKey: queryKeys.tenantGovernanceConfig(id ?? ''),
    queryFn: () => tenantsApi.governanceConfig(id ?? ''),
    enabled: Boolean(id) && (options?.enabled ?? true),
    ...options
  });
}

export function useUpdateCenterTenantGovernanceConfig(
  options?: UseMutationOptions<
    TenantGovernanceConfig,
    ApiError,
    { id: string; body: UpdateTenantGovernanceConfigRequest }
  >
) {
  const qc = useQueryClient();
  return useMutation<
    TenantGovernanceConfig,
    ApiError,
    { id: string; body: UpdateTenantGovernanceConfigRequest }
  >({
    mutationFn: ({ id, body }) => tenantsApi.updateGovernanceConfig(id, body),
    onSuccess: (...args) => {
      const [, variables] = args;
      qc.invalidateQueries({ queryKey: queryKeys.tenantGovernanceConfig(variables.id) });
      qc.invalidateQueries({ queryKey: queryKeys.tenants });
      qc.invalidateQueries({ queryKey: ['tenants', 'table'] });
      options?.onSuccess?.(...args);
    },
    ...options
  });
}

export function useCenterTenantQuota(
  id: string | null | undefined,
  options?: QueryOpts<TenantQuota>
) {
  return useQuery<TenantQuota, ApiError>({
    queryKey: queryKeys.quota.centerTenant(id ?? ''),
    queryFn: () => tenantsApi.quota(id ?? ''),
    enabled: Boolean(id) && (options?.enabled ?? true),
    ...options
  });
}

export function useUpdateCenterTenantQuota(
  options?: UseMutationOptions<
    TenantQuota,
    ApiError,
    { id: string; body: UpdateTenantQuotaRequest }
  >
) {
  const qc = useQueryClient();
  return useMutation<TenantQuota, ApiError, { id: string; body: UpdateTenantQuotaRequest }>({
    mutationFn: ({ id, body }) => tenantsApi.updateQuota(id, body),
    onSuccess: (...args) => {
      const [saved, variables] = args;
      qc.setQueryData(queryKeys.quota.centerTenant(variables.id), saved);
      qc.invalidateQueries({ queryKey: queryKeys.audit.center });
      qc.invalidateQueries({ queryKey: queryKeys.tenants });
      qc.invalidateQueries({ queryKey: ['usage'] });
      options?.onSuccess?.(...args);
    },
    ...options
  });
}

// ---- Users (tenant) ----

export function useMembersGovernance(options?: QueryOpts<MembersGovernanceView>) {
  return useQuery<MembersGovernanceView, ApiError>({
    queryKey: queryKeys.identityGovernance.members,
    queryFn: () => identityGovernanceApi.members(),
    ...options
  });
}

export function useRoleGovernance(options?: QueryOpts<RoleGovernanceView>) {
  return useQuery<RoleGovernanceView, ApiError>({
    queryKey: queryKeys.identityGovernance.roles,
    queryFn: () => identityGovernanceApi.roles(),
    ...options
  });
}

export function useSsoGovernance(options?: QueryOpts<SSOGovernanceView>) {
  return useQuery<SSOGovernanceView, ApiError>({
    queryKey: queryKeys.identityGovernance.sso,
    queryFn: () => identityGovernanceApi.sso(),
    ...options
  });
}

export function useTeams(options?: QueryOpts<TeamGovernanceNode[]>) {
  return useQuery<TeamGovernanceNode[], ApiError>({
    queryKey: queryKeys.identityGovernance.teams,
    queryFn: async () => unwrap(await identityGovernanceApi.teams()),
    ...options
  });
}

export function useUsers(options?: QueryOpts<UserDTO[]>) {
  return useQuery<UserDTO[], ApiError>({
    queryKey: queryKeys.users,
    queryFn: async () => unwrap(await usersApi.list()),
    ...options
  });
}

export function useUsersTable(
  params: TableQueryParams & { status?: string },
  options?: QueryOpts<ListResponse<UserDTO>>
) {
  return useQuery<ListResponse<UserDTO>, ApiError>({
    queryKey: queryKeys.tables.users(params),
    queryFn: async () => withFallbackPagination(await usersApi.list(params), params),
    placeholderData: (previous) => previous,
    ...options
  });
}

export function useLoginEventsTable(
  params: LoginEventQuery,
  options?: QueryOpts<ListResponse<LoginEventDTO>>
) {
  return useQuery<ListResponse<LoginEventDTO>, ApiError>({
    queryKey: queryKeys.loginEvents.list(params),
    queryFn: async () => withFallbackPagination(await loginEventsApi.list(params), params),
    placeholderData: (previous) => previous,
    ...options
  });
}

export function useCreateUser(
  options?: UseMutationOptions<CreateUserResponse, ApiError, CreateUserRequest>
) {
  const qc = useQueryClient();
  return useMutation<CreateUserResponse, ApiError, CreateUserRequest>({
    mutationFn: (body) => usersApi.create(body),
    onSuccess: (...args) => {
      qc.invalidateQueries({ queryKey: queryKeys.users });
      qc.invalidateQueries({ queryKey: queryKeys.defaultInitialPassword });
      options?.onSuccess?.(...args);
    },
    ...options
  });
}

export function useCreateTeam(
  options?: UseMutationOptions<TeamGovernanceNode, ApiError, TeamRequest>
) {
  const qc = useQueryClient();
  return useMutation<TeamGovernanceNode, ApiError, TeamRequest>({
    mutationFn: (body) => identityGovernanceApi.createTeam(body),
    onSuccess: (...args) => {
      qc.invalidateQueries({ queryKey: queryKeys.identityGovernance.members });
      qc.invalidateQueries({ queryKey: queryKeys.identityGovernance.teams });
      options?.onSuccess?.(...args);
    },
    ...options
  });
}

export function useUpdateTeam(
  options?: UseMutationOptions<
    TeamGovernanceNode,
    ApiError,
    { id: string; body: Partial<TeamRequest> }
  >
) {
  const qc = useQueryClient();
  return useMutation<TeamGovernanceNode, ApiError, { id: string; body: Partial<TeamRequest> }>({
    mutationFn: ({ id, body }) => identityGovernanceApi.updateTeam(id, body),
    onSuccess: (...args) => {
      qc.invalidateQueries({ queryKey: queryKeys.identityGovernance.members });
      qc.invalidateQueries({ queryKey: queryKeys.identityGovernance.teams });
      options?.onSuccess?.(...args);
    },
    ...options
  });
}

export function useDeleteTeam(
  options?: UseMutationOptions<{ id: string; status: string }, ApiError, string>
) {
  const qc = useQueryClient();
  return useMutation<{ id: string; status: string }, ApiError, string>({
    mutationFn: (id) => identityGovernanceApi.deleteTeam(id),
    onSuccess: (...args) => {
      qc.invalidateQueries({ queryKey: queryKeys.identityGovernance.members });
      qc.invalidateQueries({ queryKey: queryKeys.identityGovernance.teams });
      options?.onSuccess?.(...args);
    },
    ...options
  });
}

export function useMoveTeamMembers(
  options?: UseMutationOptions<
    { teamId: string; memberCount: number },
    ApiError,
    { teamId: string; body: TeamMembersRequest }
  >
) {
  const qc = useQueryClient();
  return useMutation<
    { teamId: string; memberCount: number },
    ApiError,
    { teamId: string; body: TeamMembersRequest }
  >({
    mutationFn: ({ teamId, body }) => identityGovernanceApi.moveTeamMembers(teamId, body),
    onSuccess: (...args) => {
      qc.invalidateQueries({ queryKey: queryKeys.identityGovernance.members });
      qc.invalidateQueries({ queryKey: queryKeys.identityGovernance.teams });
      qc.invalidateQueries({ queryKey: queryKeys.users });
      options?.onSuccess?.(...args);
    },
    ...options
  });
}

export function useRemoveTeamMember(
  options?: UseMutationOptions<
    { teamId: string; userId: string },
    ApiError,
    { teamId: string; userId: string }
  >
) {
  const qc = useQueryClient();
  return useMutation<
    { teamId: string; userId: string },
    ApiError,
    { teamId: string; userId: string }
  >({
    mutationFn: ({ teamId, userId }) => identityGovernanceApi.removeTeamMember(teamId, userId),
    onSuccess: (...args) => {
      qc.invalidateQueries({ queryKey: queryKeys.identityGovernance.members });
      qc.invalidateQueries({ queryKey: queryKeys.identityGovernance.teams });
      qc.invalidateQueries({ queryKey: queryKeys.users });
      options?.onSuccess?.(...args);
    },
    ...options
  });
}

export function useUserDelivery(
  options?: UseMutationOptions<MemberDeliveryResponse, ApiError, string>
) {
  return useMutation<MemberDeliveryResponse, ApiError, string>({
    mutationFn: (id) => usersApi.delivery(id),
    ...options
  });
}

export function useUpdateUserRoles(
  options?: UseMutationOptions<
    UpdateUserRolesResponse,
    ApiError,
    { id: string; body: UpdateUserRolesRequest }
  >
) {
  const qc = useQueryClient();
  return useMutation<
    UpdateUserRolesResponse,
    ApiError,
    { id: string; body: UpdateUserRolesRequest }
  >({
    mutationFn: ({ id, body }) => usersApi.updateRoles(id, body),
    onSuccess: (...args) => {
      qc.invalidateQueries({ queryKey: queryKeys.users });
      options?.onSuccess?.(...args);
    },
    ...options
  });
}

export function useSuspendUser(
  options?: UseMutationOptions<{ id: string; status: string }, ApiError, string>
) {
  const qc = useQueryClient();
  return useMutation<{ id: string; status: string }, ApiError, string>({
    mutationFn: (id) => usersApi.suspend(id),
    onSuccess: (...args) => {
      qc.invalidateQueries({ queryKey: queryKeys.users });
      qc.invalidateQueries({ queryKey: queryKeys.identityGovernance.members });
      options?.onSuccess?.(...args);
    },
    ...options
  });
}

export function useRestoreUser(
  options?: UseMutationOptions<{ id: string; status: string }, ApiError, string>
) {
  const qc = useQueryClient();
  return useMutation<{ id: string; status: string }, ApiError, string>({
    mutationFn: (id) => usersApi.restore(id),
    onSuccess: (...args) => {
      qc.invalidateQueries({ queryKey: queryKeys.users });
      qc.invalidateQueries({ queryKey: queryKeys.identityGovernance.members });
      options?.onSuccess?.(...args);
    },
    ...options
  });
}

export function useResetUserPassword(
  options?: UseMutationOptions<UserSecurityResult, ApiError, string>
) {
  const qc = useQueryClient();
  return useMutation<UserSecurityResult, ApiError, string>({
    mutationFn: (id) => usersApi.resetPassword(id),
    onSuccess: (...args) => {
      qc.invalidateQueries({ queryKey: queryKeys.users });
      qc.invalidateQueries({ queryKey: queryKeys.loginEvents.all });
      options?.onSuccess?.(...args);
    },
    ...options
  });
}

export function useClearUserLoginFailures(
  options?: UseMutationOptions<{ userId: string; cleared: boolean }, ApiError, string>
) {
  const qc = useQueryClient();
  return useMutation<{ userId: string; cleared: boolean }, ApiError, string>({
    mutationFn: (id) => usersApi.clearLoginFailures(id),
    onSuccess: (...args) => {
      qc.invalidateQueries({ queryKey: queryKeys.users });
      options?.onSuccess?.(...args);
    },
    ...options
  });
}

export function useDeleteUser(
  options?: UseMutationOptions<{ id: string; status: string }, ApiError, string>
) {
  const qc = useQueryClient();
  return useMutation<{ id: string; status: string }, ApiError, string>({
    mutationFn: (id) => usersApi.delete(id),
    onSuccess: (...args) => {
      qc.invalidateQueries({ queryKey: queryKeys.users });
      qc.invalidateQueries({ queryKey: queryKeys.identityGovernance.members });
      options?.onSuccess?.(...args);
    },
    ...options
  });
}

// ---- Tenant settings ----

export function useEnterpriseAuthSettings(options?: QueryOpts<EnterpriseAuthSettings[]>) {
  return useQuery<EnterpriseAuthSettings[], ApiError>({
    queryKey: queryKeys.enterpriseAuth,
    queryFn: async () => unwrap(await enterpriseAuthApi.list()),
    ...options
  });
}

export function useTenantEmailDomains(options?: QueryOpts<string[]>) {
  return useQuery<string[], ApiError>({
    queryKey: queryKeys.tenantEmailDomains,
    queryFn: async () => (await enterpriseAuthApi.listEmailDomains()).domains ?? [],
    ...options
  });
}

export function useReplaceTenantEmailDomains(
  options?: UseMutationOptions<string[], ApiError, string[]>
) {
  const qc = useQueryClient();
  return useMutation<string[], ApiError, string[]>({
    mutationFn: async (domains) =>
      (await enterpriseAuthApi.replaceEmailDomains(domains)).domains ?? [],
    onSuccess: (...args) => {
      qc.invalidateQueries({ queryKey: queryKeys.tenantEmailDomains });
      options?.onSuccess?.(...args);
    },
    ...options
  });
}

export function useDefaultInitialPasswordStatus(options?: QueryOpts<DefaultInitialPasswordStatus>) {
  return useQuery<DefaultInitialPasswordStatus, ApiError>({
    queryKey: queryKeys.defaultInitialPassword,
    queryFn: () => defaultInitialPasswordApi.status(),
    ...options
  });
}

export function useSetDefaultInitialPassword(
  options?: UseMutationOptions<DefaultInitialPasswordStatus, ApiError, { password: string }>
) {
  const qc = useQueryClient();
  return useMutation<DefaultInitialPasswordStatus, ApiError, { password: string }>({
    mutationFn: (body) => defaultInitialPasswordApi.set(body),
    onSuccess: (...args) => {
      qc.invalidateQueries({ queryKey: queryKeys.defaultInitialPassword });
      options?.onSuccess?.(...args);
    },
    ...options
  });
}

export function usePlatformFeishuOAuth(options?: QueryOpts<PlatformEnterpriseOAuthSettings>) {
  return useQuery<PlatformEnterpriseOAuthSettings, ApiError>({
    queryKey: queryKeys.platformFeishuOAuth,
    queryFn: () => enterpriseAuthApi.getPlatformFeishu(),
    ...options
  });
}

export function useUpdatePlatformFeishuOAuth(
  options?: UseMutationOptions<
    PlatformEnterpriseOAuthSettings,
    ApiError,
    UpdatePlatformEnterpriseOAuthRequest
  >
) {
  const qc = useQueryClient();
  return useMutation<
    PlatformEnterpriseOAuthSettings,
    ApiError,
    UpdatePlatformEnterpriseOAuthRequest
  >({
    mutationFn: (body) => enterpriseAuthApi.updatePlatformFeishu(body),
    onSuccess: (...args) => {
      qc.invalidateQueries({ queryKey: queryKeys.platformFeishuOAuth });
      options?.onSuccess?.(...args);
    },
    ...options
  });
}

export function useLoginConfig(options?: QueryOpts<PublicLoginConfig>) {
  return useQuery<PublicLoginConfig, ApiError>({
    queryKey: queryKeys.loginConfig,
    queryFn: () => authApi.getLoginConfig(),
    staleTime: 60_000,
    ...options
  });
}

export function useLoginHosts(options?: QueryOpts<{ items: LoginHost[] }>) {
  return useQuery<{ items: LoginHost[] }, ApiError>({
    queryKey: queryKeys.loginHosts.all,
    queryFn: () => loginHostsApi.list(),
    ...options
  });
}

export function useLoginHost(hostId: string, options?: QueryOpts<LoginHost>) {
  return useQuery<LoginHost, ApiError>({
    queryKey: queryKeys.loginHosts.detail(hostId),
    queryFn: () => loginHostsApi.get(hostId),
    enabled: Boolean(hostId),
    ...options
  });
}

export function useCreateLoginHost(
  options?: UseMutationOptions<LoginHost, ApiError, CreateLoginHostRequest>
) {
  const qc = useQueryClient();
  return useMutation<LoginHost, ApiError, CreateLoginHostRequest>({
    mutationFn: (body) => loginHostsApi.create(body),
    onSuccess: (...args) => {
      qc.invalidateQueries({ queryKey: queryKeys.loginHosts.all });
      options?.onSuccess?.(...args);
    },
    ...options
  });
}

export function useUpdateLoginHost(
  options?: UseMutationOptions<
    LoginHost,
    ApiError,
    { hostId: string; body: UpdateLoginHostRequest }
  >
) {
  const qc = useQueryClient();
  return useMutation<LoginHost, ApiError, { hostId: string; body: UpdateLoginHostRequest }>({
    mutationFn: ({ hostId, body }) => loginHostsApi.update(hostId, body),
    onSuccess: (...args) => {
      const [data] = args;
      qc.invalidateQueries({ queryKey: queryKeys.loginHosts.all });
      qc.setQueryData(queryKeys.loginHosts.detail(data.id), data);
      options?.onSuccess?.(...args);
    },
    ...options
  });
}

export function useLoginHostOAuth(
  hostId: string,
  provider: HostOAuthProvider,
  options?: QueryOpts<HostOAuthSettings>
) {
  return useQuery<HostOAuthSettings, ApiError>({
    queryKey: queryKeys.loginHosts.oauth(hostId, provider),
    queryFn: () => loginHostsApi.getOAuth(hostId, provider),
    enabled: Boolean(hostId),
    ...options
  });
}

export function useMyExternalIdentities(options?: QueryOpts<ExternalIdentityListResponse>) {
  return useQuery<ExternalIdentityListResponse, ApiError>({
    queryKey: ['self', 'external-identities'],
    queryFn: () => authApi.listMyExternalIdentities(),
    ...options
  });
}

export function useUnbindMyExternalIdentity(options?: UseMutationOptions<void, ApiError, string>) {
  const qc = useQueryClient();
  return useMutation<void, ApiError, string>({
    mutationFn: (provider) => authApi.unbindMyExternalIdentity(provider),
    onSuccess: (...args) => {
      qc.invalidateQueries({ queryKey: ['self', 'external-identities'] });
      options?.onSuccess?.(...args);
    },
    ...options
  });
}

export function useIssueChannelBinding(
  options?: UseMutationOptions<
    { provider: string; code: string; expiresInSeconds: number },
    ApiError,
    'wechat' | 'telegram'
  >
) {
  return useMutation<
    { provider: string; code: string; expiresInSeconds: number },
    ApiError,
    'wechat' | 'telegram'
  >({
    mutationFn: (provider) => channelBindingsApi.issue(provider),
    ...options
  });
}

export function useUpdateLoginHostOAuth(
  hostId: string,
  provider: HostOAuthProvider,
  options?: UseMutationOptions<HostOAuthSettings, ApiError, UpdateHostOAuthRequest>
) {
  const qc = useQueryClient();
  return useMutation<HostOAuthSettings, ApiError, UpdateHostOAuthRequest>({
    mutationFn: (body) => loginHostsApi.updateOAuth(hostId, provider, body),
    onSuccess: (data, ...args) => {
      qc.invalidateQueries({ queryKey: queryKeys.loginHosts.oauth(hostId, provider) });
      qc.invalidateQueries({ queryKey: queryKeys.loginHosts.detail(hostId) });
      qc.invalidateQueries({ queryKey: queryKeys.loginHosts.all });
      qc.invalidateQueries({ queryKey: queryKeys.loginConfig });
      options?.onSuccess?.(data, ...args);
    },
    ...options
  });
}

export function useTestSsoProvider(
  options?: UseMutationOptions<SSOTestResult, ApiError, EnterpriseAuthProvider>
) {
  const qc = useQueryClient();
  return useMutation<SSOTestResult, ApiError, EnterpriseAuthProvider>({
    mutationFn: (provider) => identityGovernanceApi.testSso(provider),
    onSuccess: (...args) => {
      qc.invalidateQueries({ queryKey: queryKeys.identityGovernance.sso });
      options?.onSuccess?.(...args);
    },
    ...options
  });
}

export function useSyncSsoDryRun(
  options?: UseMutationOptions<SSOSyncDryRunResult, ApiError, EnterpriseAuthProvider>
) {
  return useMutation<SSOSyncDryRunResult, ApiError, EnterpriseAuthProvider>({
    mutationFn: (provider) => identityGovernanceApi.syncSsoDryRun(provider),
    ...options
  });
}

export function usePreviewOrgSync(
  options?: UseMutationOptions<
    OrgSyncResult,
    ApiError,
    { provider: 'feishu' | 'dingtalk'; strategy?: OrgSyncStrategy; targetTeamId?: string }
  >
) {
  return useMutation<
    OrgSyncResult,
    ApiError,
    { provider: 'feishu' | 'dingtalk'; strategy?: OrgSyncStrategy; targetTeamId?: string }
  >({
    mutationFn: ({ provider, strategy = 'merge', targetTeamId = '' }) =>
      identityGovernanceApi.previewOrgSync(provider, strategy, targetTeamId),
    ...options
  });
}

export function useApplyOrgSync(
  options?: UseMutationOptions<
    OrgSyncResult,
    ApiError,
    {
      provider: 'feishu' | 'dingtalk';
      strategy?: OrgSyncStrategy;
      confirmReplace?: boolean;
      snapshotDigest: string;
      targetTeamId?: string;
    }
  >
) {
  const qc = useQueryClient();
  return useMutation<
    OrgSyncResult,
    ApiError,
    {
      provider: 'feishu' | 'dingtalk';
      strategy?: OrgSyncStrategy;
      confirmReplace?: boolean;
      snapshotDigest: string;
      targetTeamId?: string;
    }
  >({
    mutationFn: ({
      provider,
      strategy = 'merge',
      confirmReplace = false,
      snapshotDigest,
      targetTeamId = ''
    }) =>
      identityGovernanceApi.applyOrgSync(
        provider,
        strategy,
        confirmReplace,
        snapshotDigest,
        targetTeamId
      ),
    ...options,
    onSuccess: (...args) => {
      qc.invalidateQueries({ queryKey: queryKeys.identityGovernance.teams });
      qc.invalidateQueries({ queryKey: queryKeys.users });
      options?.onSuccess?.(...args);
    }
  });
}

export function useImportOrgWorkbook(
  options?: UseMutationOptions<
    OrgSyncResult,
    ApiError,
    {
      file: File;
      apply: boolean;
      strategy?: OrgSyncStrategy;
      confirmReplace?: boolean;
      externalOrgId?: string;
      snapshotDigest?: string;
      targetTeamId?: string;
    }
  >
) {
  const qc = useQueryClient();
  return useMutation<
    OrgSyncResult,
    ApiError,
    {
      file: File;
      apply: boolean;
      strategy?: OrgSyncStrategy;
      confirmReplace?: boolean;
      externalOrgId?: string;
      snapshotDigest?: string;
      targetTeamId?: string;
    }
  >({
    mutationFn: ({
      file,
      apply,
      strategy = 'merge',
      confirmReplace = false,
      externalOrgId = '',
      snapshotDigest = '',
      targetTeamId = ''
    }) =>
      identityGovernanceApi.importOrgWorkbook(
        file,
        apply,
        strategy,
        confirmReplace,
        externalOrgId,
        snapshotDigest,
        targetTeamId
      ),
    ...options,
    onSuccess: (data, ...args) => {
      if (data.mode === 'apply') {
        qc.invalidateQueries({ queryKey: queryKeys.identityGovernance.teams });
        qc.invalidateQueries({ queryKey: queryKeys.users });
      }
      options?.onSuccess?.(data, ...args);
    }
  });
}

export function useRotateSsoCertificate(
  options?: UseMutationOptions<SSOCertificateRotationResult, ApiError, EnterpriseAuthProvider>
) {
  const qc = useQueryClient();
  return useMutation<SSOCertificateRotationResult, ApiError, EnterpriseAuthProvider>({
    mutationFn: (provider) => identityGovernanceApi.rotateSsoCertificate(provider),
    onSuccess: (...args) => {
      qc.invalidateQueries({ queryKey: queryKeys.enterpriseAuth });
      qc.invalidateQueries({ queryKey: queryKeys.identityGovernance.sso });
      options?.onSuccess?.(...args);
    },
    ...options
  });
}

export function useDisableSsoProvider(
  options?: UseMutationOptions<EnterpriseAuthSettings, ApiError, EnterpriseAuthProvider>
) {
  const qc = useQueryClient();
  return useMutation<EnterpriseAuthSettings, ApiError, EnterpriseAuthProvider>({
    mutationFn: (provider) => identityGovernanceApi.disableSso(provider),
    onSuccess: (...args) => {
      qc.invalidateQueries({ queryKey: queryKeys.enterpriseAuth });
      qc.invalidateQueries({ queryKey: queryKeys.identityGovernance.sso });
      options?.onSuccess?.(...args);
    },
    ...options
  });
}

export function useUpdateEnterpriseAuthSettings(
  options?: UseMutationOptions<
    EnterpriseAuthSettings,
    ApiError,
    { provider: EnterpriseAuthProvider; body: UpdateEnterpriseAuthSettingsRequest }
  >
) {
  const qc = useQueryClient();
  return useMutation<
    EnterpriseAuthSettings,
    ApiError,
    { provider: EnterpriseAuthProvider; body: UpdateEnterpriseAuthSettingsRequest }
  >({
    mutationFn: ({ provider, body }) => enterpriseAuthApi.update(provider, body),
    onSuccess: (...args) => {
      qc.invalidateQueries({ queryKey: queryKeys.enterpriseAuth });
      qc.invalidateQueries({ queryKey: queryKeys.identityGovernance.sso });
      options?.onSuccess?.(...args);
    },
    ...options
  });
}

export function useServiceAccountGovernance(options?: QueryOpts<APIKeyGovernanceView>) {
  return useQuery<APIKeyGovernanceView, ApiError>({
    queryKey: queryKeys.serviceAccounts.governance,
    queryFn: () => serviceAccountsApi.governance(),
    ...options
  });
}

export function useGatewaySecurityPolicy(options?: QueryOpts<GatewaySecurityPolicyView>) {
  return useQuery<GatewaySecurityPolicyView, ApiError>({
    queryKey: queryKeys.gatewaySecurity.policy,
    queryFn: () => gatewaySecurityApi.get(),
    ...options
  });
}

export function useUpdateGatewaySecurityPolicy(
  options?: UseMutationOptions<
    GatewaySecurityPolicyView,
    ApiError,
    UpdateGatewaySecurityPolicyRequest
  >
) {
  const qc = useQueryClient();
  return useMutation<GatewaySecurityPolicyView, ApiError, UpdateGatewaySecurityPolicyRequest>({
    ...options,
    mutationFn: (body) => gatewaySecurityApi.update(body),
    onSuccess: (...args) => {
      qc.setQueryData(queryKeys.gatewaySecurity.policy, args[0]);
      void qc.invalidateQueries({ queryKey: queryKeys.gatewaySecurity.policy });
      return options?.onSuccess?.(...args);
    }
  });
}

export function useCreateServiceAccount(
  options?: UseMutationOptions<ServiceAccountView, ApiError, UpsertServiceAccountRequest>
) {
  const qc = useQueryClient();
  return useMutation<ServiceAccountView, ApiError, UpsertServiceAccountRequest>({
    mutationFn: (body) => serviceAccountsApi.create(body),
    onSuccess: (...args) => {
      qc.invalidateQueries({ queryKey: queryKeys.serviceAccounts.governance });
      options?.onSuccess?.(...args);
    },
    ...options
  });
}

export function useUpdateServiceAccount(
  options?: UseMutationOptions<
    ServiceAccountView,
    ApiError,
    { id: string; body: UpsertServiceAccountRequest }
  >
) {
  const qc = useQueryClient();
  return useMutation<
    ServiceAccountView,
    ApiError,
    { id: string; body: UpsertServiceAccountRequest }
  >({
    mutationFn: ({ id, body }) => serviceAccountsApi.update(id, body),
    onSuccess: (...args) => {
      qc.invalidateQueries({ queryKey: queryKeys.serviceAccounts.governance });
      options?.onSuccess?.(...args);
    },
    ...options
  });
}

export function useCreateServiceAccountKey(
  options?: UseMutationOptions<
    TenantAPIKeyCreatedResponse,
    ApiError,
    { serviceAccountId: string; body: CreateTenantAPIKeyRequest }
  >
) {
  const qc = useQueryClient();
  return useMutation<
    TenantAPIKeyCreatedResponse,
    ApiError,
    { serviceAccountId: string; body: CreateTenantAPIKeyRequest }
  >({
    mutationFn: ({ serviceAccountId, body }) =>
      serviceAccountsApi.createKey(serviceAccountId, body),
    onSuccess: (...args) => {
      qc.invalidateQueries({ queryKey: queryKeys.serviceAccounts.governance });
      options?.onSuccess?.(...args);
    },
    ...options
  });
}

export function useRotateServiceAccountKey(
  options?: UseMutationOptions<
    TenantAPIKeyCreatedResponse,
    ApiError,
    { id: string; body?: RotateTenantAPIKeyRequest }
  >
) {
  const qc = useQueryClient();
  return useMutation<
    TenantAPIKeyCreatedResponse,
    ApiError,
    { id: string; body?: RotateTenantAPIKeyRequest }
  >({
    mutationFn: ({ id, body }) => serviceAccountsApi.rotateKey(id, body ?? {}),
    onSuccess: (...args) => {
      qc.invalidateQueries({ queryKey: queryKeys.serviceAccounts.governance });
      options?.onSuccess?.(...args);
    },
    ...options
  });
}

export function useRevokeServiceAccountKey(
  options?: UseMutationOptions<TenantAPIKeyView, ApiError, string>
) {
  const qc = useQueryClient();
  return useMutation<TenantAPIKeyView, ApiError, string>({
    mutationFn: (id) => serviceAccountsApi.revokeKey(id),
    onSuccess: (...args) => {
      qc.invalidateQueries({ queryKey: queryKeys.serviceAccounts.governance });
      options?.onSuccess?.(...args);
    },
    ...options
  });
}

// ---- Providers ----

export function useModelSpecs(options?: QueryOpts<ModelSpecView[]>) {
  return useQuery<ModelSpecView[], ApiError>({
    queryKey: queryKeys.modelAssets.models,
    queryFn: async () => unwrap(await modelAssetsApi.listModels()),
    staleTime: 5 * 60_000,
    ...options
  });
}

export function usePlatformModelSpecs(options?: QueryOpts<ModelSpecView[]>) {
  return useQuery<ModelSpecView[], ApiError>({
    queryKey: queryKeys.platformModelSpecs.all,
    queryFn: async () => unwrap(await platformModelSpecsApi.list()),
    refetchOnMount: 'always',
    refetchOnWindowFocus: 'always',
    ...options
  });
}

export function useCreatePlatformModelSpec(
  options?: UseMutationOptions<ModelSpecView, ApiError, UpsertModelSpecRequest>
) {
  const qc = useQueryClient();
  return useMutation<ModelSpecView, ApiError, UpsertModelSpecRequest>({
    mutationFn: (body) => platformModelSpecsApi.create(body),
    onSuccess: (...args) => {
      invalidateModelSpecQueries(qc);
      options?.onSuccess?.(...args);
    },
    ...options
  });
}

export function useUpdatePlatformModelSpec(
  options?: UseMutationOptions<
    ModelSpecView,
    ApiError,
    { id: string; body: UpsertModelSpecRequest }
  >
) {
  const qc = useQueryClient();
  return useMutation<ModelSpecView, ApiError, { id: string; body: UpsertModelSpecRequest }>({
    mutationFn: ({ id, body }) => platformModelSpecsApi.update(id, body),
    onSuccess: (...args) => {
      invalidateModelSpecQueries(qc);
      options?.onSuccess?.(...args);
    },
    ...options
  });
}

export function useDeletePlatformModelSpec(
  options?: UseMutationOptions<{ id: string; status: string }, ApiError, string>
) {
  const qc = useQueryClient();
  return useMutation<{ id: string; status: string }, ApiError, string>({
    mutationFn: (id) => platformModelSpecsApi.delete(id),
    onSuccess: (...args) => {
      invalidateModelSpecQueries(qc);
      options?.onSuccess?.(...args);
    },
    ...options
  });
}

function invalidateModelSpecQueries(queryClient: QueryClient) {
  queryClient.invalidateQueries({ queryKey: queryKeys.platformModelSpecs.all });
  queryClient.invalidateQueries({ queryKey: queryKeys.modelAssets.models });
  queryClient.invalidateQueries({ queryKey: queryKeys.selfMaas.modelSpecs });
}

export function useProtocolSpecs(options?: QueryOpts<ProtocolSpecView[]>) {
  return useQuery<ProtocolSpecView[], ApiError>({
    queryKey: queryKeys.modelAssets.protocols,
    queryFn: async () => unwrap(await modelAssetsApi.listProtocols()),
    staleTime: 5 * 60_000,
    ...options
  });
}

export function useProviders(options?: QueryOpts<ProviderView[]>) {
  return useQuery<ProviderView[], ApiError>({
    queryKey: queryKeys.providers,
    queryFn: async () => unwrap(await providersApi.list()),
    ...options
  });
}

export function useProvidersTable(
  params: TableQueryParams & { kind?: ProviderView['kind']; status?: string },
  options?: QueryOpts<ListResponse<ProviderView>>
) {
  return useQuery<ListResponse<ProviderView>, ApiError>({
    queryKey: queryKeys.tables.providers(params),
    queryFn: async () => withFallbackPagination(await providersApi.list(params), params),
    placeholderData: (previous) => previous,
    ...options
  });
}

export function useCreateProvider(
  options?: UseMutationOptions<ProviderView, ApiError, CreateProviderRequest>
) {
  const qc = useQueryClient();
  return useMutation<ProviderView, ApiError, CreateProviderRequest>({
    gcTime: 0,
    networkMode: 'always',
    retry: false,
    mutationFn: (body) => providersApi.create(body),
    onSuccess: (...args) => {
      qc.invalidateQueries({ queryKey: queryKeys.providers });
      options?.onSuccess?.(...args);
    },
    ...options
  });
}

export function useUpdateProvider(
  options?: UseMutationOptions<ProviderView, ApiError, { id: string; body: UpdateProviderRequest }>
) {
  const qc = useQueryClient();
  return useMutation<ProviderView, ApiError, { id: string; body: UpdateProviderRequest }>({
    gcTime: 0,
    networkMode: 'always',
    retry: false,
    mutationFn: ({ id, body }) => providersApi.update(id, body),
    onSuccess: (...args) => {
      qc.invalidateQueries({ queryKey: queryKeys.providers });
      qc.invalidateQueries({ queryKey: queryKeys.catalog });
      qc.invalidateQueries({ queryKey: queryKeys.selfModels });
      options?.onSuccess?.(...args);
    },
    ...options
  });
}

export function useDeleteProvider(
  options?: UseMutationOptions<{ id: string; status: string }, ApiError, string>
) {
  const qc = useQueryClient();
  return useMutation<{ id: string; status: string }, ApiError, string>({
    mutationFn: (id) => providersApi.delete(id),
    onSuccess: (...args) => {
      qc.invalidateQueries({ queryKey: queryKeys.providers });
      qc.invalidateQueries({ queryKey: queryKeys.catalog });
      qc.invalidateQueries({ queryKey: queryKeys.grants });
      qc.invalidateQueries({ queryKey: queryKeys.selfModels });
      options?.onSuccess?.(...args);
    },
    ...options
  });
}

export function useProviderProtocolChecks(
  providerId: string | undefined,
  options?: QueryOpts<ProviderProtocolCheckEvidence[]>
) {
  return useQuery<ProviderProtocolCheckEvidence[], ApiError>({
    queryKey: queryKeys.providerProtocolChecks(providerId ?? ''),
    queryFn: async () => unwrap(await providersApi.listProtocolChecks(providerId as string)),
    enabled: Boolean(providerId),
    ...options
  });
}

export function useCheckProviderProtocol(
  options?: UseMutationOptions<
    ProviderProtocolCheckResult,
    ApiError,
    { providerId: string; protocol: ModelProtocol }
  >
) {
  const qc = useQueryClient();
  return useMutation<
    ProviderProtocolCheckResult,
    ApiError,
    { providerId: string; protocol: ModelProtocol }
  >({
    ...options,
    mutationFn: ({ providerId, protocol }) => providersApi.checkProtocol(providerId, protocol),
    onSuccess: (...args) => {
      qc.invalidateQueries({
        queryKey: queryKeys.providerProtocolChecks(args[1].providerId)
      });
      options?.onSuccess?.(...args);
    }
  });
}

export function useCheckProviderModels(
  options?: UseMutationOptions<DiscoverProviderModelsResponse, ApiError, string>
) {
  return useMutation<DiscoverProviderModelsResponse, ApiError, string>({
    mutationFn: (providerId) => providersApi.checkModels(providerId),
    ...options
  });
}

// ---- Catalog ----

export function useCatalog(options?: QueryOpts<CatalogView[]>) {
  const displayAsset = useAssetDisplay();
  return useQuery<CatalogView[], ApiError>({
    queryKey: queryKeys.catalog,
    queryFn: async () => unwrap(await catalogApi.list()),
    select: (data) => data.map(displayAsset),
    ...options
  });
}

export function useGrantedCatalogModel(tenantId: string, modelId: string, enabled: boolean) {
  const displayAsset = useAssetDisplay();
  return useQuery<CatalogView | null, ApiError>({
    queryKey: [...queryKeys.catalog, 'granted-detail', tenantId, modelId],
    queryFn: async () => {
      const model = await catalogApi.grantedDetail(modelId);
      return model.id === modelId && model.tenantId === tenantId && model.ownerUserId === null
        ? model
        : null;
    },
    select: (model) => model && displayAsset(model),
    enabled: enabled && Boolean(tenantId && modelId),
    retry: false
  });
}

export function useCatalogTable(
  params: TableQueryParams & { providerId?: string; status?: string; modelSource?: string },
  options?: QueryOpts<ListResponse<CatalogView>>
) {
  const displayAsset = useAssetDisplay();
  return useQuery<ListResponse<CatalogView>, ApiError>({
    queryKey: queryKeys.tables.catalog(params),
    queryFn: async () => withFallbackPagination(await catalogApi.list(params), params),
    select: (response) => ({ ...response, data: response.data.map(displayAsset) }),
    placeholderData: (previous) => previous,
    ...options
  });
}

export function useCreateCatalog(
  options?: UseMutationOptions<CatalogView, ApiError, CreateCatalogRequest>
) {
  const qc = useQueryClient();
  return useMutation<CatalogView, ApiError, CreateCatalogRequest>({
    mutationFn: (body) => catalogApi.create(body),
    onSuccess: (...args) => {
      qc.invalidateQueries({ queryKey: queryKeys.catalog });
      options?.onSuccess?.(...args);
    },
    ...options
  });
}

export function useUpdateCatalog(
  options?: UseMutationOptions<CatalogView, ApiError, { id: string; body: UpdateCatalogRequest }>
) {
  const qc = useQueryClient();
  return useMutation<CatalogView, ApiError, { id: string; body: UpdateCatalogRequest }>({
    mutationFn: ({ id, body }) => catalogApi.update(id, body),
    onSuccess: (...args) => {
      qc.invalidateQueries({ queryKey: queryKeys.catalog });
      qc.invalidateQueries({ queryKey: queryKeys.selfModels });
      options?.onSuccess?.(...args);
    },
    ...options
  });
}

export function useDeleteCatalog(
  options?: UseMutationOptions<{ id: string; status: string }, ApiError, string>
) {
  const qc = useQueryClient();
  return useMutation<{ id: string; status: string }, ApiError, string>({
    mutationFn: (id) => catalogApi.delete(id),
    onSuccess: (...args) => {
      qc.invalidateQueries({ queryKey: queryKeys.catalog });
      qc.invalidateQueries({ queryKey: queryKeys.grants });
      qc.invalidateQueries({ queryKey: queryKeys.selfModels });
      options?.onSuccess?.(...args);
    },
    ...options
  });
}

export function useProviderRoutes(catalogId?: string, options?: QueryOpts<ProviderRouteView[]>) {
  return useQuery<ProviderRouteView[], ApiError>({
    queryKey: queryKeys.providerRoutes.forCatalog(catalogId ?? 'none'),
    queryFn: async () => unwrap(await catalogApi.listRoutes(catalogId ?? '')),
    enabled: Boolean(catalogId),
    retry: false,
    ...options
  });
}

export function useCreateProviderRoute(
  catalogId: string,
  options?: UseMutationOptions<ProviderRouteView, ApiError, ProviderRouteMutationRequest>
) {
  const qc = useQueryClient();
  return useMutation<ProviderRouteView, ApiError, ProviderRouteMutationRequest>({
    mutationFn: (body) => catalogApi.createRoute(catalogId, body),
    onSuccess: (...args) => {
      qc.invalidateQueries({ queryKey: queryKeys.providerRoutes.forCatalog(catalogId) });
      options?.onSuccess?.(...args);
    },
    ...options
  });
}

export function useUpdateProviderRoute(
  catalogId: string,
  options?: UseMutationOptions<
    ProviderRouteView,
    ApiError,
    { routeId: string; body: ProviderRouteMutationRequest }
  >
) {
  const qc = useQueryClient();
  return useMutation<
    ProviderRouteView,
    ApiError,
    { routeId: string; body: ProviderRouteMutationRequest }
  >({
    mutationFn: ({ routeId, body }) => catalogApi.updateRoute(routeId, body),
    onSuccess: (...args) => {
      qc.invalidateQueries({ queryKey: queryKeys.providerRoutes.forCatalog(catalogId) });
      options?.onSuccess?.(...args);
    },
    ...options
  });
}

export function useDeleteProviderRoute(
  catalogId: string,
  options?: UseMutationOptions<void, ApiError, string>
) {
  const qc = useQueryClient();
  return useMutation<void, ApiError, string>({
    mutationFn: (routeId) => catalogApi.deleteRoute(routeId),
    onSuccess: (...args) => {
      qc.invalidateQueries({ queryKey: queryKeys.providerRoutes.forCatalog(catalogId) });
      options?.onSuccess?.(...args);
    },
    ...options
  });
}

export function useProtocolRouteGraph(catalogId?: string, options?: QueryOpts<ProtocolRouteGraph>) {
  return useQuery<ProtocolRouteGraph, ApiError>({
    queryKey: queryKeys.protocolRouteGraph.forCatalog(catalogId ?? 'none'),
    queryFn: async () => catalogApi.getProtocolRouteGraph(catalogId ?? ''),
    enabled: Boolean(catalogId),
    retry: false,
    ...options
  });
}

export function useUpdateProtocolRouteGraph(
  catalogId: string,
  options?: UseMutationOptions<ProtocolRouteGraph, ApiError, ProtocolRouteGraph>
) {
  const qc = useQueryClient();
  return useMutation<ProtocolRouteGraph, ApiError, ProtocolRouteGraph>({
    mutationFn: (body) => catalogApi.putProtocolRouteGraph(catalogId, body),
    onSuccess: (...args) => {
      qc.setQueryData(queryKeys.protocolRouteGraph.forCatalog(catalogId), args[0]);
      qc.invalidateQueries({ queryKey: queryKeys.protocolRouteGraph.forCatalog(catalogId) });
      options?.onSuccess?.(...args);
    },
    ...options
  });
}

export function useVerifyProtocolRouteGraph(
  catalogId: string,
  options?: UseMutationOptions<
    ProtocolRouteGraphVerifyResult,
    ApiError,
    ProtocolRouteGraph | undefined
  >
) {
  return useMutation<ProtocolRouteGraphVerifyResult, ApiError, ProtocolRouteGraph | undefined>({
    mutationFn: (body) => catalogApi.verifyProtocolRouteGraph(catalogId, body),
    ...options
  });
}

export function useSelfProtocolRouteGraph(
  modelId?: string,
  options?: QueryOpts<ProtocolRouteGraph>
) {
  return useQuery<ProtocolRouteGraph, ApiError>({
    queryKey: queryKeys.protocolRouteGraph.self(modelId ?? 'none'),
    queryFn: async () => selfModelsApi.getProtocolRouteGraph(modelId ?? ''),
    enabled: Boolean(modelId),
    retry: false,
    ...options
  });
}

// ---- Global tags ----

export function useGlobalTags(
  params?: TableQueryParams & { type?: GlobalTagType; status?: GlobalTagStatus },
  options?: QueryOpts<GlobalTagView[]>
) {
  const displayAsset = useAssetDisplay();
  return useQuery<GlobalTagView[], ApiError>({
    select: (data) => data.map(displayAsset),
    queryKey: queryKeys.tags.list(params),
    queryFn: async () => unwrap(await tagsApi.list(params)),
    staleTime: 60_000,
    ...options
  });
}

export function useGlobalTagsTable(
  params: GlobalTagQuery,
  options?: QueryOpts<GlobalTagsResponse>
) {
  const displayAsset = useAssetDisplay();
  return useQuery<GlobalTagsResponse, ApiError>({
    select: (data) => ({ ...data, data: data.data.map(displayAsset) }),
    queryKey: queryKeys.tables.tags(params),
    queryFn: async () => {
      const result = await tagsApi.list(params);
      return { ...result, ...withFallbackPagination(result, params) };
    },
    placeholderData: (previous) => previous,
    ...options
  });
}

export function useCreateGlobalTag(
  options?: UseMutationOptions<GlobalTagView, ApiError, CreateGlobalTagRequest>
) {
  const qc = useQueryClient();
  return useMutation<GlobalTagView, ApiError, CreateGlobalTagRequest>({
    mutationFn: (body) => tagsApi.create(body),
    onSuccess: (...args) => {
      qc.invalidateQueries({ queryKey: queryKeys.tags.all });
      options?.onSuccess?.(...args);
    },
    ...options
  });
}

export function useUpdateGlobalTag(
  options?: UseMutationOptions<
    GlobalTagView,
    ApiError,
    { id: string; body: UpdateGlobalTagRequest }
  >
) {
  const qc = useQueryClient();
  return useMutation<GlobalTagView, ApiError, { id: string; body: UpdateGlobalTagRequest }>({
    mutationFn: ({ id, body }) => tagsApi.update(id, body),
    onSuccess: (...args) => {
      qc.invalidateQueries({ queryKey: queryKeys.tags.all });
      options?.onSuccess?.(...args);
    },
    ...options
  });
}

export function useDeleteGlobalTag(
  options?: UseMutationOptions<{ id: string; status: string }, ApiError, string>
) {
  const qc = useQueryClient();
  return useMutation<{ id: string; status: string }, ApiError, string>({
    mutationFn: (id) => tagsApi.delete(id),
    onSuccess: (...args) => {
      qc.invalidateQueries({ queryKey: queryKeys.tags.all });
      options?.onSuccess?.(...args);
    },
    ...options
  });
}

// ---- Self MaaS personal resources ----

export function useSelfMaasModelSpecs(options?: QueryOpts<ModelSpecView[]>) {
  const available = useHostFeature('communityModelHub');
  return useQuery<ModelSpecView[], ApiError>({
    queryKey: queryKeys.selfMaas.modelSpecs,
    queryFn: async () => unwrap(await selfMaasModelAssetsApi.listModels()),
    staleTime: 5 * 60_000,
    ...options,
    enabled: available && options?.enabled !== false
  });
}

export function useSelfMaasProtocolSpecs(options?: QueryOpts<ProtocolSpecView[]>) {
  const available = useHostFeature('communityModelHub');
  return useQuery<ProtocolSpecView[], ApiError>({
    queryKey: queryKeys.selfMaas.protocolSpecs,
    queryFn: async () => unwrap(await selfMaasModelAssetsApi.listProtocols()),
    staleTime: 5 * 60_000,
    ...options,
    enabled: available && options?.enabled !== false
  });
}

export function useSelfMaasProviders(options?: QueryOpts<SelfMaasProviderView[]>) {
  return useQuery<SelfMaasProviderView[], ApiError>({
    queryKey: queryKeys.selfMaas.providers,
    queryFn: async () => unwrap(await selfMaasProvidersApi.list()),
    ...options
  });
}

export function useCreateSelfMaasProvider(
  options?: UseMutationOptions<SelfMaasProviderView, ApiError, CreateProviderRequest>
) {
  const qc = useQueryClient();
  return useMutation<SelfMaasProviderView, ApiError, CreateProviderRequest>({
    gcTime: 0,
    networkMode: 'always',
    retry: false,
    mutationFn: (body) => selfMaasProvidersApi.create(body),
    onSuccess: (...args) => {
      qc.invalidateQueries({ queryKey: queryKeys.selfMaas.providers });
      qc.invalidateQueries({ queryKey: queryKeys.selfMaas.models });
      qc.invalidateQueries({ queryKey: queryKeys.selfModels });
      options?.onSuccess?.(...args);
    },
    ...options
  });
}

export function useUpdateSelfMaasProvider(
  options?: UseMutationOptions<
    SelfMaasProviderView,
    ApiError,
    { id: string; body: UpdateProviderRequest }
  >
) {
  const qc = useQueryClient();
  return useMutation<SelfMaasProviderView, ApiError, { id: string; body: UpdateProviderRequest }>({
    gcTime: 0,
    networkMode: 'always',
    retry: false,
    mutationFn: ({ id, body }) => selfMaasProvidersApi.update(id, body),
    onSuccess: (...args) => {
      qc.invalidateQueries({ queryKey: queryKeys.selfMaas.providers });
      qc.invalidateQueries({ queryKey: queryKeys.selfMaas.models });
      qc.invalidateQueries({ queryKey: queryKeys.selfModels });
      options?.onSuccess?.(...args);
    },
    ...options
  });
}

export function useDeleteSelfMaasProvider(
  options?: UseMutationOptions<{ id: string; status: string }, ApiError, string>
) {
  const qc = useQueryClient();
  return useMutation<{ id: string; status: string }, ApiError, string>({
    mutationFn: (id) => selfMaasProvidersApi.delete(id),
    onSuccess: (...args) => {
      qc.invalidateQueries({ queryKey: queryKeys.selfMaas.all });
      qc.invalidateQueries({ queryKey: queryKeys.selfModels });
      options?.onSuccess?.(...args);
    },
    ...options
  });
}

export function useSelfMaasModels(options?: QueryOpts<SelfMaasCatalogView[]>) {
  const displayAsset = useAssetDisplay();
  return useQuery<SelfMaasCatalogView[], ApiError>({
    queryKey: queryKeys.selfMaas.models,
    queryFn: async () => unwrap(await selfMaasCatalogApi.list()),
    select: (data) => data.map(displayAsset),
    ...options
  });
}

export function useCreateSelfMaasModel(
  options?: UseMutationOptions<SelfMaasCatalogView, ApiError, CreateCatalogRequest>
) {
  const qc = useQueryClient();
  return useMutation<SelfMaasCatalogView, ApiError, CreateCatalogRequest>({
    mutationFn: (body) => selfMaasCatalogApi.create(body),
    onSuccess: (...args) => {
      qc.invalidateQueries({ queryKey: queryKeys.selfMaas.models });
      qc.invalidateQueries({ queryKey: queryKeys.selfModels });
      options?.onSuccess?.(...args);
    },
    ...options
  });
}

export function useUpdateSelfMaasModel(
  options?: UseMutationOptions<
    SelfMaasCatalogView,
    ApiError,
    { id: string; body: UpdateCatalogRequest }
  >
) {
  const qc = useQueryClient();
  return useMutation<SelfMaasCatalogView, ApiError, { id: string; body: UpdateCatalogRequest }>({
    mutationFn: ({ id, body }) => selfMaasCatalogApi.update(id, body),
    onSuccess: (...args) => {
      qc.invalidateQueries({ queryKey: queryKeys.selfMaas.models });
      qc.invalidateQueries({ queryKey: queryKeys.selfModels });
      options?.onSuccess?.(...args);
    },
    ...options
  });
}

export function useDeleteSelfMaasModel(
  options?: UseMutationOptions<{ id: string; status: string }, ApiError, string>
) {
  const qc = useQueryClient();
  return useMutation<{ id: string; status: string }, ApiError, string>({
    mutationFn: (id) => selfMaasCatalogApi.delete(id),
    onSuccess: (...args) => {
      qc.invalidateQueries({ queryKey: queryKeys.selfMaas.models });
      qc.invalidateQueries({ queryKey: queryKeys.selfModels });
      options?.onSuccess?.(...args);
    },
    ...options
  });
}

// ---- Grants ----

export function useGrants(options?: QueryOpts<GrantView[]>) {
  return useQuery<GrantView[], ApiError>({
    queryKey: queryKeys.grants,
    queryFn: async () => unwrap(await grantsApi.list()),
    ...options
  });
}

export function useCreateGrant(
  options?: UseMutationOptions<GrantView, ApiError, CreateGrantRequest>
) {
  const qc = useQueryClient();
  return useMutation<GrantView, ApiError, CreateGrantRequest>({
    mutationFn: (body) => grantsApi.create(body),
    onSuccess: (...args) => {
      qc.invalidateQueries({ queryKey: queryKeys.grants });
      qc.invalidateQueries({ queryKey: queryKeys.selfModels });
      options?.onSuccess?.(...args);
    },
    ...options
  });
}

export function useDeleteGrant(
  options?: UseMutationOptions<{ id: string; status: string }, ApiError, string>
) {
  const qc = useQueryClient();
  return useMutation<{ id: string; status: string }, ApiError, string>({
    mutationFn: (id) => grantsApi.delete(id),
    onSuccess: (...args) => {
      qc.invalidateQueries({ queryKey: queryKeys.grants });
      qc.invalidateQueries({ queryKey: queryKeys.selfModels });
      options?.onSuccess?.(...args);
    },
    ...options
  });
}

// ---- Self authorized models ----

export function useSelfModels(options?: SelfModelsQueryOpts & { allOperations?: boolean }) {
  const { scopeKey, allOperations = false, ...queryOptions } = options ?? {};
  const displayAsset = useAssetDisplay();
  return useQuery<AuthorizedModel[], ApiError>({
    queryKey: [
      ...queryKeys.selfModels,
      ...(scopeKey ? [scopeKey] : []),
      ...(allOperations ? ['all-operations'] : [])
    ],
    queryFn: async () =>
      unwrap(await (allOperations ? selfModelsApi.listCatalog() : selfModelsApi.list())),
    select: (data) => data.map(displayAsset),
    ...queryOptions
  });
}

/** Chat uses current protocol readiness without loading billing price tiers. */
export function useSelfExecutionModels(
  options?: SelfModelsQueryOpts & { includePersonalProviders?: boolean; selectedModelId?: string }
) {
  const {
    scopeKey,
    includePersonalProviders = false,
    selectedModelId,
    ...queryOptions
  } = options ?? {};
  const displayAsset = useAssetDisplay();
  const directory = useQuery<AuthorizedModel[], ApiError>({
    queryKey: [...queryKeys.selfModels, 'execution', ...(scopeKey ? [scopeKey] : [])],
    queryFn: async () => unwrap(await selfModelsApi.listExecution()),
    staleTime: 30_000,
    refetchInterval: 30_000,
    ...queryOptions
  });
  const enabled = includePersonalProviders && queryOptions.enabled !== false;
  const providers = useQuery<SelfMaasProviderView[], ApiError>({
    queryKey: [...queryKeys.selfMaas.providers, 'composer', scopeKey ?? ''],
    queryFn: async () => unwrap(await selfMaasProvidersApi.list()),
    enabled
  });
  // Resolve saved catalog IDs as soon as a composer restores its selection.
  // This is a local catalog read; upstream discovery remains opt-in per provider.
  const selectedCatalog = useQuery<SelfMaasCatalogView[], ApiError>({
    queryKey: [...queryKeys.selfMaas.models, 'composer-selection', scopeKey ?? ''],
    queryFn: async () => unwrap(await selfMaasCatalogApi.list()),
    enabled:
      enabled &&
      Boolean(
        selectedModelId && selectedModelId !== 'auto' && !selectedModelId.startsWith('personal/')
      ),
    staleTime: 60_000
  });
  const qc = useQueryClient();
  const [requestedProviders, setRequestedProviders] = useState<string[]>([]);
  const providerQueryKey = (id: string) => [
    ...queryKeys.selfMaas.models,
    'composer',
    scopeKey ?? '',
    id
  ];
  const personalQueries = useQueries({
    queries: requestedProviders.map((providerId) => ({
      queryKey: providerQueryKey(providerId),
      // The personal catalog endpoint currently returns all owned models.
      // Keep a provider-scoped cache and filter before exposing selectable models.
      queryFn: async () => {
        const provider = providers.data?.find((item) => item.id === providerId);
        const protocol = matchSetupProvider(provider?.baseUrl)?.protocol;
        const canDiscover =
          provider?.status === 'active' &&
          provider.credentialStatus === 'ok' &&
          readsModelDirectoryOnSelection(provider.baseUrl, protocol);
        const [catalog, discovery] = await Promise.allSettled([
          selfMaasCatalogApi.list(),
          canDiscover
            ? selfMaasProvidersApi.discoverModels(providerId, protocol)
            : Promise.resolve({ data: [] })
        ]);
        if (catalog.status === 'rejected' && (!canDiscover || discovery.status === 'rejected'))
          throw catalog.reason;
        return {
          models:
            catalog.status === 'fulfilled'
              ? unwrap(catalog.value).filter((model) => model.providerId === providerId)
              : [],
          discovered: discovery.status === 'fulfilled' ? (discovery.value.data ?? []) : [],
          warning:
            discovery.status === 'rejected'
              ? '供应商模型发现失败，可点击供应商重试；已添加的模型仍可使用。'
              : undefined
        };
      },
      enabled: enabled && Boolean(providers.data?.some((provider) => provider.id === providerId)),
      staleTime: 60_000
    })),
    combine: (results) =>
      results.map((result) => ({
        data: result.data,
        isSuccess: result.isSuccess,
        isFetching: result.isFetching,
        isError: result.isError
      }))
  });
  const personalProviders = enabled
    ? (providers.data ?? []).map((provider) => {
        const query = personalQueries[requestedProviders.indexOf(provider.id)];
        return {
          id: provider.id,
          name: provider.name,
          alias: provider.alias,
          providerKey: provider.providerKey,
          personal: true,
          modelOrigin: provider.modelOrigin,
          modelsLoaded: query?.isSuccess ?? false,
          loading: Boolean(query?.isFetching),
          error: query?.isError ? '个人模型加载失败，请重试' : undefined,
          warning: query?.data?.warning
        };
      })
    : [];
  const data = useMemo(() => {
    const merged = new Map<string, ComposerExecutionModel>();
    const loadedProviders = new Set(
      enabled ? requestedProviders.filter((_, index) => personalQueries[index]?.isSuccess) : []
    );
    for (const model of directory.data ?? []) {
      if (!model.modelId.startsWith('connected/') && loadedProviders.has(model.providerId))
        continue;
      // Connected resources use the scoped execution reference. Local rows carry
      // a catalog entity ID which is also the stored default and restored selection.
      const catalogId =
        model.modelCatalogId ?? (model.modelId.startsWith('connected/') ? undefined : model.id);
      merged.set(catalogId || model.modelId, {
        ...model,
        ...(catalogId ? { modelCatalogId: catalogId } : {})
      });
    }
    for (const model of enabled ? (selectedCatalog.data ?? []) : []) {
      const provider = providers.data?.find((item) => item.id === model.providerId);
      // A switched-off model is not usable and does not belong in the picker.
      if (!provider || loadedProviders.has(provider.id) || model.status === 'disabled') continue;
      merged.set(model.id, {
        ...directory.data?.find(
          (item) =>
            (item.modelCatalogId ?? item.id) === model.id && !item.modelId.startsWith('connected/')
        ),
        ...model,
        modelCatalogId: model.id,
        modelOrigin: model.modelOrigin ?? provider.modelOrigin,
        providerName: provider.name,
        providerKey: provider.providerKey,
        providerKind: model.providerKind || provider.providerKey || '',
        baseUrl: provider.baseUrl,
        unavailableReason:
          provider.status !== 'active'
            ? '供应商已停用'
            : provider.credentialStatus !== 'ok'
              ? '请先在个人供应商中配置有效凭据'
              : undefined
      });
    }
    if (enabled) {
      for (const [index, query] of personalQueries.entries()) {
        const provider = providers.data?.find((item) => item.id === requestedProviders[index]);
        if (!provider) continue;
        for (const model of query.data?.models ?? []) {
          const provider = providers.data?.find((item) => item.id === model.providerId);
          if (!provider || model.status === 'disabled') continue;
          merged.set(model.id, {
            ...directory.data?.find(
              (item) =>
                (item.modelCatalogId ?? item.id) === model.id &&
                !item.modelId.startsWith('connected/')
            ),
            ...model,
            modelCatalogId: model.id,
            modelOrigin: model.modelOrigin ?? provider.modelOrigin,
            providerName: provider.name,
            providerKey: provider.providerKey,
            providerKind: model.providerKind || provider.providerKey || '',
            baseUrl: provider.baseUrl,
            unavailableReason:
              provider.status !== 'active'
                ? '供应商已停用'
                : provider.credentialStatus !== 'ok'
                  ? '请先在个人供应商中配置有效凭据'
                  : undefined
          });
        }
      }
    }
    return [...merged.values()].map(displayAsset);
  }, [
    directory.data,
    displayAsset,
    enabled,
    personalQueries,
    providers.data,
    requestedProviders,
    selectedCatalog.data
  ]);

  function loadProviderModels(providerId: string) {
    if (!enabled || !providers.data?.some((provider) => provider.id === providerId)) return;
    setRequestedProviders((current) =>
      current.includes(providerId) ? current : [...current, providerId]
    );
    void qc.invalidateQueries({ queryKey: providerQueryKey(providerId), exact: true });
  }

  const selected = data.find(
    (model) => (model.modelCatalogId || model.modelId) === selectedModelId
  );
  const personalProviderId = selectedModelId?.startsWith('personal/')
    ? selectedModelId.split('/')[1]
    : undefined;
  const provider = personalProviders.find((p) => p.id === personalProviderId);
  const complete =
    directory.isSuccess &&
    !directory.isFetching &&
    (!enabled ||
      selectedModelId?.startsWith('connected/') ||
      (providers.isSuccess &&
        !providers.isFetching &&
        (personalProviderId
          ? !provider ||
            (provider.modelsLoaded && !provider.loading && !provider.error && !provider.warning)
          : selectedCatalog.isSuccess && !selectedCatalog.isFetching)));
  return {
    ...directory,
    selectedModelUnavailable: Boolean(
      selectedModelId &&
      selectedModelId !== 'auto' &&
      complete &&
      (!selected || selected.unavailableReason)
    ),
    data: directory.data || enabled ? data : undefined,
    providers: personalProviders,
    providersError: enabled && providers.isError ? '个人供应商加载失败' : undefined,
    reloadProviders: () => enabled && void providers.refetch(),
    loadProviderModels
  };
}

interface SelfModelsAuthoringQueryOpts extends QueryOpts<AuthorizedModelAuthoringView[]> {
  scopeKey?: string;
}

/** Authoring picker models for Agent/Workflow studio (`view=authoring`). */
export function useSelfModelsAuthoring(options?: SelfModelsAuthoringQueryOpts) {
  const { scopeKey, ...queryOptions } = options ?? {};
  const displayAsset = useAssetDisplay();
  return useQuery<AuthorizedModelAuthoringView[], ApiError>({
    queryKey: scopeKey
      ? [...queryKeys.selfModelsAuthoring, scopeKey]
      : queryKeys.selfModelsAuthoring,
    queryFn: async () => unwrap(await selfModelsApi.listAuthoring()),
    select: (data) => data.map(displayAsset),
    staleTime: 60_000,
    ...queryOptions
  });
}

export function useSelfModelRevisions(
  modelId?: string,
  options?: QueryOpts<AuthorizedModelRevisionView[]>
) {
  return useQuery<AuthorizedModelRevisionView[], ApiError>({
    queryKey: [...queryKeys.selfModels, 'revisions', modelId ?? ''],
    queryFn: async () => unwrap(await selfModelsApi.listRevisions(modelId ?? '')),
    ...options,
    enabled: Boolean(modelId) && (options?.enabled ?? true)
  });
}

// ---- MaaS gateway API keys ----

export function useGatewayKeyModels() {
  return useQuery({
    queryKey: queryKeys.gatewayAPIKeys.models,
    queryFn: async () => unwrap(await gatewayAPIKeysApi.models()),
    retry: false
  });
}
export function useGatewayAPIKeys(options?: QueryOpts<GatewayAPIKeyView[]>) {
  return useQuery<GatewayAPIKeyView[], ApiError>({
    queryKey: queryKeys.gatewayAPIKeys.list,
    queryFn: async () => unwrap(await gatewayAPIKeysApi.list()),
    ...options
  });
}

export function useCreateGatewayAPIKey(
  options?: UseMutationOptions<CreateGatewayAPIKeyResponse, ApiError, CreateGatewayAPIKeyRequest>
) {
  const qc = useQueryClient();
  return useMutation<CreateGatewayAPIKeyResponse, ApiError, CreateGatewayAPIKeyRequest>({
    mutationFn: (body) => gatewayAPIKeysApi.create(body),
    onSuccess: (...args) => {
      qc.invalidateQueries({ queryKey: queryKeys.gatewayAPIKeys.all });
      options?.onSuccess?.(...args);
    },
    ...options
  });
}

export function useDeleteGatewayAPIKey(
  options?: UseMutationOptions<GatewayAPIKeyView, ApiError, string>
) {
  const qc = useQueryClient();
  return useMutation<GatewayAPIKeyView, ApiError, string>({
    mutationFn: (id) => gatewayAPIKeysApi.delete(id),
    onSuccess: (...args) => {
      qc.invalidateQueries({ queryKey: queryKeys.gatewayAPIKeys.all });
      options?.onSuccess?.(...args);
    },
    ...options
  });
}

export const useRevokeGatewayAPIKey = useDeleteGatewayAPIKey;

export function useSessionPluginCatalog(options?: QueryOpts<CollaborationPluginCatalogView>) {
  return useQuery<CollaborationPluginCatalogView, ApiError>({
    queryKey: queryKeys.sessionPluginCatalog.current,
    queryFn: () => sessionPluginCatalogApi.get(),
    staleTime: 60_000,
    ...options
  });
}

export const useCollaborationPluginCatalog = useSessionPluginCatalog;

export function useUpdateRuntimeModelPreference(
  options?: UseMutationOptions<
    RuntimeModelPreferenceView,
    ApiError,
    UpdateRuntimeModelPreferenceRequest
  >
) {
  return useMutation<RuntimeModelPreferenceView, ApiError, UpdateRuntimeModelPreferenceRequest>({
    ...options,
    mutationFn: (body) => runtimeModelPreferenceApi.update(body),
    onSuccess: (...args) => {
      options?.onSuccess?.(...args);
    }
  });
}

// ---- Usage ----

export function usePlatformUsage(params?: UsageQueryParams, options?: QueryOpts<UsageSummary>) {
  return useQuery<UsageSummary, ApiError>({
    queryKey: queryKeys.usage.platform(params),
    queryFn: () => usageApi.platformStatistics(params),
    ...options
  });
}

export function useTenantUsage(
  params?: UsageQueryParams | string,
  options?: QueryOpts<UsageSummary>
) {
  const queryParams = typeof params === 'string' ? { month: params } : params;
  return useQuery<UsageSummary, ApiError>({
    queryKey: queryKeys.usage.tenant(queryParams),
    queryFn: () => usageApi.tenantStatistics(queryParams),
    ...options
  });
}

export function useSelfUsage(
  params?: UsageQueryParams | string,
  options?: QueryOpts<UsageSummary>
) {
  const queryParams = typeof params === 'string' ? { month: params } : params;
  const { user } = useAuth();
  return useQuery<UsageSummary, ApiError>({
    queryKey: [
      ...queryKeys.usage.self(queryParams),
      user?.kind,
      authSubjectId(user),
      user?.tenantId
    ],
    queryFn: () => usageApi.selfStatistics(queryParams),
    ...options
  });
}

export function useUsageHealth(
  params?: UsageQueryParams,
  options?: QueryOpts<UsageStatisticsMeta>
) {
  return useQuery<UsageStatisticsMeta, ApiError>({
    queryKey: queryKeys.usage.health(params),
    queryFn: () => usageApi.health(params),
    ...options
  });
}

export function useRecalculateUsage(
  options?: UseMutationOptions<UsageRecalculationJob, ApiError, { from: string; to: string }>
) {
  const qc = useQueryClient();
  return useMutation<UsageRecalculationJob, ApiError, { from: string; to: string }>({
    mutationFn: (body) => usageApi.recalculate(body),
    onSuccess: (...args) => {
      qc.invalidateQueries({ queryKey: ['usage'] });
      qc.invalidateQueries({ queryKey: ['quota'] });
      options?.onSuccess?.(...args);
    },
    ...options
  });
}

export function useCreateUsageExport(
  options?: UseMutationOptions<
    UsageExportJob,
    ApiError,
    { scope?: string; filters?: Record<string, unknown> }
  >
) {
  return useMutation<
    UsageExportJob,
    ApiError,
    { scope?: string; filters?: Record<string, unknown> }
  >({
    mutationFn: (body) => usageApi.createExport(body),
    ...options
  });
}

export function useUsageExportDetail(id?: string, options?: QueryOpts<UsageExportDetail>) {
  return useQuery<UsageExportDetail, ApiError>({
    queryKey: queryKeys.usage.exportDetail(id ?? 'none'),
    queryFn: () => usageApi.exportDetail(id ?? ''),
    enabled: Boolean(id) && (options?.enabled ?? true),
    ...options
  });
}

export function useGatewayRequestTraces(
  params?: GatewayRequestTraceQuery,
  options?: QueryOpts<GatewayRequestTraceList>
) {
  return useQuery<GatewayRequestTraceList, ApiError>({
    queryKey: queryKeys.usage.requestTraces(params),
    queryFn: () => usageApi.requestTraces(params),
    ...options
  });
}

export function useGatewayRequestTraceStatistics(
  params?: GatewayRequestTraceQuery,
  options?: QueryOpts<GatewayRequestTraceStatistics>
) {
  return useQuery<GatewayRequestTraceStatistics, ApiError>({
    queryKey: queryKeys.usage.requestTraceStatistics(params),
    queryFn: () => usageApi.requestTraceStatistics(params),
    ...options
  });
}

export function useGatewayRequestTrace(id?: string, options?: QueryOpts<GatewayRequestTrace>) {
  return useQuery<GatewayRequestTrace, ApiError>({
    queryKey: queryKeys.usage.requestTrace(id ?? 'none'),
    queryFn: () => usageApi.requestTrace(id ?? ''),
    enabled: Boolean(id) && (options?.enabled ?? true),
    ...options
  });
}

export function useSelfGatewayRequestTrace(id?: string, options?: QueryOpts<GatewayRequestTrace>) {
  return useQuery<GatewayRequestTrace, ApiError>({
    queryKey: queryKeys.usage.selfRequestTrace(id ?? 'none'),
    queryFn: () => usageApi.selfRequestTrace(id ?? ''),
    refetchInterval: (query) => (query.state.data?.status === 'started' ? 1_000 : false),
    enabled: Boolean(id) && (options?.enabled ?? true),
    ...options
  });
}

export function useGatewayLLMContext(
  id?: string,
  params?: GatewayLLMContextQuery,
  options?: QueryOpts<GatewayLLMContextPage>
) {
  return useQuery<GatewayLLMContextPage, ApiError>({
    queryKey: queryKeys.usage.llmContext(id ?? 'none', params),
    queryFn: () => usageApi.llmContext(id ?? '', params),
    enabled: Boolean(id) && (options?.enabled ?? true),
    ...options
  });
}

// ---- Billing ----

export function useProviderBills(month?: string, options?: QueryOpts<ProviderBill[]>) {
  return useQuery<ProviderBill[], ApiError>({
    queryKey: queryKeys.billing.providerBills(month),
    queryFn: async () => unwrap(await billingApi.providerBills(month)),
    ...options
  });
}

export function useImportProviderBill(
  options?: UseMutationOptions<ProviderBill, ApiError, ImportProviderBillRequest>
) {
  const qc = useQueryClient();
  return useMutation<ProviderBill, ApiError, ImportProviderBillRequest>({
    mutationFn: (body) => billingApi.importProviderBill(body),
    onSuccess: (...args) => {
      qc.invalidateQueries({ queryKey: ['billing'] });
      options?.onSuccess?.(...args);
    },
    ...options
  });
}

export function useBillingCalibrations(month?: string, options?: QueryOpts<BillingCalibration[]>) {
  return useQuery<BillingCalibration[], ApiError>({
    queryKey: queryKeys.billing.calibrations(month),
    queryFn: async () => unwrap(await billingApi.calibrations(month)),
    ...options
  });
}

export function useExchangeRates(limit?: number, options?: QueryOpts<ExchangeRate[]>) {
  return useQuery<ExchangeRate[], ApiError>({
    queryKey: queryKeys.billing.exchangeRates(limit),
    queryFn: async () => unwrap(await billingApi.exchangeRates(limit)),
    ...options
  });
}

export function useSyncExchangeRate(
  options?: UseMutationOptions<ExchangeRate, ApiError, SyncExchangeRateRequest | undefined>
) {
  const qc = useQueryClient();
  return useMutation<ExchangeRate, ApiError, SyncExchangeRateRequest | undefined>({
    mutationFn: (body) => billingApi.syncExchangeRate(body),
    onSuccess: (...args) => {
      qc.invalidateQueries({ queryKey: ['billing'] });
      qc.invalidateQueries({ queryKey: ['usage'] });
      qc.invalidateQueries({ queryKey: ['quota'] });
      options?.onSuccess?.(...args);
    },
    ...options
  });
}

// ---- Quota ----

export function useTenantQuota(options?: QueryOpts<TenantQuota>) {
  return useQuery<TenantQuota, ApiError>({
    queryKey: queryKeys.quota.tenant,
    queryFn: () => quotaApi.tenant(),
    ...options
  });
}

export function useUpdateTenantQuota(
  options?: UseMutationOptions<TenantQuota, ApiError, UpdateTenantQuotaRequest>
) {
  const qc = useQueryClient();
  return useMutation<TenantQuota, ApiError, UpdateTenantQuotaRequest>({
    mutationFn: (body) => quotaApi.update(body),
    onSuccess: (...args) => {
      qc.invalidateQueries({ queryKey: queryKeys.quota.tenant });
      qc.invalidateQueries({ queryKey: ['usage'] });
      qc.invalidateQueries({ queryKey: queryKeys.identityGovernance.members });
      options?.onSuccess?.(...args);
    },
    ...options
  });
}

export function useCatalogDefault() {
  const { user } = useAuth();
  return useQuery({
    queryKey: ['models', 'catalog-default', user?.tenantId],
    queryFn: catalogDefaultApi.get
  });
}

export function useSetCatalogDefault() {
  const { user } = useAuth();
  const client = useQueryClient();
  return useMutation({
    mutationFn: catalogDefaultApi.set,
    onSuccess: (data) => {
      client.setQueryData(['models', 'catalog-default', user?.tenantId], data);
      void client.invalidateQueries({ queryKey: ['account'] });
    }
  });
}

export function useAccountQuotas(options?: QueryOpts<AccountQuota[]>) {
  const { user } = useAuth();
  return useQuery<AccountQuota[], ApiError>({
    queryKey: ['quota', 'account', authSubjectId(user)],
    queryFn: async () => (await quotaApi.account()).data,
    ...options
  });
}

export function useSelfQuota(
  params?: UsageQueryParams | string,
  options?: QueryOpts<MonthlyQuota>
) {
  const queryParams = typeof params === 'string' ? { month: params } : params;
  return useQuery<MonthlyQuota, ApiError>({
    queryKey: queryKeys.quota.self(queryParams),
    queryFn: () => quotaApi.self(queryParams),
    ...options
  });
}

export function useQuotaRisks(month?: string, options?: QueryOpts<QuotaRisk[]>) {
  return useQuery<QuotaRisk[], ApiError>({
    queryKey: queryKeys.quota.risks(month),
    queryFn: async () => unwrap(await quotaApi.risks(month)),
    ...options
  });
}

export function useUpsertQuotaPolicy(
  options?: UseMutationOptions<QuotaPolicy, ApiError, UpsertQuotaPolicyRequest>
) {
  const qc = useQueryClient();
  return useMutation<QuotaPolicy, ApiError, UpsertQuotaPolicyRequest>({
    mutationFn: (body) => quotaApi.upsertPolicy(body),
    onSuccess: (...args) => {
      qc.invalidateQueries({ queryKey: ['quota'] });
      qc.invalidateQueries({ queryKey: queryKeys.users });
      qc.invalidateQueries({ queryKey: queryKeys.identityGovernance.members });
      options?.onSuccess?.(...args);
    },
    ...options
  });
}

export function useResetQuotaUsage(
  options?: UseMutationOptions<MonthlyQuota, ApiError, QuotaUsageResetRequest>
) {
  const qc = useQueryClient();
  return useMutation<MonthlyQuota, ApiError, QuotaUsageResetRequest>({
    mutationFn: (body) => quotaApi.resetUsage(body),
    onSuccess: (...args) => {
      qc.invalidateQueries({ queryKey: ['quota'] });
      qc.invalidateQueries({ queryKey: ['usage'] });
      options?.onSuccess?.(...args);
    },
    ...options
  });
}

export function useRecordQuotaAction(
  options?: UseMutationOptions<{ status: string }, ApiError, QuotaActionRequest>
) {
  const qc = useQueryClient();
  return useMutation<{ status: string }, ApiError, QuotaActionRequest>({
    mutationFn: (body) => quotaApi.recordAction(body),
    onSuccess: (...args) => {
      qc.invalidateQueries({ queryKey: ['quota'] });
      options?.onSuccess?.(...args);
    },
    ...options
  });
}

// ---- Observability ----

type ObservabilitySummaryPayload = Partial<
  Omit<ObservabilitySummary, 'capacity' | 'healthScore' | 'prometheus'>
> & {
  capacity?: Partial<ObservabilitySummary['capacity']>;
  healthScore?: Partial<ObservabilitySummary['healthScore']>;
  prometheus?: Partial<ObservabilitySummary['prometheus']>;
};

const defaultObservabilityHealthScore = {
  score: 0,
  label: 'unknown',
  tone: 'orange',
  reasons: [],
  source: 'missing'
} satisfies ObservabilitySummary['healthScore'];

const defaultObservabilityCapacity = {
  activeUsers: 0,
  totalInstances: 0,
  runningInstances: 0,
  queuedInstances: 0,
  unhealthyInstances: 0,
  containerCount: 0,
  nodeCount: 0,
  onlineNodeCount: 0,
  runningCapacity: 0,
  remainingRunningCapacity: 0,
  runningPercent: 0,
  cpuUnitsRunning: 0,
  cpuUnitsRequested: 0,
  cpuUnitsTotal: 0,
  cpuUnitsRemaining: 0,
  memoryMbRunning: 0,
  memoryMbRequested: 0,
  memoryMbTotal: 0,
  memoryMbRemaining: 0,
  diskGbRequested: 0,
  estimatedAdditionalSmallInstances: 0,
  source: ''
} satisfies ObservabilitySummary['capacity'];

const defaultPrometheusIntegration = {
  metricsEnabled: false,
  alertingMode: '',
  prometheusBaseUrl: '',
  alertmanagerBaseUrl: '',
  metricsScrapePath: '',
  runtimeProvider: '',
  runtimeClusterName: '',
  runtimeNamespace: '',
  dataSource: '',
  metricNames: []
} satisfies ObservabilitySummary['prometheus'];

function normalizeObservabilitySummary(
  scope: ObservabilityScope,
  raw: ObservabilitySummaryPayload
): ObservabilitySummary {
  const capacity = raw.capacity ?? {};
  const healthScore = raw.healthScore ?? {};
  const prometheus = raw.prometheus ?? {};

  return {
    ...raw,
    scope: raw.scope ?? scope,
    generatedAt: raw.generatedAt ?? '',
    healthScore: {
      ...defaultObservabilityHealthScore,
      ...healthScore,
      reasons: healthScore.reasons ?? []
    },
    lifecycleSteps: raw.lifecycleSteps ?? [],
    prometheus: {
      ...defaultPrometheusIntegration,
      ...prometheus,
      metricNames: prometheus.metricNames ?? []
    },
    capacity: {
      ...defaultObservabilityCapacity,
      ...capacity
    },
    resourceWatermarks: raw.resourceWatermarks ?? [],
    profiles: raw.profiles ?? [],
    topTenants: raw.topTenants ?? [],
    topUsers: raw.topUsers ?? [],
    topInstances: raw.topInstances ?? [],
    hostMetrics: raw.hostMetrics ?? [],
    containerMetrics: raw.containerMetrics ?? [],
    trends: raw.trends ?? [],
    queue: raw.queue ?? [],
    alerts: raw.alerts ?? [],
    riskTodos: raw.riskTodos ?? [],
    governanceRecommendations: raw.governanceRecommendations ?? [],
    notificationChannels: raw.notificationChannels ?? [],
    notificationChannelTypes: raw.notificationChannelTypes ?? []
  };
}

export function useObservabilitySummary(
  scope: ObservabilityScope,
  options?: QueryOpts<ObservabilitySummary>
) {
  return useQuery<ObservabilitySummary, ApiError>({
    queryKey: queryKeys.observability.summary(scope),
    queryFn: async () =>
      normalizeObservabilitySummary(
        scope,
        scope === 'platform'
          ? await observabilityApi.platformSummary()
          : await observabilityApi.tenantSummary()
      ),
    staleTime: 15_000,
    retry: false,
    ...options
  });
}

export function useRecordObservabilityAlertAction(
  scope: ObservabilityScope,
  options?: UseMutationOptions<
    { status: string },
    ApiError,
    { alertKey: string; body: ObservabilityAlertActionRequest }
  >
) {
  const qc = useQueryClient();
  return useMutation<
    { status: string },
    ApiError,
    { alertKey: string; body: ObservabilityAlertActionRequest }
  >({
    mutationFn: ({ alertKey, body }) =>
      scope === 'platform'
        ? observabilityApi.recordPlatformAlertAction(alertKey, body)
        : observabilityApi.recordTenantAlertAction(alertKey, body),
    onSuccess: (...args) => {
      qc.invalidateQueries({ queryKey: queryKeys.observability.all });
      options?.onSuccess?.(...args);
    },
    ...options
  });
}

export function useUpsertObservabilityChannel(
  scope: ObservabilityScope,
  options?: UseMutationOptions<
    ObservabilitySummary['notificationChannels'][number],
    ApiError,
    { type: NotificationChannelType['type']; body: UpsertNotificationChannelRequest }
  >
) {
  const qc = useQueryClient();
  return useMutation<
    ObservabilitySummary['notificationChannels'][number],
    ApiError,
    { type: NotificationChannelType['type']; body: UpsertNotificationChannelRequest }
  >({
    mutationFn: ({ type, body }) =>
      scope === 'platform'
        ? observabilityApi.upsertPlatformNotificationChannel(type, body)
        : observabilityApi.upsertTenantNotificationChannel(type, body),
    onSuccess: (...args) => {
      qc.invalidateQueries({ queryKey: queryKeys.observability.all });
      options?.onSuccess?.(...args);
    },
    ...options
  });
}

export function useOpsInstancesRuntime(
  scope: ObservabilityScope,
  options?: QueryOpts<OpsInstancesRuntimePage>
) {
  return useQuery<OpsInstancesRuntimePage, ApiError>({
    queryKey: queryKeys.ops.instancesRuntime(scope),
    queryFn: () => opsApi.instancesRuntime(scope),
    staleTime: 15_000,
    ...options
  });
}

export function useOpsCapacityScheduling(
  scope: ObservabilityScope,
  options?: QueryOpts<OpsCapacitySchedulingPage>
) {
  return useQuery<OpsCapacitySchedulingPage, ApiError>({
    queryKey: queryKeys.ops.capacityScheduling(scope),
    queryFn: () => opsApi.capacityScheduling(scope),
    staleTime: 15_000,
    ...options
  });
}

export function useOpsObservabilityAlerts(
  scope: ObservabilityScope,
  options?: QueryOpts<OpsObservabilityAlertsPage>
) {
  return useQuery<OpsObservabilityAlertsPage, ApiError>({
    queryKey: queryKeys.ops.observabilityAlerts(scope),
    queryFn: () => opsApi.observabilityAlerts(scope),
    staleTime: 15_000,
    ...options
  });
}

export function useOpsRuntimeEvents(
  scope: ObservabilityScope,
  options?: QueryOpts<OpsRuntimeEventsPage>
) {
  return useQuery<OpsRuntimeEventsPage, ApiError>({
    queryKey: queryKeys.ops.runtimeEvents(scope),
    queryFn: () => opsApi.runtimeEvents(scope),
    staleTime: 15_000,
    ...options
  });
}

export function useRecordOpsCapacityAction(
  scope: ObservabilityScope,
  options?: UseMutationOptions<OpsActionResult, ApiError, OpsActionRequest>
) {
  const qc = useQueryClient();
  return useMutation<OpsActionResult, ApiError, OpsActionRequest>({
    mutationFn: (body) => opsApi.recordCapacityAction(scope, body),
    onSuccess: (...args) => {
      qc.invalidateQueries({ queryKey: queryKeys.ops.all });
      qc.invalidateQueries({ queryKey: queryKeys.observability.all });
      qc.invalidateQueries({
        queryKey: scope === 'platform' ? queryKeys.audit.center : queryKeys.audit.tenant
      });
      options?.onSuccess?.(...args);
    },
    ...options
  });
}

export function useRecordOpsRuntimeEventAction(
  scope: ObservabilityScope,
  options?: UseMutationOptions<OpsActionResult, ApiError, OpsActionRequest>
) {
  const qc = useQueryClient();
  return useMutation<OpsActionResult, ApiError, OpsActionRequest>({
    mutationFn: (body) => opsApi.recordRuntimeEventAction(scope, body),
    onSuccess: (...args) => {
      qc.invalidateQueries({ queryKey: queryKeys.ops.all });
      qc.invalidateQueries({ queryKey: queryKeys.observability.all });
      qc.invalidateQueries({
        queryKey: scope === 'platform' ? queryKeys.audit.center : queryKeys.audit.tenant
      });
      options?.onSuccess?.(...args);
    },
    ...options
  });
}

// ---- Audit ----

export function useCenterAudit(options?: QueryOpts<AuditEntry[]>, params?: AuditQueryParams) {
  return useQuery<AuditEntry[], ApiError>({
    queryKey: queryKeys.audit.centerList(params),
    queryFn: async () => unwrap(await auditApi.center(params)),
    ...options
  });
}

export function useTenantAudit(options?: QueryOpts<AuditEntry[]>, params?: AuditQueryParams) {
  return useQuery<AuditEntry[], ApiError>({
    queryKey: queryKeys.audit.tenantList(params),
    queryFn: async () => unwrap(await auditApi.tenant(params)),
    ...options
  });
}

export function useSandboxFleet(scope: ObservabilityScope, options?: QueryOpts<SandboxFleetPage>) {
  return useQuery<SandboxFleetPage, ApiError>({
    queryKey: queryKeys.sandbox.fleet(scope),
    queryFn: () => sandboxApi.list(scope),
    staleTime: 15_000,
    ...options
  });
}

export function useSandboxDetail(
  scope: ObservabilityScope,
  sandboxId: string,
  options?: QueryOpts<SandboxDetail>
) {
  return useQuery<SandboxDetail, ApiError>({
    queryKey: queryKeys.sandbox.detail(scope, sandboxId),
    queryFn: () => sandboxApi.get(scope, sandboxId),
    enabled: Boolean(sandboxId),
    staleTime: 15_000,
    ...options
  });
}

export function useSandboxDiagnose(scope: ObservabilityScope) {
  const qc = useQueryClient();
  return useMutation<SandboxDiagnosticBundle, ApiError, string>({
    mutationFn: (sandboxId) => sandboxApi.diagnose(scope, sandboxId),
    onSuccess: (_data, sandboxId) => {
      void qc.invalidateQueries({ queryKey: queryKeys.sandbox.detail(scope, sandboxId) });
    }
  });
}

export function useSandboxRepairPreview(scope: ObservabilityScope) {
  return useMutation<SandboxRepairPreview, ApiError, string>({
    mutationFn: (sandboxId) => sandboxApi.previewRepair(scope, sandboxId)
  });
}

export function useSandboxFleetDryRun(scope: ObservabilityScope) {
  return useMutation<SandboxFleetOperationPlan, ApiError, void>({
    mutationFn: () => sandboxApi.fleetDryRun(scope)
  });
}

export function useWorkspaceSandboxStatus(options?: QueryOpts<WorkspaceSandboxStatus>) {
  return useQuery<WorkspaceSandboxStatus, ApiError>({
    queryKey: queryKeys.sandbox.workspaceStatus,
    queryFn: () => sandboxApi.workspaceStatus(),
    staleTime: 15_000,
    ...options
  });
}
