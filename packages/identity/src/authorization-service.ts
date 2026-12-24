import {
  canonicalRoleCode,
  isInfrastructurePermission,
  isTenantRoleTemplate,
  validateRoleAssignment,
  type DirectoryTx,
  type EffectiveAccess,
  type IdentityAuditEntry,
  type IdentityAuditWriter,
  type IdentityTransactor,
  type PermissionDirectoryEntry,
  type RoleDirectoryEntry,
  type RoleDirectoryStore
} from './role-directory.js';
import type { ServiceAccountAuthority } from './service-accounts/port.js';
import type { IdentityStore } from './store.js';
import { operationAvailable, type OperationProfile } from './operation-policy.js';
import { authorizationSnapshotDigest } from './authorization-evidence.js';
import {
  identityGovernanceAuthoritySchema,
  identityGovernanceSnapshot,
  verifyIdentityGovernanceEvidence,
  type IdentityGovernanceAuthority,
  type IdentityGovernanceReceipt
} from './governance-evidence.js';

/** Historical observation of the original directory; not a reusable grant. */
function governanceObservation(
  access: EffectiveAccess,
  requiredPermission: string | null,
  authority?: IdentityGovernanceAuthority
) {
  return {
    schemaVersion: 1,
    policyVersion: 'identity-role-governance-v1',
    actorRoles: [...access.roles].sort(),
    requiredPermission,
    ...(authority ? { authority } : {})
  };
}

/**
 * Effective-permission judgment and role-governance use cases, ported
 * from the legacy identity services:
 *
 * - `authorize` recomputes every decision from the directory — the input is
 *   an authenticated subject id plus an explicit resource scope, never a
 *   client-supplied role/permission/admin claim. This mirrors the legacy
 *   `SessionService.Principal`, which re-read user, tenant and role tables
 *   on every request because session tokens carry no roles.
 * - Scope/anchor rule (the legacy two-SQL split made explicit): a
 *   tenant-bound subject is judged through its own tenant anchor and can
 *   NEVER satisfy a platform-scope query; a platform principal (tenantId '',
 *   the controlled mapping of the legacy `tenant_id IS NULL` users) is judged
 *   through the platform anchor — its effective set has no tenant filter,
 *   exactly like the legacy `permissionsForSystemUserSQL`. A role NAME is
 *   never accepted as proof of platform authority.
 * - Role administration ports `RoleAdministrationService.AssignRoles` /
 *   `RoleCatalogService`: role.read-gated catalog reads, self-assignment and
 *   cross-tenant rejection, the legacy role hierarchy, and role replacement
 *   committed in one transaction with a persistent audit record. The actor's
 *   subject/tenant facts and effective authority are re-read INSIDE that
 *   transaction under a row lock, so a concurrent revocation cannot slip
 *   between the authority read and the commit.
 */

export type AuthorizationScope = { kind: 'tenant'; tenantId: string } | { kind: 'platform' };

export interface AuthorizationQuery {
  /** Authenticated subject (identity user id); never a client claim. */
  subjectId: string;
  /**
   * Which subject population `subjectId` names. Default (and explicit
   * 'user') reads the identity users store; 'service' reads the
   * service-account authority — a machine principal is judged by its
   * account scopes, never by directory roles (see authorize).
   */
  subjectKind?: 'user' | 'service';
  scope: AuthorizationScope;
  permission: string;
}

export type AuthorizationReason =
  | 'allow'
  | 'operation_not_available'
  | 'unknown_subject'
  | 'subject_inactive'
  | 'scope_mismatch'
  | 'unknown_tenant'
  | 'tenant_suspended'
  | 'unknown_permission'
  | 'not_granted';

export interface AuthorizationDecision {
  allowed: boolean;
  reason: AuthorizationReason;
}

/** Dependency failure — never a deny, never an allow. */
export class AuthorizationUnavailableError extends Error {
  constructor(message = 'Identity authorization authority is unavailable') {
    super(message);
    this.name = 'AuthorizationUnavailableError';
  }
}

/** US08: the session-side facts authorization needs — supplied structurally
 * by the composition root so identity never imports the session package. */
export interface SessionResourceSource {
  /** Effective session role, or null when the principal is not a member. */
  sessionRole(input: {
    tenantId: string;
    sessionId: string;
    principalType: 'human' | 'agent' | 'service';
    principalId: string;
  }): Promise<'owner' | 'editor' | 'reviewer' | 'viewer' | null>;
  /**
   * Explicit role→permission-code grants for THIS decision's session (e.g.
   * from bound resource declarations). The operator/composition root owns
   * the taxonomy; identity never guesses code semantics.
   */
  grantedCodes(input: { tenantId: string; sessionId: string }): Promise<ReadonlySet<string>>;
}

