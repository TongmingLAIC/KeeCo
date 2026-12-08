import { mkdtemp, rm, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import type { Pool } from 'pg';
import { appStoreInstallationSchema as oldSchema } from '../packages/plugin-platform/src/resources/sqlite-installation-schema.js';
import { appStoreInstallationInstancesSchema as upgrade } from '../packages/plugin-platform/src/resources/sqlite-installation-instances-schema.js';
import { newEntityId } from '@keeco/ids';
import { SqliteDatabase } from '@keeco/storage';
import {
  openSqliteAppStoreCatalog,
  openSqliteAppStoreInstallations,
  type AppStoreInstallations,
  type AppStoreCatalog
} from '@keeco/plugin-platform/resources';
import { testHost, testScope, testReceipt } from './helpers/app-store-preparation.js';
import { isolatedAppStorePg } from './helpers/app-store-pg.js';

async function fixture(kind: 'sqlite' | 'pg', itemKind: 'skill' | 'system-app' = 'skill') {
  let sqlite: SqliteDatabase | undefined, pg: Pool | undefined;
  let catalog: AppStoreCatalog, store: AppStoreInstallations, close: () => Promise<void>;
  if (kind === 'pg') {
    const f = await isolatedAppStorePg();
    ({ catalog, store, close } = f);
    pg = f.pool;
  } else {
    const root = await mkdtemp(join(tmpdir(), 'keeco-install-selection-'));
    const db = await SqliteDatabase.open(join(root, 'isolated.sqlite'));
    sqlite = db;
    catalog = await openSqliteAppStoreCatalog(db);
    store = await openSqliteAppStoreInstallations(db);
    close = async () => {
      await db.close();
      await rm(root, { recursive: true, force: true });
    };
  }
  try {
    const publisher = { kind: 'account' as const, id: newEntityId() };
    const owner = { kind: 'local-owner' as const, id: newEntityId() };
    const item = await catalog.createItem(publisher, {
      kind: itemKind,
      name: 'Isolated',
      summary: '',
      publisherName: 'Isolated',
      visibility: 'public'
    });
    const version = await catalog.appendVersion(publisher, item.id, {
      label: '1',
      artifactDigest: `sha256:${'a'.repeat(64)}`,
      manifest: { schemaVersion: 1, hosts: ['desktop'], capabilities: [], permissions: [] }
    });
    await catalog.publish(publisher, item.id, version.id, 0);
    const input = {
      itemId: item.id,
      versionId: version.id,
      host: 'desktop' as const,
      versionPolicy: 'fixed' as const,
      configuration: []
    };
    const plan = (installationId?: string | null) =>
      store.createPlan(
        owner,
        Object.assign({}, input, installationId === undefined ? {} : { installationId }),
        testHost
      );
    const finish = async () => {
      const scope = await testScope(store, owner);
      const operation = (await store.claimPreparation(10_000, scope))!;
      expect(operation).not.toBeNull();
      expect(
        await store.completePreparation(
          operation.id,
          operation.attempt,
          testReceipt(operation, { kind: 'content', reference: 'isolated-protocol' }),
          scope
        )
      ).toBe(true);
      return operation;
    };
    return {
      sqlite,
      pg,
      catalog,
      store,
      owner,
      publisher,
      item,
      version,
      input,
      plan,
      finish,
      close
    };
  } catch (error) {
    await close();
    throw error;
  }
}

it('sqlite: a sealed revision remains consumable after update and withdrawal, with current instance controls', async () => {
  const f = await fixture('sqlite');
  try {
    const accepted = await f.store.commit(f.owner, (await f.plan()).id, 'first');
    await f.finish();
    const original = (await f.store.get(f.owner, accepted.installation.id))!;
    const pinned = original.effectiveRevisionId!;
    const next = await f.catalog.appendVersion(f.publisher, f.item.id, {
      label: '2',
      artifactDigest: `sha256:${'b'.repeat(64)}`,
      manifest: f.version.manifest
    });
    await f.catalog.publish(f.publisher, f.item.id, next.id, 1);
    const plan = await f.store.createPlan(
      f.owner,
      { ...f.input, versionId: next.id, installationId: original.id },
      testHost
    );
    await f.store.commit(f.owner, plan.id, 'updated');
    await f.finish();
    const current = (await f.store.get(f.owner, original.id))!;
    const scope = {
      owner: f.owner,
      target: testHost,
      supported: [{ itemId: f.item.id, versionId: f.version.id }]
    };
    expect(current.effectiveRevisionId).not.toBe(pinned);
    const consume = () =>
      f.store.withUseCommitGuard!(
        current,
        scope,
        async () =>
          (
            await f.sqlite!.query('SELECT id FROM plugin_resource_versions WHERE id=?', [
              f.version.id
            ])
          ).rows,
        pinned
      );
    await expect(consume()).resolves.toEqual([{ id: f.version.id }]);
    const other = await f.store.commit(f.owner, (await f.plan(null)).id, 'other-instance');
    await f.finish();
    const otherCurrent = (await f.store.get(f.owner, other.installation.id))!;
    await expect(
      f.store.withUseCommitGuard!(otherCurrent, scope, async () => 'invalid', pinned)
    ).rejects.toThrow();
    await f.catalog.withdraw(f.publisher, f.item.id, 2);
    await expect(consume()).resolves.toEqual([{ id: f.version.id }]);
    await expect(
      f.store.withUseCommitGuard!(current, scope, async () => 'invalid', newEntityId())
    ).rejects.toThrow();
    await f.store.control(f.owner, current.id, {
      action: 'disable',
      expectedRevision: current.controlRevision,
      idempotencyKey: 'disabled'
    });
    await expect(consume()).rejects.toThrow();
  } finally {
    await f.close();
  }
});

it.each(['installation', 'version'] as const)(
  'sqlite: retained revision guard rolls back same-transaction %s revocation and consumer writes',
  async (changed) => {
    const f = await fixture('sqlite');
    try {
      const accepted = await f.store.commit(f.owner, (await f.plan()).id, 'first');
      await f.finish();
      const current = (await f.store.get(f.owner, accepted.installation.id))!;
      await f.sqlite!.query('CREATE TABLE test_bound_consumer_receipts(value TEXT NOT NULL)');
      await expect(
        f.store.withUseCommitGuard!(
          current,
          await testScope(f.store, f.owner),
          () =>
            f.sqlite!.transaction([
              { sql: "INSERT INTO test_bound_consumer_receipts VALUES ('rejected')" },
              changed === 'installation'
                ? {
                    sql: "UPDATE plugin_resource_installations SET record_json=json_set(record_json,'$.admissionOpen',0) WHERE id=?",
                    params: [current.id]
                  }
                : {
                    sql: "UPDATE plugin_resource_versions SET revoked_at='2026-11-02T00:00:00Z' WHERE id=?",
                    params: [f.version.id]
                  }
            ]),
          current.effectiveRevisionId!
        )
      ).rejects.toMatchObject({ code: 'sqlite_compare_and_swap_failed' });
      expect((await f.sqlite!.query('SELECT * FROM test_bound_consumer_receipts')).rows).toEqual(
        []
      );
      expect(await f.store.get(f.owner, current.id)).toEqual(current);
      expect(
        (await f.catalog.getVersion(f.publisher, f.item.id, f.version.id))?.revokedAt
      ).toBeNull();
    } finally {
      await f.close();
    }
  }
);

for (const engine of ['sqlite', 'pg'] as const) {
  it(`${engine}: a root-scoped claim leaves other same-source instances pending`, async () => {
    const f = await fixture(engine);
    try {
      const first = await f.store.commit(f.owner, (await f.plan(null)).id, 'first');
      const second = await f.store.commit(f.owner, (await f.plan(null)).id, 'second');
      const scope = await testScope(f.store, f.owner);
      expect(await f.store.claimPreparation(10_000, scope, newEntityId())).toBeNull();
      const selected = await f.store.claimPreparation(10_000, scope, second.installation.id);
      expect(selected).toMatchObject({
        id: second.operation.id,
        installationId: second.installation.id,
        phase: 'preparing',
        attempt: 1
      });
      expect(await f.store.getOperation(f.owner, first.operation.id)).toEqual(first.operation);
      expect(
        await f.store.claimPreparation(
          10_000,
          { ...scope, owner: { ...f.owner, id: newEntityId() } },
          first.installation.id
        )
      ).toBeNull();
      expect((await f.store.claimPreparation(10_000, scope))?.id).toBe(first.operation.id);
    } finally {
      await f.close();
    }
  });

  it(`${engine}: reinstall allocates a new authority ID and retains old history/replays`, async () => {
    const f = await fixture(engine);
    try {
      const plan = await f.plan();
      const old = await f.store.commit(f.owner, plan.id, 'first');
      await f.finish();
      const removed = await f.store.control(f.owner, old.installation.id, {
        action: 'uninstall',
        expectedRevision: 1,
        idempotencyKey: 'remove'
      });
      await f.finish();
      const nextPlan = await f.plan();
      expect(nextPlan.installationId).toBeNull();
      const next = await f.store.commit(f.owner, nextPlan.id, 'reinstall');
      expect(next.installation.id).not.toBe(old.installation.id);
      expect(await f.store.commit(f.owner, plan.id, 'first')).toEqual(old);
      expect(
        await f.store.replayControl(f.owner, old.installation.id, {
          action: 'uninstall',
          expectedRevision: 1,
          idempotencyKey: 'remove'
        })
      ).toEqual(removed);
      expect((await f.store.get(f.owner, old.installation.id))?.desiredState).toBe('uninstalled');
      await expect(f.plan(old.installation.id)).rejects.toThrow();
      expect(await f.store.list(f.owner)).toHaveLength(2);
    } finally {
      await f.close();
    }
  });

  it(`${engine}: explicit new instances coexist, ambiguous selection refuses, and updates stay on the selected ID`, async () => {
    const f = await fixture(engine);
    try {
      const p1 = await f.plan(null),
        p2 = await f.plan(null);
      const one = await f.store.commit(f.owner, p1.id, 'one');
      const two = await f.store.commit(f.owner, p2.id, 'two');
      expect(two.installation.id).not.toBe(one.installation.id);
      await expect(f.plan()).rejects.toMatchObject({ code: 'app_store_installation_ambiguous' });
      const configuration = {
        itemId: f.item.id,
        versionId: f.version.id,
        host: 'desktop' as const
      };
      await expect(
        f.store.configurationGraph(f.owner, configuration, testHost)
      ).rejects.toMatchObject({ code: 'app_store_installation_ambiguous' });
      expect(
        (
          await f.store.configurationGraph(
            f.owner,
            { ...configuration, installationId: null },
            testHost
          )
        ).installationId
      ).toBeNull();
      expect(
        (
          await f.store.configurationGraph(
            f.owner,
            { ...configuration, installationId: two.installation.id },
            testHost
          )
        ).installationId
      ).toBe(two.installation.id);

      await f.finish();
      await f.finish();
      const update = await f.plan(two.installation.id);
      expect(update.installationId).toBe(two.installation.id);
      const changed = await f.store.commit(f.owner, update.id, 'update-two');
      expect(changed.installation.id).toBe(two.installation.id);
      expect((await f.store.get(f.owner, one.installation.id))?.controlRevision).toBe(1);
      await expect(f.store.commit(f.owner, p1.id, 'same-plan-new-command')).rejects.toThrow();
    } finally {
      await f.close();
    }
  });

  it(`${engine}: automatic first-install races conflict and foreign instance IDs cannot select a target`, async () => {
    const f = await fixture(engine);
    try {
      const a = await f.plan(),
        b = await f.plan();
      const installed = await f.store.commit(f.owner, a.id, 'automatic-one');
      await expect(f.store.commit(f.owner, b.id, 'automatic-two')).rejects.toMatchObject({
        code: 'app_store_revision_conflict'
      });
      await expect(
        f.store.createPlan(
          { ...f.owner, id: newEntityId() },
          Object.assign({}, f.input, { installationId: installed.installation.id }),
          testHost
        )
      ).rejects.toThrow();
      expect(await f.store.list(f.owner)).toHaveLength(1);
    } finally {
      await f.close();
    }
  });

  it(`${engine}: a new instance cannot borrow another instance's retained withdrawn graph`, async () => {
    const f = await fixture(engine);
    try {
      const installed = await f.store.commit(f.owner, (await f.plan()).id, 'retained');
      await f.finish();
      const pendingNew = await f.plan(null);
      await f.catalog.withdraw(f.publisher, f.item.id, 1);
      await expect(f.store.commit(f.owner, pendingNew.id, 'new-after-withdraw')).rejects.toThrow();
      if (f.sqlite) {
        const current = (await f.store.get(f.owner, installed.installation.id))!;
        await f.store.withUseCommitGuard!(current, await testScope(f.store, f.owner), async () => {
          expect(
            (await f.sqlite!.query('SELECT id FROM plugin_resource_installations')).rows
          ).toHaveLength(1);
        });
      }
      expect(await f.catalog.installedResource(f.owner, installed.installation.id)).toMatchObject({
        item: { id: f.item.id, kind: 'skill' },
        version: { id: f.version.id }
      });
      expect(await f.catalog.installedResource(f.publisher, installed.installation.id)).toBeNull();
      expect(await f.store.list(f.owner, 'skill')).toHaveLength(1);
      expect(await f.store.list(f.owner, 'agent')).toEqual([]);
      const retainedUpdate = await f.plan(installed.installation.id);
      expect(retainedUpdate.installationId).toBe(installed.installation.id);
      await f.store.commit(f.owner, retainedUpdate.id, 'retained-update');
      await f.finish();
      await expect(f.plan(null)).rejects.toThrow();
    } finally {
      await f.close();
    }
  });
  it(`${engine}: forward migration preserves populated ledger bytes, references and immutable history`, async () => {
    const f = await fixture(engine);
    try {
      const accepted = await f.store.commit(f.owner, (await f.plan()).id, 'before-upgrade');
      await f.finish();
      const query = async (sql: string) =>
        f.sqlite ? (await f.sqlite.query(sql)).rows : (await f.pg!.query(sql)).rows;
      // SQLite keeps triggers when their table is renamed. The two guards
      // installed after the cutover did not exist in the original database.
      if (f.sqlite) {
        await f.sqlite.transaction([
          { sql: 'DROP TRIGGER plugin_resource_version_published_immutable' },
          { sql: 'DROP TRIGGER plugin_resource_version_retained' }
        ]);
      }
      // Recreate the pre-cutover names around a real prepared installation.
      const names = (
        await query(
          f.sqlite
            ? "SELECT name FROM sqlite_master WHERE type='table' AND name LIKE 'plugin_resource_%'"
            : "SELECT tablename AS name FROM pg_tables WHERE schemaname=current_schema() AND tablename LIKE 'plugin_resource_%'"
        )
      ).map((row) => String(row.name));
      for (const name of names) {
        if (!/^plugin_resource_[a-z_]+$/.test(name)) throw new Error('unexpected fixture table');
        const previous =
          name === 'plugin_resource_data_records'
            ? 'external_app_data_records'
            : ['plugin_resource_calendar_sources', 'plugin_resource_external_containers'].includes(
                  name
                )
              ? name.replace('plugin_resource_', 'app_store_')
              : name.replace('plugin_resource_', 'store_');
        await query(`ALTER TABLE ${name} RENAME TO ${previous}`);
      }
      // Reconstitute the original unique table constraint before exercising the forward migration.
      if (f.sqlite) {
        const create = oldSchema.find(({ sql }) =>
          sql.includes('CREATE TABLE store_installations (')
        )!;
        await f.sqlite.transaction([
          { sql: 'PRAGMA defer_foreign_keys=ON' },
          {
            sql: create.sql.replace(
              'CREATE TABLE store_installations (',
              'CREATE TABLE prior_installations ('
            )
          },
          { sql: 'INSERT INTO prior_installations SELECT * FROM store_installations' },
          { sql: 'DROP TABLE store_installations' },
          { sql: 'ALTER TABLE prior_installations RENAME TO store_installations' },
          { sql: 'SELECT * FROM pragma_foreign_key_check', expectRows: 0 },
          { sql: 'PRAGMA defer_foreign_keys=OFF' }
        ]);
      } else {
        await f.pg!.query('DROP INDEX store_installations_owner_item');
        await f.pg!.query(
          'ALTER TABLE store_installations ADD CONSTRAINT store_installations_owner_kind_owner_id_item_id_key UNIQUE(owner_kind,owner_id,item_id)'
        );
      }
      await query(
        'CREATE TABLE installation_reference_test(installation_id TEXT PRIMARY KEY REFERENCES store_installations(id), value TEXT NOT NULL)'
      );
      if (f.sqlite)
        await f.sqlite.query('INSERT INTO installation_reference_test VALUES(?,?)', [
          accepted.installation.id,
          'retained-container-binding'
        ]);
      else
        await f.pg!.query('INSERT INTO installation_reference_test VALUES($1,$2)', [
          accepted.installation.id,
          'retained-container-binding'
        ]);
      const tables = [
        'store_installations',
        'store_install_plans',
        'store_install_operations',
        'store_install_operation_events',
        'store_install_receipts',
        'store_install_revisions',
        'store_install_commands',
        'installation_reference_test'
      ];
      const before = await Promise.all(tables.map((table) => query(`SELECT * FROM ${table}`)));
      if (f.sqlite) await f.sqlite.transaction(upgrade);
      else
        await f.pg!.query(
          await readFile('migrations/0380_app_store_installation_instances.sql', 'utf8')
        );
      if (f.sqlite) {
        // Model the ledger on the old binary, then reopen through the real upgrade.
        await f.sqlite.transaction([
          { sql: "DELETE FROM keeco_schema_versions WHERE domain='plugin-resources'" },
          { sql: "DELETE FROM keeco_domain_migrations WHERE domain='plugin-resources'" }
        ]);
        const db = f.sqlite;
        await openSqliteAppStoreCatalog({
          query: db.query.bind(db),
          transaction: db.transaction.bind(db),
          transact: db.transact.bind(db),
          migrate: db.migrate.bind(db),
          coordinate: db.coordinate.bind(db)
        });
      } else await f.pg!.query(await readFile('migrations/0410_plugin_resources.sql', 'utf8'));
      expect(
        await Promise.all(
          tables.map((table) =>
            query(`SELECT * FROM ${table.replace(/^store_/, 'plugin_resource_')}`)
          )
        )
      ).toEqual(before);
      if (f.sqlite) {
        expect(await query('PRAGMA foreign_key_check')).toEqual([]);
        await expect(
          query(
            'UPDATE plugin_resource_versions SET published_at=NULL WHERE published_at IS NOT NULL'
          )
        ).rejects.toThrow('app_store_version_immutable');
        await expect(query('DELETE FROM plugin_resource_versions')).rejects.toThrow(
          'app_store_history_immutable'
        );
      }
      await expect(
        query('UPDATE plugin_resource_install_plans SET record_json=record_json')
      ).rejects.toThrow();
      await expect(query('DELETE FROM plugin_resource_install_revisions')).rejects.toThrow();
      expect(await f.store.commit(f.owner, accepted.operation.planId!, 'before-upgrade')).toEqual(
        accepted
      );
      const fresh = await f.store.commit(f.owner, (await f.plan(null)).id, 'after-upgrade');
      expect(fresh.installation.id).not.toBe(accepted.installation.id);
      expect(await f.store.list(f.owner)).toHaveLength(2);
    } finally {
      await f.close();
    }
  });
  it(`${engine}: built-in applications remain a single product-managed instance`, async () => {
    const f = await fixture(engine, 'system-app');
    try {
      const first = await f.plan(null),
        racing = await f.plan(null);
      const installed = await f.store.commit(f.owner, first.id, 'builtin');
      await expect(f.store.commit(f.owner, racing.id, 'duplicate-builtin')).rejects.toMatchObject({
        code: 'app_store_product_managed'
      });
      await expect(f.plan(null)).rejects.toMatchObject({ code: 'app_store_product_managed' });
      await f.finish();
      expect((await f.plan()).installationId).toBe(installed.installation.id);
      expect(await f.store.list(f.owner)).toHaveLength(1);
    } finally {
      await f.close();
    }
  });
}
