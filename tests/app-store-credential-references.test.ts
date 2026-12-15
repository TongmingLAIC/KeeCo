import { postgresEngine, postgresIsolatedEngine } from '@keeco/storage';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SqliteDatabase } from '@keeco/storage';
import { isEntityId, newEntityId } from '@keeco/ids';
import { SecretsBox, generateMasterKey } from '@keeco/secrets';
import { credentialKey, SqlCredentialStore, type CredentialStore } from '@keeco/credentials';
import {
  AppStoreCredentialReferenceService,
  type AppStoreCredentialReferenceInput,
  type AppStoreCredentialReferenceAuthorities,
  type AppStoreCredentialReferenceStore
} from '../packages/plugin-platform/src/resources/credential-references.js';
import {
  openSqliteAppStoreCredentialReferences,
  AppStoreCredentialReferences
} from '../packages/plugin-platform/src/resources/credential-reference-store.js';
import { isolatedAppStorePg } from './helpers/app-store-pg.js';
import { openSqliteCredentialStore } from './helpers/local-stores.js';

// Original-domain callbacks are deterministic protocol checks, not production root wiring.
for (const engine of ['sqlite', 'postgres'] as const)
  describe(`credential reference metadata / real isolated ${engine}`, () => {
    let directory: string | undefined, db: SqliteDatabase | undefined;
    let pg: Awaited<ReturnType<typeof isolatedAppStorePg>> | undefined;
    let store: AppStoreCredentialReferenceStore, credentials: CredentialStore;
    let service: AppStoreCredentialReferenceService,
      authorities: AppStoreCredentialReferenceAuthorities;
    let input: AppStoreCredentialReferenceInput;
    let permitted: boolean, management: boolean;
    let decrypt: ReturnType<typeof vi.spyOn>, read: ReturnType<typeof vi.spyOn>;
    let query: (sql: string, params?: string[]) => Promise<unknown>;
    beforeEach(async () => {
      const box = new SecretsBox({ masterKey: generateMasterKey() });
      if (engine === 'sqlite') {
        directory = await mkdtemp(join(tmpdir(), 'keeco-reference-'));
        db = await SqliteDatabase.open(join(directory, 'test.sqlite'));
        store = await openSqliteAppStoreCredentialReferences(db);
        credentials = await openSqliteCredentialStore(db, box);
        query = (sql, params = []) => db!.query(sql, params);
      } else {
        pg = await isolatedAppStorePg();
        await pg.pool
          .query(`CREATE TABLE credential_records (tenant_id TEXT NOT NULL, scope TEXT NOT NULL,
        record_id TEXT NOT NULL, sealed_payload TEXT NOT NULL, created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
        updated_at TIMESTAMPTZ NOT NULL,
        PRIMARY KEY(tenant_id,scope,record_id))`);
        store = new AppStoreCredentialReferences(postgresEngine(pg.pool));
        credentials = new SqlCredentialStore(postgresIsolatedEngine(pg.pool), box);
        query = (sql, params = []) => {
          let position = 0;
          return pg!.pool.query(
            sql.replace(/\?/g, () => `$${++position}`),
            params
          );
        };
      }
      const id = newEntityId();
      input = {
        owner: { kind: 'local-owner', id: newEntityId() },
        tenantId: newEntityId(),
        scope: 'connection',
        recordId: id,
        authority: { kind: 'connection', id },
        audience: { itemId: newEntityId(), configurationKey: 'credential' }
      };
      await credentials.modifyRecord(
        input.tenantId,
        credentialKey(input.scope, input.recordId),
        () => ({ token: 'isolated-fixture-only' })
      );
      permitted = true;
      management = true;
      const exact = (candidate: AppStoreCredentialReferenceInput) =>
        JSON.stringify(candidate.owner) === JSON.stringify(input.owner) &&
        candidate.tenantId === input.tenantId &&
        candidate.recordId === input.recordId &&
        candidate.scope === input.scope &&
        candidate.audience.itemId === input.audience.itemId &&
        candidate.audience.configurationKey === input.audience.configurationKey;
      authorities = {
        describeRecord: (tenant, address) =>
          credentials.describeRecord(tenant, credentialKey(address.scope, address.recordId)),
        authorizeIssue: async (candidate) => permitted && exact(candidate),
        authorizeReference: async (_owner, reference) => permitted && exact(reference),
        authorizeRevoke: async (_owner, reference) => management && exact(reference)
      };
      service = new AppStoreCredentialReferenceService(store, authorities);
      decrypt = vi.spyOn(box, 'decrypt');
      read = vi.spyOn(credentials, 'readRecord');
    });
    afterEach(async () => {
      vi.restoreAllMocks();
      await db?.close();
      db = undefined;
      if (directory) await rm(directory, { recursive: true, force: true });
      directory = undefined;
      await pg?.close();
      pg = undefined;
    });
    const uses = (id: string) => [{ ...input.audience, secretRef: id }];

    it('issues stable UUIDv7 references and authorizes exact uses without opening any secret', async () => {
      const [first, replay] = await Promise.all([service.issue(input), service.issue(input)]);
      expect(isEntityId(first.id)).toBe(true);
      expect(replay).toEqual(first);
      expect(await service.authorize(input.owner, [first.id], uses(first.id))).toBe(true);
      expect(decrypt).not.toHaveBeenCalled();
      expect(read).not.toHaveBeenCalled();
      const reopened = db
        ? await openSqliteAppStoreCredentialReferences(db)
        : new AppStoreCredentialReferences(postgresEngine(pg!.peer));
      expect(await reopened.get(input.owner, first.id)).toEqual(first);
    });
    it('persists the original external identity and refuses retargeting an active reference', async () => {
      const externalIdentity = {
        providerId: 'feishu',
        providerAppId: newEntityId(),
        externalAccountId: newEntityId(),
        identityKind: 'user' as const
      };
      const bound = Object.assign({}, input, { externalIdentity });
      const first = await service.issue(bound);
      expect(first).toMatchObject({ externalIdentity });
      const reopened = db
        ? await openSqliteAppStoreCredentialReferences(db)
        : new AppStoreCredentialReferences(postgresEngine(pg!.peer));
      expect(await reopened.get(input.owner, first.id)).toEqual(first);
      expect(await service.issue(bound)).toEqual(first);
      for (const replacement of [
        undefined,
        { ...externalIdentity, externalAccountId: newEntityId() },
        { ...externalIdentity, providerAppId: newEntityId() },
        { ...externalIdentity, identityKind: 'app' as const }
      ])
        await expect(
          service.issue(Object.assign({}, input, { externalIdentity: replacement }))
        ).rejects.toMatchObject({ code: 'app_store_operation_stale' });
      await expect(
        query(
          'UPDATE plugin_resource_credential_references SET external_identity_json=?,revoked_at=? WHERE id=?',
          [
            JSON.stringify({ ...externalIdentity, externalAccountId: newEntityId() }),
            new Date().toISOString(),
            first.id
          ]
        )
      ).rejects.toThrow();
      await service.revoke(input.owner, first.id);
      const replacement = await service.issue(
        Object.assign({}, input, {
          externalIdentity: { ...externalIdentity, externalAccountId: newEntityId() }
        })
      );
      expect(replacement.id).not.toBe(first.id);
      expect(await reopened.get(input.owner, first.id)).toMatchObject({ externalIdentity });
      expect(read).not.toHaveBeenCalled();
      expect(decrypt).not.toHaveBeenCalled();
    });
    it('requires current authority and nonempty original credentials to issue', async () => {
      permitted = false;
      await expect(service.issue(input)).rejects.toMatchObject({ code: 'app_store_forbidden' });
      permitted = true;
      await expect(
        service.issue({ ...input, owner: { ...input.owner, id: newEntityId() } })
      ).rejects.toMatchObject({ code: 'app_store_forbidden' });
      await credentials.deleteRecord(input.tenantId, credentialKey(input.scope, input.recordId));
      await expect(service.issue(input)).rejects.toMatchObject({ code: 'app_store_forbidden' });
      expect(read).not.toHaveBeenCalled();
      expect(decrypt).not.toHaveBeenCalled();
    });
    it('refuses unknown scope, nonentity defaults and mismatched original authority', async () => {
      for (const patch of [
        { scope: 'connection-attempt' },
        { scope: 'external-app-data-key' },
        { scope: 'feishu' },
        { recordId: 'default' },
        { authority: { kind: 'provider-app', id: input.recordId } },
        { authority: { kind: 'connection', id: newEntityId() } }
      ])
        await expect(
          service.issue({ ...input, ...patch } as AppStoreCredentialReferenceInput)
        ).rejects.toMatchObject({ code: 'app_store_invalid' });
    });
    it('does not infer audience or owner from a known UUID', async () => {
      const ref = await service.issue(input);
      expect(
        await service.authorize({ ...input.owner, id: newEntityId() }, [ref.id], uses(ref.id))
      ).toBe(false);
      expect(
        await service.authorize({ ...input.owner, kind: 'account' }, [ref.id], uses(ref.id))
      ).toBe(false);
      expect(
        await service.authorize(
          input.owner,
          [ref.id],
          [{ ...uses(ref.id)[0]!, itemId: newEntityId() }]
        )
      ).toBe(false);
      expect(
        await service.authorize(
          input.owner,
          [ref.id],
          [{ ...uses(ref.id)[0]!, configurationKey: 'other' }]
        )
      ).toBe(false);
      expect(await service.authorize(input.owner, [ref.id])).toBe(false);
      expect(await service.authorize(input.owner, [ref.id, newEntityId()], uses(ref.id))).toBe(
        false
      );
      expect(
        await service.authorize(input.owner, [ref.id], [...uses(ref.id), ...uses(newEntityId())])
      ).toBe(false);
      expect(await service.authorize(input.owner, [], uses(ref.id))).toBe(false);
      expect(await service.authorize(input.owner, [], [])).toBe(true);
    });
    it('revalidates original domain access on use and permits management cleanup after secret deletion', async () => {
      const ref = await service.issue(input);
      permitted = false;
      expect(await service.authorize(input.owner, [ref.id], uses(ref.id))).toBe(false);
      await credentials.deleteRecord(input.tenantId, credentialKey(input.scope, input.recordId));
      management = false;
      await expect(service.revoke(input.owner, ref.id)).rejects.toMatchObject({
        code: 'app_store_forbidden'
      });
      management = true;
      const revoked = await service.revoke(input.owner, ref.id);
      expect(revoked.revokedAt).not.toBeNull();
      expect(await service.revoke(input.owner, ref.id)).toEqual(revoked);
      expect(await service.authorize(input.owner, [ref.id], uses(ref.id))).toBe(false);
      await expect(
        service.revoke({ ...input.owner, id: newEntityId() }, ref.id)
      ).rejects.toMatchObject({ code: 'app_store_forbidden' });
    });
    it('keeps the reference during original credential rotation and never revives a revoked reference', async () => {
      const before = await service.issue(input);
      await credentials.modifyRecord(
        input.tenantId,
        credentialKey(input.scope, input.recordId),
        () => ({ token: 'rotated-isolated-fixture' })
      );
      decrypt.mockClear();
      read.mockClear();
      expect(await service.issue(input)).toEqual(before);
      expect(await service.authorize(input.owner, [before.id], uses(before.id))).toBe(true);
      await service.revoke(input.owner, before.id);
      const replacement = await service.issue(input);
      expect(replacement.id).not.toBe(before.id);
      expect(await service.authorize(input.owner, [before.id], uses(before.id))).toBe(false);
      expect(decrypt).not.toHaveBeenCalled();
      expect(read).not.toHaveBeenCalled();
    });
    it('also permits explicitly owned provider-app addresses without guessing from UUID', async () => {
      input = {
        ...input,
        scope: 'provider-app',
        authority: { kind: 'provider-app', id: input.recordId }
      };
      await credentials.modifyRecord(
        input.tenantId,
        credentialKey(input.scope, input.recordId),
        () => ({ token: 'provider-fixture' })
      );
      decrypt.mockClear();
      read.mockClear();
      const reference = await service.issue(input);
      expect(reference.scope).toBe('provider-app');
      expect(await service.authorize(input.owner, [reference.id], uses(reference.id))).toBe(true);
      expect(read).not.toHaveBeenCalled();
      expect(decrypt).not.toHaveBeenCalled();
    });

    it('rejects a reference revoked while original-domain authorization is awaited', async () => {
      const reference = await service.issue(input);
      let entered!: () => void, release!: () => void;
      const started = new Promise<void>((resolve) => {
        entered = resolve;
      });
      const resume = new Promise<void>((resolve) => {
        release = resolve;
      });
      const delayed = new AppStoreCredentialReferenceService(store, {
        ...authorities,
        authorizeReference: async () => {
          entered();
          await resume;
          return true;
        }
      });
      const result = delayed.authorize(input.owner, [reference.id], uses(reference.id));
      await started;
      await service.revoke(input.owner, reference.id);
      release();
      expect(await result).toBe(false);
    });

    it('fails closed when any required authority callback is absent', async () => {
      const ref = await service.issue(input);
      for (const field of [
        'describeRecord',
        'authorizeIssue',
        'authorizeReference',
        'authorizeRevoke'
      ] as const) {
        const broken = new AppStoreCredentialReferenceService(store, {
          ...authorities,
          [field]: undefined
        } as unknown as AppStoreCredentialReferenceAuthorities);
        const result =
          field === 'authorizeRevoke'
            ? broken.revoke(input.owner, ref.id)
            : field === 'authorizeReference'
              ? broken.authorize(input.owner, [ref.id], uses(ref.id))
              : broken.issue(input);
        await expect(result).rejects.toMatchObject({ code: 'app_store_unavailable' });
      }
    });
    it('prevents persisted address/owner/audience changes and revocation reversal', async () => {
      const ref = await service.issue(input);
      for (const column of [
        'owner_id',
        'tenant_id',
        'record_id',
        'authority_id',
        'item_id',
        'configuration_key'
      ])
        await expect(
          query(`UPDATE plugin_resource_credential_references SET ${column}=? WHERE id=?`, [
            newEntityId(),
            ref.id
          ])
        ).rejects.toThrow();
      await expect(
        query('DELETE FROM plugin_resource_credential_references WHERE id=?', [ref.id])
      ).rejects.toThrow();
      await service.revoke(input.owner, ref.id);
      await expect(
        query('UPDATE plugin_resource_credential_references SET revoked_at=NULL WHERE id=?', [
          ref.id
        ])
      ).rejects.toThrow();
    });
  });
