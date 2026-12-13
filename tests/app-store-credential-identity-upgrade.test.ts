import { postgresEngine } from '@keeco/storage';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { newEntityId } from '@keeco/ids';
import { SqliteDatabase } from '@keeco/storage';
import {
  openSqliteAppStoreCredentialReferences,
  AppStoreCredentialReferences
} from '@keeco/plugin-platform/resources';
import { sqliteCredentialReferenceSchema } from '../packages/plugin-platform/src/resources/credential-reference-schema.js';
import { isolatedAppStorePg } from './helpers/app-store-pg.js';

for (const engine of ['sqlite', 'postgres'] as const)
  it(`preserves existing references across the forward identity migration in ${engine}`, async () => {
    const root = await mkdtemp(join(tmpdir(), 'keeco-reference-upgrade-'));
    let db: SqliteDatabase | undefined;
    let pg: Awaited<ReturnType<typeof isolatedAppStorePg>> | undefined;
    try {
      if (engine === 'sqlite') {
        db = await SqliteDatabase.open(join(root, 'isolated.sqlite'));
        await db.migrate('app-store-credential-references', 1, sqliteCredentialReferenceSchema);
      }
      const query = (sql: string, params: string[] = []) => {
        if (db) return db.query(sql, params);
        let position = 0;
        return pg!.pool.query(
          sql.replace(/\?/g, () => `$${++position}`),
          params
        );
      };
      const id = newEntityId(),
        owner = { kind: 'local-owner' as const, id: newEntityId() };
      const recordId = newEntityId(),
        itemId = newEntityId(),
        tenantId = newEntityId();
      const createdAt = new Date().toISOString();
      const seed = (query: (sql: string, values: string[]) => Promise<unknown>) =>
        query(
          `INSERT INTO store_credential_references
        (id,owner_kind,owner_id,tenant_id,scope,record_id,authority_kind,authority_id,item_id,configuration_key,created_at)
        VALUES (?,?,?,?,'connection',?,'connection',?,?,'credential',?)`,
          [id, owner.kind, owner.id, tenantId, recordId, recordId, itemId, createdAt]
        );
      if (db) await seed(query);
      else
        pg = await isolatedAppStorePg(async (pool) => {
          await seed((sql, params) => {
            let n = 0;
            return pool.query(
              sql.replace(/\?/g, () => '$' + ++n),
              params
            );
          });
        });
      const store = db
        ? await openSqliteAppStoreCredentialReferences(db)
        : new AppStoreCredentialReferences(postgresEngine(pg!.pool));
      const input = {
        owner,
        tenantId,
        scope: 'connection' as const,
        recordId,
        authority: { kind: 'connection' as const, id: recordId },
        audience: { itemId, configurationKey: 'credential' }
      };
      const original = { ...input, id, createdAt, revokedAt: null };
      expect(await store.get(owner, id)).toEqual(original);
      expect(await store.issue(input)).toEqual(original);
      await expect(
        store.issue({
          ...input,
          externalIdentity: {
            providerId: 'feishu',
            providerAppId: newEntityId(),
            externalAccountId: newEntityId(),
            identityKind: 'user'
          }
        })
      ).rejects.toMatchObject({ code: 'app_store_operation_stale' });
      await expect(
        query(
          'UPDATE plugin_resource_credential_references SET external_identity_json=?,revoked_at=? WHERE id=?',
          ['{}', createdAt, id]
        )
      ).rejects.toThrow();
      expect(await store.get(owner, id)).toEqual(original);
      await store.revoke(owner, id);
      expect((await store.get(owner, id))?.revokedAt).not.toBeNull();
      if (db)
        expect(await (await openSqliteAppStoreCredentialReferences(db)).get(owner, id)).toEqual(
          await store.get(owner, id)
        );
    } finally {
      await db?.close();
      await pg?.close();
      await rm(root, { recursive: true, force: true });
    }
  });
