import { newEntityId } from '@keeco/ids';
import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { loadConfig } from '@keeco/config';
import { createPool, postgresEngine, postgresIsolatedEngine } from '@keeco/storage';
import { ArtifactService, InMemoryBlobStore, SqlArtifactMetaStore } from '@keeco/artifacts';
import { pgPluginPlatformStore, StandardPluginService } from '@keeco/plugin-platform';
import {
  PLUGIN_SCHEMA,
  importManifestPackage,
  parseAgentPluginPackage,
  toStandardPackageSupply
} from '@keeco/imports';

// Root-only isolated rehearsal; never connect merely because a local config exists.
const configPath = resolve(
  process.env['KEECO_TEST_DATABASE_CONFIG'] ?? '.local/test-database.yaml'
);
const pgSuite =
  process.env['P25D_CODEX_PG'] === '1' && existsSync(configPath) ? describe : describe.skip;
pgSuite('standard plugin PostgreSQL persistence and atomicity', () => {
  it.each(['enterprise', 'account', 'team', 'platform'] as const)(
    'reopens durable %s ownership, serializes CAS and rolls back base plus companion state',
    async (kind) => {
      const config = await loadConfig(configPath);
      if (!config.database) throw new Error('Test database required');
      const schema = `p25d_${randomBytes(8).toString('hex')}`;
      const marker = randomBytes(16).toString('hex');
      const pool = createPool({ ...config.database, schema }, () => {});
      let created = false;
      try {
        await pool.query(`CREATE SCHEMA "${schema}"`);
        created = true;
        await pool.query('CREATE TABLE p25d_ownership (marker text PRIMARY KEY)');
        await pool.query('INSERT INTO p25d_ownership VALUES ($1)', [marker]);
        // §20.4 trusted-input rebuild: the retired candidate mirror
        // P25d-install-schema.sql was promoted verbatim (header comments only)
        // into production migration 0047 by root on 2026-09-20 — the schema is
        // sourced from the migration chain, never from the deleted docs tree.
        for (const path of [
          'migrations/0012_plugin_platform.sql',
          'migrations/0122_plugin_transition_states.sql',
          'migrations/0014_artifacts.sql',
          'migrations/0371_artifact_guarded_import_recovery.sql',
          'migrations/0372_artifact_personal_provenance.sql',
          'migrations/0047_plugin_standard_install.sql',
          // The store reads the owner key and revision columns 0880 adds, the
          // dependency lock and content digest, and the effective version pin.
          'migrations/0880_standard_plugin_columns.sql',
          'migrations/0130_plugin_installation_dependency_lock.sql',
          'migrations/0146_dsh_harness_foundation.sql',
          'migrations/0149_package_content_digest.sql',
          'migrations/0191_plugin_trust_and_effective_versions.sql'
        ])
          await pool.query(await readFile(resolve(path), 'utf8'));
        const actor = {
          tenantId: newEntityId(),
          subjectId: newEntityId(),
          subjectKind: 'user' as const
        };
        const parsed = parseAgentPluginPackage({
          market: 'agent-plugins',
          files: [
            {
              path: 'plugin.json',
              content: Buffer.from(
                JSON.stringify({
                  $schema: PLUGIN_SCHEMA,
                  name: 'pg-plugin',
                  version: kind === 'enterprise' ? '1.0.0' : 'autumn'
                })
              )
            }
          ]
        });
        if (!parsed.ok) throw new Error(parsed.error);
        const supply = toStandardPackageSupply(parsed.pkg);
        const blobs = new InMemoryBlobStore();
        const options = {
          artifacts: new ArtifactService(
            new SqlArtifactMetaStore(postgresEngine(pool), postgresIsolatedEngine(pool)),
            blobs
          ),
          authority: { authorize: async () => true }
        };
        const owner = { kind, id: kind === 'account' ? newEntityId() : actor.tenantId };
        const store = pgPluginPlatformStore(pool, () => Promise.resolve(owner));
        const service = new StandardPluginService(store, options);
        const rev = await service.importPackage(actor, supply, 'delivery');
        expect(rev.owner).toEqual(owner);
        const install = await service.install(actor, {
          packageId: rev.packageId,
          idempotencyKey: 'install'
        });
        expect(install.owner).toEqual(rev.owner);
        // New stores/services own no process-local package/control state.
        const reopened = new StandardPluginService(
          pgPluginPlatformStore(pool, () => Promise.resolve(owner)),
          {
            ...options,
            artifacts: new ArtifactService(
              new SqlArtifactMetaStore(postgresEngine(pool), postgresIsolatedEngine(pool)),
              blobs
            )
          }
        );
        expect((await reopened.importPackage(actor, supply, 'delivery')).packageId).toBe(
          rev.packageId
        );
        expect((await reopened.inspect(actor, install.id)).revision.assets).toEqual(rev.assets);
        if (kind === 'enterprise') {
          const composed = importManifestPackage([
            {
              path: 'keeco.yaml',
              content: Buffer.from(
                'apiVersion: keeco.dev/v1alpha1\nkind: Agent\nmetadata: {name: reviewer, version: 1.0.0}\nspec: {dependencies: {provider: {package: pg-plugin, version: "^1.0.0"}}}'
              )
            }
          ]).supply;
          const archive = await service.importPackage(actor, composed, 'composed');
          const parent = await service.install(actor, {
            packageId: archive.packageId,
            idempotencyKey: 'parent'
          });
          const saved = await reopened.inspect(actor, parent.id);
          expect(saved.control.manifestBindings?.[0]?.providers.provider).toMatchObject({
            installationId: install.id,
            digest: rev.digest
          });
        }
        const race = await Promise.allSettled([
          service.disable(actor, install.id, 1),
          reopened.disable(actor, install.id, 1)
        ]);
        expect(race.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
        expect(race.filter((r) => r.status === 'rejected')).toHaveLength(1);
        const reassigned = new StandardPluginService(
          pgPluginPlatformStore(pool, () => Promise.resolve({ ...owner, id: newEntityId() })),
          options
        );
        await expect(reassigned.inspect(actor, install.id)).rejects.toThrow(
          'owner partition changed'
        );
        const before = await reopened.inspect(actor, install.id);
        expect(before.installation.owner).toEqual(rev.owner);
        await expect(
          store.transactStandard(actor.tenantId, (state) => {
            state.installations[0]!.owner = { kind: 'account', id: newEntityId() };
          })
        ).rejects.toThrow('Cross-owner');
        await expect(
          store.transactStandard(actor.tenantId, (state) => {
            state.installations[0]!.desiredState = 'enabled';
            state.installations[0]!.controlVersion++;
            // This violates the actual companion PK/body constraint after the base UPDATE executed.
            state.controls[0]!.tenantId = 'foreign-tenant';
          })
        ).rejects.toThrow();
        expect(await reopened.inspect(actor, install.id)).toEqual(before);
        await expect(
          reopened.inspect({ ...actor, tenantId: newEntityId() }, install.id)
        ).rejects.toMatchObject({ code: 'not_found' });
        expect(
          (await pool.query('SELECT count(*)::int AS n FROM plugin_standard_audits')).rows[0].n
        ).toBeGreaterThan(0);
      } finally {
        if (created) {
          const owned = await pool.query('SELECT marker FROM p25d_ownership').catch(() => null);
          if (owned?.rows[0]?.marker === marker)
            await pool.query(`DROP SCHEMA "${schema}" CASCADE`);
        }
        await pool.end();
      }
    }
  );
});
