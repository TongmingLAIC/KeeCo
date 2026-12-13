import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { newEntityId } from '@keeco/ids';
import { SqliteDatabase } from '@keeco/storage';
import { openSqliteAppStoreCredentialReferences } from '@keeco/plugin-platform/resources';
import {
  sqliteCredentialReferenceSchema,
  sqliteCredentialReferenceIdentitySchema
} from '../packages/plugin-platform/src/resources/credential-reference-schema.js';

it('reopens historical credential v2 without changing references or migration history', async () => {
  const root = await mkdtemp(join(tmpdir(), 'keeco-credential-v2-'));
  let db = await SqliteDatabase.open(join(root, 'isolated.sqlite'));
  try {
    await db.migrate('app-store-credential-references', 1, sqliteCredentialReferenceSchema);
    await db.migrate('app-store-credential-references', 2, sqliteCredentialReferenceIdentitySchema);
    const id = newEntityId();
    const owner = { kind: 'local-owner' as const, id: newEntityId() };
    const recordId = newEntityId();
    await db.query(
      `INSERT INTO store_credential_references
      (id,owner_kind,owner_id,tenant_id,scope,record_id,authority_kind,authority_id,item_id,configuration_key,created_at,external_identity_json)
      VALUES (?, ?, ?, ?, 'connection', ?, 'connection', ?, ?, 'credential', ?, ?)`,
      [
        id,
        owner.kind,
        owner.id,
        newEntityId(),
        recordId,
        recordId,
        newEntityId(),
        '2026-11-01T00:00:00.000Z',
        JSON.stringify({
          providerId: 'feishu',
          providerAppId: newEntityId(),
          externalAccountId: newEntityId(),
          identityKind: 'user'
        })
      ]
    );
    const rows = (await db.query('SELECT * FROM store_credential_references')).rows;
    const migrations = (
      await db.query(
        "SELECT * FROM keeco_domain_migrations WHERE domain='app-store-credential-references'"
      )
    ).rows;
    await db.close();
    db = await SqliteDatabase.open(join(root, 'isolated.sqlite'));
    const store = await openSqliteAppStoreCredentialReferences(db);
    expect((await store.get(owner, id))?.externalIdentity?.providerId).toBe('feishu');
    expect((await db.query('SELECT * FROM plugin_resource_credential_references')).rows).toEqual(
      rows
    );
    expect(
      (
        await db.query(
          "SELECT * FROM keeco_domain_migrations WHERE domain='app-store-credential-references'"
        )
      ).rows
    ).toEqual(migrations);
    await expect(
      db.query(
        'UPDATE plugin_resource_credential_references SET external_identity_json=? WHERE id=?',
        ['{}', id]
      )
    ).rejects.toThrow();
    await expect(
      db.query('DELETE FROM plugin_resource_credential_references WHERE id=?', [id])
    ).rejects.toThrow();
    await store.revoke(owner, id);
    expect(
      (await (await openSqliteAppStoreCredentialReferences(db)).get(owner, id))?.revokedAt
    ).not.toBeNull();
  } finally {
    await db.close();
    await rm(root, { recursive: true, force: true });
  }
});

for (const failure of ['checksum', 'future-version'] as const)
  it(`rejects historical credential migration ${failure}`, async () => {
    const root = await mkdtemp(join(tmpdir(), 'keeco-credential-reject-'));
    const db = await SqliteDatabase.open(join(root, 'isolated.sqlite'));
    try {
      await db.migrate('app-store-credential-references', 1, sqliteCredentialReferenceSchema);
      await db.migrate(
        'app-store-credential-references',
        2,
        sqliteCredentialReferenceIdentitySchema
      );
      if (failure === 'checksum')
        await db.query(
          "UPDATE keeco_domain_migrations SET checksum='invalid' WHERE domain='app-store-credential-references' AND version=2"
        );
      else await db.migrate('app-store-credential-references', 3, []);
      await expect(openSqliteAppStoreCredentialReferences(db)).rejects.toMatchObject({
        code:
          failure === 'checksum'
            ? 'sqlite_migration_checksum_mismatch'
            : 'sqlite_domain_schema_newer_than_runtime'
      });
    } finally {
      await db.close();
      await rm(root, { recursive: true, force: true });
    }
  });
