import type { RoleCode } from '../../domain';

// ---- Auth ----

export interface LoginRequest {
  email: string;
  password: string;
  rememberMe?: boolean;
}

export interface LoginResponse {
  accountId?: string;
  bindingRequired?: boolean;
  flowToken?: string;
  // The session token is delivered via an HttpOnly Set-Cookie header, not in
  // the JSON body, so it is not exfiltrable by XSS. This interface therefore
  // carries no token field.
  passwordChangeRequired?: boolean;
  tenantId?: string;
  activeSurface?: LoginSurface;
  requiresSelection?: boolean;
  candidates?: LoginCandidate[];
}

export type LoginSurface = 'platform' | 'admin' | 'app';

export interface ActivateLoginRequest {
  tenantId?: string;
  surface: LoginSurface;
}

export interface DingTalkAuthConfigResponse {
  enabled: boolean;
}

export interface DingTalkCallbackRequest {
  authCode: string;
  rememberMe?: boolean;
}

export interface FeishuAuthConfigResponse {
  enabled: boolean;
}

export interface FeishuCallbackRequest {
  authCode: string;
  state?: string;
  rememberMe?: boolean;
}

export interface ExternalIdentityBinding {
  id: string;
  tenantId: string;
  userId: string;
  provider: 'saml' | 'oidc' | 'ldap' | 'wecom' | 'feishu' | 'dingtalk' | 'wechat' | 'telegram';
  openId: string;
  unionId?: string;
  emailSnapshot?: string;
  displayNameSnapshot?: string;
  boundAt: string;
  updatedAt: string;
}

export interface ExternalIdentityListResponse {
  items: ExternalIdentityBinding[];
}

export type HostOAuthProvider = 'feishu' | 'dingtalk' | 'wecom';

export interface PublicSocialProvider {
  id: 'feishu' | 'dingtalk' | 'wecom';
  ready: boolean;
}

export interface PublicLoginConfig {
  hostId: string;
  hostname: string;
  displayName: string;
  passwordEnabled: boolean;
  emailOtpEnabled: boolean;
  feishuEnabled: boolean;
  feishuReady: boolean;
  dingtalkEnabled: boolean;
  dingtalkReady: boolean;
  wecomEnabled: boolean;
  wecomReady: boolean;
  socialProviders?: PublicSocialProvider[];
}

/** Alias used by login UI hooks. */
export type LoginConfig = PublicLoginConfig;

export interface LoginHost {
  id: string;
  hostname: string;
  displayName: string;
  isDefault: boolean;
  passwordEnabled: boolean;
  emailOtpEnabled: boolean;
  feishuEnabled: boolean;
  dingtalkEnabled: boolean;
  wecomEnabled: boolean;
  smtpHost: string;
  smtpPort: number;
  smtpUsername: string;
  smtpFromAddress: string;
  smtpFromName: string;
  smtpUseTls: boolean;
  hasSmtpPassword: boolean;
  smtpPasswordPreview?: string;
  feishuOAuthReady: boolean;
  dingtalkOAuthReady: boolean;
  wecomOAuthReady: boolean;
  createdAt?: string;
  updatedAt?: string;
}

export interface UpdateLoginHostRequest {
  hostname: string;
  displayName: string;
  isDefault: boolean;
  passwordEnabled: boolean;
  emailOtpEnabled: boolean;
  feishuEnabled: boolean;
  dingtalkEnabled: boolean;
  wecomEnabled: boolean;
  smtpHost: string;
  smtpPort: number;
  smtpUsername: string;
  smtpPassword?: string;
  smtpFromAddress: string;
  smtpFromName: string;
  smtpUseTls: boolean;
}

export type CreateLoginHostRequest = UpdateLoginHostRequest;

export interface PlatformEnterpriseOAuthSettings {
  hostId?: string;
  provider: HostOAuthProvider;
  enabled: boolean;
  clientId?: string;
  redirectUri?: string;
  scope?: string;
  authUrl?: string;
  tokenUrl?: string;
  userInfoUrl?: string;
  extraConfig?: Record<string, string>;
  hasClientSecret: boolean;
  clientSecretPreview?: string;
  hasEventVerificationToken?: boolean;
  eventVerificationTokenPreview?: string;
  hasEventEncryptKey?: boolean;
  eventEncryptKeyPreview?: string;
  messagingEnabled?: boolean;
  messagingReady?: boolean;
  createdAt?: string;
  updatedAt?: string;
}

