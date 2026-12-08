import { testHost, testScope, testReceipt } from './helpers/app-store-preparation.js';
import { expect, it } from 'vitest';
import { newEntityId } from '@keeco/ids';
import type { AppStoreOwner, AppStoreManifest } from '@keeco/contracts';
import { pgTransaction, pgExecutor, postgresEngine } from '@keeco/storage';
import { SqlAppStoreCatalog } from '@keeco/plugin-platform/resources';
import { afterEach, beforeEach, describe } from 'vitest';
import {
  appStoreCatalogConformance,
  appStoreConformance
} from './helpers/app-store-conformance.js';
import { isolatedAppStorePg, pgAppStoreInstallations } from './helpers/app-store-pg.js';
describe('App Store shared conformance / real PostgreSQL', () => {
  let fixture: Awaited<ReturnType<typeof isolatedAppStorePg>>;
  beforeEach(async () => {
    fixture = await isolatedAppStorePg();
  });
  afterEach(async () => {
    await fixture?.close();
  });
  appStoreConformance(() => fixture);
  appStoreCatalogConformance(() => fixture);
});

describe('App Store PostgreSQL transaction and process boundaries', () => {
  let fixture: Awaited<ReturnType<typeof isolatedAppStorePg>>;
  const publisher: AppStoreOwner = { kind: 'account', id: newEntityId() };
  const owner: AppStoreOwner = { kind: 'local-owner', id: newEntityId() };
  const manifest: AppStoreManifest = {
    schemaVersion: 1,
    hosts: ['desktop'],
    permissions: [],
    capabilities: []
  };
  const evidence = { kind: 'content' as const, reference: `sha256:${'a'.repeat(64)}` };
  beforeEach(async () => {
    fixture = await isolatedAppStorePg();
  });
  afterEach(async () => {
    await fixture?.close();
  });
  async function candidate() {
    const item = await fixture.catalog.createItem(publisher, {
      kind: 'plugin',
      name: 'Test',
      summary: '',
      publisherName: 'KeeCo',
      visibility: 'public'
    });
    const version = await fixture.catalog.appendVersion(publisher, item.id, {
      label: '1',
      artifactDigest: evidence.reference,
      manifest
    });
    await fixture.catalog.publish(publisher, item.id, version.id, 0);
    const plan = await fixture.store.createPlan(
      owner,
      {
        itemId: item.id,
        versionId: version.id,
        host: 'desktop',
        versionPolicy: 'follow-installed',
        configuration: []
      },
      testHost
    );
    return { item, version, plan };
  }
  function peer() {
    return pgAppStoreInstallations(fixture.peer, fixture.options);
  }
  async function refuse(table: string) {
    await fixture.pool.query(
      "CREATE FUNCTION refuse_test_write() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'isolated app store write failure'; END $$"
    );
    await fixture.pool.query(
      `CREATE TRIGGER refuse_test_write BEFORE INSERT ON ${table} FOR EACH ROW EXECUTE FUNCTION refuse_test_write()`
    );
  }
  it('keeps fixed revisions on independent consumers and fences their original writes across pools', async () => {
    const { item, version, plan } = await candidate();
    const { pool, store, catalog } = fixture;
    const another = peer();
    const accepted = await store.commit(owner, plan.id, 'prepare-one');
    const id = accepted.installation.id;
    const prepare = async () => {
      const scope = await testScope(store, owner);
      const work = (await store.claimPreparation(30_000, scope, id))!;
      expect(
        await store.completePreparation(work.id, work.attempt, testReceipt(work, evidence), scope)
      ).toBe(true);
      return (await store.get(owner, id))!;
    };
    const original = await prepare();
    const next = await catalog.appendVersion(publisher, item.id, {
      label: 'v2',
      artifactDigest: evidence.reference,
      manifest
    });
    await catalog.publish(publisher, item.id, next.id, 1);
    const update = await store.createPlan(
      owner,
      {
        itemId: item.id,
        versionId: next.id,
        host: 'desktop',
        versionPolicy: 'follow-installed',
        configuration: []
      },
      testHost
    );
    await store.commit(owner, update.id, 'prepare-two');
    const active = await prepare();
    const scope = {
      owner,
      target: testHost,
      supported: [version, next].map((v) => ({ itemId: item.id, versionId: v.id }))
    };
    await pool.query('CREATE TABLE guarded_effects (id TEXT PRIMARY KEY)');
    const consume = (revisionId: string, key: string) =>
      another.withUseCommitGuard(
        active,
        scope,
        () => pgExecutor(fixture.peer).query('INSERT INTO guarded_effects VALUES($1)', [key]),
        revisionId
      );
    await catalog.withdraw(publisher, item.id, 2);
    // Simulate a publisher stalled inside its catalog transaction.
    await pgTransaction(pool, async (publisherClient) => {
      await publisherClient.query(
        "SELECT pg_advisory_xact_lock(hashtextextended('app-store:catalog',0))"
      );
      await pgTransaction(fixture.peer, async (consumerClient) => {
        await consumerClient.query("SET LOCAL lock_timeout='1s'");
        expect(
          (await another.getAdmittedRevision(owner, id, scope, original.effectiveRevisionId!))?.id
        ).toBe(original.effectiveRevisionId);
        await consume(original.effectiveRevisionId!, 'old');
        await consume(active.effectiveRevisionId!, 'new');
      });
    });
    // Hold the ordinary revocation transaction open until the other pool
    // reaches the contested version. Its mutation must never run.
    let attempted: Promise<unknown> | undefined;
    await pgTransaction(pool, async (client) => {
      await catalog.revokeVersion(publisher, item.id, version.id, 3);
      attempted = expect(consume(original.effectiveRevisionId!, 'revoked')).rejects.toMatchObject({
        code: 'app_store_operation_stale'
      });
      await expect
        .poll(
          async () =>
            (
              await client.query(
                'SELECT EXISTS(SELECT FROM pg_stat_activity WHERE pg_backend_pid()=ANY(pg_blocking_pids(pid))) AS waiting'
              )
            ).rows[0].waiting
        )
        .toBe(true);
    });
    await attempted;
    await consume(active.effectiveRevisionId!, 'new-again');
    await store.control(owner, id, {
      action: 'disable',
      expectedRevision: active.controlRevision,
      idempotencyKey: 'off'
    });
    await expect(consume(active.effectiveRevisionId!, 'disabled')).rejects.toMatchObject({
      code: 'app_store_operation_stale'
    });
    expect(
      (await pool.query('SELECT id FROM guarded_effects ORDER BY id')).rows.map((row) => row.id)
    ).toEqual(['new', 'new-again', 'old']);
  });
  it('serializes independent pools for immutable version deduplication and head CAS', async () => {
    const { item } = await candidate();
    const other = new SqlAppStoreCatalog(postgresEngine(fixture.peer));
    const input = { label: '2', artifactDigest: evidence.reference, manifest };
    const [a, b] = await Promise.all([
      fixture.catalog.appendVersion(publisher, item.id, input),
      other.appendVersion(publisher, item.id, input)
    ]);
    expect(a).toEqual(b);
    const result = await Promise.allSettled([
      fixture.catalog.publish(publisher, item.id, a.id, 1),
      other.withdraw(publisher, item.id, 1)
    ]);
    expect(result.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect(result.find((r) => r.status === 'rejected')).toMatchObject({
      reason: { code: 'app_store_revision_conflict' }
    });
    expect((await other.getItem(publisher, item.id))?.head.revision).toBe(2);
  });
  it('serializes independent pool commits, stable replies and claims without nested pool starvation', async () => {
    const { plan } = await candidate();
    const other = peer();
    const accepted = await Promise.all([
      fixture.store.commit(owner, plan.id, 'same'),
      other.commit(owner, plan.id, 'same'),
      fixture.store.commit(owner, plan.id, 'same')
    ]);
    expect(accepted[1]).toEqual(accepted[0]);
    expect(accepted[2]).toEqual(accepted[0]);
    expect(await other.list(owner)).toHaveLength(1);
    const claims = await Promise.all([
      fixture.store.claimPreparation(1000, await testScope(fixture.store, owner)),
      other.claimPreparation(1000, await testScope(other, owner)),
      fixture.store.claimPreparation(1000, await testScope(fixture.store, owner))
    ]);
    expect(claims.filter(Boolean)).toHaveLength(1);
    const stale = claims.find(Boolean)!;
    fixture.setNow(new Date('2026-10-31T08:00:01.001Z'));
    const reopened = peer();
    const reclaimed = (await reopened.claimPreparation(1000, await testScope(reopened, owner)))!;
    expect(reclaimed.id).toBe(stale.id);
    expect(reclaimed.attempt).toBe(stale.attempt + 1);
    expect(
      await fixture.store.completePreparation(
        stale.id,
        stale.attempt,
        testReceipt(stale, evidence),
        await testScope(fixture.store, owner)
      )
    ).toBe(false);
    expect(
      await reopened.renewPreparation(
        reclaimed.id,
        reclaimed.attempt,
        30000,
        await testScope(reopened, owner)
      )
    ).toBe(true);
    expect(
      await reopened.completePreparation(
        reclaimed.id,
        reclaimed.attempt,
        testReceipt(reclaimed, evidence),
        await testScope(reopened, owner)
      )
    ).toBe(true);
    fixture.setNow(new Date('2026-10-31T09:00:00Z'));
    expect(await fixture.store.commit(owner, plan.id, 'same')).toEqual(accepted[0]);
  });
  it('fences a late result after a different pool controls the installation', async () => {
    const { plan } = await candidate();
    const accepted = await fixture.store.commit(owner, plan.id, 'install');
    const claim = (await peer().claimPreparation(30000, await testScope(peer(), owner)))!;
    const disabled = await fixture.store.control(owner, accepted.installation.id, {
      action: 'disable',
      expectedRevision: 1,
      idempotencyKey: 'disable'
    });
    expect(
      await peer().completePreparation(
        claim.id,
        claim.attempt,
        testReceipt(claim, evidence),
        await testScope(peer(), owner)
      )
    ).toBe(false);
    expect(
      await peer().failPreparation(claim.id, claim.attempt, 'late', await testScope(peer(), owner))
    ).toBe(false);
    expect(
      await peer().renewPreparation(claim.id, claim.attempt, 1000, await testScope(peer(), owner))
    ).toBe(false);
    expect(await peer().get(owner, accepted.installation.id)).toEqual(disabled.installation);
    expect(
      (await fixture.pool.query('SELECT id FROM plugin_resource_install_revisions')).rows
    ).toEqual([]);
  });
  it('rolls back every accepted-intent write when command persistence fails', async () => {
    const { plan } = await candidate();
    await refuse('plugin_resource_install_commands');
    await expect(fixture.store.commit(owner, plan.id, 'install')).rejects.toThrow(
      'isolated app store write failure'
    );
    for (const table of [
      'plugin_resource_installations',
      'plugin_resource_install_operations',
      'plugin_resource_install_operation_events',
      'plugin_resource_install_commands'
    ])
      expect(
        (await fixture.peer.query(`SELECT count(*)::int AS count FROM ${table}`)).rows[0].count
      ).toBe(0);
    await fixture.pool.query('DROP TRIGGER refuse_test_write ON plugin_resource_install_commands');
    expect((await peer().commit(owner, plan.id, 'install')).operation.phase).toBe('pending');
  });
  it('rolls back completion, receipt and history together, then retains immutable history', async () => {
    const { plan } = await candidate();
    const accepted = await fixture.store.commit(owner, plan.id, 'install');
    const claim = (await fixture.store.claimPreparation(
      30000,
      await testScope(fixture.store, owner)
    ))!;
    const before = await fixture.peer.query(
      'SELECT record_json FROM plugin_resource_install_operation_events ORDER BY id'
    );
    await refuse('plugin_resource_install_receipts');
    await expect(
      peer().completePreparation(
        claim.id,
        claim.attempt,
        testReceipt(claim, evidence),
        await testScope(peer(), owner)
      )
    ).rejects.toThrow('isolated app store write failure');
    expect((await peer().get(owner, accepted.installation.id))?.effectiveRevisionId).toBeNull();
    expect((await peer().getOperation(owner, claim.id))?.phase).toBe('preparing');
    expect(
      (
        await fixture.peer.query(
          'SELECT record_json FROM plugin_resource_install_operation_events ORDER BY id'
        )
      ).rows
    ).toEqual(before.rows);
    expect(
      (await fixture.peer.query('SELECT id FROM plugin_resource_install_revisions')).rows
    ).toEqual([]);
    await fixture.pool.query('DROP TRIGGER refuse_test_write ON plugin_resource_install_receipts');
    expect(
      await peer().completePreparation(
        claim.id,
        claim.attempt,
        testReceipt(claim, evidence),
        await testScope(peer(), owner)
      )
    ).toBe(true);
    for (const table of [
      'plugin_resource_install_plans',
      'plugin_resource_install_revisions',
      'plugin_resource_install_commands',
      'plugin_resource_install_receipts',
      'plugin_resource_install_operation_events'
    ]) {
      await expect(fixture.pool.query(`DELETE FROM ${table}`)).rejects.toThrow(
        'app_store_history_immutable'
      );
      const field =
        table === 'plugin_resource_install_receipts'
          ? 'evidence_json'
          : table === 'plugin_resource_install_commands'
            ? 'result_json'
            : 'record_json';
      await expect(fixture.pool.query(`UPDATE ${table} SET ${field}='{}'`)).rejects.toThrow(
        'app_store_history_immutable'
      );
    }
    const history = (
      await fixture.peer.query(
        'SELECT record_json FROM plugin_resource_install_operation_events ORDER BY id'
      )
    ).rows.map((r) => JSON.parse(r.record_json).phase);
    expect(history).toEqual(['pending', 'preparing', 'succeeded']);
  });
  it('atomically rolls back a published head and enforces irreversible version content', async () => {
    const { item, version } = await candidate();
    const next = await fixture.catalog.appendVersion(publisher, item.id, {
      label: '2',
      artifactDigest: evidence.reference,
      manifest
    });
    await fixture.pool.query(
      "CREATE FUNCTION refuse_test_publish() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'isolated publish failure'; END $$"
    );
    await fixture.pool.query(
      'CREATE TRIGGER refuse_test_publish BEFORE UPDATE OF published_at ON plugin_resource_versions FOR EACH ROW EXECUTE FUNCTION refuse_test_publish()'
    );
    await expect(fixture.catalog.publish(publisher, item.id, next.id, 1)).rejects.toThrow(
      'isolated publish failure'
    );
    expect(
      (await new SqlAppStoreCatalog(postgresEngine(fixture.peer)).getItem(publisher, item.id))?.head
    ).toEqual({
      versionId: version.id,
      revision: 1
    });
    await fixture.pool.query('DROP TRIGGER refuse_test_publish ON plugin_resource_versions');
    await expect(
      fixture.pool.query('UPDATE plugin_resource_versions SET manifest_json=$1 WHERE id=$2', [
        '{}',
        version.id
      ])
    ).rejects.toThrow('app_store_version_immutable');
    await fixture.catalog.revokeVersion(publisher, item.id, version.id, 1);
    await expect(
      fixture.pool.query('UPDATE plugin_resource_versions SET revoked_at=NULL WHERE id=$1', [
        version.id
      ])
    ).rejects.toThrow('app_store_version_revoked');
    await expect(
      fixture.pool.query('DELETE FROM plugin_resource_versions WHERE id=$1', [next.id])
    ).rejects.toThrow('app_store_history_immutable');
  });
  it('joins one caller transaction for catalog and installations without exposing partial intent', async () => {
    const { plan } = await candidate();
    await expect(
      pgTransaction(fixture.pool, async () => {
        await fixture.store.commit(owner, plan.id, 'atomic');
        expect(await peer().list(owner)).toEqual([]);
        throw new Error('abort caller transaction');
      })
    ).rejects.toThrow('abort caller transaction');
    expect(await peer().list(owner)).toEqual([]);
    expect(
      (await fixture.peer.query('SELECT operation_id FROM plugin_resource_install_commands')).rows
    ).toEqual([]);
    expect((await peer().commit(owner, plan.id, 'atomic')).operation.phase).toBe('pending');
  });
  it('rejects a result and command that expire during validation', async () => {
    const { plan } = await candidate();
    let ticks = 0;
    const crossing = pgAppStoreInstallations(fixture.peer, {
      now: () => new Date(++ticks === 1 ? '2026-10-31T08:00:00Z' : '2026-10-31T08:05:00.001Z')
    });
    await expect(crossing.commit(owner, plan.id, 'late')).rejects.toMatchObject({
      code: 'app_store_plan_expired'
    });
    expect(await fixture.store.list(owner)).toEqual([]);
    const accepted = await fixture.store.commit(owner, plan.id, 'install');
    const claim = (await fixture.store.claimPreparation(
      1000,
      await testScope(fixture.store, owner)
    ))!;
    ticks = 0;
    const leaseCrossing = pgAppStoreInstallations(fixture.peer, {
      now: () => new Date(++ticks === 1 ? '2026-10-31T08:00:00Z' : '2026-10-31T08:00:01.001Z')
    });
    expect(
      await leaseCrossing.completePreparation(
        claim.id,
        claim.attempt,
        testReceipt(claim, evidence),
        await testScope(leaseCrossing, owner)
      )
    ).toBe(false);
    expect((await peer().get(owner, accepted.installation.id))?.effectiveRevisionId).toBeNull();
  });
});
