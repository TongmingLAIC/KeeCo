import type { EngineValue, StorageEngine } from '@keeco/storage/driver';
import type { GatewayApiKeyPatch, GatewayApiKeyStore } from './port.js';
import { CURRENT_HASH_SCHEME, type GatewayApiKeyRecord, type GatewayHashScheme } from './types.js';

export const GATEWAY_KEY_COLUMNS = `id, tenant_id, user_id, name, token_preview, token_hash, scopes,
  status, expires_at, last_used_at, revoked_at, created_at, updated_at,
  service_account_id, token_ciphertext, owner_account_id, rotation_due_at, replacement_key_id,
  hash_scheme`;

const text = (value: EngineValue | undefined): string | null =>
  value === null || value === undefined ? null : String(value);

export function gatewayKeyRecord(row: Record<string, EngineValue>): GatewayApiKeyRecord {
  return {
    id: String(row['id']),
    tenantId: String(row['tenant_id']),
    userId: text(row['user_id']),
    name: String(row['name']),
    tokenPreview: String(row['token_preview']),
    tokenHash: String(row['token_hash']),
    scopes: JSON.parse(String(row['scopes'])) as GatewayApiKeyRecord['scopes'],
    status: String(row['status']) as GatewayApiKeyRecord['status'],
    expiresAt: text(row['expires_at']),
    lastUsedAt: text(row['last_used_at']),
    revokedAt: text(row['revoked_at']),
    createdAt: String(row['created_at']),
    updatedAt: String(row['updated_at']),
    serviceAccountId: text(row['service_account_id']),
    tokenCiphertext: text(row['token_ciphertext']),
    ownerAccountId: text(row['owner_account_id']),
    rotationDueAt: text(row['rotation_due_at']),
    replacementKeyId: text(row['replacement_key_id']),
    hashScheme: (text(row['hash_scheme']) ?? CURRENT_HASH_SCHEME) as GatewayHashScheme
  };
}

/**
 * The gateway key store; the host supplies the engine. Every mutation is
 * tenant-scoped, so one tenant can never rotate or revoke another tenant's
 * key. The governed transactional operations live in governed-sql.ts.
 */
export class SqlGatewayApiKeyStore implements GatewayApiKeyStore {
  constructor(private readonly engine: StorageEngine) {}

