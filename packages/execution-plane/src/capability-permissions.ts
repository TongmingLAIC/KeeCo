import {
  isWebApplicationTool,
  webApplicationCall,
  webApplicationMode
} from './web-application-call.js';
import { AccountParticipationService } from '@keeco/identity';
import type { IdentityAuthentication } from '@keeco/identity';
import {
  currentEnterpriseCapabilityPolicyBasis,
  setEnterpriseCapabilityPolicy,
  type EnterpriseCapabilityPolicyCommand
} from './capability-policy-evidence.js';
import { ownedSessionProjectFile, pgProjects } from '@keeco/plugins/sessions';
import { PgRunStore } from '@keeco/agent-runtime';
import { pgSessionOwnershipPolicy } from './session-tool-waivers-pg.js';
import { pgExecutor, postgresEngine, postgresTransactionEngine } from '@keeco/storage';
import type { Pool, PoolClient } from 'pg';
import type { SystemCapabilitySource } from './system-capability-catalog.js';
import {
  CapabilityPermissions as Core,
  type CapabilityPermissionStorage,
  type CapabilityAvailabilitySource
} from './capability-permissions-core.js';
import { SqlCapabilityPermissionStorage } from './capability-permission-storage.js';
export * from './capability-permissions-core.js';

/** Node host composition; the policy and storage-owned path are shared unchanged. */
export class CapabilityPermissions extends Core {
  private readonly managedCaller?: Pool;

  override assertCall(...args: Parameters<Core['assertCall']>) {
    const pool = this.managedCaller;
    if (pool) {
      // Native dispatch may already hold installation, account and resource locks.
      // Keep approval and policy reads on that client, including the common pre/post checks.
      const database = pgExecutor(pool);
      if (database !== pool)
        return this.transactionView(database as PoolClient).assertCall(...args);
    }
    return super.assertCall(...args);
  }
  setEnterprisePolicy(source: IdentityAuthentication, command: EnterpriseCapabilityPolicyCommand) {
    return setEnterpriseCapabilityPolicy(this, source, command);
  }
  constructor(
    storage: Pool | CapabilityPermissionStorage,
    catalog?: SystemCapabilitySource,
    availability?: CapabilityAvailabilitySource
  ) {
    super(
      storage,
      catalog,
      {
        participation: (pool) => new AccountParticipationService(pool),
        sessionOwnership: pgSessionOwnershipPolicy,
        runs: (pool) => new PgRunStore(pool),
        // A checked-out client keeps reads and writes inside the caller's transaction.
        storage: (pool) =>
          new SqlCapabilityPermissionStorage(
            'release' in pool
              ? postgresTransactionEngine(pool as unknown as PoolClient)
              : postgresEngine(pool, { detached: true }),
            new PgRunStore(pool),
            { owner: 'account' }
          ),
        transactionClient: (pool) => {
          const database = pgExecutor(pool);
          return database === pool ? null : (database as PoolClient);
        },
        sessionFolder: async (pool, actor, id) => {
          const target = await ownedSessionProjectFile(pgProjects(pool), actor, id);
          return target && 'projectId' in target && target.lifecycle === 'active'
            ? target.projectId
            : null;
        },
        webApplicationCall,
        isWebApplicationTool,
        webApplicationMode,
        policyBasis: currentEnterpriseCapabilityPolicyBasis
      },
      availability
    );
    if (!('identity' in storage)) this.managedCaller = storage;
  }
}
