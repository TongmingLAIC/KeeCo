import { newEntityId } from '@keeco/ids';
import type { StorageTransaction } from '@keeco/storage/driver';
import { newSessionToken, verifyPasswordDetailed } from './password.js';
import { hashSessionToken } from './store.js';
import { permissionOperationClass } from './operation-policy.js';
import { LoginThrottle } from './throttle.js';
import type { AccountAuthentication } from './account-authentication.js';

export type ManagementTenantKind = 'personal' | 'team' | 'organization';

export function managementTenantKind(value: string | undefined): ManagementTenantKind | undefined {
  return value === 'personal' || value === 'team' || value === 'organization' ? value : undefined;
}

export interface ManagementScope {
  userId: string;
  tenantId: string;
  name: string;
  roles: string[];
  /** Present for a tenant scope. The platform scope leaves this unset. */
  kind?: ManagementTenantKind;
  console?: { key: string; installationId: string; digest: string; revision: number };
}
export interface ConsoleInstallation {
  tenantId: string;
  kind?: ManagementTenantKind;
  unavailable?: true;
  installed: boolean;
  revision: number;
  version?: string;
  digest?: string;
  upgradeAvailable?: boolean;
}
export type ManagementGrant = ManagementScope & { permissions: readonly string[] };
export interface ConsoleInstaller {
  canManage(grant: ManagementGrant, subjectId: string): boolean;
  change(input: {
    tenantId: string;
    installed: boolean;
    expectedRevision: number;
    digest?: string | undefined;
    subjectId: string;
    fence(tx: StorageTransaction, at: string): Promise<void>;
  }): Promise<boolean>;
}
interface ConsoleAccess {
  active: ReadonlyMap<ManagementGrant, NonNullable<ManagementScope['console']>>;
  installations?: ReadonlyMap<ManagementGrant, ConsoleInstallation>;
  state?: 'active' | 'not-installed';
}
export interface ManagementConsole {
  readonly catalog: {
    key: string;
    packageKey: string;
    digest?: string;
    installationScope: 'deployment' | 'enterprise';
  };
  readonly installer?: ConsoleInstaller;
  authorize(
    grants: readonly ManagementGrant[],
    subjectId: string
  ): ConsoleAccess | Promise<ConsoleAccess>;
}
export type ManagementConsoles = () => Promise<readonly ManagementConsole[]>;
export class ManagementSessionError extends Error {
  readonly statusCode: number;
  constructor(
    readonly code:
      | 'management_denied'
      | 'management_reauthentication_failed'
      | 'management_login_locked'
      | 'console_installation_conflict'
  ) {
    super(code);
    this.statusCode =
      code === 'management_login_locked'
        ? 429
        : code === 'console_installation_conflict'
          ? 409
          : 403;
  }
}
export interface ManagementPrincipal<A> {
  authentication: A;
  session: { expiresAt: string };
}
export interface ManagementSessionRecord {
  id: string;
  userId: string;
  tenantId: string;
  expiresAt: string;
  binding: string;
}

// Persist the installation generation with the hash. References must match the
// same generation even when issuance races an upgrade or a reinstall.
function consoleBinding(scope: ManagementScope) {
  const pin = scope.console;
  if (!pin) throw new ManagementSessionError('management_denied');
  return hashSessionToken(JSON.stringify([pin.key, pin.installationId, pin.digest, pin.revision]));
}
function managementHash(token: string) {
  const binding = token.startsWith('mgi_') ? 'install' : token.split('_', 2)[1];
  return binding + ':' + hashSessionToken(token);
}
export type VerifiedManagementScope = ManagementScope & {
  expiresAt: string;
  credentialReference: string;
};

/** Storage rechecks the live source and credential version inside the write transaction.
 * Issuance/revocation and their audit records must commit together. */