  async insert(record: GatewayApiKeyRecord): Promise<void> {
    await this.engine.query(
      `INSERT INTO gateway_api_keys (id, tenant_id, user_id, name, token_preview,
         token_hash, scopes, status, expires_at, last_used_at, revoked_at,
         created_at, updated_at, service_account_id, token_ciphertext, owner_account_id,
         rotation_due_at, replacement_key_id, hash_scheme)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      [
        record.id,
        record.tenantId,
        record.userId,
        record.name,
        record.tokenPreview,
        record.tokenHash,
        JSON.stringify(record.scopes),
        record.status,
        record.expiresAt,
        record.lastUsedAt,
        record.revokedAt,
        record.createdAt,
        record.updatedAt,
        record.serviceAccountId ?? null,
        record.tokenCiphertext ?? null,
        record.ownerAccountId ?? null,
        record.rotationDueAt ?? null,
        record.replacementKeyId ?? null,
        record.hashScheme ?? CURRENT_HASH_SCHEME
      ]
    );
  }

  async findByHash(tokenHash: string): Promise<GatewayApiKeyRecord | undefined> {
    return this.findByHashes([tokenHash]);
  }

  async findByHashes(tokenHashes: readonly string[]): Promise<GatewayApiKeyRecord | undefined> {
    if (tokenHashes.length === 0) return undefined;
    // The usability conditions live in the service so each failure maps to its own error code.
    const { rows } = await this.engine.query(
      `SELECT ${GATEWAY_KEY_COLUMNS} FROM gateway_api_keys
        WHERE token_hash IN (${tokenHashes.map(() => '?').join(',')}) AND NOT deleted LIMIT 1`,
      tokenHashes
    );
    return rows[0] ? gatewayKeyRecord(rows[0]) : undefined;
  }

  async findById(tenantId: string, id: string): Promise<GatewayApiKeyRecord | undefined> {
    const { rows } = await this.engine.query(
      `SELECT ${GATEWAY_KEY_COLUMNS} FROM gateway_api_keys WHERE tenant_id = ? AND id = ? AND NOT deleted`,
      [tenantId, id]
    );
    return rows[0] ? gatewayKeyRecord(rows[0]) : undefined;
  }

  async issueTransfer(key: GatewayApiKeyRecord, hash: string, expiresAt: string): Promise<boolean> {
    const { changes } = await this.engine.query(
      `UPDATE gateway_api_keys SET transfer_hash = ?, transfer_expires_at = ?
       WHERE tenant_id = ? AND id = ? AND owner_account_id = ? AND token_hash = ?
         AND service_account_id IS NULL AND status = 'active' AND NOT deleted`,
      [hash, expiresAt, key.tenantId, key.id, key.ownerAccountId ?? null, key.tokenHash]
    );
    return changes === 1;
  }

  async cancelTransfer(
    tenantId: string,
    id: string,
    accountId: string,
    hash: string
  ): Promise<boolean> {
    const { changes } = await this.engine.query(
      `UPDATE gateway_api_keys SET transfer_hash = NULL, transfer_expires_at = NULL
       WHERE tenant_id = ? AND id = ? AND owner_account_id = ? AND transfer_hash = ?
         AND service_account_id IS NULL AND NOT deleted`,
      [tenantId, id, accountId, hash]
    );
    return changes === 1;
  }

  async takeTransfer(hash: string, now: string): Promise<GatewayApiKeyRecord | undefined> {
    const { rows } = await this.engine.query(
      `UPDATE gateway_api_keys SET transfer_hash = NULL, transfer_expires_at = NULL
       WHERE transfer_hash = ? AND transfer_expires_at > ?
         AND service_account_id IS NULL AND NOT deleted
       RETURNING ${GATEWAY_KEY_COLUMNS}`,
      [hash, now]
    );
    return rows[0] ? gatewayKeyRecord(rows[0]) : undefined;
  }

  async update(tenantId: string, id: string, patch: GatewayApiKeyPatch): Promise<void> {
    const sets = ['updated_at = ?'];
    const params: EngineValue[] = [patch.updatedAt];
    const set = (column: string, value: string | null | undefined) => {
      if (value === undefined) return;
      sets.push(`${column} = ?`);
      params.push(value);
    };
    set('status', patch.status);
    set('token_hash', patch.tokenHash);
    set('token_ciphertext', patch.tokenCiphertext);
    set('token_preview', patch.tokenPreview);
    set('last_used_at', patch.lastUsedAt);
    set('revoked_at', patch.revokedAt);
    set('rotation_due_at', patch.rotationDueAt);
    set('replacement_key_id', patch.replacementKeyId);
    set('hash_scheme', patch.hashScheme);
    if (patch.tokenHash !== undefined || patch.status === 'revoked')
      sets.push('transfer_hash = NULL', 'transfer_expires_at = NULL');
    await this.engine.query(
      `UPDATE gateway_api_keys SET ${sets.join(', ')} WHERE tenant_id = ? AND id = ? AND NOT deleted`,
      [...params, tenantId, id]
    );
  }

  /** Swaps the hash only while the row still holds the old one and is active and unexpired. */
  async compareAndSwapHash(
    tenantId: string,
    id: string,
    expectedTokenHash: string,
    nextTokenHash: string,
    nextScheme: GatewayHashScheme,
    updatedAt: string
  ): Promise<boolean> {
    const { changes } = await this.engine.query(
      `UPDATE gateway_api_keys SET token_hash = ?, hash_scheme = ?, updated_at = ?,
          transfer_hash = NULL, transfer_expires_at = NULL
        WHERE tenant_id = ? AND id = ? AND token_hash = ?
          AND status = 'active' AND NOT deleted
          AND (expires_at IS NULL OR expires_at > ?)`,
      [nextTokenHash, nextScheme, updatedAt, tenantId, id, expectedTokenHash, updatedAt]
    );
    return changes === 1;
  }

  async list(tenantId: string, ownerAccountId?: string): Promise<GatewayApiKeyRecord[]> {
    const { rows } = await this.engine.query(
      `SELECT ${GATEWAY_KEY_COLUMNS} FROM gateway_api_keys
        WHERE tenant_id = ? AND NOT deleted ${ownerAccountId !== undefined ? 'AND owner_account_id = ? AND service_account_id IS NULL' : ''} ORDER BY created_at DESC, id`,
      ownerAccountId !== undefined ? [tenantId, ownerAccountId] : [tenantId]
    );
    return rows.map(gatewayKeyRecord);
  }
}
