import { PERMISSION_DEFINITIONS, ROLE_PERMISSION_GRANTS } from './role-directory.js';
import type { PermissionDefinition } from './role-directory.js';

/**
 * Resource-authorization permission registry (round 22, P01 task 3).
 *
 * The plugin platform (`@keeco/plugin-platform` StandardAuthority) and
 * the installed-MCP runtime (`@keeco/protocol-mcp` InstalledMcpPolicy)
 * both ask one question — "may this subject do this action?" — and the
 * identity package is where that question is answered. Those packages depend
 * on identity (through later wiring), never the reverse, so this module
 * mirrors their action enums as string-literal unions instead of importing
 * them. A mirror that drifts is caught by the exhaustive Records below: a
 * value added upstream without a mapping row fails the registry totality
 * test (tests/identity-authorization-resource.test.ts) as soon as it is
 * mirrored here, and an action with no row cannot be judged at all.
 *
 * THE ADAPTER CONTRACT (root's app.ts wiring — the only basis on which the
 * thin adapters there should be written):
 *
 * 1. StandardActor → AuthorizationQuery
 *      subjectId   = actor.subjectId
 *      subjectKind = actor.subjectKind          ('user' | 'service')
 *      scope       = { kind: 'tenant', tenantId: actor.tenantId }   — ALWAYS
 *    The scope rule is total: a StandardActor always carries a tenantId, and
 *    the platform scope exists for platform principals only. Resource
 *    authorization (plugin/MCP) is a tenant concern even when the actor is a
 *    platform administrator, because the target rows are tenant-owned.
 *
 * 2. StandardAction × target → permission code
 *      code = STANDARD_ACTION_PERMISSIONS[action]
 *    Target fields do NOT affect code selection: the table is total over the
 *    nine actions, and `target.scopeKind` describes where the installation
 *    is PLACED (tenant/workspace/user scope of the component), not which
 *    directory anchor judges the actor. Placement rules beyond the code
 *    (e.g. a workspace installation visible only inside that workspace) stay
 *    in the platform's own logic; the directory answers membership only.
 *
 * 3. InstalledMcpAction → permission code
 *      code = INSTALLED_MCP_ACTION_PERMISSIONS[operation]
 *    The policy's `principal` is InvocationContext['principal']:
 *      subjectId   = principal.subjectId
 *      subjectKind = principal.subjectKind
 *      scope       = { kind: 'tenant', tenantId: principal.tenantId }
 *    `activationPrincipal` returning null already refuses activation before
 *    any authorize() call; the per-operation judgment above is the second,
 *    independent layer. toolName never changes the code.
 *
 * 4. Client wire operation (protocol-mcp McpOperation) → permission code
 *      code = MCP_OPERATION_PERMISSIONS[operation]
 *    The elicitation round ('input') is a continuation of the call that
 *    opened it, so it maps onto mcp.call — the same grant that admitted the
 *    call admits its follow-up input.
 *
 * 5. Service principals
 *    authorize() with subjectKind 'service' reads the service-account
 *    authority (never the users store): the account's own `scopes` array is
 *    the machine permission set, the account is judged through its tenant
 *    anchor (a platform scope is unreachable — service accounts are always
 *    tenant-bound), and disabling the account or its owner flips the next
 *    decision to subject_inactive. See authorization-service.ts.
 *
 * DEPLOYMENT ORDER: the codes below only exist in the directory after the
 * 0050 seed migration (candidate: docs/verification/P01-authz-seed.sql)
 * runs. Until then authorize() answers unknown_permission for them —
 * fail-closed, exactly like any other unseeded code. After seeding, the DB
 * rows are authoritative: refining a grant needs no code change here.
 */

// ---------------------------------------------------------------------------
// Mirrored action enums (see the module doc — no cross-package import)
// ---------------------------------------------------------------------------

/**
 * Mirror of plugin-platform `StandardAction`. Keep in sync; the Records below
 * fail compilation when a mirrored value lacks a row.
 */
