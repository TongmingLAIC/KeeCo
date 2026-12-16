import { z } from 'zod';

/** Account continuity and a selected work identity; no credentials or role union. */
export const accountWorkContextSchema = z.strictObject({
  id: z.string().min(1),
  tenantId: z.string(),
  name: z.string(),
  kind: z.enum(['personal', 'organization', 'team', 'platform']),
  state: z.enum(['active', 'invited', 'suspended', 'left']),
  requiresEnterpriseAuthentication: z.boolean(),
  teams: z.array(z.strictObject({ id: z.string(), name: z.string() })).optional()
});
export const accountContextsResponseSchema = z.strictObject({
  accountId: z.string().min(1),
  contexts: z.array(accountWorkContextSchema)
});
export const leaveAccountContextSchema = z.strictObject({ contextId: z.string().min(1).max(256) });
export type AccountWorkContextResponse = z.infer<typeof accountWorkContextSchema>;

export const createTeamSpaceSchema = z.strictObject({ name: z.string().trim().min(1).max(128) });
export const teamSpaceViewSchema = z.strictObject({
  id: z.string(),
  name: z.string(),
  organizationId: z.string().nullable(),
  version: z.string().regex(/^[1-9][0-9]*$/),
  contextId: z.string()
});
export const teamMembersSchema = z.array(
  z.strictObject({
    id: z.string(),
    displayName: z.string(),
    role: z.enum(['owner', 'member'])
  })
);
export const teamInvitationSchema = z.strictObject({
  expiresInHours: z.number().int().min(1).max(168).default(24)
});
export const acceptTeamInvitationSchema = z.strictObject({
  token: z.string().regex(/^[A-Za-z0-9_-]{43}$/)
});
export const teamMemberRoleSchema = z.strictObject({ role: z.enum(['owner', 'member']) });

// ---- Identity / session wire contracts (legacy frontend auth contract) ----

export const roleCodeSchema = z.enum([
  'system_admin',
  'platform_operator',
  'license_admin',
  'platform_auditor',
  'tenant_admin',
  'api_admin',
  'model_admin',
  'usage_admin',
  'team_owner',
  'member'
]);
export type RoleCode = z.infer<typeof roleCodeSchema>;

export const loginSurfaceSchema = z.enum(['platform', 'admin', 'app']);
export type LoginSurface = z.infer<typeof loginSurfaceSchema>;

export function isHostOAuthCallbackUrl(
  provider: 'feishu' | 'dingtalk' | 'wecom',
  value: string,
  hostname?: string
): boolean {
  try {
    const url = new URL(value.trim());
    if (url.protocol !== 'https:' || url.username || url.password || url.hash) return false;
    if (hostname && url.hostname !== hostname.toLowerCase()) return false;
    const providers = url.searchParams.getAll('provider');
    if (providers.length > 1 || providers.some((name) => name !== provider)) return false;
    if (['state', 'code', 'authCode'].some((key) => url.searchParams.has(key))) return false;
    return (
      url.pathname === `/auth/callback/${provider}` ||
      (providers.length === 1 &&
        (url.pathname === '/auth/callback' || url.pathname === '/auth/processing'))
    );
  } catch {
    return false;
  }
}

export const loginRequestSchema = z.strictObject({
  email: z.email(),
  password: z.string().min(1).max(256),
  rememberMe: z.boolean().optional()
});
export type LoginRequest = z.infer<typeof loginRequestSchema>;

/**
 * D8 self-service registration (default ToC posture): email + password, no
 * organization/team concepts. One atomic transaction lands the personal
 * tenant + user (tenant_admin) + directory binding; the response carries a
 * live session (HttpOnly cookie) — register and land directly.
 */
export const registerRequestSchema = z.strictObject({
  email: z.email(),
  password: z.string().min(1).max(256),
  displayName: z.string().min(1).max(128).optional()
});
export type RegisterRequest = z.infer<typeof registerRequestSchema>;

export const provisionPersonalSpaceSchema = z.strictObject({
  currentPassword: z.string().min(1).max(256),
  password: z.string().min(8).max(256)
});
export const enterPersonalSpaceSchema = z.strictObject({
  password: z.string().min(1).max(256).optional()
});
export const recreatePersonalSpaceSchema = z.strictObject({});
export const accountProfileSchema = z.strictObject({
  accountId: z.string().min(1),
  email: z.email(),
  displayName: z.string()
});

export const loginCandidateSchema = z.strictObject({
  tenantId: z.string(),
  tenantName: z.string(),
  role: z.string(),
  surface: loginSurfaceSchema
});
export type LoginCandidate = z.infer<typeof loginCandidateSchema>;

/** Session token travels only in the HttpOnly Set-Cookie header, never here. */
export const loginResponseSchema = z.strictObject({
  accountId: z.uuidv7().optional(),
  passwordChangeRequired: z.boolean().optional(),
  tenantId: z.string().optional(),
  activeSurface: loginSurfaceSchema.optional(),
  requiresSelection: z.boolean().optional(),
  candidates: z.array(loginCandidateSchema).optional()
});
export type LoginResponse = z.infer<typeof loginResponseSchema>;

export const meResponseSchema = z.strictObject({
  deviceId: z.uuidv7().optional(),
  /** Product presentation capability; not an authentication or management grant. */
  productSurface: z.enum(['application', 'web']).optional(),
  accountId: z.uuidv7().optional(),
  id: z.string(),
  tenantId: z.string().optional(),
  email: z.email(),
  displayName: z.string(),
  status: z.string(),
  roles: z.array(roleCodeSchema),
  passwordChangeRequired: z.boolean().optional()
});
export type MeResponse = z.infer<typeof meResponseSchema>;

export const publicLoginConfigSchema = z.strictObject({
  hostId: z.string(),
  hostname: z.string(),
  displayName: z.string(),
  passwordEnabled: z.boolean(),
  emailOtpEnabled: z.boolean(),
  feishuEnabled: z.boolean(),
  feishuReady: z.boolean(),
  dingtalkEnabled: z.boolean(),
  dingtalkReady: z.boolean(),
  wecomEnabled: z.boolean(),
  wecomReady: z.boolean()
});
export type PublicLoginConfig = z.infer<typeof publicLoginConfigSchema>;

export const changePasswordRequestSchema = z.strictObject({
  currentPassword: z.string().min(1).max(256),
  newPassword: z.string().min(8).max(256)
});
export type ChangePasswordRequest = z.infer<typeof changePasswordRequestSchema>;

export const closeAccountRequestSchema = z.strictObject({
  currentPassword: z.string().min(1).max(256),
  confirmation: z.literal('close-account')
});
export type CloseAccountRequest = z.infer<typeof closeAccountRequestSchema>;

export const activateLoginRequestSchema = z.strictObject({
  tenantId: z.string().optional(),
  surface: loginSurfaceSchema
});
export type ActivateLoginRequest = z.infer<typeof activateLoginRequestSchema>;

/** Legacy flat error body for auth endpoints: {error, code?, loginAttempt?}. */
export const loginAttemptSchema = z.strictObject({
  remaining: z.number().int().nonnegative(),
  maximum: z.number().int().positive(),
  retryAfterSeconds: z.number().int().nonnegative()
});
export type LoginAttempt = z.infer<typeof loginAttemptSchema>;