export interface ManagementSessionStore<A> {
  credential(source: A): Promise<{ version: string; passwordHash: string | null } | null>;
  create(input: {
    id: string;
    source: A;
    scope: ManagementScope;
    tokenHash: string;
    credentialVersion: string;
    expiresAt: string;
  }): Promise<void>;
  find(
    selector: { tokenHash: string } | { reference: string },
    source: A
  ): Promise<ManagementSessionRecord | null>;
  revoke(tokenHash: string, source: A): Promise<void>;
  fenceConsole(
    tx: StorageTransaction,
    at: string,
    source: A,
    scope: VerifiedManagementScope
  ): Promise<void>;
}
/** Authentication policy supplies facts; database choice never grants a role. */
export interface ManagementAuthority<A> {
  subjectKey(source: A): string;
  holdGrant(
    tx: StorageTransaction,
    source: A,
    scope: ManagementScope
  ): Promise<ManagementGrant | null>;
  scopes(source: A): Promise<ManagementGrant[]>;
  permits(scope: ManagementScope, permission: string): Promise<boolean>;
}

function hasManagementPermission(grant: ManagementGrant) {
  return grant.permissions.some((code) => permissionOperationClass(code) === 'management');
}

/** One credential lifecycle for account and trusted-host authentication. */
export class ManagementSessionService<A = AccountAuthentication> {
  private readonly throttle = new LoginThrottle({ maxAttempts: 5, lockoutMs: 900_000 });
  constructor(
    private readonly store: ManagementSessionStore<A>,
    private readonly authority: ManagementAuthority<A>,
    private readonly consoles: ManagementConsoles
  ) {}