export type StandardActionName =
  | 'trust'
  | 'import'
  | 'install'
  | 'enable'
  | 'disable'
  | 'upgrade'
  | 'revoke'
  | 'invoke'
  | 'read'
  | 'recover';

/** Mirror of protocol-mcp `InstalledMcpAction`. */
export type InstalledMcpActionName = 'approve' | 'connect' | 'list' | 'call' | 'recover';

/** Mirror of protocol-mcp `McpOperation` (the client wire operations). */
export type McpOperationName = 'connect' | 'list' | 'call' | 'input' | 'recover';

// ---------------------------------------------------------------------------
// Permission codes
// ---------------------------------------------------------------------------

/** The resource-authorization codes (plugin.* + mcp.* + a2a.*). */
export type ResourcePermissionCode =
  | 'plugin.import'
  | 'plugin.manage'
  | 'plugin.invoke'
  | 'plugin.read'
  | 'plugin.recover'
  | 'mcp.approve'
  | 'mcp.connect'
  | 'mcp.list'
  | 'mcp.call'
  | 'mcp.recover'
  | 'a2a.manage';

/** Registry entry: a {@link PermissionDefinition} whose code is resource-typed. */
export type ResourcePermissionEntry = PermissionDefinition & { code: ResourcePermissionCode };

/** Registry form of {@link ResourcePermissionCode} (code + display name). */
export const RESOURCE_PERMISSION_DEFINITIONS: readonly ResourcePermissionEntry[] = [
  { code: 'plugin.import', name: 'Import plugin packages' },
  { code: 'plugin.manage', name: 'Manage plugin installations' },
  { code: 'plugin.invoke', name: 'Invoke plugin components' },
  { code: 'plugin.read', name: 'Read plugin catalogs and installations' },
  { code: 'plugin.recover', name: 'Recover failed plugin operations' },
  { code: 'mcp.approve', name: 'Approve installed MCP server configurations' },
  { code: 'mcp.connect', name: 'Connect installed MCP servers' },
  { code: 'mcp.list', name: 'List installed MCP servers and tools' },
  { code: 'mcp.call', name: 'Call installed MCP tools' },
  { code: 'mcp.recover', name: 'Recover installed MCP bindings' },
  { code: 'a2a.manage', name: 'Manage A2A peers and outbound credentials' }
];

/** Codes in registry order; disjoint from the 43 legacy codes by prefix. */
export const RESOURCE_PERMISSION_CODES: readonly ResourcePermissionCode[] =
  RESOURCE_PERMISSION_DEFINITIONS.map((definition) => definition.code);

// ---------------------------------------------------------------------------
// Action → code mappings (total; see the adapter contract above)
// ---------------------------------------------------------------------------

/**
 * StandardAction → permission code. The lifecycle operations install /
 * enable / disable / upgrade / revoke share `plugin.manage`: they are one
 * administrative capability over an installation row, exactly like the
 * legacy matrix treats sandbox.operate as one code over many verbs.
 */
export const STANDARD_ACTION_PERMISSIONS: Readonly<
  Record<StandardActionName, ResourcePermissionCode>
> = Object.freeze({
  import: 'plugin.import',
  trust: 'plugin.manage',
  install: 'plugin.manage',
  enable: 'plugin.manage',
  disable: 'plugin.manage',
  upgrade: 'plugin.manage',
  revoke: 'plugin.manage',
  invoke: 'plugin.invoke',
  read: 'plugin.read',
  recover: 'plugin.recover'
});

/** InstalledMcpAction → permission code (one code per action). */
export const INSTALLED_MCP_ACTION_PERMISSIONS: Readonly<
  Record<InstalledMcpActionName, ResourcePermissionCode>
> = Object.freeze({
  approve: 'mcp.approve',
  connect: 'mcp.connect',
  list: 'mcp.list',
  call: 'mcp.call',
  recover: 'mcp.recover'
});

