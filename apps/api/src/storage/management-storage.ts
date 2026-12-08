import { postgresEngine, sqliteEngine, type StorageTransaction } from '@keeco/storage';
import { MonthlyBudgetService } from '@keeco/usage';
import type { OpsStore } from './ops-store.js';
import { SqlOpsStore, openSqliteOpsStore } from './ops-store.js';
import {
  SqlAdminDirectory,
  openSqliteAdminDirectory,
  type AdminDirectoryStore
} from './admin-directory-store.js';
import { SqlMonthlyQuotaAdmin, type MonthlyQuotaAdminStore } from './monthly-quota-admin-store.js';
import { SqlOrganizationTeams, type OrganizationTeamStore } from './organization-team-store.js';
import { openSqliteMonthlyBudget } from './budget-store-sqlite.js';
import {
  SqlCostGovernanceStore,
  localCostGovernanceHost,
  webCostGovernanceHost
} from './cost-governance-store.js';
import { openSqliteUsageStore } from './usage-store-sqlite.js';
import {
  SqlEnterpriseAuthStore,
  openSqliteEnterpriseAuthStore,
  type EnterpriseAuthStore
} from './enterprise-auth-store.js';
import {
  SqlUsageStatisticsStore,
  usageTenantSummaries,
  type UsageLabels,
  type UsageStatisticsStore
} from './usage-statistics-store.js';
import { localUsageStatisticsHost, webUsageStatisticsHost } from './usage-statistics-hosts.js';
import type { BrandingServiceDeps } from '@keeco/branding';
import { SqlBranding, openSqliteBranding } from './branding-store.js';
import {
  SqlLoginHostStore,
  openSqliteLoginHostStore,
  type LoginHostStore
} from './login-host-store.js';
import { SqlTagUsageReader, type TagsServiceDeps } from '@keeco/tags';
import { SqlTags, openSqliteTags } from './tag-store.js';
import { SqlAdminAuditStore, type AdminAuditStore } from './admin-audit-store.js';
import { PgDatabaseMonitor } from './database-monitor-pg.js';
import { SqliteDatabaseMonitor } from './database-monitor-sqlite.js';
import type { DatabaseMonitor } from './database-monitor.js';
import type { Pool } from 'pg';
import type { SqliteDatabase } from '@keeco/storage/local';
import { SqlTenantStore, openSqliteTenantStore, type TenantStore } from './tenant-store.js';
import {
  SqlModelGraphStore,
  openSqliteModelGraphStore,
  type ModelGraphStore
} from './model-graph-store.js';

/** Borrow the one application database. Adapters never open a second authority. */
export type ApplicationDatabase =
  { engine: 'postgresql'; pool: Pool } | { engine: 'sqlite'; database: SqliteDatabase };
