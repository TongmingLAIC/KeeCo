import type { AppConfig } from '@keeco/config';
import type { Context, Fiber } from '@keeco/cordis';
import {
  AccountParticipationService,
  AccountPrincipalFacet,
  DevicePrincipalFacet,
  IdentityService,
  LoginThrottle,
  SqlIdentityStore,
  createCompositePrincipalPlugin,
  purgePersonalHostData,
  type DeviceCredentialAuthority
} from '@keeco/identity';
import {
  accountIdentityRegistration,
  teamSpacesRegistration,
  type Composition
} from '@keeco/plugins';
import { postgresEngine, type createPool } from '@keeco/storage';
import { createSessionGuard, readSessionToken, type SessionGuard } from '../../session-auth.js';

type Pool = ReturnType<typeof createPool>;

export interface IdentityAssemblyDeps {
  readonly pool: Pool | null;
  /** Test/deployment override; the PG-backed service is the default authority. */
  readonly identityOverride: IdentityService | null | undefined;
  readonly config: AppConfig;
  readonly composition: Composition;
  readonly context: Context;
}

export interface IdentityAssembly {
  readonly identityStore: SqlIdentityStore | null;
  readonly accountIdentityFiber: Fiber | null;
  readonly teamSpaceFiber: Fiber | null;
  readonly identity: IdentityService | null;
  readonly scope: { tenantId: string; workspaceId: string };
  readonly accountParticipation: AccountParticipationService | null;
  readonly accountIdentity: Context['accountIdentity']['accounts'] | null;
  readonly teamSpaces: Context['teamSpaces']['teams'] | null;
  readonly sessionGuard: SessionGuard | null;
  readonly deviceTrustForPrincipal: { current: DeviceCredentialAuthority | null };
}

/** Display provenance only; resource authorization is still evaluated per operation. */
export async function loadAccountProfile(
  pool: Pool | null,
  accountId: string
): Promise<{ displayName: string; email: string | null }> {
  const row = pool
    ? (
        await pool.query<{ display_name: string | null; email: string | null }>(
          `SELECT u.display_name,u.email FROM identity_accounts a
             JOIN identity_users u ON u.id=a.owner_user_id
             WHERE a.id=$1 AND a.status='active' LIMIT 1`,
          [accountId]
        )
      ).rows[0]
    : undefined;
  return {
    displayName: row?.display_name ?? '账号用户',
    email: row?.email ?? null
  };
}

export async function loadAccountMemberships(
  pool: Pool | null,
  accountId: string
): Promise<Array<{ tenantId: string; tenantName: string; role: string; state: 'active' }>> {
  if (!pool) return [];
  const rows = await pool.query<{
    tenant_id: string;
    tenant_name: string | null;
    role: string | null;
  }>(
    `SELECT u.tenant_id,t.name AS tenant_name,COALESCE(u.roles->>0,'member') AS role
         FROM identity_account_memberships m
         JOIN identity_users u ON u.id=m.user_id AND u.tenant_id=m.tenant_id
         JOIN identity_tenants t ON t.id=u.tenant_id
         WHERE m.account_id=$1 AND m.status='linked' AND u.status='active' AND t.status='active'`,
    [accountId]
  );
  return rows.rows.map((row) => ({
    tenantId: String(row.tenant_id),
    tenantName: row.tenant_name ?? String(row.tenant_id),
    role: row.role ?? 'member',
    state: 'active' as const
  }));
}

/**
 * Identity assembly for the Web host: stores, the account/team-space Cordis
 * mounts, the session guard and the composite principal plugin. Without a
 * database the foundation stays in its documented trusted-local profile
 * (single operator, loopback-class trust) and every handle is null.
 */
export async function assembleIdentity(deps: IdentityAssemblyDeps): Promise<IdentityAssembly> {
  const { pool, config, composition, context } = deps;
  const identityStore = pool
    ? new SqlIdentityStore(postgresEngine(pool, { detached: true }), {
        purgeHost: purgePersonalHostData
      })
    : null;
  const identity =
    deps.identityOverride ??
    (identityStore
      ? new IdentityService({
          store: identityStore,
          tenantId: config.runtime.tenantId
        })
      : null);
  const scope = { tenantId: config.runtime.tenantId, workspaceId: config.runtime.workspaceId };
  const accountParticipation = pool ? new AccountParticipationService(pool) : null;
  const accountIdentityFiber = pool
    ? await composition.mount(
        accountIdentityRegistration(pool, {
          sessionTtlMs: config.identity.sessionTtlMs,
          rememberMeTtlMs: config.identity.rememberMeTtlMs,
          throttle: new LoginThrottle({
            maxAttempts: config.identity.maxLoginAttempts,
            lockoutMs: config.identity.lockoutMs
          })
        })
      )
    : null;
  const accountIdentity = accountIdentityFiber ? context.accountIdentity.accounts : null;

  const teamSpaceFiber = pool ? await composition.mount(teamSpacesRegistration(pool)) : null;
  const teamSpaces = teamSpaceFiber ? context.teamSpaces.teams : null;
  const sessionGuard = identity
    ? createSessionGuard({
        identity,
        cookieName: config.identity.cookieName,
        ...(accountParticipation ? { participation: accountParticipation } : {}),
        ...(accountIdentity ? { accounts: accountIdentity } : {})
      })
    : null;
  // 2026-10-30 设计 §4.1：主体服务（仅 Web）。账号 facet 解析会话，
  // 设备 facet 解析云端设备通道的 Bearer 凭据（§7.5）；设备信任库在
  // 后文装配，这里经惰性引用接线——装配完成前解析不出设备主体（fail-closed）。
  const deviceTrustForPrincipal: { current: DeviceCredentialAuthority | null } = { current: null };
  if (sessionGuard && identity && accountParticipation) {
    const accountFacet = new AccountPrincipalFacet(
      async (facts) => {
        const cookie = facts.headers['cookie'];
        const token = readSessionToken(
          Array.isArray(cookie) ? cookie.join(';') : cookie,
          config.identity.cookieName
        );
        if (!token) return null;
        const principal = await sessionGuard.resolve(token).catch(() => null);
        if (!principal?.accountId || !principal.session) return null;
        return {
          accountId: principal.accountId,
          tenantId: principal.user.tenantId,
          userId: principal.user.id,
          sessionId: String(principal.session.id ?? '')
        };
      },
      {
        profile: (accountId) => loadAccountProfile(pool, accountId),
        memberships: (accountId) => loadAccountMemberships(pool, accountId)
      }
    );
    await composition.mount({
      name: '@keeco/identity/principal',
      plugin: createCompositePrincipalPlugin([
        accountFacet,
        new DevicePrincipalFacet({
          resolveDevicePrincipal: (input) =>
            deviceTrustForPrincipal.current
              ? deviceTrustForPrincipal.current.resolveDevicePrincipal(input)
              : Promise.resolve(null)
        })
      ])
    });
  }
  return {
    identityStore,
    accountIdentityFiber,
    teamSpaceFiber,
    identity,
    scope,
    accountParticipation,
    accountIdentity,
    teamSpaces,
    sessionGuard,
    deviceTrustForPrincipal
  };
}
