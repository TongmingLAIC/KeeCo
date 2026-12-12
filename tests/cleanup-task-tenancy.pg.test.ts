/**
 * R10.2 migration 0150: cleanup tasks carry the trusted tenancy
 * they were recorded with. `recordCleanupTask` writes tenant_id /
 * installation_id from durable context at record time; tenant-scoped queries
 * filter on tenant_id itself (never resource_key parsing), NULL-tenant rows
 * are platform-scope and invisible to every tenant query. WRITTEN, NOT RUN —
 * the unified verification phase executes these against a throwaway
 * schema (skipped silently without .local/test-database.yaml).
 */
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { loadConfig } from '@keeco/config';
import { createPool, migrate, postgresEngine } from '@keeco/storage';
import type { Pool } from 'pg';
import { SqlControlGate } from '@keeco/plugin-platform';

const configPath = resolve('.local/test-database.yaml');
const describePg = existsSync(configPath) ? describe : describe.skip;
const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});

async function freshSchema(throughVersion?: string): Promise<{ pool: Pool; schema: string }> {
  const config = await loadConfig(configPath);
  if (!config.database) throw new Error('Missing test database');
  const schema = `cleanup_tenancy_${Math.random().toString(36).slice(2, 10)}`;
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

function gateOf(pool: Pool, ownerId: string): SqlControlGate {
  return new SqlControlGate({
    engine: postgresEngine(pool, { detached: true }),
    ownerId,
    fence: `${ownerId}/fence/1`,
    actor: ownerId
  });
}

/** The tenant predicate the lifecycle-status route uses — nothing else. */
async function tenantCleanupKeys(pool: Pool, tenantId: string): Promise<string[]> {
  const rows = await pool.query<{ resource_key: string }>(
    `SELECT resource_key FROM plugin_cleanup_tasks
      WHERE completed_at IS NULL AND tenant_id = $1
      ORDER BY resource_key`,
    [tenantId]
  );
  return rows.rows.map((row) => row.resource_key);
}

/** The platform-scope predicate (tenant_id IS NULL) — its own surface. */
async function platformCleanupKeys(pool: Pool): Promise<string[]> {
  const rows = await pool.query<{ resource_key: string }>(
    `SELECT resource_key FROM plugin_cleanup_tasks
      WHERE completed_at IS NULL AND tenant_id IS NULL
      ORDER BY resource_key`
  );
  return rows.rows.map((row) => row.resource_key);
}

describePg('migration 0150 cleanup-task tenancy', () => {
  it('records the trusted association and keeps tenants mutually invisible', async () => {
    const { pool } = await freshSchema('0150');
    const gate = gateOf(pool, 'owner-api');
    await gate.recordCleanupTask({
      ownerId: 'owner-api',
      resourceKey: 'installation:inst-tenant-a',
      stage: 'release',
      lastError: 'release did not confirm',
      tenantId: 'tenant-a',
      installationId: 'inst-tenant-a'
    });
    await gate.recordCleanupTask({
      ownerId: 'owner-api',
      resourceKey: 'installation:inst-tenant-b',
      stage: 'release',
      lastError: 'release did not confirm',
      tenantId: 'tenant-b',
      installationId: 'inst-tenant-b'
    });
    // Platform scope: no trusted tenant association (process/package-store
    // resource, or a pre-0150 row) — NULL, never guessed.
    await gate.recordCleanupTask({
      ownerId: 'owner-api',
      resourceKey: 'package:keeco/example@1.0.0',
      stage: 'prepare',
      lastError: 'operation left unsettled by a previous process',
      tenantId: null,
      installationId: null
    });
    expect(await tenantCleanupKeys(pool, 'tenant-a')).toEqual(['installation:inst-tenant-a']);
    expect(await tenantCleanupKeys(pool, 'tenant-b')).toEqual(['installation:inst-tenant-b']);
    // A tenant that recorded nothing sees nothing — including no platform rows.
    expect(await tenantCleanupKeys(pool, 'tenant-c')).toEqual([]);
    expect(await platformCleanupKeys(pool)).toEqual(['package:keeco/example@1.0.0']);
  });

  it('keeps owner-scoped completion working beside the tenancy columns', async () => {
    const { pool } = await freshSchema('0150');
    const ownerGate = gateOf(pool, 'owner-worker');
    await ownerGate.recordCleanupTask({
      ownerId: 'owner-worker',
      resourceKey: 'installation:inst-x',
      stage: 'release',
      lastError: 'drain deadline exceeded',
      tenantId: 'tenant-a',
      installationId: 'inst-x'
    });
    // Only the confirming owner completes a task.
    await ownerGate.completeCleanupTask('installation:inst-x', 'owner-worker');
    expect(await tenantCleanupKeys(pool, 'tenant-a')).toEqual([]);
    await ownerGate.recordCleanupTask({
      ownerId: 'owner-worker',
      resourceKey: 'installation:inst-y',
      stage: 'release',
      lastError: 'drain deadline exceeded',
      tenantId: 'tenant-a',
      installationId: 'inst-y'
    });
    await ownerGate.completeCleanupTask('installation:inst-y', 'other-owner');
    expect(await tenantCleanupKeys(pool, 'tenant-a')).toEqual(['installation:inst-y']);
  });

  it('upgrades 0149 rows as platform-scope (NULL tenant, never guessed)', async () => {
    const { pool, schema } = await freshSchema('0149');
    // A pre-0150 pending task: only owner/resource facts, no tenancy.
    await pool.query(
      `INSERT INTO plugin_cleanup_tasks (id, owner_id, resource_key, stage, last_error)
       VALUES ('legacy-1', 'owner-old', 'installation:inst-legacy', 'release', 'interrupted')`
    );
    await migrate(pool, resolve('migrations'), schema, { throughVersion: '0150' });
    // The row's tenancy is NOT parsed out of its resource_key prefix: it
    // stays NULL (platform scope) and invisible to every tenant query.
    expect(await tenantCleanupKeys(pool, 'tenant-a')).toEqual([]);
    expect(await platformCleanupKeys(pool)).toEqual(['installation:inst-legacy']);
    // Newly recorded tasks carry the association columns normally.
    const gate = gateOf(pool, 'owner-api');
    await gate.recordCleanupTask({
      ownerId: 'owner-api',
      resourceKey: 'installation:inst-new',
      stage: 'release',
      lastError: 'release did not confirm',
      tenantId: 'tenant-a',
      installationId: 'inst-new'
    });
    expect(await tenantCleanupKeys(pool, 'tenant-a')).toEqual(['installation:inst-new']);
  });
});