export type RoleAdministrationKind =
  'unauthenticated' | 'forbidden' | 'invalid' | 'unavailable' | 'not_found';

export class RoleAdministrationError extends Error {
  constructor(
    readonly kind: RoleAdministrationKind,
    readonly code: string,
    message: string
  ) {
    super(message);
    this.name = 'RoleAdministrationError';
  }
}

/** Authenticated actor for governance operations — ids only, no roles. */
export interface AuthorizationActor {
  userId: string;
  tenantId: string;
}

export interface IdentityAuthorizationDeps {
  /** Trusted composition boundary. Omission retains existing Web behavior. */
  operationProfile?: OperationProfile | (() => OperationProfile);
  /** Subject facts (existence, status, tenant). Null wiring is unavailable. */
  users: IdentityStore | null;
  /** The role/permission directory authority. Null wiring is unavailable. */
  directory: RoleDirectoryStore | null;
  /**
   * US08 session-scoped resource authorization (契约 §6 — tool params and
   * artifact previews share the session audience). The composition root
   * wires the session membership source (over SessionParticipants /
   * readingPositionOf — the ONE derivation) plus the explicit role→code
   * grants. Absent = no session grants exist and authorizeWithSession is a
   * pure passthrough to authorize(): today's behavior, unchanged.
   */
  sessionResources?: SessionResourceSource | null;
  /**
   * Service-account facts for `subjectKind: 'service'` queries. Optional:
   * null/absent wiring makes a SERVICE-subject authorize throw
   * AuthorizationUnavailableError (fail-closed), while user-subject queries
   * keep working — a deployment without machine principals pays nothing.
   */
  serviceAccounts?: ServiceAccountAuthority | null;
  transactor: IdentityTransactor | null;
  audit: IdentityAuditWriter | null;
  /**
   * L2 expert-mode switch (RBAC target design §3/阶段 2): tenant custom roles
   * stay refused until the operator explicitly enables them in YAML
   * (`identity.customRoles.enabled`). Default OFF — an expert mode that was
   * never switched on does not exist.
   */
  customRolesEnabled?: boolean;
  now?: () => Date;
}

export class IdentityAuthorizationService {
  private readonly configuredOperationProfile: OperationProfile | (() => OperationProfile);
  private readonly users: IdentityStore | null;
  private readonly directory: RoleDirectoryStore | null;
  private readonly sessionResources: SessionResourceSource | null;
  private readonly serviceAccounts: ServiceAccountAuthority | null;
  private readonly transactor: IdentityTransactor | null;
  private readonly audit: IdentityAuditWriter | null;
  private readonly customRolesEnabled: boolean;
  private readonly now: () => Date;
  private closedFlag = false;
  private active = 0;
  private readonly idle: Array<() => void> = [];

  constructor(deps: IdentityAuthorizationDeps) {
    this.configuredOperationProfile = deps.operationProfile ?? 'web';
    this.users = deps.users;
    this.directory = deps.directory;
    this.sessionResources = deps.sessionResources ?? null;
    this.serviceAccounts = deps.serviceAccounts ?? null;
    this.transactor = deps.transactor;
    this.audit = deps.audit;
    this.customRolesEnabled = deps.customRolesEnabled ?? false;
    this.now = deps.now ?? (() => new Date());
  }

  get closed(): boolean {
    return this.closedFlag;
  }

  /** Stop admitting new calls; disposal waits for in-flight calls to settle. */
  close(): void {
    this.closedFlag = true;
  }

  async drain(): Promise<void> {
    if (this.active === 0) return;
    await new Promise<void>((resolve) => {
      this.idle.push(resolve);
    });
  }

  private assertOpen(): void {
    if (this.closedFlag) throw new AuthorizationUnavailableError('Authorization service is closed');
  }

  private get operationProfile(): OperationProfile {
    return typeof this.configuredOperationProfile === 'function'
      ? this.configuredOperationProfile()
      : this.configuredOperationProfile;
  }

  private assertManagementAvailable(): void {
    if (this.operationProfile !== 'web')
      throw new RoleAdministrationError(
        'forbidden',
        'operation_not_available',
        'Operation is not available in this runtime'
      );
  }

  private async track<T>(work: () => Promise<T>): Promise<T> {
    this.active += 1;
    try {
      return await work();
    } finally {
      this.active -= 1;
      if (this.active === 0) {
        const waiters = this.idle.splice(0);
        for (const resolve of waiters) resolve();
      }
    }
  }

