import { migratePluginResources } from './plugin-resource-migrations.js';
import { defineTable, sqliteEngine, type SqliteDatabase, type StorageEngine } from '@keeco/storage';
import { newEntityId } from '@keeco/ids';
import type { AppStoreOwner } from '@keeco/contracts';
import { AppStoreError } from './catalog.js';
import {
  credentialReferenceInput,
  type AppStoreCredentialReference,
  type AppStoreCredentialReferenceInput,
  type AppStoreCredentialReferenceStore
} from './credential-references.js';

function record(row: Record<string, unknown>): AppStoreCredentialReference {
  const externalIdentity =
    row['external_identity_json'] == null
      ? undefined
      : JSON.parse(String(row['external_identity_json']));
  const value = {
    ...(externalIdentity === undefined ? {} : { externalIdentity }),
    id: String(row['id']),
    owner: { kind: row['owner_kind'] as AppStoreOwner['kind'], id: String(row['owner_id']) },
    tenantId: String(row['tenant_id']),
    scope: row['scope'] as AppStoreCredentialReference['scope'],
    recordId: String(row['record_id']),
    authority: {
      kind: row['authority_kind'] as AppStoreCredentialReference['authority']['kind'],
      id: String(row['authority_id'])
    },
    audience: {
      itemId: String(row['item_id']),
      configurationKey: String(row['configuration_key'])
    },
    createdAt: String(row['created_at']),
    revokedAt: row['revoked_at'] === null ? null : String(row['revoked_at'])
  };
  const { id: _id, createdAt: _createdAt, revokedAt: _revokedAt, ...input } = value;
  return {
    ...credentialReferenceInput(input),
    id: value.id,
    createdAt: value.createdAt,
    revokedAt: value.revokedAt
  };
}
export const credentialReferencesTable = defineTable({
  name: 'plugin_resource_credential_references',
  columns: {
    id: { type: 'text', primaryKey: true },
    owner_kind: { type: 'text' },
    owner_id: { type: 'text' },
    tenant_id: { type: 'text' },
    scope: { type: 'text' },
    record_id: { type: 'text' },
    authority_kind: { type: 'text' },
    authority_id: { type: 'text' },
    item_id: { type: 'text' },
    configuration_key: { type: 'text' },
    created_at: { type: 'text' },
    revoked_at: { type: 'text', nullable: true },
    external_identity_json: { type: 'text', nullable: true }
  }
});

/** The credential reference store of every host; the host supplies the engine. */
export class AppStoreCredentialReferences implements AppStoreCredentialReferenceStore {
  constructor(private readonly engine: StorageEngine) {}
  async get(owner: AppStoreOwner, id: string) {
    const row = (
      await this.engine.query(
        `SELECT * FROM plugin_resource_credential_references WHERE owner_kind=? AND owner_id=? AND id=?`,
        [owner.kind, owner.id, id]
      )
    ).rows[0];
    return row ? record(row) : null;
  }
  async issue(input: AppStoreCredentialReferenceInput) {
    const data = credentialReferenceInput(input);
    const values = [
      data.owner.kind,
      data.owner.id,
      data.tenantId,
      data.scope,
      data.recordId,
      data.authority.kind,
      data.authority.id,
      data.audience.itemId,
      data.audience.configurationKey
    ];
    const identity = data.externalIdentity ? JSON.stringify(data.externalIdentity) : null;
    const inserted = (
      await this.engine.query(
        `INSERT INTO plugin_resource_credential_references
      (id,owner_kind,owner_id,tenant_id,scope,record_id,authority_kind,authority_id,item_id,configuration_key,created_at,external_identity_json)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT DO NOTHING RETURNING *`,
        [newEntityId(), ...values, new Date().toISOString(), identity]
      )
    ).rows[0];
    const existing =
      inserted ??
      (
        await this.engine.query(
          `SELECT * FROM plugin_resource_credential_references
      WHERE owner_kind=? AND owner_id=? AND tenant_id=? AND scope=? AND record_id=?
      AND authority_kind=? AND authority_id=? AND item_id=? AND configuration_key=? AND revoked_at IS NULL`,
          values
        )
      ).rows[0];
    if (!existing || (existing['external_identity_json'] ?? null) !== identity)
      throw new AppStoreError('app_store_operation_stale');
    return record(existing);
  }
  async revoke(owner: AppStoreOwner, id: string) {
    await this.engine.query(
      `UPDATE plugin_resource_credential_references SET revoked_at=?
      WHERE owner_kind=? AND owner_id=? AND id=? AND revoked_at IS NULL`,
      [new Date().toISOString(), owner.kind, owner.id, id]
    );
    return this.get(owner, id);
  }
}
/** A SQLite host migrates the resource tables when it opens; the Web host's come from `migrations/`. */
export async function openSqliteAppStoreCredentialReferences(
  db: SqliteDatabase
): Promise<AppStoreCredentialReferences> {
  await migratePluginResources(db);
  return new AppStoreCredentialReferences(sqliteEngine(db));
}
