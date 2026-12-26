import { webAccountPluginInstallation } from '../apps/api/src/web-application-installation.js';
import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { expect, it, vi } from 'vitest';
import { newEntityId } from '@keeco/ids';
import { toBundlePackageSupply } from '@keeco/imports';
import { loadConfig } from '@keeco/config';
import { Context } from '@keeco/cordis';
import { openComposition } from '@keeco/plugins/composition';
import { createPool, postgresEngine, postgresIsolatedEngine } from '@keeco/storage';
import { ArtifactService, InMemoryBlobStore, SqlArtifactMetaStore } from '@keeco/artifacts';
import { pgPluginPlatformStore, StandardPluginService } from '@keeco/plugin-platform';
import {
  HostBundleOwner,
  initializeHostBundle,
  readHostBundle
} from '../apps/api/src/builtin-bundles.js';
import { WebPluginAdmission } from '../apps/api/src/web-plugin-admission.js';

const configPath = resolve(
  process.env['KEECO_TEST_DATABASE_CONFIG'] ?? '.local/test-database.yaml'
);
it
  .skipIf(!existsSync(configPath))
  .each(['feishu', 'telegram', 'wecom', 'wechat', 'dingtalk'] as const)(
  'fences %s installation and account Bundle contributions in the business PostgreSQL transaction',
  async (application) => {
    const config = await loadConfig(configPath);
    if (!config.database) throw new Error('Isolated PostgreSQL configuration required');
    const schema = `bundle_admission_${randomBytes(8).toString('hex')}`;
    const marker = randomBytes(16).toString('hex');
    const pool = createPool({ ...config.database, schema, maxConnections: 4 }, () => {});
    const bundle = await readHostBundle('sessions');
    const feishu = await readHostBundle(application);
    const composition = openComposition(new Context(), [...bundle.entries, ...feishu.entries]);
    let created = false;
    try {
      await pool.query(`CREATE SCHEMA "${schema}"`);
      created = true;
      await pool.query('CREATE TABLE test_ownership (marker text PRIMARY KEY)');
      await pool.query('INSERT INTO test_ownership VALUES ($1)', [marker]);
      for (const path of [
        '0012_plugin_platform',
        '0122_plugin_transition_states',
        '0014_artifacts',
        '0371_artifact_guarded_import_recovery',
        '0372_artifact_personal_provenance',
        '0047_plugin_standard_install',
        '0130_plugin_installation_dependency_lock',
        '0146_dsh_harness_foundation',
        '0191_plugin_trust_and_effective_versions',
        '0412_plugin_partial_activation',
        '0880_standard_plugin_columns',
        '1113_plugin_lifecycle_audit_target'
      ])
        await pool.query(await readFile(resolve(`migrations/${path}.sql`), 'utf8'));
      await composition.mountAll([
        { name: feishu.entries[0]!.name!, plugin: { name: 'feishu-features', apply() {} } },
        {
          name: bundle.entries[0]!.name!,
          plugin: {
            name: 'shared-session-store',
            session: {
              capabilities: ['tools.script'],
              plugin: { name: 'shared-session-store', inject: [], apply() {} }
            },
            apply() {}
          }
        }
      ]);
      const actors = [0, 1].map(() => ({
        tenantId: newEntityId(),
        subjectId: newEntityId(),
        subjectKind: 'user' as const
      }));
      const owners = new Map(
        actors.map((actor) => [actor.tenantId, { kind: 'account' as const, id: newEntityId() }])
      );
      const store = pgPluginPlatformStore(pool, async (tenant) => owners.get(tenant)!);
      const host = new HostBundleOwner({
        bundles: [bundle, feishu],
        platform: 'web',
        composition,
        ownership: 'shared',
        service: () => service
      });
      const service: StandardPluginService = new StandardPluginService(store, {
        artifacts: new ArtifactService(
          new SqlArtifactMetaStore(postgresEngine(pool), postgresIsolatedEngine(pool)),
          new InMemoryBlobStore()
        ),
        authority: {
          authorize: async (actor) =>
            actors.some(
              (row) => row.tenantId === actor.tenantId && row.subjectId === actor.subjectId
            )
        },
        owners: { 'bundle-host': host }
      });
      const admission = new WebPluginAdmission({
        pool,
        service,
        host,
        bundles: [bundle],
        ownerContext: async () => null
      });
      const uses = [];
      for (const actor of actors) {
        const installation = await initializeHostBundle(service, actor, bundle);
        uses.push({
          actor,
          accountId: owners.get(actor.tenantId)!.id,
          binding: await service.componentBinding(actor, installation.id, 'host')
        });
      }
      const use = uses[0]!;
      await admission.check(pool, use, false);
      for (const changed of [
        { ...use, accountId: uses[1]!.accountId },
        { ...use, actor: { ...use.actor, subjectId: actors[1]!.subjectId } },
        { ...use, binding: { ...use.binding, resourceId: newEntityId() } },
        { ...use, binding: { ...use.binding, controlVersion: use.binding.controlVersion + 1 } }
      ])
        await expect(admission.check(pool, changed, false)).rejects.toThrow('plugin_unavailable');
      const client = await pool.connect();
      let stopping: Promise<unknown> | undefined;
      try {
        await client.query('BEGIN');
        await admission.check(client, use, true);
        let stopped = false;
        stopping = service
          .disable(use.actor, use.binding.installationId, use.binding.controlVersion)
          .then(() => {
            stopped = true;
          });
        // Observe the real PostgreSQL lock wait, not a time-based inference.
        await expect
          .poll(async () =>
            Number(
              (
                await pool.query(
                  "SELECT count(*) n FROM pg_stat_activity WHERE datname=current_database() AND wait_event_type='Lock' AND query LIKE '%plugin_standard_tenants%'"
                )
              ).rows[0].n
            )
          )
          .toBeGreaterThan(0);
        expect(stopped).toBe(false);
        await admission.check(client, use, true);
        await client.query('COMMIT');
      } finally {
        await client.query('ROLLBACK');
        client.release();
        await stopping;
      }
      await expect(admission.check(pool, use, false)).rejects.toThrow('plugin_unavailable');
      await admission.check(pool, uses[1]!, false);
      expect(composition.snapshot()[0]!.active).toBe(true);
      // Revoke after componentBinding reads its snapshot, before its final CAS.
      // Identity lookup is a fixture; the binding, revocation and CAS use real PostgreSQL.
      const live = uses[1]!;
      const installation = (await service.inspect(live.actor, live.binding.installationId))
        .installation;
      const resolveInstallation = vi
        .spyOn(admission, 'installation')
        .mockResolvedValue({ actor: live.actor, installation });
      const authorize = service.authorizeComponent.bind(service);
      const finalCheck = vi
        .spyOn(service, 'authorizeComponent')
        .mockImplementationOnce(async (...args) => {
          await service.disable(live.actor, installation.id, installation.controlVersion);
          return authorize(...args);
        });
      try {
        await expect(
          admission.resolve(
            { kind: 'account-session', accountId: live.accountId, sessionId: newEntityId() },
            'sessions'
          )
        ).rejects.toThrow('plugin_unavailable');
        expect(finalCheck).toHaveBeenCalledOnce();
      } finally {
        finalCheck.mockRestore();
        resolveInstallation.mockRestore();
      }
      // A second replica needs no local acquisition map. Tenant admission comes
      // from the shared DB and the exact code running on that replica.
      await pool.query(
        'CREATE TABLE identity_tenants (id text PRIMARY KEY, kind text, status text)'
      );
      const enterprises = actors.map(() => ({
        tenantId: newEntityId(),
        subjectId: newEntityId(),
        subjectKind: 'user' as const
      }));
      const enterpriseService = new StandardPluginService(
        pgPluginPlatformStore(pool, async (id) => ({ kind: 'enterprise', id })),
        {
          artifacts: new ArtifactService(
            new SqlArtifactMetaStore(postgresEngine(pool), postgresIsolatedEngine(pool)),
            new InMemoryBlobStore()
          ),
          authority: {
            authorize: async (actor) =>
              enterprises.some(
                (row) => row.tenantId === actor.tenantId && row.subjectId === actor.subjectId
              )
          },
          owners: {
            'bundle-host': new HostBundleOwner({
              bundles: [feishu],
              composition,
              platform: 'web',
              ownership: 'shared',
              service: (): StandardPluginService => enterpriseService
            })
          }
        }
      );
      const replica = webAccountPluginInstallation(
        pool,
        host,
        () => true,
        '@keeco/plugins/' + application,
        application
      );
      const enabled = [];
      for (const enterprise of enterprises) {
        await pool.query("INSERT INTO identity_tenants VALUES ($1,'organization','active')", [
          enterprise.tenantId
        ]);
        const pending = await initializeHostBundle(enterpriseService, enterprise, feishu, {
          scopeKind: 'tenant',
          enabled: false
        });
        await expect(replica(enterprise.tenantId)).rejects.toThrow('plugin_unavailable');
        enabled.push(
          await enterpriseService.enable(enterprise, pending.id, pending.controlVersion)
        );
      }
      const first = enterprises[0]!,
        second = enterprises[1]!;
      const pin = await replica(first.tenantId);
      const other = await replica(second.tenantId);
      // Publication already holds a connection and identity locks. Revalidation
      // must use that transaction even when unrelated requests exhaust the pool.
      const held = await Promise.all(Array.from({ length: 4 }, () => pool.connect()));
      try {
        await held[0]!.query('BEGIN');
        await pin({ query: (sql, values) => held[0]!.query(sql, [...values]) });
        await held[0]!.query('COMMIT');
      } finally {
        await held[0]!.query('ROLLBACK');
        for (const client of held) client.release();
      }
      const stoppedFeishu = await enterpriseService.disable(
        first,
        enabled[0]!.id,
        enabled[0]!.controlVersion
      );
      await expect(pin()).rejects.toThrow('plugin_unavailable');
      await other();
      const current = await enterpriseService.enable(
        first,
        stoppedFeishu.id,
        stoppedFeishu.controlVersion
      );
      await expect(pin()).rejects.toThrow('plugin_unavailable');
      const previous = await replica(first.tenantId);
      await previous();
      if (application === 'feishu') {
        const release = toBundlePackageSupply(
          feishu.supply.files.map((file) =>
            file.path === 'package.json'
              ? { ...file, content: Buffer.concat([file.content, Buffer.from('\n')]) }
              : file
          )
        );
        const next = await enterpriseService.importPackage(
          first,
          release,
          'update',
          feishu.supply.digest,
          undefined,
          { channel: 'local' }
        );
        expect(next.digest).not.toBe(feishu.supply.digest);
        const upgraded = await enterpriseService.upgrade(
          first,
          current.id,
          current.controlVersion,
          next.packageId
        );
        await expect(replica(first.tenantId)).rejects.toThrow('plugin_unavailable');
        await enterpriseService.enable(first, current.id, upgraded.controlVersion, next.digest);
        await expect(previous()).rejects.toThrow('plugin_unavailable');
        await (
          await replica(first.tenantId)
        )();
      }
    } finally {
      await composition.dispose();
      if (
        created &&
        (await pool.query('SELECT marker FROM test_ownership').catch(() => null))?.rows[0]
          ?.marker === marker
      )
        await pool.query(`DROP SCHEMA "${schema}" CASCADE`);
      await pool.end();
    }
  }
);