  private async access(source: A) {
    const grants = (await this.store.credential(source))
      ? (await this.authority.scopes(source)).filter(hasManagementPermission)
      : [];
    const subjectId = this.authority.subjectKey(source);
    const results = await Promise.all(
      (await this.consoles()).map(async (plugin) => ({
        plugin,
        access: await plugin.authorize(grants, subjectId)
      }))
    );
    const scopes: ManagementScope[] = [];
    const installers: {
      scope: ManagementScope;
      key: string;
      installer: ConsoleInstaller;
      installation: ConsoleInstallation;
    }[] = [];
    // Plugins may narrow the directory's grants but cannot add principals or scopes.
    for (const grant of grants) {
      const { permissions: _, ...scope } = grant;
      for (const { plugin, access } of results) {
        const pin = access.active.get(grant);
        if (pin) scopes.push({ ...scope, console: pin });
        const installation = access.installations?.get(grant);
        if (
          installation?.tenantId === scope.tenantId &&
          plugin.installer?.canManage(grant, subjectId)
        )
          installers.push({
            key: plugin.catalog.key,
            scope,
            installation,
            installer: plugin.installer
          });
      }
    }
    return { scopes, installers, results };
  }
  async status(principal: { authentication: A }) {
    const { scopes, installers, results } = await this.access(principal.authentication);
    return {
      scopes,
      consoleInstallations: installers.map(({ scope, installation }) => ({
        ...installation,
        name: scope.name
      })),
      consoles: results.map(({ plugin, access }) => ({ ...plugin.catalog, state: access.state }))
    };
  }
  async issue(
    principal: ManagementPrincipal<A>,
    tenantId: string,
    password?: string,
    purpose?: 'console-installation'
  ) {
    const source = principal.authentication;
    const key = this.authority.subjectKey(source);
    if (password !== undefined && this.throttle.status(key).locked)
      throw new ManagementSessionError('management_login_locked');
    const access = await this.access(source);
    const scope = purpose
      ? access.installers.find((item) => item.scope.tenantId === tenantId)?.scope
      : access.scopes.find((item) => item.tenantId === tenantId);
    const credential = await this.store.credential(source);
    if (!scope || !credential) throw new ManagementSessionError('management_denied');
    if (
      password !== undefined &&
      (!credential.passwordHash ||
        !(await verifyPasswordDetailed(password, credential.passwordHash)))
    ) {
      this.throttle.recordFailure(key);
      throw new ManagementSessionError('management_reauthentication_failed');
    }
    const deadline = Math.min(Date.now() + 15 * 60_000, Date.parse(principal.session.expiresAt));
    if (!Number.isFinite(deadline) || deadline <= Date.now())
      throw new ManagementSessionError('management_denied');
    const token = (purpose ? 'mgi_' : 'mgs_' + consoleBinding(scope) + '_') + newSessionToken();
    const expiresAt = new Date(deadline).toISOString();
    await this.store.create({
      id: newEntityId(),
      source,
      scope,
      tokenHash: managementHash(token),
      credentialVersion: credential.version,
      expiresAt
    });
    this.throttle.reset(key);
    return { token, expiresAt, scope };
  }
  async resolve(
    token: string,
    principal: ManagementPrincipal<A>
  ): Promise<VerifiedManagementScope | null> {
    if (!token.startsWith('mgs_')) return null;
    const verified = await this.resolveStored(
      { tokenHash: managementHash(token) },
      principal.authentication
    );
    if (!verified) await this.revoke(token, principal);
    return verified?.scope ?? null;
  }
  async resolveReference(
    reference: string,
    authentication: A
  ): Promise<VerifiedManagementScope | null> {
    return (await this.resolveStored({ reference }, authentication))?.scope ?? null;
  }
  async changeConsoleInstallation(
    principal: ManagementPrincipal<A>,
    token: string,
    input: {
      key: string;
      tenantId: string;
      installed: boolean;
      expectedRevision: number;
      digest?: string | undefined;
    }
  ) {
    if (!token.startsWith('mgi_')) throw new ManagementSessionError('management_denied');
    const verified = await this.resolveStored(
      { tokenHash: managementHash(token) },
      principal.authentication,
      true
    );
    if (
      !verified?.installer ||
      verified.key !== input.key ||
      verified.scope.tenantId !== input.tenantId
    )
      throw new ManagementSessionError('management_denied');
    const { scope, installer } = verified;
    const subjectId = this.authority.subjectKey(principal.authentication);
    if (
      !(await installer.change({
        ...input,
        subjectId,
        fence: async (tx, at) => {
          await this.store.fenceConsole(tx, at, principal.authentication, scope);
          const grant = await this.authority.holdGrant(tx, principal.authentication, scope);
          if (!grant || !hasManagementPermission(grant) || !installer.canManage(grant, subjectId))
            throw new ManagementSessionError('management_denied');
        }
      }))
    )
      throw new ManagementSessionError('console_installation_conflict');
  }
  private async resolveStored(
    selector: { tokenHash: string } | { reference: string },
    source: A,
    installationOnly = false
  ) {
    const row = await this.store.find(selector, source);
    if (
      !row ||
      (row.binding === 'install') !== installationOnly ||
      !Number.isFinite(Date.parse(row.expiresAt)) ||
      Date.parse(row.expiresAt) <= Date.now()
    )
      return null;
    const access = await this.access(source);
    const matches = (item: ManagementScope) =>
      item.userId === row.userId && item.tenantId === row.tenantId;
    const installation = installationOnly
      ? access.installers.find((item) => matches(item.scope))
      : undefined;
    const scope = installationOnly ? installation?.scope : access.scopes.find(matches);
    if (!scope || (!installationOnly && consoleBinding(scope) !== row.binding)) return null;
    return {
      key: installation?.key,
      scope: { ...scope, expiresAt: row.expiresAt, credentialReference: row.id },
      installer: installation?.installer
    };
  }
  permits(scope: ManagementScope, permission: string): Promise<boolean> {
    return this.authority.permits(scope, permission);
  }
  revoke(token: string, principal: ManagementPrincipal<A>): Promise<void> {
    return this.store.revoke(managementHash(token), principal.authentication);
  }
}
