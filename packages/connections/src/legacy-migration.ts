import { isEntityId, newEntityId } from '@keeco/ids';
import {
  credentialKey,
  type CredentialReader,
  type PreparedCredentialRecord
} from '@keeco/credentials';
import type { EngineValue, StorageEngine, StorageTransaction } from '@keeco/storage/driver';
import { CommitRefused, exactlyOne, held, liveNow } from './commit-guards.js';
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

export interface ConnectionMigrationStore {
  /** `prepare` reads through the migration's own transaction and does database work only. */
  migrateLegacyConnection(
    scope: LegacyConnectionScope,
    prepare: (reader: CredentialReader) => Promise<LegacyConnectionMigrationPlan>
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

async function absent(
  tx: StorageTransaction,
  sql: string,
  params: readonly EngineValue[]
): Promise<void> {
  if ((await tx.query(sql, params)).rows.length > 0) throw new CommitRefused();
}

/**
 * Runs under the key every writer of the legacy credential record holds.
 * `prepare` reads outside any transaction and may be slow. The transaction
 * that publishes its plan first writes each row the plan relied on, under
 * the predicates it relied on, so none has changed and none can before the
 * transaction ends; a row that has refuses the whole migration.
 */
export async function migrateLegacyConnection(
  engine: StorageEngine,
  scope: LegacyConnectionScope,
  prepare: (reader: CredentialReader) => Promise<LegacyConnectionMigrationPlan>
): Promise<Record<string, EngineValue>> {
  if (!isEntityId(scope.connectionId) || !scope.tenantId || !scope.userId)
    throw new Error('legacy_migration_invalid_scope');
  const prior = (await engine.query('SELECT * FROM connections WHERE id=?', [scope.connectionId]))
    .rows[0];
  const receipt = (
    await engine.query(
      'SELECT tenant_id,user_id,owner_kind,owner_id FROM connection_legacy_migrations WHERE connection_id=?',
      [scope.connectionId]
    )
  ).rows[0];
  if (prior || receipt) {
    if (
      !prior ||
      !receipt ||
      prior['tenant_id'] !== scope.tenantId ||
      prior['user_id'] !== scope.userId ||
      receipt['tenant_id'] !== scope.tenantId ||
      receipt['user_id'] !== scope.userId ||
      (scope.owner !== undefined &&
        (receipt['owner_kind'] !== scope.owner.kind || receipt['owner_id'] !== scope.owner.id))
    )
      throw new Error('legacy_migration_conflict');
    return prior;
  }
  const source = (
    await engine.query(
      `SELECT sealed_payload, updated_at FROM credential_records
        WHERE tenant_id=? AND scope='connection' AND record_id=?`,
      [scope.tenantId, scope.connectionId]
    )
  ).rows[0];
  if (!source || typeof source['sealed_payload'] !== 'string')
    throw new Error('legacy_migration_source_missing');
  let active = true;
  let plan: LegacyConnectionMigrationPlan;
  try {
    plan = await prepare({
      query: (sql, params) =>
        active
          ? engine.query(sql, params)
          : Promise.reject(new Error('legacy_migration_reader_closed'))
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
  const application = plan.application;
  if (
    application &&
    (!c.providerAppId ||
      !c.externalAccountId ||
      plan.owner.kind !== 'account' ||
      !application.clientId ||
      !application.external.subject ||
      !application.external.tenantKey ||
      !application.external.label ||
      !application.credential.tenantId ||
      application.credential.key !== credentialKey('provider-app', c.providerAppId) ||
      !application.credential.sealedPayload ||
      (!application.existing && application.credential.tenantId !== c.tenantId))
  )
    throw new Error('legacy_migration_invalid_plan');
  return engine.transact((tx) =>
    publish(tx, scope, plan, {
      sealedPayload: String(source['sealed_payload']),
      updatedAt: String(source['updated_at'])
    })
  );
}

async function publish(
  tx: StorageTransaction,
  scope: LegacyConnectionScope,
  plan: LegacyConnectionMigrationPlan,
  source: { sealedPayload: string; updatedAt: string }
): Promise<Record<string, EngineValue>> {
  const c = plan.connection;
  const now = liveNow();
  // The plan was made from exactly this sealed record.
  await held(
    tx,
    `SELECT record_id FROM credential_records
      WHERE tenant_id=? AND scope='connection' AND record_id=? AND sealed_payload=?`,
    [scope.tenantId, scope.connectionId, source.sealedPayload]
  );
  await absent(tx, 'SELECT id FROM connections WHERE id=?', [scope.connectionId]);
  await absent(tx, 'SELECT connection_id FROM connection_legacy_migrations WHERE connection_id=?', [
    scope.connectionId
  ]);
  const application = plan.application;
  if (application) {
    const secret = application.credential;
    const external = application.external;
    if (!application.existing) {
      // The personal-app unique index refuses a registration that raced this check.
      await absent(
        tx,
        `SELECT id FROM connection_provider_apps
          WHERE provider_id=? AND app_type='personal' AND owner_kind=? AND owner_id=? AND client_id=?`,
        [c.providerId, plan.owner.kind, plan.owner.id, application.clientId]
      );
      await exactlyOne(
        tx,
        `INSERT INTO connection_provider_apps
          (id,provider_id,app_type,client_type,tenant_id,tenant_scope,client_id,secret_ref,
           redirect_uris,status,created_at,updated_at,owner_kind,owner_id)
          VALUES (?,?,'personal','confidential',?,?,?,?,'[]','active',?,?,?,?) RETURNING id`,
        [
          c.providerAppId,
          c.providerId,
          secret.tenantId,
          secret.tenantId,
          application.clientId,
          secret.key,
          now,
          now,
          plan.owner.kind,
          plan.owner.id
        ]
      );
      await exactlyOne(
        tx,
        `INSERT INTO credential_records (tenant_id,scope,record_id,sealed_payload,created_at,updated_at)
          VALUES (?,'provider-app',?,?,?,?) RETURNING record_id`,
        [secret.tenantId, c.providerAppId, secret.sealedPayload, now, now]
      );
    } else {
      await held(
        tx,
        `SELECT id FROM connection_provider_apps WHERE id=? AND provider_id=?
          AND app_type='personal' AND client_type='confidential' AND status='active'
          AND owner_kind=? AND owner_id=? AND tenant_id=? AND client_id=? AND secret_ref=?`,
        [
          c.providerAppId,
          c.providerId,
          plan.owner.kind,
          plan.owner.id,
          secret.tenantId,
          application.clientId,
          secret.key
        ]
      );
      await held(
        tx,
        `SELECT record_id FROM credential_records
          WHERE tenant_id=? AND scope='provider-app' AND record_id=? AND sealed_payload=?`,
        [secret.tenantId, c.providerAppId, secret.sealedPayload]
      );
    }
    if (!external.existing) {
      await absent(
        tx,
        'SELECT id FROM connection_external_accounts WHERE provider_app_id=? AND subject=?',
        [c.providerAppId, external.subject]
      );
      await exactlyOne(
        tx,
        `INSERT INTO connection_external_accounts
          (id,provider_id,provider_app_id,subject,tenant_key,label,first_seen_at)
          VALUES (?,?,?,?,?,?,?) RETURNING id`,
        [
          c.externalAccountId,
          c.providerId,
          c.providerAppId,
          external.subject,
          external.tenantKey,
          external.label,
          now
        ]
      );
    } else
      await held(
        tx,
        `SELECT id FROM connection_external_accounts
          WHERE id=? AND provider_id=? AND provider_app_id=? AND subject=? AND tenant_key=?`,
        [c.externalAccountId, c.providerId, c.providerAppId, external.subject, external.tenantKey]
      );
  }
  if (c.providerAppId !== null)
    await held(
      tx,
      `SELECT id FROM connection_provider_apps WHERE id=? AND provider_id=? AND status='active'
        AND ((app_type<>'personal' AND (tenant_id=? OR tenant_id IS NULL))
          OR (app_type='personal' AND owner_kind=? AND owner_id=?))`,
      [c.providerAppId, c.providerId, c.tenantId, plan.owner.kind, plan.owner.id]
    );
  if (c.externalAccountId !== null)
    await held(
      tx,
      `SELECT id FROM connection_external_accounts
        WHERE id=? AND provider_app_id=? AND provider_id=?`,
      [c.externalAccountId, c.providerAppId, c.providerId]
    );
  await exactlyOne(
    tx,
    `INSERT INTO connection_legacy_migrations
      (connection_id,migration_id,tenant_id,user_id,provider_id,owner_kind,owner_id,source_format,
       source_sealed_payload,source_updated_at,source_created_at,source_status,
       source_credential_revision,account_label,mapped_operations,created_at)
      VALUES (?,?,?,?,?,?,?,'sealed-connection-v1',?,?,?,?,?,?,?,?) RETURNING connection_id`,
    [
      c.connectionId,
      newEntityId(),
      c.tenantId,
      c.userId,
      c.providerId,
      plan.owner.kind,
      plan.owner.id,
      source.sealedPayload,
      source.updatedAt,
      plan.connectedAt,
      plan.sourceStatus,
      c.credentialRevision,
      plan.accountLabel,
      JSON.stringify(c.enabledOperations),
      now
    ]
  );
  return exactlyOne(
    tx,
    `INSERT INTO connections
      (id,tenant_id,user_id,provider_id,provider_app_id,external_account_id,auth_method,
       granted_scopes,enabled_operations,status,credential_revision,expires_at,created_at,
       updated_at,display_label)
      VALUES (?,?,?,?,?,?,?,'[]',?,?,?,?,?,?,?) RETURNING *`,
    [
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
      now,
      plan.accountLabel
    ]
  );
}