  private requireDirectory(): RoleDirectoryStore {
    if (!this.directory) throw new AuthorizationUnavailableError();
    return this.directory;
  }

  /**
   * Resolve the anchor a decision must be read through, applying the
   * subject/scope rules. Returns the anchor tenant id, or a deny/throw
   * outcome. Tenant-bound subjects: tenant status gates both scopes and the
   * platform scope is unreachable (scope_mismatch). Platform principals: no
   * tenant row exists for the '' anchor (legacy parity — the system-user SQL
   * never joined tenants), and a tenant-scope query naming '' is malformed.
   */
  private async resolveAnchor(
    subjectTenantId: string,
    scope: AuthorizationScope,
    tx?: DirectoryTx
  ): Promise<
    | { ok: true; anchor: string }
    | { ok: false; deny: AuthorizationDecision; error: RoleAdministrationError }
  > {
    const directory = this.requireDirectory();
    if (subjectTenantId === '') {
      if (scope.kind === 'tenant' && scope.tenantId === '') {
        return {
          ok: false,
          deny: deny('scope_mismatch'),
          error: new RoleAdministrationError(
            'forbidden',
            'scope_mismatch',
            'Tenant scope must name a real tenant'
          )
        };
      }
      return { ok: true, anchor: '' };
    }
    const tenantStatus = await directory.getTenantStatus(subjectTenantId, tx);
    if (tenantStatus === null) {
      return {
        ok: false,
        deny: deny('unknown_tenant'),
        error: new RoleAdministrationError('forbidden', 'unknown_tenant', 'Tenant not found')
      };
    }
    if (tenantStatus === 'suspended') {
      return {
        ok: false,
        deny: deny('tenant_suspended'),
        error: new RoleAdministrationError('forbidden', 'tenant_suspended', 'Tenant is suspended')
      };
    }
    if (scope.kind === 'platform') {
      // Tenant memberships never prove platform authority — the legacy
      // system-user SQL required tenant_id IS NULL, so a tenant-bound role
      // set was structurally invisible to platform checks.
      return {
        ok: false,
        deny: deny('scope_mismatch'),
        error: new RoleAdministrationError('forbidden', 'scope_mismatch', 'Cross-scope access')
      };
    }
    if (scope.tenantId !== subjectTenantId) {
      return {
        ok: false,
        deny: deny('scope_mismatch'),
        error: new RoleAdministrationError('forbidden', 'scope_mismatch', 'Cross-tenant access')
      };
    }
    return { ok: true, anchor: subjectTenantId };
  }

  /**
   * The single permission judgment. Every negative outcome is an explicit
   * deny with a reason; only a dependency failure throws (unavailable),
   * because a broken authority must reject, never default to allow.
   *
   * Service subjects (`subjectKind: 'service'`) take a separate path: the
   * account's tenant anchor judges them, they hold NO directory roles, and
   * the account's `scopes` array IS the machine permission set — allow iff
   * it names the code. The facts are re-read on every call, so enabling,
   * disabling, or re-scoping the account (or suspending its owner or its
   * tenant) flips the very next decision; credential revocation stays the
   * authentication layer's job (the gateway key verify), while account
   * disable is the directory-level kill switch. Unwired service-account
   * dependency → AuthorizationUnavailableError, never a deny-as-allow.
   */
  async authorize(query: AuthorizationQuery): Promise<AuthorizationDecision> {
    this.assertOpen();
    if (!operationAvailable(this.operationProfile, query.permission))
      return deny('operation_not_available');
    return this.track(async () => {
      if (query.subjectKind === 'service') return this.authorizeServiceSubject(query);
      const directory = this.requireDirectory();
      if (!this.users) throw new AuthorizationUnavailableError();
      const subject = await this.users.getUser(query.subjectId);
      if (!subject) return deny('unknown_subject');
      if (subject.status !== 'active' || !(await this.users.isAccountSubjectActive(subject.id)))
        return deny('subject_inactive');

      const resolved = await this.resolveAnchor(subject.tenantId, query.scope);
      if (!resolved.ok) return resolved.deny;

      const permission = await directory.getPermissionByCode(query.permission);
      if (!permission) return deny('unknown_permission');

      const permissions = await directory.effectivePermissions(resolved.anchor, subject.id);
      return permissions.includes(permission.code)
        ? { allowed: true, reason: 'allow' }
        : deny('not_granted');
    });
  }

