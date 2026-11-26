import { isEntityId, newEntityId } from '@keeco/ids';
import {
  credentialKey,
  type CredentialMutationReader,
  type PreparedCredentialRecord
} from '@keeco/credentials';
import type { SqliteDriverStatement } from '@keeco/storage/driver';
import type { ConnectionIndexRecord, ProviderAppOwner } from './connection-core-store.js';

export interface LegacyConnectionScope {
  readonly tenantId: string;
  readonly userId: string;
  readonly connectionId: string;
  /** Current authoritative owner, supplied by the trusted migration service. */
  readonly owner?: ProviderAppOwner;
}

/** Trusted migration owner proves identity and provider mappings before returning this plan.
 * An imported grant is never made executable merely by creating an index row. */
export interface LegacyConnectionMigrationPlan {
  readonly connection: Omit<ConnectionIndexRecord, 'createdAt' | 'updatedAt'>;
  readonly owner: ProviderAppOwner;
  readonly accountLabel: string;
  readonly sourceStatus: 'active' | 'expired' | 'revoked';
  readonly connectedAt: string;
  readonly application?: {
    readonly clientId: string;
    /** On reuse this is the exact ciphertext whose plaintext was checked. */
    readonly credential: PreparedCredentialRecord;
    readonly existing: boolean;
    readonly external: {
      readonly subject: string;
      readonly tenantKey: string;
      readonly label: string;
      readonly existing: boolean;
    };
  };
}

export interface LegacyMigrationReader extends CredentialMutationReader {
  table(name: 'connection_provider_apps' | 'connection_external_accounts'): string;
}

export interface ConnectionMigrationStore {
  migrateLegacyConnection(
    scope: LegacyConnectionScope,
    prepare: (reader: LegacyMigrationReader) => Promise<LegacyConnectionMigrationPlan>
  ): Promise<ConnectionIndexRecord>;
}

export const CONNECTION_LEGACY_MIGRATION_TABLE = `CREATE TABLE connection_legacy_migrations (
  connection_id TEXT PRIMARY KEY,
  migration_id TEXT NOT NULL UNIQUE,
  tenant_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  provider_id TEXT NOT NULL,
  owner_kind TEXT NOT NULL CHECK (owner_kind IN ('account','local-owner')),
  owner_id TEXT NOT NULL,
  source_format TEXT NOT NULL CHECK (source_format='sealed-connection-v1'),
  source_sealed_payload TEXT NOT NULL,
  source_updated_at TEXT NOT NULL,
  source_created_at TEXT NOT NULL,
  source_status TEXT NOT NULL CHECK (source_status IN ('active','expired','revoked')),
  source_credential_revision INTEGER NOT NULL CHECK (source_credential_revision>0),
  account_label TEXT NOT NULL,
  mapped_operations TEXT NOT NULL,
  created_at TEXT NOT NULL
)`;

/** Called under the same writer lock as credentials. Reader uses parameterized SQL;
 * the PG adapter accepts both native $n and the shared ? statement form. */
