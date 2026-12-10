import type { StorageTransaction } from '@keeco/storage/driver';
import type { UserStatus } from './identity-records.js';

/**
 * Role / permission directory domain, ported from the legacy
 * TongminLAIC identity module:
 *
 * - Role classification (platform vs tenant scope), the `employee → member`
 *   canonicalization and `ValidateRoleAssignment` come from
 *   `internal/modules/identity/domain/identity.go`.
 * - The final role→permission matrix below is the ordered replay of the legacy
 *   migrations that ever touched `permissions` / `role_permissions`:
 *   0002 (seed), 0014, 0082, 0096, 0134, 0138, 0143, 0154, 0159, 0184, 0238,
 *   0251. Codes removed by 0154 (`agent_package.*`) and 0184
 *   (`instance.create/start/stop`) are gone; every surviving grant carries its
 *   source migration in the tables below. No YAML authority, no second seed:
 *   the database directory is the single source of truth and these constants
 *   only seed it.
 */

export type RoleScope = 'platform' | 'tenant';

export interface RoleDefinition {
  code: string;
  name: string;
  scope: RoleScope;
}

export interface PermissionDefinition {
  /** Authoritative UUID for new catalog entries; old code IDs are compatibility-only. */
  id?: string;
  code: string;
  name: string;
}

/**
 * The ten built-in roles exactly as the legacy 0002 seed created them
 * (0236 later renamed the never-seeded `employee` code to `member`; the
 * canonicalization below preserves the alias for input tolerance only).
 */
export const ROLE_DEFINITIONS: readonly RoleDefinition[] = [
  { code: 'system_admin', name: 'System Admin', scope: 'platform' },
  { code: 'platform_operator', name: 'Platform Operator', scope: 'platform' },
  { code: 'license_admin', name: 'License Admin', scope: 'platform' },
  { code: 'platform_auditor', name: 'Platform Auditor', scope: 'platform' },
  { code: 'tenant_admin', name: 'Workspace Admin', scope: 'tenant' },
  { code: 'api_admin', name: 'API Admin', scope: 'tenant' },
  { code: 'model_admin', name: 'Model Admin', scope: 'tenant' },
  { code: 'usage_admin', name: 'Usage Admin', scope: 'tenant' },
  { code: 'team_owner', name: 'Team Owner', scope: 'tenant' },
  { code: 'member', name: 'Member', scope: 'tenant' }
];

/** Legacy `RoleCode.Canonical()`: the `employee` alias maps to `member`. */
export function canonicalRoleCode(code: string): string {
  return code === 'employee' ? 'member' : code;
}

export function roleScope(code: string): RoleScope | null {
  const definition = ROLE_DEFINITIONS.find((role) => role.code === canonicalRoleCode(code));
  return definition ? definition.scope : null;
}

export function isKnownRoleCode(code: string): boolean {
  return roleScope(code) !== null;
}

/**
 * Permission catalog as of legacy migration 0251 (the last one that ever
 * touched `permissions`). Names are the legacy display names.
 */