  /**
   * US08 session-scoped resource decision (契约 §6): directory grants OR
   * session-role grants allow. The session side never widens identity
   * verdicts beyond the codes the composition root declared for the
   * session, subject status/tenant gates still apply (they run inside
   * authorize), and with no session source wired this is a pure
   * passthrough — identity behavior is unchanged for every existing caller.
   */
  async authorizeWithSession(
    query: AuthorizationQuery & { sessionId: string }
  ): Promise<AuthorizationDecision> {
    if (!this.sessionResources) return this.authorize(query);
    const base = await this.authorize(query);
    // A session grant can fill a missing grant, never revive a disabled
    // subject, cross an authority boundary, or lift the runtime ceiling.
    if (base.allowed || base.reason !== 'not_granted') return base;
    const role = await this.sessionResources.sessionRole({
      tenantId:
        query.scope.kind === 'tenant'
          ? query.scope.tenantId
          : /* platform scope has no session anchor */ '',
      sessionId: query.sessionId,
      principalType: query.subjectKind === 'service' ? 'service' : 'human',
      principalId: query.subjectId
    });
    if (!role) return base;
    const codes = await this.sessionResources.grantedCodes({
      tenantId: query.scope.kind === 'tenant' ? query.scope.tenantId : '',
      sessionId: query.sessionId
    });
    return codes.has(query.permission) ? { allowed: true, reason: 'allow' } : base;
  }

  /**
   * Service-principal judgment (round 22). Order of facts, each documented:
   *  1. platform scope → scope_mismatch BEFORE any account read — service
   *     accounts are structurally tenant-bound (there is no platform anchor
   *     for a machine principal), and the composite lookup below needs the
   *     scope's tenant id to exist at all;
   *  2. a tenant scope naming '' is malformed (same guard as resolveAnchor);
   *  3. composite `tenant + subjectId` read → null is unknown_subject: a
   *     colliding id in another tenant reads as unknown, never as that
   *     tenant's account;
   *  4. account disabled, or the owner row not active (suspended, archived,
   *     deleted → missing) → subject_inactive;
   *  5. tenant status gates (unknown_tenant / tenant_suspended);
   *  6. unknown permission code → unknown_permission;
   *  7. allow iff the account's scopes name the code, else not_granted.
   */
  private async authorizeServiceSubject(query: AuthorizationQuery): Promise<AuthorizationDecision> {
    const directory = this.requireDirectory();
    if (!this.serviceAccounts) throw new AuthorizationUnavailableError();
    if (query.scope.kind === 'platform') return deny('scope_mismatch');
    if (query.scope.tenantId === '') return deny('scope_mismatch');

    const principal = await this.serviceAccounts.read({
      tenantId: query.scope.tenantId,
      subjectId: query.subjectId
    });
    if (!principal) return deny('unknown_subject');
    if (principal.status !== 'active') return deny('subject_inactive');
    if (principal.owner.status !== 'active') return deny('subject_inactive');

    const tenantStatus = await directory.getTenantStatus(query.scope.tenantId);
    if (tenantStatus === null) return deny('unknown_tenant');
    if (tenantStatus === 'suspended') return deny('tenant_suspended');

    const permission = await directory.getPermissionByCode(query.permission);
    if (!permission) return deny('unknown_permission');

    return principal.scopes.includes(permission.code)
      ? { allowed: true, reason: 'allow' }
      : deny('not_granted');
  }

  /**
   * Effective roles/permissions of a USER subject, re-read from the
   * directory. User-only by design: service subjects hold no roles and no
   * directory-derived permissions — their machine permission set is the
   * account's `scopes` array, read through the service-account authority.
   */
  async effectiveFor(subjectId: string, scope: AuthorizationScope): Promise<EffectiveAccess> {
    this.assertOpen();
    return this.track(async () => {
      const directory = this.requireDirectory();
      if (!this.users) throw new AuthorizationUnavailableError();
      const subject = await this.users.getUser(subjectId);
      if (!subject)
        throw new RoleAdministrationError('not_found', 'user_not_found', 'User not found');
      if (subject.status !== 'active' || !(await this.users.isAccountSubjectActive(subject.id))) {
        throw new RoleAdministrationError('forbidden', 'subject_inactive', 'Subject is not active');
      }
      const resolved = await this.resolveAnchor(subject.tenantId, scope);
      if (!resolved.ok) throw resolved.error;
      const access = await directory.effectiveAccess(resolved.anchor, subject.id);
      return this.operationProfile === 'web'
        ? access
        : {
            ...access,
            roles: [],
            permissions: access.permissions.filter((code) =>
              operationAvailable(this.operationProfile, code)
            )
          };
    });
  }

