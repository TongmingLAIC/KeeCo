import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { expect, it } from 'vitest';
import { newEntityId } from '@keeco/ids';
import { SqliteDatabase } from '@keeco/storage';
import { ArtifactService, InMemoryArtifactMetaStore, InMemoryBlobStore } from '@keeco/artifacts';
import {
  SqliteStandardPluginStore,
  StandardPluginService,
  sqlitePluginArtifactRetainer
} from '@keeco/plugin-platform';
import { PLUGIN_SCHEMA, parseAgentPluginPackage, toStandardPackageSupply } from '@keeco/imports';

it('persists a personal plugin under the real host owner and rejects reassignment or cross-owner records', async () => {
  const root = await mkdtemp(join(tmpdir(), 'keeco-plugin-owner-'));
  const db = await SqliteDatabase.open(join(root, 'test.sqlite'));
  const owner = { kind: 'local-owner' as const, id: newEntityId() };
  const actor = { tenantId: newEntityId(), subjectId: newEntityId(), subjectKind: 'user' as const };
  const store = await SqliteStandardPluginStore.open(db, async () => owner);
  try {
    const service = new StandardPluginService(store, {
      artifacts: new ArtifactService(new InMemoryArtifactMetaStore(), new InMemoryBlobStore()),
      authority: { authorize: async () => true }
    });
    const parsed = parseAgentPluginPackage({
      market: 'agent-plugins',
      files: [
        {
          path: 'plugin.json',
          content: Buffer.from(JSON.stringify({ $schema: PLUGIN_SCHEMA, name: 'owned' }))
        }
      ]
    });
    if (!parsed.ok) throw new Error(parsed.error);
    const revision = await service.importPackage(
      actor,
      toStandardPackageSupply(parsed.pkg),
      'import'
    );
    const installation = await service.install(actor, {
      packageId: revision.packageId,
      idempotencyKey: 'install'
    });
    expect(revision.owner).toEqual(owner);
    expect(installation.owner).toEqual(owner);
    const references = sqlitePluginArtifactRetainer(db);
    const asset = revision.assets[0]!;
    expect(await references.retained({ artifactId: asset.artifactId, digest: asset.digest })).toBe(
      true
    );
    expect(await references.retained({ artifactId: newEntityId(), digest: asset.digest })).toBe(
      true
    );
    expect(await references.retained({ artifactId: newEntityId(), digest: null })).toBe(false);
    const rows = (await db.query('SELECT owner_key,owner FROM standard_plugin_state')).rows;
    expect(rows[0]!.owner_key).toBe(`local-owner:${owner.id}`);
    expect(rows[0]!.owner_key).not.toContain(actor.tenantId);
    await expect(
      store.transactStandard(actor.tenantId, (state) => {
        state.installations[0]!.owner = { kind: 'enterprise', id: newEntityId() };
      })
    ).rejects.toThrow('Cross-owner');
    await expect(store.transactStandard(newEntityId(), () => {})).rejects.toThrow(
      'partition changed'
    );
    const reopened = await SqliteStandardPluginStore.open(db, async () => owner);
    expect(
      (await reopened.transactStandard(actor.tenantId, (state) => state.revisions[0]))?.owner
    ).toEqual(owner);
  } finally {
    await db.close();
    await rm(root, { recursive: true, force: true });
  }
});

it('upgrades the tenant-keyed plugin schema after the trusted host adopts existing rows', async () => {
  const root = await mkdtemp(join(tmpdir(), 'keeco-plugin-owner-upgrade-'));
  const db = await SqliteDatabase.open(join(root, 'test.sqlite'));
  const owner = { kind: 'local-owner' as const, id: newEntityId() };
  const tenant = newEntityId();
  const domain = 'standard-plugins';
  const receipts = async () =>
    (
      await db.query(
        'SELECT version,checksum FROM keeco_domain_migrations WHERE domain=? ORDER BY version',
        [domain]
      )
    ).rows;
  // Tenant-keyed records from the pre-owner lineage carry no owner field.
  const legacyState = {
    packages: [{ id: 'pkg-1', tenantId: tenant }],
    installations: [{ id: 'install-1', tenantId: tenant }],
    revisions: [{ packageId: 'pkg-1', tenantId: tenant }],
    imports: [],
    controls: [],
    audits: []
  };
  try {
    await db.migrate(domain, 1, [
      {
        sql: 'CREATE TABLE standard_plugin_state(tenant_id TEXT PRIMARY KEY, revision INTEGER NOT NULL, state TEXT NOT NULL)'
      }
    ]);
    await db.query('INSERT INTO standard_plugin_state VALUES(?,?,?)', [
      tenant,
      7,
      JSON.stringify(legacyState)
    ]);
    const open = () => SqliteStandardPluginStore.open(db, async () => owner);
    const store = await open();
    await open();
    const applied = await receipts();
    expect(applied.slice(0, 2)).toEqual([
      { version: 1, checksum: 'eef7aa62cfc8132697173854a4c3488f4c3132b941b047dd29de83ff02c71583' },
      { version: 2, checksum: '3d4b6bb2a587733d43ea3db559f01ae960e52e1dfb8c330fc7ffd225ac8fe1f3' }
    ]);
    expect(applied.map((r) => r.version)).toEqual([1, 2, 3, 4]);
    expect(
      (await db.query('SELECT owner,owner_key,revision FROM standard_plugin_state')).rows
    ).toEqual([
      { owner: JSON.stringify(owner), owner_key: `local-owner:${owner.id}`, revision: 8 }
    ]);
    expect(
      (
        await db.query('SELECT name FROM pragma_table_info(?)', ['plugin_component_admissions'])
      ).rows.map((r) => r.name)
    ).toEqual(expect.arrayContaining(['assets', 'user_scope_id']));
    const state = await new Promise<unknown>(
      (resolve) => void store.transactStandard(tenant, (current) => resolve(current))
    );
    expect(state).toMatchObject({
      packages: [{ id: 'pkg-1', owner }],
      installations: [{ id: 'install-1', owner }],
      revisions: [{ packageId: 'pkg-1', owner }]
    });
  } finally {
    await db.close();
    await rm(root, { recursive: true, force: true });
  }
});

it('refuses to adopt tenant-keyed plugin rows when the host cannot name their owner', async () => {
  const root = await mkdtemp(join(tmpdir(), 'keeco-plugin-owner-unavailable-'));
  const db = await SqliteDatabase.open(join(root, 'test.sqlite'));
  const tenant = newEntityId();
  try {
    await db.migrate('standard-plugins', 1, [
      {
        sql: 'CREATE TABLE standard_plugin_state(tenant_id TEXT PRIMARY KEY, revision INTEGER NOT NULL, state TEXT NOT NULL)'
      }
    ]);
    await db.query('INSERT INTO standard_plugin_state VALUES(?,?,?)', [tenant, 1, '{}']);
    await expect(
      SqliteStandardPluginStore.open(db, async () => {
        throw new Error('Plugin owner is unavailable');
      })
    ).rejects.toThrow('Plugin owner is unavailable');
    expect((await db.query('SELECT owner,owner_key FROM standard_plugin_state')).rows).toEqual([
      { owner: null, owner_key: null }
    ]);
  } finally {
    await db.close();
    await rm(root, { recursive: true, force: true });
  }
});