export const PERMISSION_DEFINITIONS: readonly PermissionDefinition[] = [
  {
    id: '01a1914b-b7b6-742e-8efe-adf60048a6f9',
    code: 'app-store.manage',
    name: 'Manage enterprise App Store catalog and installations'
  },
  { code: 'tenant.manage', name: 'Manage workspaces' },
  { code: 'license.manage', name: 'Manage workspace licenses' },
  { code: 'workspace.access', name: 'Access workspace console' },
  { code: 'team.manage', name: 'Manage teams' },
  { code: 'api.manage', name: 'Manage workspace API providers' },
  { code: 'user.create', name: 'Create users' },
  { code: 'user.suspend', name: 'Suspend users' },
  { code: 'user.delete', name: 'Delete ordinary users' },
  { code: 'model.manage', name: 'Manage models' },
  { code: 'model.grant', name: 'Grant models' },
  { code: 'quota.manage', name: 'Manage quotas' },
  { code: 'usage.view_all', name: 'View all usage' },
  { code: 'usage.view_self', name: 'View own usage' },
  { code: 'audit.view', name: 'View audit logs' },
  { code: 'platform.audit.view', name: 'View platform audit logs' },
  // 0082: shared-catalog mutation is platform-only. tenant_admin/model_admin
  // never receive it, and 0082's preflight actively fails if any
  // non-system grant exists.
  { code: 'platform.catalog.manage', name: 'Manage platform catalogs' },
  // 0096
  {
    id: '01a1482b-d783-72b8-9012-f7e88f209547',
    code: 'capability.policy.manage',
    name: 'Manage enterprise agent delegation policies'
  },
  { code: 'websearch.manage', name: 'Manage WebSearch gateway policies' },
  // 0134
  { code: 'sandbox.read', name: 'Read sandbox desired/observed state' },
  { code: 'sandbox.operate', name: 'Operate sandbox lifecycle and operations' },
  { code: 'sandbox.diagnose', name: 'Run side-effect-free sandbox diagnose' },
  { code: 'sandbox.repair', name: 'Preview and execute allowlisted sandbox repair plans' },
  {
    code: 'sandbox.runtime.delete',
    name: 'Delete sandbox runtime without purging data'
  },
  { code: 'sandbox.data.archive', name: 'Archive or restore sandbox data refs' },
  { code: 'sandbox.data.purge', name: 'Purge sandbox data with high-privilege confirmation' },
  { code: 'sandbox.fleet.operate', name: 'Run sandbox fleet dry-run/canary/wave/pause/rollback' },
  // 0143 / 0159 / 0184
  { code: 'agent.manage', name: 'Manage Agent Center definitions and policies' },
  { code: 'agent.runtime.start', name: 'Start, resume, or rebuild managed agent runtimes' },
  { code: 'agent.runtime.stop', name: 'Stop, suspend, or delete managed agent runtimes' },
  { code: 'workspace.content.manage', name: 'Manage tenant workspace content' },
  // 0238
  { code: 'workflow.author', name: 'Author Own Workflows' },
  // 0251
  { code: 'tenant.skill.list', name: 'List Tenant Skills' },
  { code: 'tenant.skill.create', name: 'Create Tenant Skills' },
  { code: 'tenant.skill.delete', name: 'Delete Tenant Skills' },
  { code: 'tenant.skill.get', name: 'Get Tenant Skills' },
  { code: 'tenant.skill.assets.create', name: 'Create Skill Assets' },
  { code: 'tenant.skill.assets.get', name: 'Get Skill Assets' },
  { code: 'tenant.skill.revisions.create', name: 'Create Skill Revisions' },
  { code: 'tenant.skill.revisions.get', name: 'Get Skill Revisions' },
  {
    code: 'tenant.skill.revisions.revocations.create',
    name: 'Revoke Skill Revisions'
  },
  { code: 'tenant.skill-imports.search', name: 'Search Open Skill Markets' },
  { code: 'tenant.skill-imports.markets.list', name: 'List Open Skill Markets' },
  { code: 'tenant.skill-imports.preview', name: 'Preview Open Skill Imports' },
  { code: 'tenant.skill-imports.create', name: 'Import Open Skills' }
];

/**
 * Role→permission grants — D1 derived declaration
 * (docs/plans/2026-09-20-identity-rbac-target-design.md):
 * the matrix is DECLARED as member baseline B0 + per-role increments +
 * superset aggregation, then EXPANDED to flat rows. The expansion is what
 * seeds the database and feeds judgment — there is no runtime role
 * inheritance, the judgment SQL is untouched, and the pin tests lock the
 * expanded result (K8s aggregation-style drift defense without the runtime
 * concept).
 *
 * Replay/divergence history: 0002 granted every seeded permission; 0184
 * removed instance.*, 0154 removed agent_package.* (0159 re-added
 * agent.manage); the legacy DB path has no wildcard. 0052 stopped the
 * pure replay: member += workspace.access; system_admin/tenant_admin +=
 * workflow.author; L1 roles += the B0 codes they lacked; model_admin +=
 * workspace.content.manage. After seeding, the database rows are
 * authoritative; this constant is a bootstrap fixture for fresh environments
 * and behavioral tests.
 */

/** B0 — the member baseline: every tenant subject can work. */
const B0 = ['workspace.access', 'usage.view_self', 'workflow.author'] as const;

/** L1 scoped-admin increments (each L1 role = B0 + its increment). */
const L1_API_ADMIN = ['api.manage', 'usage.view_all'] as const;
const L1_MODEL_ADMIN = [
  'model.manage',
  'model.grant',
  'usage.view_all',
  'workspace.content.manage'
] as const;
const L1_USAGE_ADMIN = ['quota.manage', 'usage.view_all', 'websearch.manage'] as const;
const L1_TEAM_OWNER = ['team.manage', 'usage.view_all'] as const;