  /** Role catalog (legacy RoleCatalogService.Roles: role.read | workspace.access). */
  async listRoleCatalog(actor: AuthorizationActor): Promise<RoleDirectoryEntry[]> {
    this.assertOpen();
    this.assertManagementAvailable();
    return this.track(async () => {
      await this.requireCatalogRead(actor);
      return this.requireDirectory().listRoles();
    });
  }

  /** Permission catalog (legacy RoleCatalogService.Permissions). */
  async listPermissionCatalog(actor: AuthorizationActor): Promise<PermissionDirectoryEntry[]> {
    this.assertOpen();
    this.assertManagementAvailable();
    return this.track(async () => {
      await this.requireCatalogRead(actor);
      const catalog = await this.requireDirectory().listPermissions();
      // D3 presentation layering: the infrastructure tier (sandbox.* /
      // agent.runtime.* / platform.*) is presented to platform principals
      // only. Judgment is untouched — tenant holders keep the codes; this is
      // the catalog VIEW, not the authority (no migration, no rescoping).
      if (actor.tenantId === '') return catalog;
      return catalog.filter((entry) => !isInfrastructurePermission(entry.code));
    });
  }

  /**
   * Tenant custom roles (legacy 0279 template system) — L2 expert mode. The
   * capability is gated by `customRolesEnabled` (config
   * `identity.customRoles.enabled`, DEFAULT OFF): when off, every define/assign
   * refuses with `custom_roles_disabled` regardless of actor authority — an
   * expert mode that is not enabled does not exist. When on, the actor must be
   * a tenant-scoped member administrator (`user.create`, the same gate as
   * legacy roles/update), the template must be a tenant template, and the
   * mutation + audit commit atomically on the directory transaction.
   */
  async defineTenantRole(input: {
    actor: AuthorizationActor;
    id: string;
    name: string;
    permissionTemplate: string;
    ipAddress?: string | undefined;
    userAgent?: string | undefined;
  }): Promise<IdentityGovernanceReceipt> {
    input = structuredClone(input);
    this.assertOpen();
    return this.track(async () => {
      const { actor } = input;
      this.assertCustomRolesEnabled();
      return this.withinTenantGovernance(
        actor,
        'user.create',
        async (directory, tx, governance) => {
          if (!isTenantRoleTemplate(input.permissionTemplate)) {
            throw new RoleAdministrationError(
              'invalid',
              'invalid_roles',
              `invalid permission template: ${input.permissionTemplate}`
            );
          }
          await directory.defineTenantRole(
            {
              id: input.id,
              tenantId: actor.tenantId,
              name: input.name,
              permissionTemplate: input.permissionTemplate,
              status: 'active'
            },
            tx
          );
          return this.recordGovernance(
            {
              tenantId: actor.tenantId,
              actorUserId: actor.userId,
              action: 'identity.tenant_role.define',
              resourceType: 'tenant_role',
              resourceId: input.id,
              ipAddress: input.ipAddress,
              userAgent: input.userAgent,
              payload: {
                name: input.name,
                permissionTemplate: input.permissionTemplate,
                governance
              },
              at: this.now().toISOString()
            },
            tx
          );
        }
      );
    });
  }

  /** Expert-mode tenant role assignment — same gate and guard as define. */
  async assignTenantRole(input: {
    actor: AuthorizationActor;
    userId: string;
    roleId: string;
    scope: 'tenant' | 'team';
    ipAddress?: string | undefined;
    userAgent?: string | undefined;
  }): Promise<IdentityGovernanceReceipt> {
    input = structuredClone(input);
    this.assertOpen();
    return this.track(async () => {
      const { actor } = input;
      this.assertCustomRolesEnabled();
      return this.withinTenantGovernance(
        actor,
        'user.create',
        async (directory, tx, governance) => {
          if (actor.userId === input.userId) {
            throw new RoleAdministrationError('forbidden', 'forbidden', 'Not allowed');
          }
          const target = await directory.governanceSubject(input.userId, tx);
          if (!target || target.tenantId !== actor.tenantId) {
            throw new RoleAdministrationError('not_found', 'user_not_found', 'User not found');
          }
          await directory.assignTenantRole(
            {
              tenantId: actor.tenantId,
              userId: input.userId,
              roleId: input.roleId,
              scope: input.scope,
              status: 'active'
            },
            tx
          );
          return this.recordGovernance(
            {
              tenantId: actor.tenantId,
              actorUserId: actor.userId,
              action: 'identity.tenant_role.assign',
              resourceType: 'tenant_role',
              resourceId: input.roleId,
              ipAddress: input.ipAddress,
              userAgent: input.userAgent,
              payload: { userId: input.userId, scope: input.scope, governance },
              at: this.now().toISOString()
            },
            tx
          );
        }
      );
    });
  }

