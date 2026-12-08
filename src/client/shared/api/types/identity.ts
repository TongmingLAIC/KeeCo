import type { AuditEntry } from './audit';
import type { RoleCode } from '../../domain';
import type { OveragePolicy } from './quota';
import type {
  GatewayAPIKeyAppKind,
  GatewayAPIKeyPurpose,
  GatewayAPIKeyStatus,
  LoginSurface
} from './auth';
import type { TableQueryParams } from './common';

// ---- Identity: tenants ----

export interface TenantDTO {
  memberCount?: number;
  summary?: {
    activeMembers: number;
    runningInstances: number;
    queuedInstances?: number;
    monthlyTokens: number | null;
    monthlyCostCents: number | null;
    latestActivity: AuditEntry | null;
  } | null;
  id: string;
  name: string;
  status: 'active' | 'suspended';
  dingtalkCorpId?: string;
  tenantIdentifier?: string;
  enterpriseDomain?: string;
  managerEmails?: string[];
  plan?: TenantGovernancePlan;
  region?: TenantGovernanceRegion;
  defaultLanguage?: TenantDefaultLanguage;
  dataRetentionDays?: number;
  modelGroup?: TenantModelGroup;
  availableModels?: string[];
  agentVisibility?: TenantAgentVisibility;
  connectorScope?: TenantConnectorScope;
  ssoRequired?: boolean;
  apiKeyPolicy?: TenantApiKeyPolicy;
  auditRetentionDays?: number;
  sensitiveConfigLock?: boolean;
  workspaceLimit?: number;
  requestRateLimit?: number;
  softAlertThreshold?: number;
  hardBlockThreshold?: number;
  createdAt: string;
  updatedAt: string;
}

export type TenantGovernancePlan = 'basic' | 'professional' | 'enterprise' | 'internal';

export type TenantGovernanceRegion =
  'cn-east-shanghai' | 'cn-north-beijing' | 'ap-southeast-singapore';

export type TenantModelGroup = 'general' | 'restricted' | 'custom';

export type TenantAgentVisibility = 'tenant' | 'workspace' | 'private';

export type TenantConnectorScope = 'authorized' | 'all' | 'none';

export type TenantApiKeyPolicy = 'approval' | 'readonly' | 'disabled';

export type TenantDefaultLanguage = 'zh-CN' | 'en-US';