export interface ManagementStorage<Tx> {
  ops: OpsStore;
  teams: OrganizationTeamStore<Tx>;
  directory: AdminDirectoryStore;
  monthly: MonthlyQuotaAdminStore<Tx>;
  usage: UsageStatisticsStore;
  enterpriseAuth: EnterpriseAuthStore;
  tags: Pick<TagsServiceDeps, 'store' | 'audit' | 'transactor' | 'usage'>;
  branding: Pick<BrandingServiceDeps, 'store' | 'hostResolver' | 'audit' | 'transactor'>;
  loginHosts: LoginHostStore;
  audit: AdminAuditStore;
  databaseMonitor: DatabaseMonitor;
  tenants: TenantStore;
  modelGraphs: ModelGraphStore;
}
const tagsDeps = (tags: SqlTags): ManagementStorage<unknown>['tags'] => ({
  store: tags,
  transactor: tags,
  audit: tags,
  usage: tags.usage
});
/** Catalog names reach usage statistics through the host; without them ids are shown. */
const noLabels: UsageLabels = async () => new Map();
export async function managementStorage(
  database: ApplicationDatabase,
  hosts: { usageLabels?: UsageLabels } = {}
): Promise<ManagementStorage<StorageTransaction>> {
  const usageLabels = hosts.usageLabels ?? noLabels;
  if (database.engine === 'postgresql') {
    const budget = new MonthlyBudgetService(database.pool);
    const branding = new SqlBranding(postgresEngine(database.pool, { detached: true }));
    return {
      ops: new SqlOpsStore(postgresEngine(database.pool, { detached: true })),
      directory: new SqlAdminDirectory(budget.ledger, budget),
      teams: new SqlOrganizationTeams(postgresEngine(database.pool), budget, {
        directorySync: true
      }),
      monthly: new SqlMonthlyQuotaAdmin(
        budget.ledger,
        budget,
        new SqlCostGovernanceStore(
          postgresEngine(database.pool, { detached: true }),
          webCostGovernanceHost(database.pool, usageLabels)
        )
      ),
      usage: new SqlUsageStatisticsStore(
        postgresEngine(database.pool, { detached: true }),
        webUsageStatisticsHost(
          database.pool,
          postgresEngine(database.pool, { detached: true }),
          budget,
          usageLabels
        )
      ),
      enterpriseAuth: new SqlEnterpriseAuthStore(postgresEngine(database.pool)),
      tags: tagsDeps(
        new SqlTags(
          postgresEngine(database.pool, { detached: true }),
          new SqlTagUsageReader(postgresEngine(database.pool, { detached: true }))
        )
      ),
      branding: { store: branding, hostResolver: branding, audit: branding, transactor: branding },
      loginHosts: new SqlLoginHostStore(postgresEngine(database.pool)),
      audit: new SqlAdminAuditStore(postgresEngine(database.pool)),
      databaseMonitor: new PgDatabaseMonitor(database.pool),
      tenants: new SqlTenantStore(
        budget.ledger,
        budget,
        usageTenantSummaries(postgresEngine(database.pool, { detached: true }), {
          runs: async () => true
        })
      ),
      modelGraphs: new SqlModelGraphStore(postgresEngine(database.pool, { detached: true }))
    };
  }
  const budget = await openSqliteMonthlyBudget(database.database);
  const tags = await openSqliteTags(database.database);
  const loginHosts = await openSqliteLoginHostStore(database.database);
  const branding = await openSqliteBranding(database.database);
  return {
    ops: await openSqliteOpsStore(database.database),
    directory: await openSqliteAdminDirectory(database.database, budget),
    teams: new SqlOrganizationTeams(sqliteEngine(database.database), budget.service),
    monthly: new SqlMonthlyQuotaAdmin(
      budget.storage,
      budget.service,
      new SqlCostGovernanceStore(
        (await openSqliteUsageStore(database.database)).engine,
        localCostGovernanceHost(sqliteEngine(database.database), usageLabels)
      )
    ),
    usage: new SqlUsageStatisticsStore(
      sqliteEngine(database.database),
      localUsageStatisticsHost(sqliteEngine(database.database), budget.service, usageLabels)
    ),
    enterpriseAuth: await openSqliteEnterpriseAuthStore(database.database),
    tags: tagsDeps(tags),
    branding: { store: branding, hostResolver: branding, audit: branding, transactor: branding },
    loginHosts,
    audit: new SqlAdminAuditStore(sqliteEngine(database.database)),
    databaseMonitor: new SqliteDatabaseMonitor(database.database),
    tenants: await openSqliteTenantStore(
      database.database,
      usageTenantSummaries(sqliteEngine(database.database), {
        // The desktop opens the execution ledger with the agent runtime, which may not be installed.
        runs: async () =>
          !!(
            await database.database.query(
              "SELECT 1 FROM sqlite_master WHERE type='table' AND name='agent_runs'"
            )
          ).rows.length
      })
    ),
    modelGraphs: await openSqliteModelGraphStore(database.database)
  };
}