  /** Expert-mode kill switch: off means refuse before any authority read. */
  private assertCustomRolesEnabled(): void {
    if (!this.customRolesEnabled) {
      throw new RoleAdministrationError(
        'forbidden',
        'custom_roles_disabled',
        'Custom roles are an expert mode; enable identity.customRoles.enabled to use them'
      );
    }
  }

  /**
   * Shared prologue for tenant governance mutations: wiring check, tenant
   * scope check, then run `work` INSIDE one directory transaction in which
   * the actor is row-locked and re-authorized for `permission` (the same
   * lock-then-judge pattern as replaceUserRoles — a racing revocation cannot
   * validate a stale grant). Mutation and audit commit atomically.
   */
  private async withinTenantGovernance(
    actor: AuthorizationActor,
    permission: string,
    work: (
      directory: RoleDirectoryStore,
      tx: DirectoryTx,
      governance: ReturnType<typeof governanceObservation>
    ) => Promise<IdentityGovernanceReceipt>
  ): Promise<IdentityGovernanceReceipt> {
    this.assertManagementAvailable();
    if (!this.directory || !this.users || !this.transactor || !this.audit) {
      throw new RoleAdministrationError(
        'unavailable',
        'identity_unavailable',
        'Identity role administration is not fully wired'
      );
    }
    if (actor.tenantId === '') {
      throw new RoleAdministrationError('forbidden', 'forbidden', 'Not allowed');
    }
    const directory = this.directory;
    return this.transactor.within(async (tx) => {
      const locked = await directory.lockGovernanceSubject(actor.userId, tx);
      if (!locked) {
        throw new RoleAdministrationError('unauthenticated', 'unauthenticated', 'Unknown actor');
      }
      const access = await this.actorAccess(actor, tx);
      if (!access.permissions.includes(permission)) {
        throw new RoleAdministrationError('forbidden', 'forbidden', `${permission} is required`);
      }
      // D7 presentation cut at the governance boundary: member/role
      // administration concepts do not exist in a personal space — this is
      // not insufficient permission (403), the surface is absent (404).
      const kind = await directory.getTenantKind(actor.tenantId, tx);
      if (kind === 'personal' || kind === 'team') {
        throw new RoleAdministrationError(
          'not_found',
          kind === 'team' ? 'team_space' : 'personal_space',
          'Organization role administration is not available in this work context'
        );
      }
      const authority = await this.governanceAuthority(actor, tx);
      const receipt = await work(
        directory,
        tx,
        governanceObservation(access, permission, authority)
      );
      await this.verifyGovernance(actor, access, tx, authority);
      return receipt;
    });
  }

  /**
   * Effective roles/permissions of another tenant user (legacy
   * RoleCatalogService.Effective: tenant-scoped actor with role.read).
   */
  async effectiveForUser(actor: AuthorizationActor, userId: string): Promise<EffectiveAccess> {
    this.assertOpen();
    this.assertManagementAvailable();
    return this.track(async () => {
      const actorAccess = await this.actorAccess(actor);
      if (!actorAccess.permissions.includes('role.read')) {
        throw new RoleAdministrationError('forbidden', 'forbidden', 'role.read is required');
      }
      return this.effectiveFor(userId, { kind: 'tenant', tenantId: actor.tenantId });
    });
  }

