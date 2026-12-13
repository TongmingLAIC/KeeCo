import { testHost, testScope, testReceipt } from './helpers/app-store-preparation.js';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { SqliteDatabase } from '@keeco/storage';
import { isEntityId, newEntityId } from '@keeco/ids';
import type { AppStoreManifest, AppStoreOwner, AppStorePlanInput } from '@keeco/contracts';
import {
  openSqliteAppStoreCatalog,
  openSqliteAppStoreInstallations,
  type AppStoreCatalog,
  type AppStoreInstallations
} from '@keeco/plugin-platform/resources';

describe('App Store installation lifecycle / isolated SQLite', () => {
  let directory: string, db: SqliteDatabase, catalog: AppStoreCatalog, store: AppStoreInstallations;
  let now: Date;
  const publisher: AppStoreOwner = { kind: 'account', id: newEntityId() };
  const owner: AppStoreOwner = { kind: 'local-owner', id: newEntityId() };
  const other: AppStoreOwner = { kind: 'local-owner', id: newEntityId() };
  const manifest: AppStoreManifest = {
    schemaVersion: 1,
    hosts: ['desktop'],
    capabilities: [],
    permissions: ['calendar.read']
  };
  const evidence = { kind: 'content' as const, reference: `sha256:${'a'.repeat(64)}` };
  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), 'keeco-store-install-'));
    now = new Date('2026-10-31T08:00:00Z');
    db = await SqliteDatabase.open(join(directory, 'store.sqlite'));
    catalog = await openSqliteAppStoreCatalog(db);
    store = await openSqliteAppStoreInstallations(db, { now: () => now });
  });
  afterEach(async () => {
    await db?.close();
    if (directory) await rm(directory, { recursive: true, force: true });
  });
  async function published(custom: AppStoreManifest = manifest) {
    const item = await catalog.createItem(publisher, {
      kind: 'skill',
      name: '读取安排',
      summary: '',
      publisherName: 'KeeCo',
      visibility: 'public'
    });
    const version = await catalog.appendVersion(publisher, item.id, {
      label: '1',
      artifactDigest: evidence.reference,
      manifest: custom
    });
    await catalog.publish(publisher, item.id, version.id, 0);
    return { item, version };
  }
  function input(itemId: string, versionId: string): AppStorePlanInput {
    return { itemId, versionId, host: 'desktop', versionPolicy: 'fixed', configuration: [] };
  }

  it('locks the exact dependency graph and rechecks revocation before committing', async () => {
    const dep = await published();
    const root = await published({
      ...manifest,
      dependencies: [{ itemId: dep.item.id, versionId: dep.version.id }]
    });
    await expect(
      store.createPlan(owner, input(root.item.id, root.version.id), testHost, dep.item.id)
    ).rejects.toMatchObject({ code: 'app_store_not_found' });
    expect((await db.query('SELECT id FROM plugin_resource_install_plans')).rows).toHaveLength(0);
    const plan = await store.createPlan(owner, input(root.item.id, root.version.id), testHost);
    expect(plan.graph).toHaveLength(2);
    expect(plan.graph.map((n) => n.versionId)).toContain(dep.version.id);
    expect(isEntityId(plan.id)).toBe(true);
    expect(await store.list(owner)).toEqual([]);
    await catalog.revokeVersion(publisher, dep.item.id, dep.version.id, 1);
    await expect(store.commit(owner, plan.id, 'install')).rejects.toMatchObject({
      code: 'app_store_version_revoked'
    });
    expect(await store.list(owner)).toEqual([]);
  });

  it('persists one pending installation and operation across concurrent retries and restart', async () => {
    const { item, version } = await published();
    const plan = await store.createPlan(owner, input(item.id, version.id), testHost);
    const [first, replay] = await Promise.all([
      store.commit(owner, plan.id, 'same-command'),
      store.commit(owner, plan.id, 'same-command')
    ]);
    expect(replay).toEqual(first);
    expect(first.installation).toMatchObject({
      desiredState: 'enabled',
      realizationState: 'pending',
      effectiveRevisionId: null,
      controlRevision: 1
    });
    expect(first.operation.phase).toBe('pending');
    expect(isEntityId(first.installation.id) && isEntityId(first.operation.id)).toBe(true);
    await db.close();
    db = await SqliteDatabase.open(join(directory, 'store.sqlite'));
    store = await openSqliteAppStoreInstallations(db, { now: () => now });
    expect(await store.get(owner, first.installation.id)).toEqual(first.installation);
    expect(await store.getPlan(owner, plan.id)).toEqual(plan);
    expect(await store.commit(owner, plan.id, 'same-command')).toEqual(first);
    expect(await store.list(owner)).toHaveLength(1);
  });

  it('rejects idempotency-key reuse for another plan and stale concurrent plans', async () => {
    const { item, version } = await published();
    const first = await store.createPlan(owner, input(item.id, version.id), testHost);
    const stale = await store.createPlan(owner, input(item.id, version.id), testHost);
    await store.commit(owner, first.id, 'command');
    await expect(store.commit(owner, stale.id, 'command')).rejects.toMatchObject({
      code: 'app_store_idempotency_conflict'
    });
    await expect(store.commit(owner, stale.id, 'new-command')).rejects.toMatchObject({
      code: 'app_store_revision_conflict'
    });
    expect(await store.list(owner)).toHaveLength(1);
  });

  it('rejects expired plans, unpublished versions and unsupported hosts', async () => {
    const { item, version } = await published();
    await expect(
      store.createPlan(owner, { ...input(item.id, version.id), host: 'web' }, testHost)
    ).rejects.toMatchObject({ code: 'app_store_host_unsupported' });
    const draft = await catalog.appendVersion(publisher, item.id, {
      label: '2',
      artifactDigest: evidence.reference,
      manifest
    });
    await expect(
      store.createPlan(publisher, input(item.id, draft.id), testHost)
    ).rejects.toMatchObject({
      code: 'app_store_unpublished'
    });
    const plan = await store.createPlan(owner, input(item.id, version.id), testHost);
    now = new Date(Date.parse(plan.expiresAt) + 1);
    await expect(store.commit(owner, plan.id, 'expired')).rejects.toMatchObject({
      code: 'app_store_plan_expired'
    });
    expect(await store.list(owner)).toEqual([]);
  });

  it('validates configuration and stores secret references instead of secret values', async () => {
    const { item, version } = await published({
      ...manifest,
      configuration: [
        { key: 'credential', kind: 'secret-reference', required: true },
        { key: 'notify', kind: 'boolean', required: false }
      ]
    });
    const base = input(item.id, version.id);
    await expect(store.createPlan(owner, base, testHost)).rejects.toMatchObject({
      code: 'app_store_configuration_invalid'
    });
    await expect(
      store.createPlan(
        owner,
        {
          ...base,
          configuration: [{ itemId: item.id, values: { credential: 'plaintext' } }]
        },
        testHost
      )
    ).rejects.toMatchObject({ code: 'app_store_configuration_invalid' });
    const secretRef = newEntityId();
    const plan = await store.createPlan(
      owner,
      {
        ...base,
        configuration: [{ itemId: item.id, values: { credential: { secretRef }, notify: false } }]
      },
      testHost
    );
    expect(plan.graph[0]?.settings).toEqual({ credential: { secretRef }, notify: false });
    await expect(
      store.createPlan(
        owner,
        {
          ...base,
          configuration: [{ itemId: item.id, values: { credential: { secretRef }, unknown: 1 } }]
        },
        testHost
      )
    ).rejects.toMatchObject({ code: 'app_store_configuration_invalid' });
  });

  it('denies cross-owner plan, installation, operation and revision access', async () => {
    const { item, version } = await published();
    const plan = await store.createPlan(owner, input(item.id, version.id), testHost);
    expect(await store.getPlan(other, plan.id)).toBeNull();
    await expect(store.commit(other, plan.id, 'steal')).rejects.toMatchObject({
      code: 'app_store_not_found'
    });
    const result = await store.commit(owner, plan.id, 'own');
    expect(await store.get(other, result.installation.id)).toBeNull();
    expect(await store.getOperation(other, result.operation.id)).toBeNull();
    expect(await store.list({ ...owner, kind: 'account' })).toEqual([]);
    const claim = await store.claimPreparation(30000, await testScope(store, owner));
    expect(
      await store.completePreparation(
        claim!.id,
        claim!.attempt,
        testReceipt(claim!, evidence),
        await testScope(store, owner)
      )
    ).toBe(true);
    const installed = await store.get(owner, result.installation.id);
    expect(await store.getRevision(other, installed!.effectiveRevisionId!)).toBeNull();
  });

  it('fences expired preparation attempts across a process restart', async () => {
    const { item, version } = await published();
    const plan = await store.createPlan(owner, input(item.id, version.id), testHost);
    const result = await store.commit(owner, plan.id, 'install');
    const stale = await store.claimPreparation(1000, await testScope(store, owner));
    expect(await store.claimPreparation(1000, await testScope(store, owner))).toBeNull();
    await db.close();
    db = await SqliteDatabase.open(join(directory, 'store.sqlite'));
    store = await openSqliteAppStoreInstallations(db, { now: () => now });
    now = new Date(now.getTime() + 1001);
    const current = await store.claimPreparation(1000, await testScope(store, owner));
    expect(current?.id).toBe(stale?.id);
    expect(current?.attempt).toBe(2);
    expect(
      await store.completePreparation(
        stale!.id,
        stale!.attempt,
        testReceipt(stale!, evidence),
        await testScope(store, owner)
      )
    ).toBe(false);
    expect(
      await store.renewPreparation(
        current!.id,
        current!.attempt,
        30000,
        await testScope(store, owner)
      )
    ).toBe(true);
    expect(
      await store.completePreparation(
        current!.id,
        current!.attempt,
        testReceipt(current!, evidence),
        await testScope(store, owner)
      )
    ).toBe(true);
    expect(
      await store.completePreparation(
        current!.id,
        current!.attempt,
        testReceipt(current!, evidence),
        await testScope(store, owner)
      )
    ).toBe(false);
    const ready = await store.get(owner, result.installation.id);
    expect(ready?.realizationState).toBe('ready');
    expect((await store.getRevision(owner, ready!.effectiveRevisionId!))?.planId).toBe(plan.id);
  });

  it('keeps the previous effective revision on failed updates and retries the same operation', async () => {
    const { item, version } = await published();
    const plan = await store.createPlan(owner, input(item.id, version.id), testHost);
    const first = await store.commit(owner, plan.id, 'first');
    const claim = await store.claimPreparation(30000, await testScope(store, owner));
    await store.completePreparation(
      claim!.id,
      claim!.attempt,
      testReceipt(claim!, evidence),
      await testScope(store, owner)
    );
    const previous = await store.get(owner, first.installation.id);
    const next = await catalog.appendVersion(publisher, item.id, {
      label: '2',
      artifactDigest: evidence.reference,
      manifest
    });
    await catalog.publish(publisher, item.id, next.id, 1);
    const update = await store.createPlan(owner, input(item.id, next.id), testHost);
    const accepted = await store.commit(owner, update.id, 'update');
    const pending = await store.claimPreparation(30000, await testScope(store, owner));
    expect(
      await store.failPreparation(
        pending!.id,
        pending!.attempt,
        'download_failed',
        await testScope(store, owner)
      )
    ).toBe(true);
    expect((await store.get(owner, first.installation.id))?.effectiveRevisionId).toBe(
      previous?.effectiveRevisionId
    );
    expect((await store.getOperation(owner, accepted.operation.id))?.phase).toBe('failed');
    expect((await store.retry(owner, accepted.operation.id)).id).toBe(accepted.operation.id);
    const retried = await store.claimPreparation(30000, await testScope(store, owner));
    await store.completePreparation(
      retried!.id,
      retried!.attempt,
      testReceipt(retried!, evidence),
      await testScope(store, owner)
    );
    const updated = await store.get(owner, first.installation.id);
    expect(updated?.effectiveRevisionId).not.toBe(previous?.effectiveRevisionId);
    expect((await store.getRevision(owner, previous!.effectiveRevisionId!))?.planId).toBe(plan.id);
    expect(await store.list(owner)).toHaveLength(1);
  });

  it('rechecks the graph when preparation finishes, rather than activating a revoked version', async () => {
    const { item, version } = await published();
    const plan = await store.createPlan(owner, input(item.id, version.id), testHost);
    const accepted = await store.commit(owner, plan.id, 'install');
    const claim = await store.claimPreparation(30000, await testScope(store, owner));
    await catalog.revokeVersion(publisher, item.id, version.id, 1);
    await expect(
      store.completePreparation(
        claim!.id,
        claim!.attempt,
        testReceipt(claim!, evidence),
        await testScope(store, owner)
      )
    ).rejects.toMatchObject({ code: 'app_store_version_revoked' });
    expect((await store.get(owner, accepted.installation.id))?.effectiveRevisionId).toBeNull();
    expect(
      await store.failPreparation(
        claim!.id,
        claim!.attempt,
        'version_revoked',
        await testScope(store, owner)
      )
    ).toBe(true);
    await expect(store.retry(owner, claim!.id)).rejects.toMatchObject({
      code: 'app_store_version_revoked'
    });
  });

  async function ready(custom: AppStoreManifest = manifest) {
    const resource = await published(custom);
    const plan = await store.createPlan(
      owner,
      input(resource.item.id, resource.version.id),
      testHost
    );
    const accepted = await store.commit(owner, plan.id, 'install');
    const claim = (await store.claimPreparation(30000, await testScope(store, owner)))!;
    await store.completePreparation(
      claim.id,
      claim.attempt,
      testReceipt(claim, evidence),
      await testScope(store, owner)
    );
    return { ...resource, plan, installation: (await store.get(owner, accepted.installation.id))! };
  }

  it('fences immediately on disable, requires cleanup acknowledgment and prepares enable before admission', async () => {
    const { installation } = await ready();
    expect(
      await store.getAdmittedRevision(owner, installation.id, await testScope(store, owner))
    ).not.toBeNull();
    const disabled = await store.control(owner, installation.id, {
      action: 'disable',
      expectedRevision: 1,
      idempotencyKey: 'disable'
    });
    expect(disabled.operation).toMatchObject({ action: 'disable', planId: null, phase: 'pending' });
    expect(disabled.installation).toMatchObject({
      desiredState: 'disabled',
      realizationState: 'pending',
      controlRevision: 2
    });
    expect(
      await store.getAdmittedRevision(owner, installation.id, await testScope(store, owner))
    ).toBeNull();
    await expect(
      store.control(other, installation.id, {
        action: 'enable',
        expectedRevision: 2,
        idempotencyKey: 'steal'
      })
    ).rejects.toMatchObject({ code: 'app_store_not_found' });
    const cleanup = (await store.claimPreparation(30000, await testScope(store, owner)))!;
    await store.completePreparation(
      cleanup.id,
      cleanup.attempt,
      testReceipt(cleanup, evidence),
      await testScope(store, owner)
    );
    expect((await store.get(owner, installation.id))?.realizationState).toBe('disabled');
    const enabled = await store.control(owner, installation.id, {
      action: 'enable',
      expectedRevision: 2,
      idempotencyKey: 'enable'
    });
    expect(enabled.installation.realizationState).toBe('pending');
    expect(
      await store.getAdmittedRevision(owner, installation.id, await testScope(store, owner))
    ).toBeNull();
    const prepare = (await store.claimPreparation(30000, await testScope(store, owner)))!;
    expect(prepare.action).toBe('enable');
    await store.completePreparation(
      prepare.id,
      prepare.attempt,
      testReceipt(prepare, evidence),
      await testScope(store, owner)
    );
    expect(
      await store.getAdmittedRevision(owner, installation.id, await testScope(store, owner))
    ).not.toBeNull();
    expect(
      await store.control(owner, installation.id, {
        action: 'disable',
        expectedRevision: 1,
        idempotencyKey: 'disable'
      })
    ).toEqual(disabled);
    await expect(
      store.control(owner, installation.id, {
        action: 'uninstall',
        expectedRevision: 1,
        idempotencyKey: 'disable'
      })
    ).rejects.toMatchObject({ code: 'app_store_idempotency_conflict' });
  });

  it('supersedes in-flight work on uninstall and retains all history through reinstall', async () => {
    const { item, version, plan, installation } = await ready();
    const update = await store.createPlan(owner, input(item.id, version.id), testHost);
    const pending = await store.commit(owner, update.id, 'update');
    const stale = (await store.claimPreparation(30000, await testScope(store, owner)))!;
    const removed = await store.control(owner, installation.id, {
      action: 'uninstall',
      expectedRevision: 2,
      idempotencyKey: 'remove'
    });
    expect(removed.installation).toMatchObject({
      desiredState: 'uninstalling',
      realizationState: 'uninstalling',
      effectiveRevisionId: installation.effectiveRevisionId
    });
    expect(
      await store.getAdmittedRevision(owner, installation.id, await testScope(store, owner))
    ).toBeNull();
    expect((await store.getOperation(owner, pending.operation.id))?.phase).toBe('superseded');
    expect(
      await store.completePreparation(
        stale.id,
        stale.attempt,
        testReceipt(stale, evidence),
        await testScope(store, owner)
      )
    ).toBe(false);
    expect(
      await store.renewPreparation(stale.id, stale.attempt, 30000, await testScope(store, owner))
    ).toBe(false);
    expect(
      await store.failPreparation(
        stale.id,
        stale.attempt,
        'late_failure',
        await testScope(store, owner)
      )
    ).toBe(false);
    await expect(store.retry(owner, stale.id)).rejects.toMatchObject({
      code: 'app_store_operation_stale'
    });
    const cleanup = (await store.claimPreparation(30000, await testScope(store, owner)))!;
    await store.completePreparation(
      cleanup.id,
      cleanup.attempt,
      testReceipt(cleanup, evidence),
      await testScope(store, owner)
    );
    expect(await store.get(owner, installation.id)).toMatchObject({
      desiredState: 'uninstalled',
      realizationState: 'uninstalled',
      effectiveRevisionId: null
    });
    expect((await store.getRevision(owner, installation.effectiveRevisionId!))?.planId).toBe(
      plan.id
    );
    const reinstall = await store.createPlan(owner, input(item.id, version.id), testHost);
    const accepted = await store.commit(owner, reinstall.id, 'reinstall');
    expect(accepted.installation.id).not.toBe(installation.id);
    expect(accepted.operation.action).toBe('install');
    expect(accepted.installation.controlRevision).toBe(1);
    expect((await store.get(owner, installation.id))?.desiredState).toBe('uninstalled');
    expect(await store.list(owner)).toHaveLength(2);
  });

  it('keeps effective binding on pending or failed updates, but distinguishes withdrawal and revocation', async () => {
    const { item, version, installation } = await ready();
    const next = await catalog.appendVersion(publisher, item.id, {
      label: '2',
      artifactDigest: evidence.reference,
      manifest
    });
    await catalog.publish(publisher, item.id, next.id, 1);
    const update = await store.createPlan(owner, input(item.id, next.id), testHost);
    await store.commit(owner, update.id, 'update');
    expect(
      (await store.getAdmittedRevision(owner, installation.id, await testScope(store, owner)))?.id
    ).toBe(installation.effectiveRevisionId);
    const claimed = (await store.claimPreparation(30000, await testScope(store, owner)))!;
    await store.failPreparation(
      claimed.id,
      claimed.attempt,
      'cannot_consume',
      await testScope(store, owner)
    );
    expect(
      (await store.getAdmittedRevision(owner, installation.id, await testScope(store, owner)))?.id
    ).toBe(installation.effectiveRevisionId);
    await catalog.withdraw(publisher, item.id, 2);
    expect(
      (await store.getAdmittedRevision(owner, installation.id, await testScope(store, owner)))?.id
    ).toBe(installation.effectiveRevisionId);
    await expect(
      store.createPlan(other, input(item.id, version.id), testHost)
    ).rejects.toMatchObject({
      code: 'app_store_not_found'
    });
    await catalog.revokeVersion(publisher, item.id, version.id, 3);
    expect(
      await store.getAdmittedRevision(owner, installation.id, await testScope(store, owner))
    ).toBeNull();
  });

  it('does not bypass disabled admission with an update and uses only acknowledged configuration', async () => {
    const configured = {
      ...manifest,
      configuration: [{ key: 'notify', kind: 'boolean' as const, required: true }]
    };
    const resource = await published(configured);
    const data = {
      ...input(resource.item.id, resource.version.id),
      configuration: [{ itemId: resource.item.id, values: { notify: false } }]
    };
    const plan = await store.createPlan(owner, data, testHost);
    const accepted = await store.commit(owner, plan.id, 'install');
    const first = (await store.claimPreparation(30000, await testScope(store, owner)))!;
    await store.completePreparation(
      first.id,
      first.attempt,
      testReceipt(first, evidence),
      await testScope(store, owner)
    );
    const previous = (await store.get(owner, accepted.installation.id))!;
    await store.control(owner, previous.id, {
      action: 'disable',
      expectedRevision: 1,
      idempotencyKey: 'disable'
    });
    const cleanup = (await store.claimPreparation(30000, await testScope(store, owner)))!;
    await store.completePreparation(
      cleanup.id,
      cleanup.attempt,
      testReceipt(cleanup, evidence),
      await testScope(store, owner)
    );
    const change = await store.createPlan(
      owner,
      {
        ...data,
        versionPolicy: 'follow-installed',
        configuration: [{ itemId: resource.item.id, values: { notify: true } }]
      },
      testHost
    );
    await store.commit(owner, change.id, 'configure');
    expect(
      await store.getAdmittedRevision(owner, previous.id, await testScope(store, owner))
    ).toBeNull();
    expect((await store.getRevision(owner, previous.effectiveRevisionId!))?.planId).toBe(plan.id);
    const consumer = (await store.claimPreparation(30000, await testScope(store, owner)))!;
    expect((await store.getPlan(owner, consumer.planId!))?.graph[0]?.settings).toEqual({
      notify: true
    });
    await store.completePreparation(
      consumer.id,
      consumer.attempt,
      testReceipt(consumer, {
        kind: 'domain',
        reference: 'consumer:configuration:ack'
      }),
      await testScope(store, owner)
    );
    const current = await store.getAdmittedRevision(
      owner,
      previous.id,
      await testScope(store, owner)
    );
    expect(current?.planId).toBe(change.id);
    expect(current?.evidence.reference).toBe('consumer:configuration:ack');
    expect((await store.get(owner, previous.id))?.versionPolicy).toBe('follow-installed');
  });

  it('replays accepted commands even after expiration/revocation and rolls back every write on failure', async () => {
    const { item, version } = await published();
    const plan = await store.createPlan(owner, input(item.id, version.id), testHost);
    await db.transaction([
      {
        sql: `CREATE TRIGGER reject_install_command BEFORE INSERT ON plugin_resource_install_commands BEGIN SELECT RAISE(ABORT,'test rollback'); END`
      }
    ]);
    await expect(store.commit(owner, plan.id, 'install')).rejects.toThrow();
    expect(await store.list(owner)).toEqual([]);
    expect((await db.query('SELECT id FROM plugin_resource_install_operations')).rows).toEqual([]);
    await db.transaction([{ sql: 'DROP TRIGGER reject_install_command' }]);
    const accepted = await store.commit(owner, plan.id, 'install');
    now = new Date(now.getTime() + 300001);
    await catalog.revokeVersion(publisher, item.id, version.id, 1);
    expect(await store.commit(owner, plan.id, 'install')).toEqual(accepted);
    expect(await store.claimPreparation(30000, await testScope(store, owner))).toBeNull();
    expect((await store.getOperation(owner, accepted.operation.id))?.errorCode).toBe(
      'app_store_version_revoked'
    );
  });

  it('rejects overlapping candidates and controls with stale revisions and invalid lease bounds', async () => {
    const { item, version } = await published();
    const plan = await store.createPlan(owner, input(item.id, version.id), testHost);
    const accepted = await store.commit(owner, plan.id, 'install');
    const second = await store.createPlan(owner, input(item.id, version.id), testHost);
    await expect(store.commit(owner, second.id, 'overlap')).rejects.toMatchObject({
      code: 'app_store_operation_pending'
    });
    await expect(
      store.control(owner, accepted.installation.id, {
        action: 'disable',
        expectedRevision: 2,
        idempotencyKey: 'stale'
      })
    ).rejects.toMatchObject({ code: 'app_store_revision_conflict' });
    await expect(store.claimPreparation(999, await testScope(store, owner))).rejects.toMatchObject({
      code: 'app_store_invalid'
    });
    await expect(
      store.claimPreparation(300001, await testScope(store, owner))
    ).rejects.toMatchObject({
      code: 'app_store_invalid'
    });
    const claim = (await store.claimPreparation(1000, await testScope(store, owner)))!;
    now = new Date(now.getTime() + 1000);
    expect(
      await store.renewPreparation(claim.id, claim.attempt, 1000, await testScope(store, owner))
    ).toBe(false);
    expect(
      await store.failPreparation(claim.id, claim.attempt, 'late', await testScope(store, owner))
    ).toBe(false);
  });

  it('protects sealed declarations without assuming all system apps are infrastructure', async () => {
    const { installation } = await ready({ ...manifest, systemEssential: true });
    await expect(
      store.control(owner, installation.id, {
        action: 'disable',
        expectedRevision: 1,
        idempotencyKey: 'disable'
      })
    ).rejects.toMatchObject({ code: 'app_store_system_essential' });
    await expect(
      store.control(owner, installation.id, {
        action: 'uninstall',
        expectedRevision: 1,
        idempotencyKey: 'remove'
      })
    ).rejects.toMatchObject({ code: 'app_store_system_essential' });
    expect(
      await store.getAdmittedRevision(owner, installation.id, await testScope(store, owner))
    ).not.toBeNull();
  });

  it('accepts owner private publications, rejects foreign private/drafts and separates owner kinds', async () => {
    const item = await catalog.createItem(owner, {
      kind: 'plugin',
      name: 'Private',
      summary: '',
      publisherName: 'Local',
      visibility: 'owner'
    });
    const version = await catalog.appendVersion(owner, item.id, {
      label: '1',
      artifactDigest: evidence.reference,
      manifest
    });
    await expect(
      store.createPlan(owner, input(item.id, version.id), testHost)
    ).rejects.toMatchObject({
      code: 'app_store_unpublished'
    });
    await catalog.publish(owner, item.id, version.id, 0);
    await expect(
      store.createPlan(other, input(item.id, version.id), testHost)
    ).rejects.toMatchObject({
      code: 'app_store_not_found'
    });
    const plan = await store.createPlan(owner, input(item.id, version.id), testHost);
    const accepted = await store.commit(owner, plan.id, 'install');
    expect(await store.getPlan({ ...owner, kind: 'account' }, plan.id)).toBeNull();
    expect(await store.get({ ...owner, kind: 'account' }, accepted.installation.id)).toBeNull();
  });

  it('rejects conflicting dependency versions, undeclared per-item settings and oversized graphs', async () => {
    const dependency = await published();
    const second = await catalog.appendVersion(publisher, dependency.item.id, {
      label: '2',
      artifactDigest: evidence.reference,
      manifest
    });
    await catalog.publish(publisher, dependency.item.id, second.id, 1);
    const root = await published({
      ...manifest,
      dependencies: [
        { itemId: dependency.item.id, versionId: dependency.version.id },
        { itemId: dependency.item.id, versionId: second.id }
      ]
    });
    await expect(
      store.createPlan(owner, input(root.item.id, root.version.id), testHost)
    ).rejects.toMatchObject({ code: 'app_store_dependency_invalid' });
    await expect(
      store.createPlan(
        owner,
        {
          ...input(dependency.item.id, second.id),
          configuration: [{ itemId: newEntityId(), values: {} }]
        },
        testHost
      )
    ).rejects.toMatchObject({ code: 'app_store_configuration_invalid' });
    await expect(
      store.createPlan(
        owner,
        {
          ...input(dependency.item.id, second.id),
          configuration: [
            { itemId: dependency.item.id, values: {} },
            { itemId: dependency.item.id, values: {} }
          ]
        },
        testHost
      )
    ).rejects.toMatchObject({ code: 'app_store_configuration_invalid' });
    let tail = dependency;
    for (let count = 1; count < 129; count++)
      tail = await published({
        ...manifest,
        dependencies: [{ itemId: tail.item.id, versionId: tail.version.id }]
      });
    await expect(
      store.createPlan(owner, input(tail.item.id, tail.version.id), testHost)
    ).rejects.toMatchObject({ code: 'app_store_dependency_invalid' });
  });

  it('retains failed attempt history when cleanup and enable are retried', async () => {
    const { installation } = await ready();
    await store.control(owner, installation.id, {
      action: 'disable',
      expectedRevision: 1,
      idempotencyKey: 'disable'
    });
    const cleanup = (await store.claimPreparation(30000, await testScope(store, owner)))!;
    await store.failPreparation(
      cleanup.id,
      cleanup.attempt,
      'cleanup_failed',
      await testScope(store, owner)
    );
    expect(
      await store.getAdmittedRevision(owner, installation.id, await testScope(store, owner))
    ).toBeNull();
    await store.retry(owner, cleanup.id);
    const retry = (await store.claimPreparation(30000, await testScope(store, owner)))!;
    expect(retry.attempt).toBe(cleanup.attempt + 1);
    await store.completePreparation(
      retry.id,
      retry.attempt,
      testReceipt(retry, evidence),
      await testScope(store, owner)
    );
    await store.control(owner, installation.id, {
      action: 'enable',
      expectedRevision: 2,
      idempotencyKey: 'enable'
    });
    const enabled = (await store.claimPreparation(30000, await testScope(store, owner)))!;
    await store.failPreparation(
      enabled.id,
      enabled.attempt,
      'enable_failed',
      await testScope(store, owner)
    );
    expect(
      await store.getAdmittedRevision(owner, installation.id, await testScope(store, owner))
    ).toBeNull();
    await store.retry(owner, enabled.id);
    const prepared = (await store.claimPreparation(30000, await testScope(store, owner)))!;
    await store.completePreparation(
      prepared.id,
      prepared.attempt,
      testReceipt(prepared, evidence),
      await testScope(store, owner)
    );
    const history = (
      await db.query(
        'SELECT record_json FROM plugin_resource_install_operation_events WHERE operation_id=? ORDER BY rowid',
        [cleanup.id]
      )
    ).rows.map((row) => JSON.parse(String(row['record_json'])));
    expect(history.map((event) => event.phase)).toEqual([
      'pending',
      'preparing',
      'failed',
      'pending',
      'preparing',
      'succeeded'
    ]);
    expect(history[2]?.errorCode).toBe('cleanup_failed');
    expect(
      await store.getAdmittedRevision(owner, installation.id, await testScope(store, owner))
    ).not.toBeNull();
  });

  it('rejects results whose lease expires during graph validation without changing state', async () => {
    const { item, version } = await published();
    const plan = await store.createPlan(owner, input(item.id, version.id), testHost);
    const accepted = await store.commit(owner, plan.id, 'install');
    const claim = (await store.claimPreparation(1000, await testScope(store, owner)))!;
    let ticks = 0;
    const crossing = await openSqliteAppStoreInstallations(db, {
      now: () => (++ticks === 1 ? now : new Date(now.getTime() + 1001))
    });
    expect(
      await crossing.completePreparation(
        claim.id,
        claim.attempt,
        testReceipt(claim, evidence),
        await testScope(crossing, owner)
      )
    ).toBe(false);
    expect((await store.get(owner, accepted.installation.id))?.effectiveRevisionId).toBeNull();
    expect((await store.getOperation(owner, claim.id))?.phase).toBe('preparing');
  });

  it('rolls back revision and realization changes if receipt persistence fails', async () => {
    const { item, version } = await published();
    const plan = await store.createPlan(owner, input(item.id, version.id), testHost);
    const accepted = await store.commit(owner, plan.id, 'install');
    const claim = (await store.claimPreparation(30000, await testScope(store, owner)))!;
    await db.transaction([
      {
        sql: `CREATE TRIGGER reject_receipt BEFORE INSERT ON plugin_resource_install_receipts BEGIN SELECT RAISE(ABORT,'test receipt rollback'); END`
      }
    ]);
    await expect(
      store.completePreparation(
        claim.id,
        claim.attempt,
        testReceipt(claim, evidence),
        await testScope(store, owner)
      )
    ).rejects.toThrow();
    expect((await store.get(owner, accepted.installation.id))?.effectiveRevisionId).toBeNull();
    expect((await store.getOperation(owner, claim.id))?.phase).toBe('preparing');
    expect((await db.query('SELECT id FROM plugin_resource_install_revisions')).rows).toEqual([]);
    await db.transaction([{ sql: 'DROP TRIGGER reject_receipt' }]);
    expect(
      await store.completePreparation(
        claim.id,
        claim.attempt,
        testReceipt(claim, evidence),
        await testScope(store, owner)
      )
    ).toBe(true);
    await expect(
      db.transaction([
        { sql: 'UPDATE plugin_resource_install_revisions SET record_json=?', params: ['{}'] }
      ])
    ).rejects.toThrow();
    await expect(
      db.transaction([{ sql: 'DELETE FROM plugin_resource_install_plans' }])
    ).rejects.toThrow();
  });

  it('detects dependency cycles even with otherwise published immutable records', async () => {
    const left = await catalog.createItem(publisher, {
      kind: 'skill',
      name: 'left',
      summary: '',
      publisherName: 'KeeCo',
      visibility: 'public'
    });
    const right = await catalog.createItem(publisher, {
      kind: 'skill',
      name: 'right',
      summary: '',
      publisherName: 'KeeCo',
      visibility: 'public'
    });
    const leftVersion = newEntityId(),
      rightVersion = newEntityId();
    // Only test seeding writes known immutable version identities, so the graph can contain a cycle.
    await db.transaction([
      {
        sql: 'INSERT INTO plugin_resource_versions(id,item_id,label,artifact_digest,manifest_json,created_at,published_at) VALUES(?,?,?,?,?,?,?)',
        params: [
          leftVersion,
          left.id,
          '1',
          evidence.reference,
          JSON.stringify({
            ...manifest,
            dependencies: [{ itemId: right.id, versionId: rightVersion }]
          }),
          now.toISOString(),
          now.toISOString()
        ]
      },
      {
        sql: 'INSERT INTO plugin_resource_versions(id,item_id,label,artifact_digest,manifest_json,created_at,published_at) VALUES(?,?,?,?,?,?,?)',
        params: [
          rightVersion,
          right.id,
          '1',
          evidence.reference,
          JSON.stringify({
            ...manifest,
            dependencies: [{ itemId: left.id, versionId: leftVersion }]
          }),
          now.toISOString(),
          now.toISOString()
        ]
      },
      {
        sql: 'UPDATE plugin_resource_item_heads SET version_id=?,revision=1 WHERE item_id=?',
        params: [leftVersion, left.id]
      },
      {
        sql: 'UPDATE plugin_resource_item_heads SET version_id=?,revision=1 WHERE item_id=?',
        params: [rightVersion, right.id]
      }
    ]);
    await expect(
      store.createPlan(owner, input(left.id, leftVersion), testHost)
    ).rejects.toMatchObject({
      code: 'app_store_dependency_invalid'
    });
  });

  it('serializes competing adapters and fences the result when a control wins the race', async () => {
    const { item, version } = await published();
    const plan = await store.createPlan(owner, input(item.id, version.id), testHost);
    const accepted = await store.commit(owner, plan.id, 'install');
    const second = await openSqliteAppStoreInstallations(db, { now: () => now });
    const claims = await Promise.all([
      store.claimPreparation(30000, await testScope(store, owner)),
      second.claimPreparation(30000, await testScope(second, owner))
    ]);
    expect(claims.filter(Boolean)).toHaveLength(1);
    const claimed = claims.find(Boolean)!;
    const [disabled, completed] = await Promise.all([
      store.control(owner, accepted.installation.id, {
        action: 'disable',
        expectedRevision: 1,
        idempotencyKey: 'disable'
      }),
      second.completePreparation(
        claimed.id,
        claimed.attempt,
        testReceipt(claimed, evidence),
        await testScope(second, owner)
      )
    ]);
    expect(completed).toBe(false);
    expect((await store.get(owner, accepted.installation.id))?.operationId).toBe(
      disabled.operation.id
    );
    expect((await db.query('SELECT id FROM plugin_resource_install_revisions')).rows).toHaveLength(
      0
    );
  });

  it('requires a visible published head again when committing a tombstone reinstall', async () => {
    const { item, version, installation } = await ready();
    await store.control(owner, installation.id, {
      action: 'uninstall',
      expectedRevision: 1,
      idempotencyKey: 'remove'
    });
    const cleanup = (await store.claimPreparation(30000, await testScope(store, owner)))!;
    await store.completePreparation(
      cleanup.id,
      cleanup.attempt,
      testReceipt(cleanup, evidence),
      await testScope(store, owner)
    );
    const plan = await store.createPlan(owner, input(item.id, version.id), testHost);
    expect(plan.installationId).toBeNull();
    expect(plan.requiresPublishedHead).toBe(true);
    await catalog.withdraw(publisher, item.id, 1);
    await expect(store.commit(owner, plan.id, 'reinstall')).rejects.toMatchObject({
      code: 'app_store_not_found'
    });
    expect((await store.get(owner, installation.id))?.desiredState).toBe('uninstalled');
  });

  it('does not accept a new command if its plan expires during validation', async () => {
    const { item, version } = await published();
    const plan = await store.createPlan(owner, input(item.id, version.id), testHost);
    let ticks = 0;
    const crossing = await openSqliteAppStoreInstallations(db, {
      now: () => (++ticks === 1 ? now : new Date(now.getTime() + 300001))
    });
    await expect(crossing.commit(owner, plan.id, 'late')).rejects.toMatchObject({
      code: 'app_store_plan_expired'
    });
    expect(await store.list(owner)).toEqual([]);
  });

  it('does not give a failed first installation withdrawal resilience', async () => {
    const { item, version } = await published();
    const plan = await store.createPlan(owner, input(item.id, version.id), testHost);
    const accepted = await store.commit(owner, plan.id, 'first');
    const attempt = (await store.claimPreparation(30000, await testScope(store, owner)))!;
    await store.failPreparation(
      attempt.id,
      attempt.attempt,
      'prepare_failed',
      await testScope(store, owner)
    );
    expect((await store.get(owner, accepted.installation.id))?.effectiveRevisionId).toBeNull();
    await catalog.withdraw(publisher, item.id, 1);
    await expect(store.retry(owner, attempt.id)).rejects.toMatchObject({
      code: 'app_store_not_found'
    });
    await expect(
      store.createPlan(owner, input(item.id, version.id), testHost)
    ).rejects.toMatchObject({
      code: 'app_store_not_found'
    });
    expect((await store.getOperation(owner, attempt.id))?.phase).toBe('failed');
  });

  it('rechecks the head when replacing a failed first installation intent', async () => {
    const { item, version } = await published();
    const first = await store.createPlan(owner, input(item.id, version.id), testHost);
    const accepted = await store.commit(owner, first.id, 'first');
    const attempt = (await store.claimPreparation(30000, await testScope(store, owner)))!;
    await store.failPreparation(
      attempt.id,
      attempt.attempt,
      'prepare_failed',
      await testScope(store, owner)
    );
    const replacement = await store.createPlan(owner, input(item.id, version.id), testHost);
    expect(replacement.requiresPublishedHead).toBe(true);
    await catalog.withdraw(publisher, item.id, 1);
    await expect(store.commit(owner, replacement.id, 'replacement')).rejects.toMatchObject({
      code: 'app_store_not_found'
    });
    expect((await store.get(owner, accepted.installation.id))?.operationId).toBe(attempt.id);
  });

  it('requires a published head for a newly acquired version while preserving the exact effective version', async () => {
    const { item, version, installation } = await ready();
    const next = await catalog.appendVersion(publisher, item.id, {
      label: '2',
      artifactDigest: evidence.reference,
      manifest
    });
    await catalog.publish(publisher, item.id, next.id, 1);
    const update = await store.createPlan(owner, input(item.id, next.id), testHost);
    expect(update.requiresPublishedHead).toBe(true);
    await catalog.withdraw(publisher, item.id, 2);
    await expect(store.commit(owner, update.id, 'update')).rejects.toMatchObject({
      code: 'app_store_not_found'
    });
    await expect(store.createPlan(owner, input(item.id, next.id), testHost)).rejects.toMatchObject({
      code: 'app_store_not_found'
    });
    const retained = await store.createPlan(owner, input(item.id, version.id), testHost);
    expect(retained.requiresPublishedHead).toBe(false);
    expect(
      (await store.getAdmittedRevision(owner, installation.id, await testScope(store, owner)))?.id
    ).toBe(installation.effectiveRevisionId);
    await catalog.revokeVersion(publisher, item.id, version.id, 3);
    expect(
      await store.getAdmittedRevision(owner, installation.id, await testScope(store, owner))
    ).toBeNull();
    await expect(store.commit(owner, retained.id, 'retained')).rejects.toMatchObject({
      code: 'app_store_version_revoked'
    });
  });

  it('does not extend effective graph withdrawal resilience to a new dependency during update', async () => {
    const { item, installation } = await ready();
    const dependency = await published();
    const next = await catalog.appendVersion(publisher, item.id, {
      label: '2',
      artifactDigest: evidence.reference,
      manifest: {
        ...manifest,
        dependencies: [{ itemId: dependency.item.id, versionId: dependency.version.id }]
      }
    });
    await catalog.publish(publisher, item.id, next.id, 1);
    const update = await store.createPlan(owner, input(item.id, next.id), testHost);
    expect(update.requiresPublishedHead).toBe(true);
    await catalog.withdraw(publisher, dependency.item.id, 1);
    await expect(store.commit(owner, update.id, 'update')).rejects.toMatchObject({
      code: 'app_store_not_found'
    });
    await expect(store.createPlan(owner, input(item.id, next.id), testHost)).rejects.toMatchObject({
      code: 'app_store_not_found'
    });
    expect(
      (await store.getAdmittedRevision(owner, installation.id, await testScope(store, owner)))?.id
    ).toBe(installation.effectiveRevisionId);
    await catalog.publish(publisher, dependency.item.id, dependency.version.id, 2);
    const accepted = await store.commit(owner, update.id, 'update');
    await catalog.withdraw(publisher, dependency.item.id, 3);
    expect(await store.claimPreparation(30000, await testScope(store, owner))).toBeNull();
    expect((await store.getOperation(owner, accepted.operation.id))?.phase).toBe('failed');
    await expect(store.retry(owner, accepted.operation.id)).rejects.toMatchObject({
      code: 'app_store_not_found'
    });
    await catalog.publish(publisher, dependency.item.id, dependency.version.id, 4);
    await store.retry(owner, accepted.operation.id);
    const consumed = (await store.claimPreparation(30000, await testScope(store, owner)))!;
    await store.completePreparation(
      consumed.id,
      consumed.attempt,
      testReceipt(consumed, evidence),
      await testScope(store, owner)
    );
    await catalog.withdraw(publisher, dependency.item.id, 5);
    expect(
      (await store.getAdmittedRevision(owner, installation.id, await testScope(store, owner)))
        ?.planId
    ).toBe(update.id);
    await catalog.revokeVersion(publisher, dependency.item.id, dependency.version.id, 6);
    expect(
      await store.getAdmittedRevision(owner, installation.id, await testScope(store, owner))
    ).toBeNull();
  });
});