export interface TenantGovernanceConfig {
  tenantId: string;
  tenantIdentifier: string;
  enterpriseDomain: string;
  managerEmails: string[];
  plan: TenantGovernancePlan;
  region: TenantGovernanceRegion;
  defaultLanguage: TenantDefaultLanguage;
  dataRetentionDays: number;
  workspaceLimit: number;
  modelGroup: TenantModelGroup;
  availableModels: string[];
  agentVisibility: TenantAgentVisibility;
  connectorScope: TenantConnectorScope;
  requestRateLimit: number;
  softAlertThreshold: number;
  hardBlockThreshold: number;
  ssoRequired: boolean;
  apiKeyPolicy: TenantApiKeyPolicy;
  auditRetentionDays: number;
  sensitiveConfigLock: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface UpdateTenantGovernanceConfigRequest extends Omit<
  TenantGovernanceConfig,
  'tenantId' | 'createdAt' | 'updatedAt'
> {
  reason: string;
  acknowledged: boolean;
}

export interface CreateTenantRequest {
  name: string;
  status?: 'active' | 'suspended';
  dingtalkCorpId?: string;
}

export interface SuspendTenantRequest {
  reason: string;
  acknowledged: boolean;
}

export interface UpdateTenantRequest {
  name?: string;
  status?: 'active' | 'suspended';
}

// ---- Identity: users ----

export interface UserDTO {
  id: string;
  tenantId: string;
  email: string;
  displayName: string;
  status: 'invited' | 'active' | 'suspended' | 'archived';
  roles?: RoleCode[];
  quotaTokenLimit?: number;
  quotaCostLimitCents?: number;
  quotaWarningThresholds?: number[];
  quotaOveragePolicy?: OveragePolicy;
  quotaStatus?: string;
  /** 所属团队 ID（单团队约束）；无团队时为 null。仅列表接口返回。 */
  teamId?: string | null;
  /** 所属团队名称；无团队时为空字符串。仅列表接口返回。 */
  teamName?: string;
  /** 从根团队到主团队的路径；无团队时为空字符串。仅列表接口返回。 */
  teamPath?: string;
  passwordResetRequired?: boolean;
  lastLoginAt?: string | null;
  joinedAt?: string | null;
  loginFailureCount?: number;
  loginLocked?: boolean;
  loginRetryAfterSeconds?: number;
  createdAt: string;
  updatedAt: string;
}

export type LoginMethod = 'password' | 'email_otp' | 'feishu' | 'wecom' | 'dingtalk' | 'unknown';

export type LoginEventResult = 'success' | 'failure' | 'limited';

export type LoginDeviceType = 'desktop' | 'mobile' | 'tablet' | 'other';

export interface LoginEventDTO {
  id: string;
  userId?: string;
  account: string;
  method: LoginMethod;
  result: LoginEventResult;
  reason: string;
  ipAddress: string;
  userAgent: string;
  browser: string;
  operatingSystem: string;
  deviceType: LoginDeviceType;
  surface: LoginSurface | 'unknown';
  failureCount: number;
  remainingAttempts: number;
  requestId: string;
  occurredAt: string;
}

export interface LoginEventQuery extends TableQueryParams {
  userId?: string;
  method?: LoginMethod;
  result?: LoginEventResult;
  surface?: LoginSurface;
  deviceType?: LoginDeviceType;
  from?: string;
  to?: string;
}

export interface UserSecurityResult {
  userId: string;
  passwordChangeRequired: boolean;
}

export interface CreateUserRequest {
  email: string;
  displayName: string;
  role: RoleCode;
  /** Required whenever the tenant has not configured a default initial password. */
  defaultInitialPassword?: string;
}

export interface CreateUserResponse {
  user: UserDTO;
  temporaryPassword: string;
}

export interface DefaultInitialPasswordStatus {
  configured: boolean;
}

export interface SetDefaultInitialPasswordRequest {
  password: string;
}

export interface UpdateUserRolesRequest {
  roles: RoleCode[];
}

export interface UpdateUserRolesResponse {
  id: string;
  roles: RoleCode[];
}

export interface MemberDeliveryResponse {
  user: UserDTO;
  passwordChangeRequired: boolean;
  temporaryPassword?: string;
}

export interface GovernanceMetric {
  key: string;
  label: string;
  value: number;
  detail: string;
  tone: 'blue' | 'green' | 'orange' | 'red' | string;
}

export interface GovernanceRisk {
  key: string;
  severity: 'critical' | 'warning' | 'info' | string;
  title: string;
  evidence: string;
  action: string;
  resourceId?: string;
}

export interface TeamGovernanceNode {
  id: string;
  name: string;
  status: string;
  memberCount: number;
  activeCount: number;
  /** 上级团队 ID（团队树）；根团队为空。 */
  parentTeamId?: string | null;
  externalSource?: string;
  externalOrgId?: string;
  externalTeamId?: string;
  /** 团队月度 Token 总控，0 表示无上限；用量沿祖先链累计，子团队自然受上层总控约束。 */
  monthlyTokenLimit: number;
  /** 团队月度费用总控（分），0 表示无上限。 */
  monthlyCostLimitCents: number;
  /** 团队成员默认月度 Token 上限，0 表示未设置（沿祖先链继承，最终回落全员标准额度）。 */
  memberMonthlyTokenLimit: number;
  /** 团队成员默认月度费用上限（分），0 表示未设置（沿祖先链继承）。 */
  memberMonthlyCostLimitCents: number;
  createdAt: string;
}

export interface MemberGovernanceItem {
  id: string;
  accountId?: string | null;
  tenantId: string;
  email: string;
  displayName: string;
  status: UserDTO['status'];
  roles: RoleCode[];
  externalRoles: string[];
  teamIds: string[];
  teamNames: string[];
  primaryTeamId?: string;
  primaryTeamName?: string;
  monthlyTokens: number;
  monthlyCostCents: number;
  quotaTokenLimit: number;
  quotaCostLimitYuan: number;
  quotaWarningThresholds: number[];
  quotaOveragePolicy: OveragePolicy;
  quotaStatus: string;
  quotaSource?: 'custom' | 'team' | 'tenant' | 'mixed' | 'period';
  lastUsageAt?: string;
  runningAgentCount: number;
  apiKeyCount: number;
  risks: string[];
  /** 用户标签；表单已支持筛选，数据库字段后续接入。 */
  tags?: string[];
  createdAt: string;
  updatedAt: string;
}

export interface MembersGovernanceView {
  overview: GovernanceMetric[];
  teams: TeamGovernanceNode[];
  members: MemberGovernanceItem[];
  risks: GovernanceRisk[];
  generatedAt: string;
}

export interface RoleTemplateView {
  id: string;
  code: RoleCode;
  name: string;
  description: string;
  system: boolean;
  editable: boolean;
  disabledReason?: string;
  memberCount: number;
  permissions: string[];
  highRiskPermissions: string[];
  dataScopes: string[];
  createdAt: string;
}

export interface PermissionMatrixItem {
  permissionCode: string;
  resourceDomain: string;
  action: string;
  dataScope: string;
  highRisk: boolean;
  riskReason?: string;
  roles: RoleCode[];
}

export interface RoleMemberItem {
  id: string;
  email: string;
  displayName: string;
  status: UserDTO['status'];
  roles: RoleCode[];
  teamNames: string[];
}

export interface RoleGovernanceView {
  overview: GovernanceMetric[];
  roles: RoleTemplateView[];
  permissionMatrix: PermissionMatrixItem[];
  members: RoleMemberItem[];
  risks: GovernanceRisk[];
  generatedAt: string;
}

export interface TeamRequest {
  name: string;
  status?: string;
  /** 上级团队 ID；空字符串表示清空为根团队；缺省不修改。最大 5 层，后端防环校验。 */
  parentTeamId?: string;
  /** 团队月度 Token 总控，0 表示无上限；缺省不修改。 */
  monthlyTokenLimit?: number;
  /** 团队月度费用总控（分），0 表示无上限；缺省不修改。 */
  monthlyCostLimitCents?: number;
  /** 团队成员默认月度 Token 上限，0 表示未设置；缺省不修改。 */
  memberMonthlyTokenLimit?: number;
  /** 团队成员默认月度费用上限（分），0 表示未设置；缺省不修改。 */
  memberMonthlyCostLimitCents?: number;
}

export interface TeamMembersRequest {
  userIds: string[];
  role?: string;
}

export type EnterpriseAuthProvider = 'saml' | 'oidc' | 'ldap' | 'wecom' | 'feishu' | 'dingtalk';

export interface EnterpriseAuthSettings {
  /** Directory adapter currently available for this tenant binding. */
  orgSyncProvider?: 'feishu' | 'dingtalk';
  id?: string;
  tenantId: string;
  provider: EnterpriseAuthProvider;
  enabled: boolean;
  corpId: string;
  clientId: string;
  redirectUri: string;
  scope: string;
  authUrl: string;
  tokenUrl: string;
  userInfoUrl: string;
  extraConfig: Record<string, string>;
  hasClientSecret: boolean;
  clientSecretPreview?: string;
  createdAt?: string;
  updatedAt?: string;
}

export interface UpdateEnterpriseAuthSettingsRequest {
  enabled: boolean;
  corpId?: string;
  clientId?: string;
  clientSecret?: string;
  redirectUri?: string;
  scope?: string;
  authUrl?: string;
  tokenUrl?: string;
  userInfoUrl?: string;
  extraConfig?: Record<string, string>;
}

export type OrgSyncStrategy = 'merge' | 'replace';

export interface OrgValidationIssue {
  code: string;
  path: string;
  message: string;
}

export interface OrgSyncSummary {
  departmentsCreated?: number;
  departmentsUpdated?: number;
  departmentsDisabled?: number;
  usersCreated?: number;
  usersUpdated?: number;
  usersDisabled?: number;
  membershipsUpserted?: number;
  membershipsRemoved?: number;
  rolesUpserted?: number;
  assignmentsUpserted?: number;
  assignmentsDisabled?: number;
  externalBindings?: number;
}

export interface OrgSyncResult {
  runId?: string;
  source: 'feishu' | 'dingtalk' | 'excel';
  externalOrgId: string;
  mode: 'dry_run' | 'apply' | 'jit';
  strategy: OrgSyncStrategy;
  snapshotDigest?: string;
  summary: OrgSyncSummary;
  issues?: OrgValidationIssue[];
  reused?: boolean;
}

export interface SSOProviderView {
  provider: EnterpriseAuthProvider;
  protocol: string;
  displayName: string;
  enabled: boolean;
  corpId: string;
  enterpriseDomain: string;
  clientId: string;
  redirectUri: string;
  scope: string;
  authUrl: string;
  tokenUrl: string;
  userInfoUrl: string;
  hasClientSecret: boolean;
  clientSecretPreview?: string;
  certificateFingerprint?: string;
  certificateExpiresAt?: string;
  certificateStatus: string;
  domainVerified: boolean;
  syncEnabled: boolean;
  syncSuccessRate: number;
  loginSuccessRate: number;
  lastSyncAt?: string;
  fallbackStrategy: string;
  breakGlassAdmins: string[];
  claimMappings: Record<string, string>;
  groupMappings: Record<string, string>;
  risks: string[];
  updatedAt?: string;
}

export interface SSOGovernanceView {
  overview: GovernanceMetric[];
  providers: SSOProviderView[];
  risks: GovernanceRisk[];
  generatedAt: string;
}

export interface SSOTestResult {
  provider: EnterpriseAuthProvider;
  status: string;
  redirectResult: string;
  claims: Record<string, string>;
  groupMappings: Record<string, string>;
  failureReason?: string;
  auditAction: string;
}

export interface SSOSyncDryRunResult {
  provider: EnterpriseAuthProvider;
  status: string;
  create: number;
  update: number;
  disable: number;
  conflicts: string[];
}

export interface SSOCertificateRotationResult {
  provider: EnterpriseAuthProvider;
  certificateFingerprint: string;
  certificateExpiresAt: string;
  status: string;
}

export interface ServiceAccountView {
  id: string;
  tenantId: string;
  name: string;
  description: string;
  ownerUserId?: string;
  ownerName?: string;
  ownerEmail?: string;
  ownerStatus?: string;
  status: string;
  scopes: string[];
  endpointScope: string[];
  modelScope: string[];
  workspaceScope: string[];
  ipAllowlist: string[];
  keyCount: number;
  activeKeyCount: number;
  lastUsedAt?: string;
  risks: string[];
  createdAt: string;
  updatedAt: string;
}

export interface TenantAPIKeyView {
  id: string;
  tenantId: string;
  userId: string;
  ownerName: string;
  ownerEmail: string;
  ownerStatus: string;
  serviceAccountId?: string;
  serviceAccountName?: string;
  name: string;
  purpose: GatewayAPIKeyPurpose;
  appKind: GatewayAPIKeyAppKind;
  tokenPreview: string;
  status: GatewayAPIKeyStatus;
  scopes: string[];
  endpointScope: string[];
  modelScope: string[];
  workspaceScope: string[];
  ipAllowlist: string[];
  recentRequestCount: number;
  monthlyCallCount: number;
  lastUsedAt?: string;
  expiresAt?: string;
  rotationDueAt?: string;
  revokedAt?: string;
  risks: string[];
  createdAt: string;
  updatedAt: string;
}

export interface APIKeyRiskItem {
  key: string;
  severity: 'critical' | 'warning' | 'info' | string;
  title: string;
  evidence: string;
  action: string;
  resourceId: string;
}

export interface APIKeyGovernanceView {
  overview: GovernanceMetric[];
  serviceAccounts: ServiceAccountView[];
  keys: TenantAPIKeyView[];
  risks: APIKeyRiskItem[];
  generatedAt: string;
}

export interface GatewaySecurityRuleView {
  name: string;
  pattern: string;
  kind: string;
}

export interface GatewaySecurityPolicyView {
  tenantId: string;
  systemPrompt: string;
  allowTools: boolean;
  dlpEnabled: boolean;
  wafEnabled: boolean;
  maxBodyBytes: number;
  clientMtlsRequired: boolean;
  dlpRules: GatewaySecurityRuleView[];
  wafRules: GatewaySecurityRuleView[];
  disabledModelServices: string[];
}

export interface UpdateGatewaySecurityPolicyRequest {
  systemPrompt?: string;
  allowTools?: boolean;
  dlpEnabled?: boolean;
  wafEnabled?: boolean;
  maxBodyBytes?: number;
  clientMtlsRequired?: boolean;
  dlpRules?: GatewaySecurityRuleView[];
  wafRules?: GatewaySecurityRuleView[];
  disabledModelServices?: string[];
}

export interface UpsertServiceAccountRequest {
  name: string;
  description?: string;
  ownerUserId?: string;
  status?: string;
  scopes?: string[];
  endpointScope?: string[];
  modelScope?: string[];
  workspaceScope?: string[];
  ipAllowlist?: string[];
}

export interface CreateTenantAPIKeyRequest {
  name?: string;
  purpose?: GatewayAPIKeyPurpose;
  expiresAt?: string | null;
  scopes?: string[];
  endpointScope?: string[];
  modelScope?: string[];
  workspaceScope?: string[];
  ipAllowlist?: string[];
}

export interface RotateTenantAPIKeyRequest {
  overlapHours?: number;
  reason?: string;
}

export interface TenantAPIKeyCreatedResponse {
  key: TenantAPIKeyView;
  token: string;
}
