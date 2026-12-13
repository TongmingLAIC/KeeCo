import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { expect, it } from 'vitest';
import { loadConfig } from '@keeco/config';
import { SqlCompositionPublicationStore } from '@keeco/plugins';
import { createPool, migrate, postgresEngine } from '@keeco/storage';

const configPath = resolve('.local/test-database.yaml');

it.skipIf(!existsSync(configPath))(
  'upgrades existing publication owners as workers and keeps their role immutable',
  async () => {
    const config = await loadConfig(configPath);
    if (!config.database) throw new Error('Test database is not configured');
    const schema = `owner_roles_${randomUUID().replaceAll('-', '')}`;
    const pool = createPool({ ...config.database, schema }, () => undefined);
    try {
      await migrate(pool, resolve('migrations'), schema, { throughVersion: '0142' });
      const publicationId = `sha256:${'a'.repeat(64)}`;
      const scope = `test:${randomUUID()}`;
      const ownerId = `worker:${randomUUID()}`;
      await pool.query(
        `INSERT INTO plugin_composition_publications (publication_id, profile)
         VALUES ($1, $2::jsonb)`,
        [publicationId, JSON.stringify({ publicationId })]
      );
      await pool.query(
        `INSERT INTO plugin_composition_owners
           (scope, publication_id, owner_id, fence, state, lease_expires_at, acquired_at)
         VALUES ($1, $2, $3, 1, 'active', clock_timestamp() + interval '1 hour', clock_timestamp())`,
        [scope, publicationId, ownerId]
      );
      // Seeded at 0142: the upgrade crosses only the 0154 identity rename.
      await migrate(pool, resolve('migrations'), schema, { allowRuntimeIdentityRename: true });
      const stored = await pool.query<{ role: string; lease_expires_at: Date }>(
        `SELECT role, lease_expires_at FROM plugin_composition_owners
         WHERE scope = $1 AND publication_id = $2 AND owner_id = $3`,
        [scope, publicationId, ownerId]
      );
      expect(stored.rows[0]?.role).toBe('worker');
      const claim = {
        scope,
        publicationId,
        ownerId,
        role: 'worker' as const,
        fence: 1,
        leaseExpiresAt: stored.rows[0]!.lease_expires_at
      };
      const store = new SqlCompositionPublicationStore(postgresEngine(pool, { detached: true }));
      expect(await store.isReady(claim, new Date())).toBe(true);
      expect(await store.isReady({ ...claim, role: 'api' }, new Date())).toBe(false);
      expect(await store.beginRelease(claim, new Date())).toBe(true);
      expect(await store.released(claim, new Date())).toBe(true);
      await expect(
        store.claim(scope, publicationId, ownerId, new Date(), 60_000, 'api')
      ).rejects.toThrow('role cannot change');
    } finally {
      await pool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
      await pool.end();
    }
  }
);