export async function prepareLegacyMigration(
  reader: CredentialMutationReader,
  scope: LegacyConnectionScope,
  prepare: (reader: LegacyMigrationReader) => Promise<LegacyConnectionMigrationPlan>,
  table: (name: string) => string,
  clock: 'sqlite' | 'postgres'
): Promise<{ existing: Record<string, unknown> } | { statements: SqliteDriverStatement[] }> {
  if (!isEntityId(scope.connectionId) || !scope.tenantId || !scope.userId)
    throw new Error('legacy_migration_invalid_scope');
  const prior = (
    await reader.query(`SELECT * FROM ${table('connections')} WHERE id=?`, [scope.connectionId])
  ).rows[0];
  const receipt = (
    await reader.query(
      `SELECT tenant_id,user_id,owner_kind,owner_id FROM ${table('connection_legacy_migrations')} WHERE connection_id=?`,
      [scope.connectionId]
    )
  ).rows[0];
  if (prior || receipt) {
    if (
      !prior ||
      !receipt ||
      prior.tenant_id !== scope.tenantId ||
      prior.user_id !== scope.userId ||
      receipt.tenant_id !== scope.tenantId ||
      receipt.user_id !== scope.userId ||
      (scope.owner !== undefined &&
        (receipt.owner_kind !== scope.owner.kind || receipt.owner_id !== scope.owner.id))
    )
      throw new Error('legacy_migration_conflict');
    return { existing: prior };
  }
  const source = (
    await reader.query(
      `SELECT sealed_payload FROM ${table('credential_records')} WHERE tenant_id=? AND scope='connection' AND record_id=?${clock === 'postgres' ? ' FOR UPDATE' : ''}`,
      [scope.tenantId, scope.connectionId]
    )
  ).rows[0];
  if (!source || typeof source.sealed_payload !== 'string')
    throw new Error('legacy_migration_source_missing');
  let active = true;
  let plan: LegacyConnectionMigrationPlan;
  try {
    plan = await prepare({
      table: (name) => {
        if (!active) throw new Error('credential_mutation_reader_closed');
        return table(name);
      },
      query: (sql, params) => {
        if (!active) return Promise.reject(new Error('credential_mutation_reader_closed'));
        return reader.query(sql, params);
      }
    });
  } finally {
    active = false;
  }
  const c = plan.connection;
  if (
    c.connectionId !== scope.connectionId ||
    (scope.owner !== undefined &&
      (plan.owner.kind !== scope.owner.kind || plan.owner.id !== scope.owner.id)) ||
    c.tenantId !== scope.tenantId ||
    c.userId !== scope.userId ||
    !['active', 'expired', 'revoked'].includes(plan.sourceStatus) ||
    c.status !== (plan.sourceStatus === 'revoked' ? 'revoked' : 'reauth_required') ||
    c.grantedScopes.length !== 0 ||
    !c.enabledOperations.length ||
    c.enabledOperations.some((id) => !/^[a-z][a-z0-9-]*$/.test(id)) ||
    new Set(c.enabledOperations).size !== c.enabledOperations.length ||
    !/^[a-z][a-z0-9-]*$/.test(c.providerId) ||
    !/^[a-z][a-z0-9-]*$/.test(c.authMethod) ||
    !Number.isSafeInteger(c.credentialRevision) ||
    c.credentialRevision < 1 ||
    !isEntityId(plan.owner.id) ||
    !['account', 'local-owner'].includes(plan.owner.kind) ||
    !plan.accountLabel ||
    !Number.isFinite(Date.parse(plan.connectedAt)) ||
    (c.expiresAt !== null && !Number.isFinite(Date.parse(c.expiresAt))) ||
    (c.providerAppId !== null && !isEntityId(c.providerAppId)) ||
    (c.providerAppId === null && c.authMethod !== 'secret-input') ||
    (c.externalAccountId !== null && (!isEntityId(c.externalAccountId) || c.providerAppId === null))
  )
    throw new Error('legacy_migration_invalid_plan');
  const now = clock === 'postgres' ? 'clock_timestamp()' : "strftime('%Y-%m-%dT%H:%M:%fZ','now')";
  const statements: SqliteDriverStatement[] = [];
  const application = plan.application;
  const shareLock = clock === 'postgres' ? ' FOR SHARE' : '';
  if (application) {
    const secret = application.credential;
    const external = application.external;
    if (
      !c.providerAppId ||
      !c.externalAccountId ||
      plan.owner.kind !== 'account' ||
      !application.clientId ||
      !external.subject ||
      !external.tenantKey ||
      !external.label ||
      !secret.tenantId ||
      secret.key !== credentialKey('provider-app', c.providerAppId) ||
      !secret.sealedPayload ||
      (!application.existing && secret.tenantId !== c.tenantId)
    )
      throw new Error('legacy_migration_invalid_plan');
    if (!application.existing) {
      statements.push(
        {
          sql: `INSERT INTO ${table('connection_provider_apps')}
          (id,provider_id,app_type,client_type,tenant_id,tenant_scope,client_id,secret_ref,redirect_uris,status,created_at,updated_at,owner_kind,owner_id)
          SELECT ?,?,'personal','confidential',?,?,?,?,'[]','active',${now},${now},?,?
          WHERE NOT EXISTS (SELECT 1 FROM ${table('connection_provider_apps')}
            WHERE provider_id=? AND app_type='personal' AND owner_kind=? AND owner_id=? AND client_id=?) RETURNING id`,
          params: [
            c.providerAppId,
            c.providerId,
            secret.tenantId,
            secret.tenantId,
            application.clientId,
            secret.key,
            plan.owner.kind,
            plan.owner.id,
            c.providerId,
            plan.owner.kind,
            plan.owner.id,
            application.clientId
          ],
          expectRows: 1
        },
        {
          sql: `INSERT INTO ${table('credential_records')} (tenant_id,scope,record_id,sealed_payload,updated_at)
          VALUES (?,'provider-app',?,?,${now}) RETURNING record_id`,
          params: [secret.tenantId, c.providerAppId, secret.sealedPayload],
          expectRows: 1
        }
      );
    } else {
      statements.push(
        {
          sql: `SELECT id FROM ${table('connection_provider_apps')} WHERE id=? AND provider_id=?
          AND app_type='personal' AND client_type='confidential' AND status='active'
          AND owner_kind=? AND owner_id=? AND tenant_id=? AND client_id=? AND secret_ref=?${shareLock}`,
          params: [
            c.providerAppId,
            c.providerId,
            plan.owner.kind,
            plan.owner.id,
            secret.tenantId,
            application.clientId,
            secret.key
          ],
          expectRows: 1
        },
        {
          sql: `SELECT record_id FROM ${table('credential_records')} WHERE tenant_id=? AND scope='provider-app'
          AND record_id=? AND sealed_payload=?${shareLock}`,
          params: [secret.tenantId, c.providerAppId, secret.sealedPayload],
          expectRows: 1
        }
      );
    }
    if (!external.existing)
      statements.push({
        sql: `INSERT INTO ${table('connection_external_accounts')} (id,provider_id,provider_app_id,subject,tenant_key,label,first_seen_at)
        SELECT ?,?,?,?,?,?,${now} WHERE NOT EXISTS (SELECT 1 FROM ${table('connection_external_accounts')}
          WHERE provider_app_id=? AND subject=?) RETURNING id`,
        params: [
          c.externalAccountId,
          c.providerId,
          c.providerAppId,
          external.subject,
          external.tenantKey,
          external.label,
          c.providerAppId,
          external.subject
        ],
        expectRows: 1
      });
    else
      statements.push({
        sql: `SELECT id FROM ${table('connection_external_accounts')} WHERE id=? AND provider_id=? AND provider_app_id=? AND subject=? AND tenant_key=?${shareLock}`,
        params: [
          c.externalAccountId,
          c.providerId,
          c.providerAppId,
          external.subject,
          external.tenantKey
        ],
        expectRows: 1
      });
  }
  if (c.providerAppId !== null)
    statements.push({
      sql: `SELECT id FROM ${table('connection_provider_apps')} WHERE id=? AND provider_id=? AND status='active'
        AND ((app_type<>'personal' AND (tenant_id=? OR tenant_id IS NULL)) OR (app_type='personal' AND owner_kind=? AND owner_id=?))${shareLock}`,
      params: [c.providerAppId, c.providerId, c.tenantId, plan.owner.kind, plan.owner.id],
      expectRows: 1
    });
  if (c.externalAccountId !== null)
    statements.push({
      sql: `SELECT id FROM ${table('connection_external_accounts')} WHERE id=? AND provider_app_id=? AND provider_id=?`,
      params: [c.externalAccountId, c.providerAppId, c.providerId],
      expectRows: 1
    });
  statements.push(
    {
      sql: `INSERT INTO ${table('connection_legacy_migrations')}
      (connection_id,migration_id,tenant_id,user_id,provider_id,owner_kind,owner_id,source_format,
      source_sealed_payload,source_updated_at,source_created_at,source_status,source_credential_revision,account_label,mapped_operations,created_at)
      SELECT record_id,?,tenant_id,?,?,?,?,'sealed-connection-v1',sealed_payload,CAST(updated_at AS TEXT),?,?,?,?,?,${now}
      FROM ${table('credential_records')} WHERE tenant_id=? AND scope='connection' AND record_id=? AND sealed_payload=? RETURNING connection_id`,
      params: [
        newEntityId(),
        c.userId,
        c.providerId,
        plan.owner.kind,
        plan.owner.id,
        plan.connectedAt,
        plan.sourceStatus,
        c.credentialRevision,
        plan.accountLabel,
        JSON.stringify(c.enabledOperations),
        c.tenantId,
        c.connectionId,
        source.sealed_payload
      ],
      expectRows: 1
    },
    {
      sql: `INSERT INTO ${table('connections')}
      (id,tenant_id,user_id,provider_id,provider_app_id,external_account_id,auth_method,granted_scopes,enabled_operations,status,credential_revision,expires_at,created_at,updated_at,display_label)
      VALUES (?,?,?,?,?,?,?,'[]',?,?,?,?,?,${now},?) RETURNING *`,
      params: [
        c.connectionId,
        c.tenantId,
        c.userId,
        c.providerId,
        c.providerAppId,
        c.externalAccountId,
        c.authMethod,
        JSON.stringify(c.enabledOperations),
        c.status,
        c.credentialRevision,
        c.expiresAt,
        plan.connectedAt,
        plan.accountLabel
      ],
      expectRows: 1
    }
  );
  return { statements };
}
