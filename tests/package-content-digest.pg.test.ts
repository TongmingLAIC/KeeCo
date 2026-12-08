/**
 * R07 migration 0149: the `content_digest` column seals the installed
 * content identity beside the import digest on `plugin_packages`. `digest`
 * stays the manifest identity the dependency lock pins; `content_digest`
 * addresses the immutable tree in the harness package store and is written at
 * content-install time via `sealContentDigest`. WRITTEN, NOT RUN — the
 * unified verification phase executes these against a throwaway schema
 * (skipped silently without .local/test-database.yaml).
 */
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { loadConfig } from '@keeco/config';
import type { Pool } from 'pg';
import { createPool, migrate } from '@keeco/storage';
import { pgPluginPlatformStore, type PluginPackageRecord } from '@keeco/plugin-platform';

const configPath = resolve('.local/test-database.yaml');
const describePg = existsSync(configPath) ? describe : describe.skip;
const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});

async function freshSchema(throughVersion?: string): Promise<{ pool: Pool; schema: string }> {
  const config = await loadConfig(configPath);
  if (!config.database) throw new Error('Missing test database');
  const schema = `content_digest_${Math.random().toString(36).slice(2, 10)}`;
  const pool = createPool({ ...config.database, schema }, () => {});
  cleanup.push(async () => {
    try {
      await pool.query(`DROP SCHEMA "${schema}" CASCADE`);
    } finally {
      await pool.end();
    }
  });
  await migrate(pool, resolve('migrations'), schema, {
    ...(throughVersion ? { throughVersion } : {})
  });
  return { pool, schema };
}

function packageRecord(id: string, tenantId = 'tenant-a'): PluginPackageRecord {
  return {
    id,
    tenantId,
    sourceNamespace: 'keeco',
    packageKey: `key-${id}`,
    version: '1.0.0',
    digest: `sha256:${'a'.repeat(64)}`,
    kind: 'tool',
    trust: 'trusted',
    manifest: { name: `key-${id}` },
    dependencies: [],
    status: 'available',
    createdAt: new Date().toISOString()
  };
}

describePg('migration 0149 content_digest seal', () => {
  it('leaves content_digest NULL until sealed, then returns it and stays tenant-scoped', async () => {
    const { pool } = await freshSchema();
    const store = pgPluginPlatformStore(pool);
    await store.insertPackage(packageRecord('pkg-1'));

    const before = await pool.query<{ content_digest: string | null }>(
      'SELECT content_digest FROM plugin_packages WHERE id = $1',
      ['pkg-1']
    );
    expect(before.rows[0]!.content_digest).toBeNull();
    expect(await store.findPackage('tenant-a', 'pkg-1')).not.toHaveProperty('contentDigest');

    const treeDigest = 'b'.repeat(64);
    await store.sealContentDigest('tenant-a', 'pkg-1', treeDigest);
    const sealed = await store.findPackage('tenant-a', 'pkg-1');
    expect(sealed?.contentDigest).toBe(treeDigest);

    // Sealing addresses (tenant, package): another tenant's store view does
    // not find the row, so it cannot seal it either.
    await expect(store.sealContentDigest('tenant-b', 'pkg-1', 'c'.repeat(64))).rejects.toThrow(
      /not found/
    );
    // The import digest and the content digest remain distinct domains.
    expect(sealed?.digest).toBe(`sha256:${'a'.repeat(64)}`);
  });

  it('refuses to seal a package that does not exist', async () => {
    const { pool } = await freshSchema();
    const store = pgPluginPlatformStore(pool);
    await expect(store.sealContentDigest('tenant-a', 'absent', 'd'.repeat(64))).rejects.toThrow(
      /not found/
    );
  });

  it('upgrades pre-0149 rows: the column is additive and old rows seal afterwards', async () => {
    // A deployment that applied everything through 0148 has package rows
    // without the column; 0149 must add it nullable and those rows keep
    // loading (contentDigest simply absent) until the install path seals them.
    const { pool, schema } = await freshSchema('0148');
    await pool.query(
      `INSERT INTO plugin_packages (id, tenant_id, source_namespace, package_key, version,
         digest, kind, trust, manifest, dependencies, status, created_at)
       VALUES ('pkg-old', 'tenant-a', 'keeco', 'key-old', '1.0.0', $1, 'tool', 'trusted',
         '{}', '[]', 'available', now())`,
      [`sha256:${'e'.repeat(64)}`]
    );
    // The schema was seeded at 0148, so the upgrade crosses the 0154 identity
    // rename — an intentional cutover rehearsal on a disposable schema.
    await migrate(pool, resolve('migrations'), schema, { allowRuntimeIdentityRename: true });

    const store = pgPluginPlatformStore(pool);
    const legacy = await store.findPackage('tenant-a', 'pkg-old');
    expect(legacy).not.toHaveProperty('contentDigest');
    await store.sealContentDigest('tenant-a', 'pkg-old', 'f'.repeat(64));
    expect((await store.findPackage('tenant-a', 'pkg-old'))?.contentDigest).toBe('f'.repeat(64));
  });
});