export interface UpdatePlatformEnterpriseOAuthRequest {
  enabled: boolean;
  clientId?: string;
  clientSecret?: string;
  eventVerificationToken?: string;
  eventEncryptKey?: string;
  messagingEnabled?: boolean;
  redirectUri?: string;
  scope?: string;
  authUrl?: string;
  tokenUrl?: string;
  userInfoUrl?: string;
  extraConfig?: Record<string, string>;
}

/** Host-scoped platform OAuth settings (feishu | dingtalk | wecom). */
export type HostOAuthSettings = PlatformEnterpriseOAuthSettings;

export type UpdateHostOAuthRequest = UpdatePlatformEnterpriseOAuthRequest;

export interface EmailOTPSendRequest {
  email: string;
}

export interface EmailOTPVerifyRequest {
  email: string;
  code: string;
  rememberMe?: boolean;
}

export interface EmailOTPVerifyResponse {
  requiresSelection: boolean;
  candidates: LoginCandidate[];
}

export interface ChangePasswordRequest {
  currentPassword: string;
  newPassword: string;
}

export interface ChangePasswordResponse {
  passwordChangeRequired: false;
}

/** One workspace an email+password can sign into (cross-tenant login lookup). */
export interface LoginCandidate {
  tenantId: string;
  tenantName: string;
  role: string;
  surface: LoginSurface;
}

export interface ForgotPasswordRequest {
  email: string;
}

export interface ForgotPasswordResponse {
  status: 'accepted';
}

export interface AccountMeResponse {
  deviceId?: string;
  kind?: 'account';
  principal?: import('@keeco/contracts').PrincipalView;
  productSurface?: 'application' | 'web';
  unavailableFeatures?: string[];
  accountId?: string;
  id: string;
  tenantId?: string;
  email: string;
  displayName: string;
  status: string;
  roles: RoleCode[];
  passwordChangeRequired?: boolean;
}

export interface LocalOwnerMeResponse {
  kind: 'local-owner';
  ownerId: string;
  deviceId: string;
  deviceName: string;
  scope: { tenantId: string; userId: string };
  accountLinks: readonly import('@keeco/contracts').AccountLinkView[];
  productSurface: 'application';
  managementAvailable?: boolean;
  roles?: RoleCode[];
  unavailableFeatures: string[];
}

export type MeResponse = AccountMeResponse | LocalOwnerMeResponse;

export function isAccountMeResponse(me: MeResponse | null | undefined): me is AccountMeResponse {
  return !!me && me.kind !== 'local-owner';
}

/** Account-owned identities; authority is resolved separately by the backend. */
export interface AccountWorkContext {
  id: string;
  tenantId: string;
  name: string;
  kind: 'personal' | 'organization' | 'team' | 'platform';
  state: 'active' | 'invited' | 'suspended' | 'left';
  requiresEnterpriseAuthentication: boolean;
  teams?: { id: string; name: string }[];
}

export interface AccountContextsResponse {
  accountId: string;
  contexts: AccountWorkContext[];
}

export type GatewayAPIKeyPurpose = 'general' | 'coding_agent';

export type GatewayAPIKeyAppKind = 'api_key' | 'coding_agent';

export type GatewayAPIKeyStatus = 'active' | 'revoked';

export interface GatewayAPIKeyView {
  id: string;
  tenantId: string;
  userId: string;
  name: string;
  purpose: GatewayAPIKeyPurpose;
  appKind: GatewayAPIKeyAppKind;
  tokenPreview: string;
  /** Full token for the owning user when recoverable ciphertext exists. */
  token?: string;
  status: GatewayAPIKeyStatus;
  lastUsedAt?: string | null;
  expiresAt?: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface CreateGatewayAPIKeyRequest {
  name: string;
  purpose: GatewayAPIKeyPurpose;
  expiresAt?: string | null;
}

export interface CreateGatewayAPIKeyResponse extends GatewayAPIKeyView {
  token: string;
}