/** Client wire McpOperation → permission code ('input' continues its call). */
export const MCP_OPERATION_PERMISSIONS: Readonly<Record<McpOperationName, ResourcePermissionCode>> =
  Object.freeze({
    connect: 'mcp.connect',
    list: 'mcp.list',
    call: 'mcp.call',
    input: 'mcp.call',
    recover: 'mcp.recover'
  });

// ---------------------------------------------------------------------------
// Built-in role grants (seed of the 0050 candidate, bootstrap only)
// ---------------------------------------------------------------------------

/**
 * Resource grants per built-in role — the exact matrix the 0050 candidate
 * seeds; every role is stated, none is implied:
 *
 * - system_admin, tenant_admin: all resource codes (the resource slice
 *   follows the two full-administration roles, like agent.manage / sandbox.*
 *   before it; a2a.manage joins with 0055 — outbound peers are
 *   operator-approved);
 * - member: plugin.read + plugin.invoke — a member can browse installs and
 *   execute components through the standard platform, but not import,
 *   manage, or recover;
 * - mcp.* is deliberately NOT granted to member: outbound MCP traffic is
 *   operator-approved. A human who needs it gets a role (or a tenant custom
 *   role) carrying mcp.*; a machine principal gets mcp.call through its
 *   service-account scopes instead;
 * - platform_operator, license_admin, platform_auditor, api_admin,
 *   model_admin, usage_admin, team_owner: nothing (their legacy slices have
 *   no resource-authorization surface).
 *
 * Two independent layers make this safe for member: plugin.invoke lets a
 * member execute an mcp-server COMPONENT through the standard platform, and
 * InstalledMcpPolicy.authorize('call') then independently demands mcp.call
 * — the MCP layer cannot be reached on plugin.invoke alone.
 */
export const RESOURCE_ROLE_GRANTS: Readonly<Record<string, readonly ResourcePermissionCode[]>> =
  Object.freeze({
    system_admin: [
      'plugin.import',
      'plugin.manage',
      'plugin.invoke',
      'plugin.read',
      'plugin.recover',
      'mcp.approve',
      'mcp.connect',
      'mcp.list',
      'mcp.call',
      'mcp.recover',
      'a2a.manage'
    ],
    platform_operator: [],
    license_admin: [],
    platform_auditor: [],
    tenant_admin: [
      'plugin.import',
      'plugin.manage',
      'plugin.invoke',
      'plugin.read',
      'plugin.recover',
      'mcp.approve',
      'mcp.connect',
      'mcp.list',
      'mcp.call',
      'mcp.recover',
      'a2a.manage'
    ],
    api_admin: [],
    model_admin: [],
    usage_admin: [],
    team_owner: [],
    member: ['plugin.read', 'plugin.invoke']
  });

// ---------------------------------------------------------------------------
// Combined catalogs (for opt-in directory seeding)
// ---------------------------------------------------------------------------

/**
 * Legacy 43 + resource 11 permission definitions, for environments that
 * seed both generations at once (the Web host gets the same set from
 * 0040 + 0050 + 0055).
 */
export function combinedPermissionDefinitions(): PermissionDefinition[] {
  const legacyCodes = new Set(PERMISSION_DEFINITIONS.map((definition) => definition.code));
  return [
    ...PERMISSION_DEFINITIONS,
    ...RESOURCE_PERMISSION_DEFINITIONS.filter((definition) => !legacyCodes.has(definition.code))
  ];
}

/**
 * Legacy matrix + resource grants merged per role, same contract as above.
 * The frozen legacy matrix is never mutated; the result is a fresh object.
 */
export function combinedRolePermissionGrants(): Record<string, string[]> {
  const merged: Record<string, string[]> = {};
  for (const [role, codes] of Object.entries(ROLE_PERMISSION_GRANTS)) {
    merged[role] = [...codes];
  }
  for (const [role, codes] of Object.entries(RESOURCE_ROLE_GRANTS)) {
    const existing = merged[role] ?? [];
    merged[role] = [...new Set([...existing, ...codes])];
  }
  return merged;
}
