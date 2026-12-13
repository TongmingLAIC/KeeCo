import { pgAppStoreInstallations, pgExternalPublicationStore } from './helpers/app-store-pg.js';
import { itWithExternalScanner as test } from './helpers/real-external-scanner.js';
import { testHost } from './helpers/app-store-preparation.js';
import { createHash } from 'node:crypto';
import { expect, it } from 'vitest';
import { newEntityId } from '@keeco/ids';
import {
  AppStoreManagementService,
  openSqliteAppStoreInstallations,
  publicationBinding,
  ExternalPublicationService,
  openSqliteExternalPublicationStore
} from '@keeco/plugin-platform/resources';
import { externalWorld } from './helpers/external-publication-world.js';

const reopen = async (w: Awaited<ReturnType<typeof externalWorld>>) => {
  const state = w.db
    ? await openSqliteExternalPublicationStore(w.db)
    : pgExternalPublicationStore(w.pool!);
  return new ExternalPublicationService(w.catalog, state, w.artifacts, undefined, {
    cipher: w.cipher,
    authorize: async () => true
  });
};

for (const kind of ['sqlite', 'pg'] as const) {
  test(`${kind}: preserves historical receipt responses after catalog version revocation while rejecting live use`, async () => {
    const w = await externalWorld(kind);
    let restarted: ExternalPublicationService | undefined;
    try {
      const queued = await w.service.submit(w.actor, w.input());
      await w.service.runOnce();
      const published = await w.service.detail(w.owner, queued.id);
      expect(published.status).toBe('published');
      const component = published.components[0]!;
      const binding = await publicationBinding(
        w.catalog,
        w.owner,
        component.itemId!,
        component.versionId!
      );
      const installations = w.db
        ? await openSqliteAppStoreInstallations(w.db)
        : pgAppStoreInstallations(w.pool!);
      const management = new AppStoreManagementService(w.catalog, installations, {
        source: w.service.source
      });
      const input = {
        itemId: component.itemId!,
        versionId: component.versionId!,
        host: 'desktop' as const,
        versionPolicy: 'fixed' as const,
        configuration: []
      };
      const plan = await management.createPlan(w.owner, input, testHost);
      await w.catalog.revokeVersion(
        w.owner,
        component.itemId!,
        component.versionId!,
        component.receipt!.headRevision
      );
      const version = (await w.catalog.getVersion(
        w.owner,
        component.itemId!,
        component.versionId!
      ))!;
      expect(version.revokedAt).not.toBeNull();
      const stateBeforeRead = await w.state.get(queued.id);
      const reads = await Promise.allSettled([
        w.service.detail(w.owner, queued.id),
        w.service.list(w.owner)
      ]);
      const directVerification = await w.service.source.verify(binding);
      expect.soft(directVerification).toBeNull();
      expect(await w.state.get(queued.id)).toEqual(stateBeforeRead);
      const control = await Promise.allSettled([w.service.control(w.owner, queued.id, 'revoke')]);
      expect.soft(reads.map((r) => r.status)).toEqual(['fulfilled', 'fulfilled']);
      expect.soft(control[0]!.status).toBe('fulfilled');
      if (reads.some((r) => r.status === 'rejected') || control[0]!.status === 'rejected') return;
      const detail =
        reads[0]!.status === 'fulfilled' ? (reads[0]!.value as typeof published) : undefined;
      const listed =
        reads[1]!.status === 'fulfilled' ? (reads[1]!.value as (typeof published)[]) : [];
      expect(detail!.components).toEqual(published.components);
      expect(listed[0]!.components).toEqual(published.components);
      expect(detail).toMatchObject({ publicationStatus: 'published', status: 'published' });
      await expect(
        publicationBinding(w.catalog, w.owner, component.itemId!, component.versionId!)
      ).rejects.toMatchObject({ code: 'app_store_version_revoked' });
      await expect(w.service.source.revalidate(w.owner, binding.graph)).rejects.toMatchObject({
        code: 'app_store_admission_denied'
      });
      await expect(management.createPlan(w.owner, input, testHost)).rejects.toThrow();
      await expect(
        management.commit(w.owner, plan.id, 'revoked-version-commit')
      ).rejects.toMatchObject({ code: 'app_store_admission_denied' });
      const cancelled = control[0]!.status === 'fulfilled' ? control[0]!.value : undefined;
      expect(cancelled).toMatchObject({ status: 'cancelled', publicationStatus: 'published' });
      expect(cancelled!.components).toEqual(published.components);
      expect(cancelled!.revokedAt).not.toBeNull();
      // Only the explicit revoke control may write: status GETs are read-only.
      expect(stateBeforeRead!.state.status).toBe('published');
      await w.service.dispose();
      restarted = await reopen(w);
      const before = await restarted.store.get(queued.id);
      const after = await restarted.detail(w.owner, queued.id);
      expect(after.components).toEqual(published.components);
      expect(after).toMatchObject({ status: 'cancelled', publicationStatus: 'published' });
      expect((await restarted.list(w.owner))[0]!.components).toEqual(published.components);
      expect(await restarted.store.get(queued.id)).toEqual(before);
      expect((await w.catalog.getItem(w.owner, component.itemId!))!.head).toEqual({
        versionId: null,
        revision: component.receipt!.headRevision + 1
      });
      expect(
        (await w.catalog.getVersion(w.owner, component.itemId!, component.versionId!))!.revokedAt
      ).toBe(version.revokedAt);
      expect(
        (await w.catalog.getAdmission(w.owner, component.itemId!, component.receipt!.headRevision))!
          .id
      ).toBe(component.receipt!.admissionId);
    } finally {
      await restarted?.dispose();
      await w.close();
    }
  }, 90000);

  test(`${kind}: reports the real admitted component when cancellation wins before its projection`, async () => {
    const w = await externalWorld(kind);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let reached!: () => void;
    const admitted = new Promise<void>((resolve) => {
      reached = resolve;
    });
    let worker: Promise<boolean> | undefined;
    let restarted: ExternalPublicationService | undefined;
    try {
      const input = w.input();
      input.files.push({
        path: 'skills/second/SKILL.md',
        content: Buffer.from(
          '---\nname: second\ndescription: Summarize text\n---\nSummarize supplied text.\n'
        )
      });
      input.components.push({
        ...input.components[0]!,
        entryPath: 'skills/second/SKILL.md',
        name: 'Second'
      });
      const queued = await w.service.submit(w.actor, input);
      expect(queued).toMatchObject({ publicationStatus: 'none' });
      const publish = w.service.source.publish.bind(w.service.source);
      let result: Awaited<ReturnType<typeof publish>> | undefined;
      w.service.source.publish = async (...args) => {
        result = await publish(...args); // Genuine scan, admitted head and immutable receipt already committed.
        reached();
        await gate;
        return result;
      };
      worker = w.service.runOnce();
      await admitted;
      const cancelled = await w.service.control(w.owner, queued.id, 'cancel');
      expect(cancelled.status).toBe('cancelled');
      expect(cancelled.components[0]).toMatchObject({
        status: 'published',
        itemId: result!.itemId,
        versionId: result!.versionId,
        failure: null,
        receipt: { admissionId: result!.admissionId, headRevision: result!.headRevision }
      });
      expect(cancelled).toMatchObject({ publicationStatus: 'partial' });
      release();
      await worker;
      const item = (await w.catalog.getItem(w.owner, result!.itemId))!;
      expect(item.head).toEqual({ versionId: result!.versionId, revision: result!.headRevision });
      const second = cancelled.components[1]!;
      expect((await w.catalog.getItem(w.owner, second.itemId!))!.head.versionId).toBeNull();
      await w.catalog.withdraw(w.owner, item.id, item.head.revision);
      await w.service.control(w.owner, queued.id, 'revoke');
      await w.service.dispose();
      restarted = await reopen(w);
      const storedBeforeRead = await restarted.store.get(queued.id);
      const after = await restarted.detail(w.owner, queued.id);
      expect(after.status).toBe('cancelled');
      expect(after).toMatchObject({ publicationStatus: 'partial' });
      expect(after.revokedAt).not.toBeNull();
      expect(after.components[0]).toEqual(cancelled.components[0]);
      const listed = (await restarted.list(w.owner))[0]!;
      expect(listed.components).toEqual(after.components);
      expect(listed).toMatchObject({ publicationStatus: 'partial', status: 'cancelled' });
      expect(await restarted.store.get(queued.id)).toEqual(storedBeforeRead);
      expect((await w.catalog.getItem(w.owner, item.id))!.head).toEqual({
        versionId: null,
        revision: item.head.revision + 1
      });
      expect((await w.catalog.getItem(w.owner, second.itemId!))!.head.versionId).toBeNull();
    } finally {
      release();
      await worker;
      await restarted?.dispose();
      await w.close();
    }
  }, 90000);

  test(`${kind}: reconciles an actual admission after the component projection write fails without restoring a withdrawn head`, async () => {
    const w = await externalWorld(kind);
    let restarted: ExternalPublicationService | undefined;
    try {
      const input = w.input();
      const queued = await w.service.submit(w.actor, input);
      const advance = w.state.advance.bind(w.state);
      let injected = false;
      w.state.advance = (job, mutate) =>
        advance(job, (state) => {
          mutate(state);
          if (!injected && state.components.some((component) => component.receipt)) {
            injected = true;
            throw new Error('isolated-component-projection-write-failure');
          }
        });
      await w.service.runOnce();
      expect(injected).toBe(true);
      const done = await w.service.detail(w.owner, queued.id);
      expect(done.components[0]!.status).toBe('published');
      expect(done).toMatchObject({ publicationStatus: 'published' });
      const component = done.components[0]!;
      const receipt = await w.catalog.getAdmission(
        w.owner,
        component.itemId!,
        component.receipt!.headRevision
      );
      expect(receipt!.id).toBe(component.receipt!.admissionId);
      await w.catalog.withdraw(w.owner, component.itemId!, component.receipt!.headRevision);
      await w.service.dispose();
      restarted = await reopen(w);
      expect((await restarted.detail(w.owner, queued.id)).components[0]).toEqual(component);
      expect((await restarted.submit(w.actor, input)).components[0]).toEqual(component);
      const head = (await w.catalog.getItem(w.owner, component.itemId!))!.head;
      expect(head).toEqual({ versionId: null, revision: component.receipt!.headRevision + 1 });
    } finally {
      await restarted?.dispose();
      await w.close();
    }
  }, 90000);

  it(`${kind}: fairly recovers retained uploads beyond 100 abandoned or live-leased multiowner jobs, across restart and arrivals`, async () => {
    const w = await externalWorld(kind, false);
    let restarted: ExternalPublicationService | undefined;
    try {
      const seed = await w.service.submit(w.actor, { ...w.input(), idempotencyKey: 'seed' });
      const template = (await w.state.get(seed.id))!;
      await w.service.control(w.owner, seed.id, 'cancel');
      const makeAbandoned = async (live: boolean) => {
        // State-only scheduling fixtures: no bytes, scan result, admission or ready claim.
        const owner = { kind: 'local-owner' as const, id: newEntityId() };
        const definition = structuredClone(template.definition);
        definition.id = newEntityId();
        definition.sourceId = newEntityId();
        definition.owner = owner;
        definition.uploader = owner;
        definition.artifactPartitionId = await w.state.partition(owner);
        definition.idempotencyKey = `abandoned-${definition.id}`;
        const { sourceEvidenceDigest: _, ...proof } = definition;
        definition.sourceEvidenceDigest = createHash('sha256')
          .update(JSON.stringify(proof))
          .digest('hex');
        const job = await w.state.create(definition, definition.idempotencyKey, true);
        await w.state.change(job.definition.id, (current) => {
          current.state.failure = live ? null : 'upload-input-required';
          current.state.leaseUntil = live ? Date.now() + 60000 : null;
        });
        return job.definition.id;
      };
      const old: string[] = [];
      for (let i = 0; i < 100; i++) old.push(await makeAbandoned(i % 2 === 0));
      const queued = await w.service.submit(w.actor, {
        ...w.input(),
        idempotencyKey: 'retained-interrupted'
      });
      const retained = await w.state.files(queued.id);
      await w.state.change(queued.id, (job) => {
        job.state.status = 'awaiting-upload';
        job.state.failure = null;
        job.state.leaseUntil = null;
      });
      // Exercise recovery only; scanner execution/publication is not claimed by this scheduling test.
      w.state.claim = async () => null;
      await w.service.runOnce();
      expect((await w.state.get(queued.id))!.state.status).toBe('awaiting-upload');
      for (let i = 0; i < 100; i++) await makeAbandoned(false);
      await w.service.runOnce();
      expect((await w.state.get(queued.id))!.state.status).toBe('queued');
      expect(await w.state.files(queued.id)).toEqual(retained);
      await w.service.dispose();
      restarted = await reopen(w);
      restarted.store.claim = async () => null;
      await w.state.change(queued.id, (job) => {
        job.state.status = 'awaiting-upload';
      });
      await restarted.runOnce();
      await w.state.change(old[0]!, (job) => {
        job.state.leaseUntil = null;
      });
      for (let tick = 0; tick < 4; tick++) {
        // Keep arriving pages full: an unbounded cursor could otherwise never
        // wrap to the old lease which expired after the first page was visited.
        for (let i = 0; i < 100; i++) await makeAbandoned(false);
        await restarted.runOnce();
      }
      expect((await w.state.get(queued.id))!.state.status).toBe('queued');
      expect((await w.state.get(old[0]!))!.state.failure).toBe('upload-input-required');
      expect((await w.state.get(old[1]!))!.state.generation).toBe(0); // Terminal failures never auto-retried.
      expect(await w.state.files(queued.id)).toEqual(retained);
    } finally {
      await restarted?.dispose();
      await w.close();
    }
  }, 90000);
}