/**
 * A0 — tenant_admin's own administration set, beyond B0 and the L1 union:
 * member administration, audit, the sandbox/agent operations families, and
 * the tenant skill catalogs. (D3 note: the sandbox.* and agent.runtime.*
 * infra codes stay tenant-side until the sandbox/agent admin surfaces land.)
 */
const A0_TENANT_ADMINISTRATION = [
  'app-store.manage',
  'capability.policy.manage',
  'user.create',
  'user.suspend',
  'user.delete',
  'audit.view',
  'sandbox.read',
  'sandbox.operate',
  'sandbox.diagnose',
  'sandbox.repair',
  'sandbox.runtime.delete',
  'sandbox.data.archive',
  'sandbox.fleet.operate',
  'agent.manage',
  'agent.runtime.start',
  'agent.runtime.stop',
  'tenant.skill.list',
  'tenant.skill.create',
  'tenant.skill.delete',
  'tenant.skill.get',
  'tenant.skill.assets.create',
  'tenant.skill.assets.get',
  'tenant.skill.revisions.create',
  'tenant.skill.revisions.get',
  'tenant.skill.revisions.revocations.create',
  'tenant.skill-imports.search',
  'tenant.skill-imports.markets.list',
  'tenant.skill-imports.preview',
  'tenant.skill-imports.create'
] as const;

/** Platform-tier codes that separate system_admin from tenant_admin. */
const PLATFORM_ADMINISTRATION = [
  'tenant.manage',
  'license.manage',
  'platform.audit.view',
  'platform.catalog.manage',
  'sandbox.data.purge'
] as const;

/** Expand declaration sets to a flat grant row, first occurrence wins. */
const expand = (...sets: readonly (readonly string[])[]): string[] => [...new Set(sets.flat())];

const TENANT_ADMIN_GRANTS = expand(
  B0,
  L1_API_ADMIN,
  L1_MODEL_ADMIN,
  L1_USAGE_ADMIN,
  L1_TEAM_OWNER,
  A0_TENANT_ADMINISTRATION
);

export const ROLE_PERMISSION_GRANTS: Readonly<Record<string, readonly string[]>> = Object.freeze({
  // system_admin = tenant administration + the platform tier (0052: full
  // tenant catalog including workflow.author).
  system_admin: expand(TENANT_ADMIN_GRANTS, PLATFORM_ADMINISTRATION),
  license_admin: ['tenant.manage', 'license.manage', 'audit.view'],
  platform_operator: [
    'tenant.manage',
    'workspace.access',
    'agent.runtime.start',
    'agent.runtime.stop',
    'audit.view'
  ],
  platform_auditor: ['audit.view', 'platform.audit.view'],
  tenant_admin: TENANT_ADMIN_GRANTS,
  api_admin: expand(B0, L1_API_ADMIN),
  model_admin: expand(B0, L1_MODEL_ADMIN),
  usage_admin: expand(B0, L1_USAGE_ADMIN),
  team_owner: expand(B0, L1_TEAM_OWNER),
  member: [...B0]
});

/**
 * Allowed `permission_template` values for tenant-owned custom roles — the
 * legacy 0279 CHECK verbatim. `none` grants nothing; every other value maps
 * the custom role onto the built-in role's permission set.
 */
export const TENANT_ROLE_PERMISSION_TEMPLATES: readonly string[] = [
  'none',
  'member',
  'team_owner',
  'usage_admin',
  'model_admin',
  'api_admin',
  'tenant_admin'
];

export function isTenantRoleTemplate(value: string): boolean {
  return TENANT_ROLE_PERMISSION_TEMPLATES.includes(value);
}

// ---------------------------------------------------------------------------
// D3 permission-domain presentation layering
// (docs/plans/2026-09-20-identity-rbac-target-design.md §3/D3)
// ---------------------------------------------------------------------------

/**
 * Presentation domains for the permission catalog. This is a CONSTANT mapping
 * only — no migration, no judgment change: authorize() still reads the flat
 * rows, and holders keep their effective codes. The layering exists so
 * admin-facing surfaces can group codes by domain and hide the
 * infrastructure tier from non-platform principals (D3: 呈现分层，不做缩权).
 */
export type PermissionDomain = 'collaboration' | 'administration' | 'resource' | 'infrastructure';

/**
 * Infrastructure tier: sandbox.*, agent.runtime.*, platform.* — visible
 * to platform principals only. These are the codes whose tenant-side admin
 * surfaces have not landed; the judgment authority is unchanged.
 */
const INFRASTRUCTURE_PREFIXES = ['sandbox.', 'agent.runtime.', 'platform.'] as const;
const RESOURCE_PREFIXES = ['plugin.', 'mcp.', 'app-store.'] as const;

