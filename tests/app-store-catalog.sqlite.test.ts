import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { SqliteDatabase } from '@keeco/storage';
import { isEntityId, newEntityId } from '@keeco/ids';
import { appStoreKinds, type AppStoreOwner, type AppStoreVersionInput } from '@keeco/contracts';
import { openSqliteAppStoreCatalog, type AppStoreCatalog } from '@keeco/plugin-platform/resources';

describe('App Store catalog authority / isolated SQLite', () => {
  let directory: string;
  let db: SqliteDatabase;
  let catalog: AppStoreCatalog;
  const owner: AppStoreOwner = { kind: 'local-owner', id: newEntityId() };
  const other: AppStoreOwner = { kind: 'local-owner', id: newEntityId() };
  const input = {
    kind: 'external-app' as const,
    name: '飞书',
    summary: '日程与消息',
    publisherName: 'KeeCo',
    visibility: 'owner' as const
  };
  const release: AppStoreVersionInput = {
    label: '1.0.0',
    artifactDigest: `sha256:${'a'.repeat(64)}`,
    manifest: {
      schemaVersion: 1,
      hosts: ['desktop'],
      permissions: ['calendar.read'],
      capabilities: [
        {
          key: 'calendar',
          name: '日程读取',
          systemApp: 'calendar',
          role: 'source',
          operations: ['read-events']
        }
      ]
    }
  };
  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), 'keeco-app-store-'));
    db = await SqliteDatabase.open(join(directory, 'catalog.sqlite'));
    catalog = await openSqliteAppStoreCatalog(db);
  });
  afterEach(async () => {
    await db?.close();
    if (directory) await rm(directory, { recursive: true, force: true });
  });

  it('keeps all eight kinds and immutable identities across restart', async () => {
    for (const kind of appStoreKinds) await catalog.createItem(owner, { ...input, kind });
    const before = await catalog.listItems(owner);
    expect(before).toHaveLength(8);
    expect(before.every((item) => isEntityId(item.id))).toBe(true);
    expect(new Set(before.map((item) => item.id)).size).toBe(8);
    const item = before[0]!;
    const version = await catalog.appendVersion(owner, item.id, release);
    expect(isEntityId(version.id)).toBe(true);
    const published = await catalog.publish(owner, item.id, version.id, 0);
    await db.close();
    db = await SqliteDatabase.open(join(directory, 'catalog.sqlite'));
    catalog = await openSqliteAppStoreCatalog(db);
    expect(await catalog.getItem(owner, item.id)).toEqual(published);
    expect(await catalog.getVersion(owner, item.id, version.id)).toEqual(version);
    expect(await catalog.listItems(owner, 'external-app')).toHaveLength(1);
  });

  it('separates private ownership, owner kind and public visibility from management', async () => {
    const privateItem = await catalog.createItem(owner, input);
    expect(await catalog.getItem(other, privateItem.id)).toBeNull();
    expect(await catalog.getItem({ ...owner, kind: 'account' }, privateItem.id)).toBeNull();
    expect(await catalog.listItems(other)).toEqual([]);
    const publicItem = await catalog.createItem(owner, { ...input, visibility: 'public' });
    const version = await catalog.appendVersion(owner, publicItem.id, release);
    expect(await catalog.getItem(other, publicItem.id)).toBeNull();
    expect(await catalog.getVersion(other, publicItem.id, version.id)).toBeNull();
    await catalog.publish(owner, publicItem.id, version.id, 0);
    expect(await catalog.getItem(other, publicItem.id)).not.toBeNull();
    expect(await catalog.getVersion(other, publicItem.id, version.id)).toEqual(version);
    await expect(
      catalog.appendVersion(other, publicItem.id, { ...release, label: '2' })
    ).rejects.toMatchObject({ code: 'app_store_not_found' });
    await expect(catalog.withdraw(other, publicItem.id, 1)).rejects.toMatchObject({
      code: 'app_store_not_found'
    });
  });

  it('deduplicates identical version submissions without accepting changed immutable bytes', async () => {
    const item = await catalog.createItem(owner, input);
    const [first, second] = await Promise.all([
      catalog.appendVersion(owner, item.id, release),
      catalog.appendVersion(owner, item.id, release)
    ]);
    expect(first).toEqual(second);
    await expect(
      catalog.appendVersion(owner, item.id, {
        ...release,
        artifactDigest: `sha256:${'b'.repeat(64)}`
      })
    ).rejects.toMatchObject({ code: 'app_store_version_conflict' });
    await expect(
      catalog.appendVersion(owner, item.id, {
        ...release,
        manifest: { ...release.manifest, permissions: ['calendar.write'] }
      })
    ).rejects.toMatchObject({ code: 'app_store_version_conflict' });
    expect(await catalog.getVersion(owner, item.id, first.id)).toEqual(first);
  });

  it('does not merge publishers or same-name entries by content digest', async () => {
    const first = await catalog.createItem(owner, input);
    const second = await catalog.createItem(other, input);
    const a = await catalog.appendVersion(owner, first.id, release);
    const b = await catalog.appendVersion(other, second.id, release);
    expect(first.id).not.toBe(second.id);
    expect(a.id).not.toBe(b.id);
    await expect(catalog.publish(owner, first.id, b.id, 0)).rejects.toMatchObject({
      code: 'app_store_not_found'
    });
  });

  it('atomically fences concurrent release-head updates and retains historical versions', async () => {
    const item = await catalog.createItem(owner, input);
    const a = await catalog.appendVersion(owner, item.id, release);
    const b = await catalog.appendVersion(owner, item.id, { ...release, label: '2.0.0' });
    const results = await Promise.allSettled([
      catalog.publish(owner, item.id, a.id, 0),
      catalog.publish(owner, item.id, b.id, 0)
    ]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect(results.filter((r) => r.status === 'rejected')[0]).toMatchObject({
      reason: { code: 'app_store_revision_conflict' }
    });
    expect((await catalog.getItem(owner, item.id))?.head.revision).toBe(1);
    expect(await catalog.getVersion(owner, item.id, a.id)).toEqual(a);
    expect(await catalog.getVersion(owner, item.id, b.id)).toEqual(b);
  });

  it('withdraws without deleting versions and revokes without silently falling back', async () => {
    const item = await catalog.createItem(owner, { ...input, visibility: 'public' });
    const a = await catalog.appendVersion(owner, item.id, release);
    const b = await catalog.appendVersion(owner, item.id, { ...release, label: '2.0.0' });
    await catalog.publish(owner, item.id, a.id, 0);
    await catalog.publish(owner, item.id, b.id, 1);
    const revoked = await catalog.revokeVersion(owner, item.id, b.id, 2);
    expect(revoked.head).toEqual({ versionId: null, revision: 3 });
    expect(await catalog.getItem(other, item.id)).toBeNull();
    await expect(catalog.publish(owner, item.id, b.id, 3)).rejects.toMatchObject({
      code: 'app_store_version_revoked'
    });
    expect((await catalog.getItem(owner, item.id))?.head).toEqual(revoked.head);
    await catalog.publish(owner, item.id, a.id, 3);
    const withdrawn = await catalog.withdraw(owner, item.id, 4);
    expect(withdrawn.head).toEqual({ versionId: null, revision: 5 });
    expect(await catalog.getVersion(owner, item.id, a.id)).toEqual(a);
    expect((await catalog.getVersion(owner, item.id, b.id))?.revokedAt).not.toBeNull();
  });

  it('does not expose unpublished candidate versions through a public item', async () => {
    const item = await catalog.createItem(owner, { ...input, visibility: 'public' });
    const a = await catalog.appendVersion(owner, item.id, release);
    await catalog.publish(owner, item.id, a.id, 0);
    const candidate = await catalog.appendVersion(owner, item.id, { ...release, label: '2.0.0' });
    expect(await catalog.getVersion(other, item.id, candidate.id)).toBeNull();
    expect(await catalog.getVersion(owner, item.id, candidate.id)).toEqual(candidate);
  });

  it('rejects invalid identities and unexpected fields before writing', async () => {
    await expect(catalog.createItem({ ...owner, id: 'default' }, input)).rejects.toMatchObject({
      code: 'app_store_invalid'
    });
    await expect(
      catalog.createItem(owner, { ...input, token: 'not-a-setting' } as typeof input)
    ).rejects.toMatchObject({ code: 'app_store_invalid' });
    expect(await catalog.listItems(owner)).toEqual([]);
  });

  it('rolls back the head if publication fails after its compare-and-set', async () => {
    const item = await catalog.createItem(owner, { ...input, visibility: 'public' });
    const version = await catalog.appendVersion(owner, item.id, release);
    await db.query(`CREATE TRIGGER reject_test_publication BEFORE UPDATE OF published_at ON plugin_resource_versions
      BEGIN SELECT RAISE(ABORT,'test_publication_failure'); END`);
    await expect(catalog.publish(owner, item.id, version.id, 0)).rejects.toThrow(
      'test_publication_failure'
    );
    expect((await catalog.getItem(owner, item.id))?.head).toEqual({ versionId: null, revision: 0 });
    expect(await catalog.getItem(other, item.id)).toBeNull();
    await db.query('DROP TRIGGER reject_test_publication');
    expect((await catalog.publish(owner, item.id, version.id, 0)).head.revision).toBe(1);
  });

  it('enforces version immutability and irreversible revocation in storage', async () => {
    const item = await catalog.createItem(owner, input);
    const version = await catalog.appendVersion(owner, item.id, release);
    await expect(
      db.query('UPDATE plugin_resource_versions SET manifest_json=? WHERE id=?', ['{}', version.id])
    ).rejects.toThrow('app_store_version_immutable');
    await catalog.revokeVersion(owner, item.id, version.id, 0);
    await expect(
      db.query('UPDATE plugin_resource_versions SET revoked_at=NULL WHERE id=?', [version.id])
    ).rejects.toThrow('app_store_version_revoked');
    const replay = await catalog.appendVersion(owner, item.id, release);
    expect(replay.id).toBe(version.id);
    expect(replay.revokedAt).not.toBeNull();
  });

  it('keeps a published version published and undeletable in storage, matching PostgreSQL', async () => {
    const item = await catalog.createItem(owner, input);
    const version = await catalog.appendVersion(owner, item.id, release);
    await catalog.publish(owner, item.id, version.id, 0);
    await expect(
      db.query('UPDATE plugin_resource_versions SET published_at=NULL WHERE id=?', [version.id])
    ).rejects.toThrow('app_store_version_immutable');
    await expect(
      db.query('DELETE FROM plugin_resource_versions WHERE id=?', [version.id])
    ).rejects.toThrow('app_store_history_immutable');
    expect(await catalog.isVersionPublished(owner, item.id, version.id)).toBe(true);
  });

  it('upgrades an existing database built before the published-version guards', async () => {
    // A database created by an earlier build already renamed store_versions to
    // plugin_resource_versions in its plugin-resources v1, then published a
    // version. The guard migration must attach to the renamed table and read
    // the version back, not fail with `no such table: main.store_versions`.
    const item = await catalog.createItem(owner, input);
    const version = await catalog.appendVersion(owner, item.id, release);
    await catalog.publish(owner, item.id, version.id, 0);
    await db.close();

    // Rewind this database to the state that build left behind: plugin-resources
    // at v1 (the rename-only checksum), external containers not yet cut over,
    // and no guard triggers.
    db = await SqliteDatabase.open(join(directory, 'catalog.sqlite'));
    await db.query('DROP TRIGGER IF EXISTS plugin_resource_version_published_immutable');
    await db.query('DROP TRIGGER IF EXISTS plugin_resource_version_retained');
    await db.query('DELETE FROM keeco_domain_migrations WHERE domain=? AND version>=2', [
      'plugin-resources'
    ]);
    await db.query('UPDATE keeco_domain_migrations SET checksum=? WHERE domain=? AND version=1', [
      'd2da668a9351aa641a3a84424209fe7d455c72ced2da7e358038194d5d6783d7',
      'plugin-resources'
    ]);
    await db.query('UPDATE keeco_schema_versions SET version=1 WHERE domain=?', [
      'plugin-resources'
    ]);
    await db.query(
      'ALTER TABLE plugin_resource_external_containers RENAME TO app_store_external_containers'
    );
    await db.query(
      'ALTER TABLE plugin_resource_calendar_sources RENAME TO app_store_calendar_sources'
    );
    await db.close();

    db = await SqliteDatabase.open(join(directory, 'catalog.sqlite'));
    catalog = await openSqliteAppStoreCatalog(db);
    const items = await catalog.listItems(owner);
    expect(items).toHaveLength(1);
    const published = items[0]!.head.versionId!;
    expect(await catalog.getVersion(owner, items[0]!.id, published)).not.toBeNull();

    // Both guards must now be enforced on the upgraded database.
    await expect(
      db.query('UPDATE plugin_resource_versions SET published_at=NULL WHERE id=?', [published])
    ).rejects.toThrow(/app_store_version_immutable/);
    await expect(
      db.query('DELETE FROM plugin_resource_versions WHERE id=?', [published])
    ).rejects.toThrow(/app_store_history_immutable/);
  });
});
