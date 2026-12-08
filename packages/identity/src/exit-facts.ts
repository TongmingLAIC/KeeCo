import type { SqliteOwnerDatabase } from './account-store-sqlite.js';
import { sqliteEngine, type StorageEngine } from '@keeco/storage/driver';
import { applyIdentitySqliteMigrations } from './sqlite-schema.js';

/**
 * Identity-owned exit policy facts (EC-05c/EC-08, 退出企业/云不损个人数据).
 *
 * A03's `CloudExitService` builds an exit plan from a facts port whose header
 * assigns the account/enterprise-policy facts to A02. Identity owns no sync
 * resource kinds (session/artifact/document/model-config/memory are A03's);
 * what identity owns is the POLICY CLASSIFICATION for a tenant: which
 * governance an exit plan must apply and whether the account behind the
 * tenant still stands. The assembled facts port (A01's composition) consults
 * this provider before classifying any resource — governance is never
 * widened by callers, only derived here.
 *
 * Classification rules (fail-closed):
 * - Personal tenants (kind='personal') → governance 'none': the account owner
 *   may export and exit; personal data must survive enterprise/cloud exit
 *   untouched.
 * - Organization tenants → governance 'restricted': enterprise policy keeps
 *   resources at their authority; an exiting member exports nothing owned by
 *   the organization.
 * - Unknown tenant → null: the exit plan blocks rather than guessing.
 */
export type ExitGovernance = 'none' | 'restricted';

export interface TenantExitPolicy {
  tenantId: string;
  tenantKind: 'personal' | 'organization';
  /** Derived strictly from tenant kind; callers cannot pass this in. */
  governance: ExitGovernance;
  tenantStatus: string;
  /** Accounts linked into this tenant (membership rows). */
  accountIds: readonly string[];
  /** True when every linked account row is active. */
  accountsActive: boolean;
}

export interface IdentityExitFactsPort {
  /**
   * Policy facts for one tenant. `null` for an unknown tenant — the exit
   * planner treats unreadable facts as a blocker, never as "no governance".
   */
  tenantExitPolicy(tenantId: string): Promise<TenantExitPolicy | null>;
}

/** The exit policy facts of every host; the host supplies the engine. */
export class IdentityExitFacts implements IdentityExitFactsPort {
  constructor(private readonly engine: StorageEngine) {}

  async tenantExitPolicy(tenantId: string): Promise<TenantExitPolicy | null> {
    const tenant = (
      await this.engine.query('SELECT kind, status FROM identity_tenants WHERE id = ?', [tenantId])
    ).rows[0];
    if (!tenant) return null;
    const tenantKind = String(tenant['kind']) === 'personal' ? 'personal' : 'organization';
    const accounts = (
      await this.engine.query(
        `SELECT DISTINCT a.id AS account_id, a.status AS status
         FROM identity_account_memberships m
         JOIN identity_accounts a ON a.id = m.account_id
         WHERE m.tenant_id = ? AND m.status = 'linked'`,
        [tenantId]
      )
    ).rows;
    return {
      tenantId,
      tenantKind,
      governance: tenantKind === 'personal' ? 'none' : 'restricted',
      tenantStatus: String(tenant['status']),
      accountIds: accounts.map((row) => String(row['account_id'])),
      accountsActive: accounts.every((row) => String(row['status']) === 'active')
    };
  }
}

/** A SQLite host applies the identity migrations before reading the facts. */
export async function openSqliteIdentityExitFacts(
  db: SqliteOwnerDatabase
): Promise<IdentityExitFacts> {
  await applyIdentitySqliteMigrations(db);
  return new IdentityExitFacts(sqliteEngine(db));
}