  /**
   * Port of legacy AssignRoles: cross-tenant, self-assignment and hierarchy
   * checks run against the actor's directory-computed roles — never against
   * transport-supplied claims. The actor's subject facts, tenant status and
   * effective authority are re-read INSIDE the replacement transaction under
   * a row lock on the actor, so revoking the actor's roles concurrently with
   * this call cannot leave a validated escalation in flight. Replacement and
   * audit commit atomically.
   */
  async replaceUserRoles(input: {
    actor: AuthorizationActor;
    tenantId: string;
    userId: string;
    roles: readonly string[];
    /** Optional transport facts for the persistent audit record. */
    ipAddress?: string | undefined;
    userAgent?: string | undefined;
  }): Promise<IdentityGovernanceReceipt> {
    input = structuredClone(input);
    this.assertOpen();
    this.assertManagementAvailable();
    return this.track(async () => {
      const directory = this.requireDirectory();
      if (!this.users || !this.transactor || !this.audit) {
        throw new RoleAdministrationError(
          'unavailable',
          'identity_unavailable',
          'Identity role administration is not fully wired'
        );
      }
      const { actor, tenantId, userId } = input;
      if (actor.tenantId === '' || actor.tenantId !== tenantId || actor.userId === userId) {
        throw new RoleAdministrationError('forbidden', 'forbidden', 'Not allowed');
      }
      const entry: IdentityAuditEntry = {
        tenantId,
        actorUserId: actor.userId,
        action: 'identity.roles.replace',
        resourceType: 'user',
        resourceId: userId,
        ipAddress: input.ipAddress,
        userAgent: input.userAgent,
        payload: { roles: [...input.roles] },
        at: this.now().toISOString()
      };
      return this.transactor.within(async (tx) => {
        // Serialize against concurrent changes to the ACTOR row: the lock
        // holds until commit, so the subject facts and the authority read
        // below cannot be mooted by a racing suspension or revocation.
        const locked = await directory.lockGovernanceSubject(actor.userId, tx);
        if (!locked) {
          throw new RoleAdministrationError('unauthenticated', 'unauthenticated', 'Unknown actor');
        }
        const subject = await this.subjectFacts(actor.userId, tx);
        if (!subject) {
          throw new RoleAdministrationError('unauthenticated', 'unauthenticated', 'Unknown actor');
        }
        if (!subject.active) {
          throw new RoleAdministrationError('forbidden', 'subject_inactive', 'Actor is not active');
        }
        // The actor's anchor is a membership fact from the store, not a claim.
        if (subject.tenantId !== actor.tenantId) {
          throw new RoleAdministrationError('forbidden', 'scope_mismatch', 'Actor anchor mismatch');
        }
        const tenantStatus = await directory.getTenantStatus(subject.tenantId, tx);
        if (tenantStatus === null) {
          throw new RoleAdministrationError('forbidden', 'unknown_tenant', 'Tenant not found');
        }
        if (tenantStatus === 'suspended') {
          throw new RoleAdministrationError('forbidden', 'tenant_suspended', 'Tenant is suspended');
        }
        // D7: role administration does not exist in a personal space — the
        // sole member already holds tenant_admin and can never be demoted or
        // removed (a personal space must have its owner).
        const tenantKind = await directory.getTenantKind(subject.tenantId, tx);
        if (tenantKind === 'personal' || tenantKind === 'team') {
          throw new RoleAdministrationError(
            'not_found',
            tenantKind === 'team' ? 'team_space' : 'personal_space',
            'Organization role administration is not available in this work context'
          );
        }
        const actorAccess = await directory.effectiveAccess(actor.tenantId, actor.userId, tx);
        if (!validateRoleAssignment(actorAccess.roles, input.roles)) {
          throw new RoleAdministrationError(
            'forbidden',
            'role_escalation',
            'Role assignment would escalate privileges'
          );
        }
        const target = await this.subjectFacts(userId, tx);
        if (!target || target.tenantId !== tenantId) {
          throw new RoleAdministrationError('not_found', 'user_not_found', 'User not found');
        }
        const roleEntries = await directory.getRolesByCodes(input.roles, tx);
        if (roleEntries.length !== input.roles.length) {
          throw new RoleAdministrationError('invalid', 'invalid_roles', 'Unknown role codes');
        }
        const roleIds = roleEntries.map((entry) => entry.id);
        const authority = await this.governanceAuthority(actor, tx);
        await directory.replaceUserRoles({ tenantId, userId, roleIds, tx });
        const receipt = await this.recordGovernance(
          {
            ...entry,
            payload: {
              ...entry.payload,
              governance: governanceObservation(actorAccess, null, authority),
              resolvedRoles: roleEntries.map(({ id, code, scope }) => ({ id, code, scope }))
            }
          },
          tx
        );
        await this.verifyGovernance(actor, actorAccess, tx, authority);
        return receipt;
      });
    });
  }

  private async requireCatalogRead(actor: AuthorizationActor): Promise<void> {
    const access = await this.actorAccess(actor);
    if (
      !access.permissions.includes('role.read') &&
      !access.permissions.includes('workspace.access')
    ) {
      throw new RoleAdministrationError('forbidden', 'forbidden', 'role.read is required');
    }
  }

