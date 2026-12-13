import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { newEntityId } from '@keeco/ids';
import { SqliteDatabase } from '@keeco/storage';
import {
  AppStoreManagementService,
  openSqliteAppStoreCatalog,
  openSqliteAppStoreInstallations,
  type AppStoreCatalog,
  type AppStoreInstallations
} from '@keeco/plugin-platform/resources';
import type { AppStoreOperation, AppStoreOwner } from '@keeco/contracts';
import { appStoreManifestV1Schema } from '@keeco/contracts';
import { isolatedAppStorePg, pgAppStoreInstallations } from './helpers/app-store-pg.js';
import { digest } from '../packages/plugin-platform/dist/resources/installation-planning.js';

for (const adapter of ['sqlite', 'postgres'] as const) {
  describe(`host-bound installation ledger / isolated ${adapter}`, () => {
    const owner: AppStoreOwner = { kind: 'local-owner', id: newEntityId() };
    const foreign: AppStoreOwner = { kind: 'local-owner', id: newEntityId() };
    const target = {
      kind: 'local-device' as const,
      host: 'desktop' as const,
      hostId: newEntityId()
    };
    const wrongTarget = { ...target, hostId: newEntityId() };
    let catalog: AppStoreCatalog, store: AppStoreInstallations;
    let close: () => Promise<void>, setNow: (value: Date) => void;
    let now: Date;
    let query: (
      sql: string,
      values?: (string | number | null)[]
    ) => Promise<{ rows: Record<string, unknown>[] }>;
    let restart: () => Promise<void>;
    beforeEach(async () => {
      now = new Date('2026-11-01T00:00:00Z');
      if (adapter === 'postgres') {
        const fixture = await isolatedAppStorePg();
        fixture.setNow(now);
        ({ catalog, store, close, setNow } = fixture);
        query = async (sql, values = []) => {
          let n = 0;
          return fixture.pool.query(
            sql.replace(/\?/g, () => '$' + ++n),
            values
          );
        };
        restart = async () => {
          store = pgAppStoreInstallations(fixture.peer, fixture.options);
        };
      } else {
        const directory = await mkdtemp(join(tmpdir(), 'keeco-store-host-'));
        let db = await SqliteDatabase.open(join(directory, 'isolated.sqlite'));
        catalog = await openSqliteAppStoreCatalog(db);
        store = await openSqliteAppStoreInstallations(db, { now: () => now });
        setNow = (value) => {
          now = value;
        };
        query = async (sql, values = []) => db.query(sql, values);
        restart = async () => {
          await db.close();
          db = await SqliteDatabase.open(join(directory, 'isolated.sqlite'));
          catalog = await openSqliteAppStoreCatalog(db);
          store = await openSqliteAppStoreInstallations(db, { now: () => now });
        };
        close = async () => {
          await db.close();
          await rm(directory, { recursive: true, force: true });
        };
      }
    });
    afterEach(async () => {
      await close?.();
    });
    async function candidate(subject = owner) {
      const item = await catalog.createItem(subject, {
        kind: 'skill',
        name: 'Host protocol fixture',
        summary: '',
        publisherName: 'Fixture',
        visibility: 'owner'
      });
      const version = await catalog.appendVersion(subject, item.id, {
        label: '1',
        artifactDigest: `sha256:${'a'.repeat(64)}`,
        manifest: { schemaVersion: 1, hosts: ['desktop'], capabilities: [], permissions: [] }
      });
      await catalog.publish(subject, item.id, version.id, 0);
      const input = {
        itemId: item.id,
        versionId: version.id,
        host: 'desktop' as const,
        versionPolicy: 'fixed' as const,
        configuration: []
      };
      const plan = await store.createPlan(subject, input, target);
      const scope = {
        owner: subject,
        target,
        supported: [{ itemId: item.id, versionId: version.id }]
      };
      return { item, version, input, plan, scope };
    }
    function evidence(operation: AppStoreOperation) {
      return {
        kind: 'domain' as const,
        reference: `protocol-fixture/${operation.id}/${operation.attempt}`,
        preparation: {
          owner: operation.owner,
          target,
          operationId: operation.id,
          installationId: operation.installationId,
          attempt: operation.attempt,
          controlRevision: operation.controlRevision,
          planId: operation.planId,
          bindings: operation.preparationBindings!,
          implementations: [
            {
              entryId: 'protocol-fixture',
              name: 'protocol-fixture',
              version: '1',
              abi: 'fixture-only-v1',
              incarnation: newEntityId()
            }
          ]
        }
      };
    }
    it('filters owner, exact device and supported version before claiming or mutating another operation', async () => {
      const c = await candidate();
      const pending = await store.commit(owner, c.plan.id, 'install');
      expect(c.plan.target).toEqual(target);
      expect(pending.installation.target).toEqual(target);
      for (const scope of [
        { ...c.scope, target: wrongTarget },
        { ...c.scope, owner: foreign },
        { ...c.scope, supported: [{ itemId: c.item.id, versionId: newEntityId() }] }
      ])
        expect(await store.claimPreparation(5_000, scope)).toBeNull();
      expect((await store.getOperation(owner, pending.operation.id))?.attempt).toBe(0);
      const claimed = (await store.claimPreparation(5_000, c.scope))!;
      expect(claimed.id).toBe(pending.operation.id);
      expect(
        await store.renewPreparation(claimed.id, claimed.attempt, 5_000, {
          ...c.scope,
          target: wrongTarget
        })
      ).toBe(false);
      expect(
        await store.failPreparation(claimed.id, claimed.attempt, 'wrong_host', {
          ...c.scope,
          owner: foreign
        })
      ).toBe(false);
      expect(
        await store.completePreparation(claimed.id, claimed.attempt, evidence(claimed), {
          ...c.scope,
          target: wrongTarget
        })
      ).toBe(false);
      expect(
        await store.completePreparation(claimed.id, claimed.attempt, evidence(claimed), c.scope)
      ).toBe(true);
      expect(
        await store.getAdmittedRevision(owner, pending.installation.id, {
          ...c.scope,
          target: wrongTarget
        })
      ).toBeNull();
      expect(
        await store.getAdmittedRevision(owner, pending.installation.id, c.scope)
      ).not.toBeNull();
      await expect(store.createPlan(owner, c.input, wrongTarget)).rejects.toMatchObject({
        code: 'app_store_target_conflict'
      });
    });
    it('requires a complete receipt matching every persisted operation and graph binding', async () => {
      const c = await candidate();
      await store.commit(owner, c.plan.id, 'install');
      const claimed = (await store.claimPreparation(5_000, c.scope))!;
      await expect(
        store.completePreparation(
          claimed.id,
          claimed.attempt,
          { kind: 'content', reference: 'old-simple-receipt' },
          c.scope
        )
      ).rejects.toMatchObject({ code: 'app_store_receipt_invalid' });
      const valid = evidence(claimed);
      for (const preparation of [
        { ...valid.preparation, target: wrongTarget },
        { ...valid.preparation, owner: foreign },
        { ...valid.preparation, operationId: newEntityId() },
        { ...valid.preparation, attempt: 2 },
        { ...valid.preparation, planId: newEntityId() },
        { ...valid.preparation, bindings: [] }
      ])
        await expect(
          store.completePreparation(claimed.id, claimed.attempt, { ...valid, preparation }, c.scope)
        ).rejects.toMatchObject({ code: 'app_store_receipt_invalid' });
      expect(await store.completePreparation(claimed.id, claimed.attempt, valid, c.scope)).toBe(
        true
      );
    });
    it('keeps cleanup claimable after withdrawal and revocation and fences the old completion', async () => {
      const c = await candidate();
      const accepted = await store.commit(owner, c.plan.id, 'install');
      const claimed = (await store.claimPreparation(5_000, c.scope))!;
      expect(
        await store.completePreparation(claimed.id, claimed.attempt, evidence(claimed), c.scope)
      ).toBe(true);
      await catalog.withdraw(owner, c.item.id, 1);
      await catalog.revokeVersion(owner, c.item.id, c.version.id, 2);
      expect(await store.getAdmittedRevision(owner, accepted.installation.id, c.scope)).toBeNull();
      const disabled = await store.control(owner, accepted.installation.id, {
        action: 'disable',
        expectedRevision: 1,
        idempotencyKey: 'disable'
      });
      expect(disabled.operation.target).toEqual(target);
      expect(disabled.operation.planId).toBeNull();
      expect(
        await store.completePreparation(claimed.id, claimed.attempt, evidence(claimed), c.scope)
      ).toBe(false);
      const cleanup = (await store.claimPreparation(5_000, c.scope))!;
      expect(cleanup.id).toBe(disabled.operation.id);
      expect(
        await store.completePreparation(cleanup.id, cleanup.attempt, evidence(cleanup), c.scope)
      ).toBe(true);
      expect((await store.get(owner, accepted.installation.id))?.realizationState).toBe('disabled');
    });
    it('reclaims expired attempts and rejects late receipts even from the right device', async () => {
      const c = await candidate();
      await store.commit(owner, c.plan.id, 'install');
      const first = (await store.claimPreparation(1_000, c.scope))!;
      setNow(new Date('2026-11-01T00:00:02Z'));
      const next = (await store.claimPreparation(5_000, c.scope))!;
      expect(next.attempt).toBe(2);
      expect(
        await store.completePreparation(first.id, first.attempt, evidence(first), c.scope)
      ).toBe(false);
      expect(await store.completePreparation(next.id, next.attempt, evidence(next), c.scope)).toBe(
        true
      );
    });
    async function replacement(c: Awaited<ReturnType<typeof candidate>>, label: string) {
      const head = (await catalog.getItem(owner, c.item.id))!.head.revision;
      const version = await catalog.appendVersion(owner, c.item.id, {
        label,
        artifactDigest: 'sha256:' + label.charCodeAt(0).toString(16).padStart(2, '0').repeat(32),
        manifest: c.version.manifest
      });
      await catalog.publish(owner, c.item.id, version.id, head);
      const plan = await store.createPlan(owner, { ...c.input, versionId: version.id }, target);
      return {
        version,
        plan,
        scope: { ...c.scope, supported: [{ itemId: c.item.id, versionId: version.id }] }
      };
    }
    it('retains a partially prepared replaced version until its cleanup receipt is acknowledged', async () => {
      const c = await candidate();
      await store.commit(owner, c.plan.id, 'v1');
      const first = (await store.claimPreparation(5_000, c.scope))!;
      await store.failPreparation(first.id, first.attempt, 'partial_preparation_failed', c.scope);
      const v2 = await replacement(c, '2');
      const accepted = await store.commit(owner, v2.plan.id, 'v2');
      const current = (await store.claimPreparation(5_000, v2.scope))!;
      // The new success receipt attests v2 only; v1 remains an unacknowledged cleanup obligation.
      expect(current.preparationBindings?.map((binding) => binding.versionId)).toEqual([
        v2.version.id
      ]);
      await store.completePreparation(current.id, current.attempt, evidence(current), v2.scope);
      const removed = await store.control(owner, accepted.installation.id, {
        action: 'uninstall',
        expectedRevision: 2,
        idempotencyKey: 'remove'
      });
      expect(
        removed.operation.preparationBindings?.map((binding) => binding.versionId).sort()
      ).toEqual([c.version.id, v2.version.id].sort());
      expect(await store.claimPreparation(5_000, v2.scope)).toBeNull();
      const all = { ...c.scope, supported: [...c.scope.supported, ...v2.scope.supported] };
      const cleanup = (await store.claimPreparation(5_000, all))!;
      expect(
        await store.completePreparation(cleanup.id, cleanup.attempt, evidence(cleanup), all)
      ).toBe(true);
    });
    it.each(['enable', 'replan'] as const)(
      'retains residual bindings across failed cleanup then %s and retires them only after acknowledgement',
      async (next) => {
        const c = await candidate();
        const original = await store.commit(owner, c.plan.id, 'v1');
        const first = (await store.claimPreparation(5_000, c.scope))!;
        await store.completePreparation(first.id, first.attempt, evidence(first), c.scope);
        const v2 = await replacement(c, '2');
        await store.commit(owner, v2.plan.id, 'v2');
        const partial = (await store.claimPreparation(5_000, v2.scope))!;
        await store.failPreparation(partial.id, partial.attempt, 'partial_v2', v2.scope);
        const all = { ...c.scope, supported: [...c.scope.supported, ...v2.scope.supported] };
        await store.control(owner, original.installation.id, {
          action: 'disable',
          expectedRevision: 2,
          idempotencyKey: 'disable'
        });
        const failedCleanup = (await store.claimPreparation(5_000, all))!;
        await store.failPreparation(
          failedCleanup.id,
          failedCleanup.attempt,
          'cleanup_interrupted',
          all
        );
        const activated =
          next === 'enable'
            ? await store.control(owner, original.installation.id, {
                action: 'enable',
                expectedRevision: 3,
                idempotencyKey: 'enable'
              })
            : await store.commit(
                owner,
                (await store.createPlan(owner, c.input, target)).id,
                'replan-v1'
              );
        const current = (await store.claimPreparation(5_000, c.scope))!;
        expect(current.preparationBindings?.map((binding) => binding.versionId)).toEqual([
          c.version.id
        ]);
        await store.completePreparation(current.id, current.attempt, evidence(current), c.scope);
        const stopped = await store.control(owner, original.installation.id, {
          action: 'disable',
          expectedRevision: activated.installation.controlRevision,
          idempotencyKey: 'disable-again'
        });
        expect(
          stopped.operation.preparationBindings?.map((binding) => binding.versionId).sort()
        ).toEqual([c.version.id, v2.version.id].sort());
        expect(await store.claimPreparation(5_000, c.scope)).toBeNull();
        const cleaned = (await store.claimPreparation(5_000, all))!;
        await store.completePreparation(cleaned.id, cleaned.attempt, evidence(cleaned), all);
        // Cleanup was now acknowledged. Re-enabling v1 must not resurrect v2's retired residue.
        const enabled = await store.control(owner, original.installation.id, {
          action: 'enable',
          expectedRevision: stopped.installation.controlRevision,
          idempotencyKey: 'enable-after-clean'
        });
        const finalPreparation = (await store.claimPreparation(5_000, c.scope))!;
        await store.completePreparation(
          finalPreparation.id,
          finalPreparation.attempt,
          evidence(finalPreparation),
          c.scope
        );
        const final = await store.control(owner, original.installation.id, {
          action: 'uninstall',
          expectedRevision: enabled.installation.controlRevision,
          idempotencyKey: 'final-remove'
        });
        expect(final.operation.preparationBindings?.map((binding) => binding.versionId)).toEqual([
          c.version.id
        ]);
      }
    );
    it('requires cleanup before exceeding the bounded scope and permits replacement after acknowledgement', async () => {
      const c = await candidate();
      const supported: { itemId: string; versionId: string }[] = [];
      let installationId = '',
        lastPlan = c.plan;
      for (let batch = 0; batch < 4; batch++) {
        const dependencies = [];
        for (let n = 0; n < 64; n++) {
          const item = await catalog.createItem(owner, {
            kind: 'skill',
            name: 'Bounded dependency',
            summary: '',
            publisherName: 'Fixture',
            visibility: 'owner'
          });
          const version = await catalog.appendVersion(owner, item.id, {
            label: '1',
            artifactDigest: 'sha256:' + 'a'.repeat(64),
            manifest: c.version.manifest
          });
          await catalog.publish(owner, item.id, version.id, 0);
          dependencies.push({ itemId: item.id, versionId: version.id });
        }
        const version = await catalog.appendVersion(owner, c.item.id, {
          label: 'wide-' + batch,
          artifactDigest: 'sha256:' + String(batch).repeat(64),
          manifest: { ...appStoreManifestV1Schema.parse(c.version.manifest), dependencies }
        });
        await catalog.publish(owner, c.item.id, version.id, batch + 1);
        const plan = await store.createPlan(owner, { ...c.input, versionId: version.id }, target);
        if (batch === 3) {
          lastPlan = plan;
          break;
        }
        const accepted = await store.commit(owner, plan.id, 'batch-' + batch);
        installationId = accepted.installation.id;
        const scope = {
          ...c.scope,
          supported: plan.graph.map(({ itemId, versionId }) => ({ itemId, versionId }))
        };
        supported.push(...scope.supported);
        const claim = (await store.claimPreparation(5_000, scope))!;
        await store.failPreparation(claim.id, claim.attempt, 'partial_batch', scope);
      }
      expect(supported).toHaveLength(195);
      await expect(store.commit(owner, lastPlan.id, 'over-capacity')).rejects.toMatchObject({
        code: 'app_store_cleanup_required'
      });
      expect((await store.get(owner, installationId))?.controlRevision).toBe(3);
      const disabled = await store.control(owner, installationId, {
        action: 'disable',
        expectedRevision: 3,
        idempotencyKey: 'clean-before-replace'
      });
      expect(disabled.operation.preparationBindings).toHaveLength(195);
      const scope = { ...c.scope, supported };
      const cleanup = (await store.claimPreparation(5_000, scope))!;
      await store.completePreparation(cleanup.id, cleanup.attempt, evidence(cleanup), scope);
      const fresh = await store.createPlan(
        owner,
        { ...c.input, versionId: lastPlan.versionId },
        target
      );
      const replaced = await store.commit(owner, fresh.id, 'replace-after-cleanup');
      expect(replaced.installation.id).toBe(installationId);
      expect(replaced.operation.preparationBindings).toHaveLength(65);
    }, 60_000);
    it('retains untargeted historical bytes and requires explicit replan without inheriting old readiness', async () => {
      const c = await candidate();
      const installationId = newEntityId(),
        operationId = newEntityId(),
        revisionId = newEntityId();
      const { target: omitted, digest: oldDigest, ...withoutTarget } = c.plan;
      void omitted;
      void oldDigest;
      const snapshot = { ...withoutTarget, id: newEntityId() };
      const legacyPlan = { ...snapshot, digest: digest(snapshot) };
      const legacyPlanJson = JSON.stringify(legacyPlan);
      const timestamp = '2026-10-31T00:00:00.000Z';
      const installation = {
        id: installationId,
        owner,
        itemId: c.item.id,
        versionPolicy: 'fixed',
        desiredState: 'enabled',
        realizationState: 'ready',
        controlRevision: 1,
        effectiveRevisionId: revisionId,
        admissionOpen: true,
        operationId,
        createdAt: timestamp,
        updatedAt: timestamp
      };
      const operation = {
        id: operationId,
        installationId,
        owner,
        planId: legacyPlan.id,
        action: 'update',
        phase: 'pending',
        controlRevision: 1,
        attempt: 0,
        leaseUntil: null,
        errorCode: null,
        createdAt: timestamp,
        updatedAt: timestamp
      };
      const revision = {
        id: revisionId,
        installationId,
        planId: legacyPlan.id,
        evidence: { kind: 'content', reference: 'historical-evidence' },
        createdAt: timestamp
      };
      await query(
        'INSERT INTO plugin_resource_install_plans(id,owner_kind,owner_id,item_id,record_json) VALUES(?,?,?,?,?)',
        [legacyPlan.id, owner.kind, owner.id, c.item.id, legacyPlanJson]
      );
      await query(
        'INSERT INTO plugin_resource_installations(id,owner_kind,owner_id,item_id,control_revision,operation_id,record_json) VALUES(?,?,?,?,?,?,?)',
        [
          installationId,
          owner.kind,
          owner.id,
          c.item.id,
          1,
          operationId,
          JSON.stringify(installation)
        ]
      );
      await query(
        'INSERT INTO plugin_resource_install_operations(id,installation_id,owner_kind,owner_id,plan_id,phase,control_revision,attempt,lease_until,record_json,event_id) VALUES(?,?,?,?,?,?,?,?,?,?,?)',
        [
          operationId,
          installationId,
          owner.kind,
          owner.id,
          legacyPlan.id,
          'pending',
          1,
          0,
          null,
          JSON.stringify(operation),
          newEntityId()
        ]
      );
      await query(
        'INSERT INTO plugin_resource_install_revisions(id,installation_id,plan_id,record_json) VALUES(?,?,?,?)',
        [revisionId, installationId, legacyPlan.id, JSON.stringify(revision)]
      );
      expect(await store.claimPreparation(5_000, c.scope)).toBeNull();
      expect(await store.getAdmittedRevision(owner, installationId, c.scope)).toBeNull();
      await expect(store.retry(owner, operationId)).rejects.toMatchObject({
        code: 'app_store_target_required'
      });
      await expect(store.commit(owner, legacyPlan.id, 'legacy-commit')).rejects.toMatchObject({
        code: 'app_store_target_required'
      });
      const replanned = await store.createPlan(owner, c.input, target);
      const committed = await store.commit(owner, replanned.id, 'explicit-replan');
      expect(committed.installation.id).toBe(installationId);
      expect(committed.installation.effectiveRevisionId).toBeNull();
      expect(committed.installation.admissionOpen).toBe(false);
      expect(
        (
          await query('SELECT record_json FROM plugin_resource_install_plans WHERE id=?', [
            legacyPlan.id
          ])
        ).rows[0]?.record_json
      ).toBe(legacyPlanJson);
      expect((await store.getRevision(owner, revisionId))?.evidence).toEqual(revision.evidence);
      expect((await store.getOperation(owner, operationId))?.phase).toBe('superseded');
      await restart();
      const claim = (await store.claimPreparation(5_000, c.scope))!;
      expect(claim.id).toBe(committed.operation.id);
      expect(
        await store.completePreparation(claim.id, claim.attempt, evidence(claim), c.scope)
      ).toBe(true);
    });
    it('rechecks revocation before renewing or completing a previously claimed candidate', async () => {
      const c = await candidate();
      const accepted = await store.commit(owner, c.plan.id, 'install');
      const claimed = (await store.claimPreparation(5_000, c.scope))!;
      await catalog.revokeVersion(owner, c.item.id, c.version.id, 1);
      await expect(
        store.renewPreparation(claimed.id, claimed.attempt, 5_000, c.scope)
      ).rejects.toMatchObject({ code: 'app_store_version_revoked' });
      await expect(
        store.completePreparation(claimed.id, claimed.attempt, evidence(claimed), c.scope)
      ).rejects.toMatchObject({ code: 'app_store_version_revoked' });
      const cleanup = await store.control(owner, accepted.installation.id, {
        action: 'uninstall',
        expectedRevision: 1,
        idempotencyKey: 'remove'
      });
      expect(await store.getAdmittedRevision(owner, accepted.installation.id, c.scope)).toBeNull();
      const work = (await store.claimPreparation(5_000, c.scope))!;
      expect(work.id).toBe(cleanup.operation.id);
      expect(await store.completePreparation(work.id, work.attempt, evidence(work), c.scope)).toBe(
        true
      );
      expect((await store.get(owner, accepted.installation.id))?.realizationState).toBe(
        'uninstalled'
      );
    });
    it('refuses missing trusted targets before creating a plan', async () => {
      const c = await candidate();
      const before = (await query('SELECT id FROM plugin_resource_install_plans')).rows;
      const management = new AppStoreManagementService(catalog, store, {});
      await expect(management.createPlan(owner, c.input)).rejects.toMatchObject({
        code: 'app_store_host_unavailable'
      });
      expect(await store.list(owner)).toEqual([]);
      expect((await query('SELECT id FROM plugin_resource_install_plans')).rows).toEqual(before);
    });
  });
}
