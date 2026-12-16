import type { StorageEngine, StorageTransaction } from '@keeco/storage/driver';
import type {
  GatewayKeyAuditEntry,
  GatewayKeyAuditWriter,
  GatewayKeyTransactor,
  GatewayKeyTx,
  GovernedKeyStore
} from './governed.js';
import { GATEWAY_KEY_COLUMNS, gatewayKeyRecord } from './sql.js';
import { CURRENT_HASH_SCHEME, type GatewayApiKeyRecord } from './types.js';

/** The governed-key transaction handle: the open engine transaction it writes through. */
export interface SqlGatewayKeyTx extends GatewayKeyTx {
  readonly storage: StorageTransaction;
}

// An identity DirectoryTx, a forged brand or an absent handle is refused
// before any statement runs.
function transactionOf(tx: unknown, owner: string): StorageTransaction {
  if (
    typeof tx !== 'object' ||
    tx === null ||
    (tx as Partial<GatewayKeyTx>).gatewayKeyTx !== 'gateway-key-tx' ||
    !('storage' in tx)
  )
    throw new Error(`transaction handle required by ${owner}`);
  return (tx as SqlGatewayKeyTx).storage;
}

export class SqlGatewayKeyTransactor implements GatewayKeyTransactor {
  constructor(private readonly engine: StorageEngine) {}

  within<T>(work: (tx: GatewayKeyTx) => Promise<T>): Promise<T> {
    return this.engine.transact((storage) =>
      work({ gatewayKeyTx: 'gateway-key-tx', storage } as SqlGatewayKeyTx)
    );
  }
}

/** Gateway actions share the one system audit table, strictly on the caller's transaction. */
export class SqlGatewayKeyAuditWriter implements GatewayKeyAuditWriter {
  async record(entry: GatewayKeyAuditEntry, tx: GatewayKeyTx): Promise<void> {
    const storage = transactionOf(tx, 'SqlGatewayKeyAuditWriter');
    // A service entry carries no actor user; its subject is the service account.
    const actorKind = entry.actorKind ?? (entry.actorUserId != null ? 'user' : 'service');
    await storage.query(
      `INSERT INTO identity_audit_log
         (tenant_id, actor_user_id, actor_kind, actor_subject_id, action,
          resource_type, resource_id, ip_address, user_agent, payload, created_at)
       VALUES (?,?,?,?,?,?,?,NULL,NULL,?,?)`,
      [
        entry.tenantId,
        entry.actorUserId ?? null,
        actorKind,
        entry.actorSubjectId ?? null,
        entry.action,
        entry.resourceType,
        entry.resourceId,
        JSON.stringify(entry.payload),
        entry.at
      ]
    );
  }
}

export class SqlGovernedKeyStore implements GovernedKeyStore {
  constructor(private readonly engine: StorageEngine) {}

  async insertKey(record: GatewayApiKeyRecord, tx: GatewayKeyTx): Promise<void> {
    await transactionOf(tx, 'SqlGovernedKeyStore').query(
      `INSERT INTO gateway_api_keys
         (id, tenant_id, user_id, name, token_preview, token_hash, scopes, status,
          expires_at, last_used_at, revoked_at, created_at, updated_at,
          service_account_id, token_ciphertext, owner_account_id, rotation_due_at, replacement_key_id, hash_scheme)
       VALUES (?,?,?,?,?,?,?,'active',?,NULL,NULL,?,?,?,?,?,NULL,NULL,?)`,
      [
        record.id,
        record.tenantId,
        record.userId,
        record.name,
        record.tokenPreview,
        record.tokenHash,
        JSON.stringify(record.scopes),
        record.expiresAt,
        record.createdAt,
        record.createdAt,
        record.serviceAccountId ?? null,
        record.tokenCiphertext ?? null,
        record.ownerAccountId ?? null,
        record.hashScheme ?? CURRENT_HASH_SCHEME
      ]
    );
  }

  /** Revokes only an active key bound to the account. */
  async revokeTenantKey(
    tenantId: string,
    serviceAccountId: string,
    keyId: string,
    revokedAt: string,
    tx: GatewayKeyTx
  ): Promise<GatewayApiKeyRecord | null> {
    const { rows } = await transactionOf(tx, 'SqlGovernedKeyStore').query(
      `UPDATE gateway_api_keys SET status = 'revoked', token_ciphertext = NULL, revoked_at = ?, updated_at = ?
        WHERE tenant_id = ? AND service_account_id = ? AND id = ?
          AND status = 'active' AND NOT deleted
        RETURNING ${GATEWAY_KEY_COLUMNS}`,
      [revokedAt, revokedAt, tenantId, serviceAccountId, keyId]
    );
    return rows[0] ? gatewayKeyRecord(rows[0]) : null;
  }

  async markRotationDue(
    tenantId: string,
    serviceAccountId: string,
    keyId: string,
    rotationDueAt: string,
    replacementKeyId: string,
    tx: GatewayKeyTx
  ): Promise<GatewayApiKeyRecord | null> {
    const { rows } = await transactionOf(tx, 'SqlGovernedKeyStore').query(
      `UPDATE gateway_api_keys SET rotation_due_at = ?, replacement_key_id = ?, updated_at = ?
        WHERE rotation_due_at IS NULL AND tenant_id = ? AND service_account_id = ? AND id = ?
          AND status = 'active' AND NOT deleted
        RETURNING ${GATEWAY_KEY_COLUMNS}`,
      [rotationDueAt, replacementKeyId, rotationDueAt, tenantId, serviceAccountId, keyId]
    );
    return rows[0] ? gatewayKeyRecord(rows[0]) : null;
  }

  async locateServiceAccount(tenantId: string, keyId: string): Promise<string | null> {
    const { rows } = await this.engine.query(
      `SELECT CAST(service_account_id AS TEXT) AS account_id FROM gateway_api_keys
        WHERE tenant_id = ? AND id = ? AND service_account_id IS NOT NULL AND NOT deleted`,
      [tenantId, keyId]
    );
    return rows[0] ? String(rows[0]['account_id']) : null;
  }

  async findKey(
    tenantId: string,
    keyId: string,
    tx?: GatewayKeyTx
  ): Promise<GatewayApiKeyRecord | null> {
    const { rows } = await (tx ? transactionOf(tx, 'SqlGovernedKeyStore') : this.engine).query(
      `SELECT ${GATEWAY_KEY_COLUMNS} FROM gateway_api_keys WHERE tenant_id = ? AND id = ? AND NOT deleted`,
      [tenantId, keyId]
    );
    return rows[0] ? gatewayKeyRecord(rows[0]) : null;
  }

  async revokeDueRotations(now: string): Promise<number> {
    const { changes } = await this.engine.query(
      `UPDATE gateway_api_keys SET status = 'revoked', token_ciphertext = NULL, revoked_at = COALESCE(revoked_at, ?), updated_at = ?
        WHERE status = 'active' AND NOT deleted
          AND rotation_due_at IS NOT NULL AND rotation_due_at <= ?`,
      [now, now, now]
    );
    return changes;
  }
}