/** Domain classification of a catalog code. Unknown codes classify as collaboration. */
export function permissionDomain(code: string): PermissionDomain {
  if (INFRASTRUCTURE_PREFIXES.some((prefix) => code.startsWith(prefix))) return 'infrastructure';
  if (RESOURCE_PREFIXES.some((prefix) => code.startsWith(prefix))) return 'resource';
  // tenant.skill.* / tenant.skill-imports.* are tenant productivity catalogs,
  // NOT tenant administration — classify them before the tenant.manage family.
  if (code.startsWith('tenant.skill')) return 'collaboration';
  if (
    code.startsWith('user.') ||
    code === 'tenant.manage' ||
    code.startsWith('license.') ||
    code.startsWith('quota.') ||
    code === 'audit.view'
  )
    return 'administration';
  return 'collaboration';
}

/** D3 hiding rule: infra codes are presented to platform principals only. */
export function isInfrastructurePermission(code: string): boolean {
  return permissionDomain(code) === 'infrastructure';
}

/**
 * Port of legacy `domain.CanAssignRoles`: system administrators may assign
 * any built-in role; tenant administrators only tenant-scoped roles; all
 * others none. An empty set is never assignable.
 */
export function canAssignRoles(
  actorRoles: readonly string[],
  requested: readonly string[]
): boolean {
  if (actorRoles.includes('system_admin')) {
    return requested.length > 0 && requested.every((role) => isKnownRoleCode(role));
  }
  if (!actorRoles.includes('tenant_admin')) return false;
  if (requested.length === 0) return false;
  return requested.every((role) => roleScope(role) === 'tenant');
}

/** Port of legacy `domain.ValidateRoleAssignment` (ErrRoleEscalation). */
export function validateRoleAssignment(
  actorRoles: readonly string[],
  requested: readonly string[]
): boolean {
  return canAssignRoles(actorRoles, requested);
}

// ---------------------------------------------------------------------------
// Directory records and ports
// ---------------------------------------------------------------------------

export interface RoleDirectoryEntry {
  id: string;
  code: string;
  name: string;
  scope: RoleScope;
  createdAt: string;
}

export interface PermissionDirectoryEntry {
  id: string;
  code: string;
  name: string;
  createdAt: string;
}

export interface TenantRoleDefinitionInput {
  id: string;
  tenantId: string;
  name: string;
  permissionTemplate: string;
  status: 'active' | 'inactive';
}

export interface TenantRoleAssignmentInput {
  tenantId: string;
  userId: string;
  roleId: string;
  scope: 'tenant' | 'team';
  status: 'active' | 'inactive';
}

export interface EffectiveAccess {
  /** Effective role codes: direct bindings UNION active tenant templates. */
  roles: string[];
  /** Effective permission codes resolved through the role→permission matrix. */
  permissions: string[];
}

/**
 * The open storage transaction a directory operation runs in. Every store the
 * operation touches reads and writes through `storage` and nothing else, so
 * the facts it decides on and the writes it makes commit together.
 */
export interface DirectoryTx {
  readonly directoryTx: 'identity-directory-tx';
  readonly storage: StorageTransaction;
}

/** The storage of a directory transaction; a foreign or absent handle is refused before any statement runs. */
export function directoryStorage(tx: unknown, owner: string): StorageTransaction {
  if (
    typeof tx !== 'object' ||
    tx === null ||
    (tx as Partial<DirectoryTx>).directoryTx !== 'identity-directory-tx' ||
    typeof (tx as Partial<DirectoryTx>).storage !== 'object' ||
    (tx as Partial<DirectoryTx>).storage === null
  )
    throw new Error(`transaction handle required by ${owner}`);
  return (tx as DirectoryTx).storage;
}

export interface IdentityTransactor {
  within<T>(work: (tx: DirectoryTx) => Promise<T>): Promise<T>;
}

export interface IdentityAuditEntry {
  tenantId: string;
  actorUserId: string;
  action: string;
  resourceType: string;
  resourceId: string;
  ipAddress?: string | undefined;
  userAgent?: string | undefined;
  payload: Readonly<Record<string, unknown>>;
  /** Service-clock timestamp (UTC ISO); both backends persist it verbatim. */
  at: string;
}

/**
 * Same-transaction audit writer; a failing record rolls the mutation back.
 * The transaction handle is REQUIRED: an audit entry that can silently land
 * outside the mutation's transaction is not an atomicity-preserving audit.
 */