  private async verifyGovernance(
    actor: AuthorizationActor,
    expected: EffectiveAccess,
    tx: DirectoryTx,
    expectedAuthority: IdentityGovernanceAuthority | undefined
  ): Promise<void> {
    const current = await this.actorAccess(actor, tx);
    const snapshot = (value: EffectiveAccess) => ({
      roles: [...value.roles].sort(),
      permissions: [...value.permissions].sort()
    });
    if (
      authorizationSnapshotDigest(snapshot(current)) !==
        authorizationSnapshotDigest(snapshot(expected)) ||
      authorizationSnapshotDigest((await this.governanceAuthority(actor, tx)) ?? null) !==
        authorizationSnapshotDigest(expectedAuthority ?? null)
    )
      throw new RoleAdministrationError(
        'forbidden',
        'governance_authority_changed',
        'Governance authority changed'
      );
  }

  private async governanceAuthority(actor: AuthorizationActor, tx: DirectoryTx) {
    const read = this.directory!.governanceAuthority;
    if (!read) return undefined;
    return identityGovernanceAuthoritySchema.parse(
      await read.call(this.directory, actor.tenantId, actor.userId, tx)
    );
  }

  private async recordGovernance(
    entry: IdentityAuditEntry,
    tx: DirectoryTx
  ): Promise<IdentityGovernanceReceipt> {
    if (!identityGovernanceSnapshot(entry))
      throw new RoleAdministrationError(
        'unavailable',
        'governance_evidence_mismatch',
        'Governance evidence does not match the command'
      );
    const receipt = await this.audit!.record(structuredClone(entry), tx);
    // Legacy writers have no stable evidence ID; never fabricate an approval reference.
    if (!receipt || receipt.status === 'legacy-incomplete') return { status: 'legacy-incomplete' };
    if (!verifyIdentityGovernanceEvidence(receipt.basis, entry))
      throw new RoleAdministrationError(
        'unavailable',
        'governance_evidence_mismatch',
        'Governance evidence does not match the command'
      );
    return structuredClone(receipt);
  }

  /**
   * Actor's own effective access, recomputed from the directory with the same
   * subject/anchor/tenant fact checks as authorize: the actor must exist, be
   * active, sit on the anchor it claims, and its tenant must be registered
   * and not suspended (platform anchors have no tenant row by design).
   */
  private async actorAccess(actor: AuthorizationActor, tx?: DirectoryTx): Promise<EffectiveAccess> {
    const directory = this.requireDirectory();
    const subject = await this.subjectFacts(actor.userId, tx);
    if (!subject) {
      throw new RoleAdministrationError('unauthenticated', 'unauthenticated', 'Unknown actor');
    }
    if (!subject.active) {
      throw new RoleAdministrationError('forbidden', 'subject_inactive', 'Actor is not active');
    }
    if (subject.tenantId !== actor.tenantId) {
      throw new RoleAdministrationError('forbidden', 'scope_mismatch', 'Actor anchor mismatch');
    }
    // Reading the actor's OWN anchor is not a resource-scoped decision: a
    // platform principal resolves through the platform anchor (legacy
    // system-user SQL), a tenant member through its tenant.
    const resolved =
      subject.tenantId === ''
        ? { ok: true as const, anchor: '' }
        : await this.resolveAnchor(
            subject.tenantId,
            { kind: 'tenant', tenantId: subject.tenantId },
            tx
          );
    if (!resolved.ok) throw resolved.error;
    return directory.effectiveAccess(resolved.anchor, subject.id, tx);
  }

  /**
   * Subject facts: active means an active user linked to an active account.
   * Inside a directory transaction they are read through it, so they hold
   * what the transaction locked; outside one, from the users store.
   */
  private async subjectFacts(
    userId: string,
    tx?: DirectoryTx
  ): Promise<{ id: string; tenantId: string; active: boolean } | null> {
    if (tx) {
      const subject = await this.requireDirectory().governanceSubject(userId, tx);
      return (
        subject && {
          id: subject.id,
          tenantId: subject.tenantId,
          active: subject.status === 'active' && subject.accountActive
        }
      );
    }
    if (!this.users) throw new AuthorizationUnavailableError();
    const user = await this.users.getUser(userId);
    if (!user) return null;
    return {
      id: user.id,
      tenantId: user.tenantId,
      active: user.status === 'active' && (await this.users.isAccountSubjectActive(user.id))
    };
  }
}

function deny(reason: AuthorizationReason): AuthorizationDecision {
  return { allowed: false, reason };
}

/**
 * Canonicalize request roles once for callers that need the tolerant legacy
 * surface (e.g. membership import accepting `employee`). The strict role
 * replacement path does NOT canonicalize: unknown codes fail the catalog
 * lookup exactly like the legacy GetByCodes.
 */
export function canonicalRoleList(roles: readonly string[]): string[] {
  return [...new Set(roles.map(canonicalRoleCode))];
}