export interface IdentityAuditWriter {
  record(
    entry: IdentityAuditEntry,
    tx: DirectoryTx
  ): Promise<void | import('./governance-evidence.js').IdentityGovernanceReceipt>;
}

export type TenantStatusView = 'active' | 'suspended' | null;

/**
 * Stable resource-scope kind. A team remains a team when enterprise
 * governance is attached; it is not an upgrade of the person's own space.
 * Personal spaces and teams use dedicated lifecycle operations, while
 * organization member/group administration remains organization-only.
 * Resource permission judgments still use the same directory pipeline.
 */
export type TenantKind = 'personal' | 'organization' | 'team';

export const TENANT_KINDS: readonly TenantKind[] = ['personal', 'organization', 'team'];

/** What governance needs to know about a subject, read inside its transaction. */
export interface GovernanceSubject {
  id: string;
  tenantId: string;
  status: UserStatus;
  /** Linked to exactly one active account, as `IdentityStore.isAccountSubjectActive`. */
  accountActive: boolean;
}

/**
 * The durable role/permission directory authority.
 *
 * Mutation methods REQUIRE a transaction handle: a write that can run
 * half-committed outside a transaction is not an authority. Reads accept one
 * optionally so governance can re-read authority inside the same locked
 * transaction it writes in.
 */
export interface RoleDirectoryStore {
  listRoles(): Promise<RoleDirectoryEntry[]>;
  listPermissions(): Promise<PermissionDirectoryEntry[]>;
  getRolesByCodes(codes: readonly string[], tx?: DirectoryTx): Promise<RoleDirectoryEntry[]>;
  getPermissionByCode(code: string): Promise<PermissionDirectoryEntry | null>;
  /** Effective access anchored at `tenantId` ('' = the platform anchor). */
  effectiveAccess(tenantId: string, userId: string, tx?: DirectoryTx): Promise<EffectiveAccess>;
  /** Exact original binding receipts and role/permission rows, never a new grant.
   * Absent legacy adapters cannot supply complete governance provenance. */
  governanceAuthority?(
    tenantId: string,
    userId: string,
    tx?: DirectoryTx
  ): Promise<import('./governance-evidence.js').IdentityGovernanceAuthority>;
  /**
   * Effective permission codes only — a single consistent read (one SQL
   * statement on PG) for the authorize() decision path.
   */
  effectivePermissions(tenantId: string, userId: string, tx?: DirectoryTx): Promise<string[]>;
  getTenantStatus(tenantId: string, tx?: DirectoryTx): Promise<TenantStatusView>;
  /**
   * Tenant kind for GOVERNANCE-WRITE guards only: personal spaces reject
   * member/role administration because those concepts do not exist there —
   * the authorize() decision pipeline itself never branches on kind. Null
   * when no tenant row exists (same unknown-tenant semantics as status).
   */
  getTenantKind(tenantId: string, tx?: DirectoryTx): Promise<TenantKind | null>;
  governanceSubject(userId: string, tx: DirectoryTx): Promise<GovernanceSubject | null>;
  /**
   * Lock a governance subject's tenant and user rows for this transaction so
   * the subject-fact reads and the writes that follow are serialized against
   * concurrent status/anchor/role changes. Returns false when no user row exists.
   * The tenant anchor is verified AFTER the lock, from the locked row's own
   * facts — the lock itself must not conflate "different tenant" with
   * "unknown actor".
   */
  lockGovernanceSubject(userId: string, tx: DirectoryTx): Promise<boolean>;
  /**
   * Replace the user's direct role bindings atomically (delete + insert,
   * legacy ReplaceUserRoles). `roleIds` must reference known, non-deleted
   * roles; an empty set is only allowed when bindings existed (the legacy
   * no-op guard). Locks the target user row on the transaction and rewrites
   * the `identity_users.roles` projection from the binding rows on the same
   * transaction so the compatibility view never drifts.
   */
  replaceUserRoles(input: {
    tenantId: string;
    userId: string;
    roleIds: readonly string[];
    tx: DirectoryTx;
  }): Promise<void>;
  /**
   * Tenant-owned custom roles and their assignments (org-sync authority).
   * The permission template MUST be a tenant-role template
   * (`isTenantRoleTemplate`); a tenant-owned role can never carry a
   * platform-role template.
   */
  defineTenantRole(input: TenantRoleDefinitionInput, tx: DirectoryTx): Promise<void>;
  assignTenantRole(input: TenantRoleAssignmentInput, tx: DirectoryTx): Promise<void>;
}
