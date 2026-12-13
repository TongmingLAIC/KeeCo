import { beforeEach, afterEach, it, expect } from 'vitest';
import { postgresEngine } from '@keeco/storage';
import { newEntityId } from '@keeco/ids';
import { appStoreManifestV1Schema } from '@keeco/contracts';
import { AppStoreManagementService, SqlAppStoreCatalog } from '@keeco/plugin-platform/resources';
import { isolatedAppStorePg } from './helpers/app-store-pg.js';
import { publishFixtureVersion } from './helpers/app-store-admission.js';
let fixture: Awaited<ReturnType<typeof isolatedAppStorePg>>, service: AppStoreManagementService;
const owner = { kind: 'account' as const, id: newEntityId() };
beforeEach(async () => {
  fixture = await isolatedAppStorePg();
  service = new AppStoreManagementService(fixture.catalog, fixture.store, {});
});
afterEach(async () => {
  await fixture?.close();
});
async function draft() {
  const item = await fixture.catalog.createItem(owner, {
    kind: 'skill',
    name: 'Evidence',
    summary: '',
    publisherName: 'KeeCo',
    visibility: 'public'
  });
  const version = await fixture.catalog.appendVersion(owner, item.id, {
    label: '1',
    artifactDigest: `sha256:${'a'.repeat(64)}`,
    manifest: { schemaVersion: 1, hosts: ['desktop'], capabilities: [], permissions: [] }
  });
  return { item, version };
}
it('retains exact proof through a new connection and fences concurrent withdrawal/publication', async () => {
  const { item, version } = await draft();
  await publishFixtureVersion(fixture.catalog, owner, item.id, version.id, 0);
  const evidence = await service.admission(owner, item.id, 1),
    peer = new SqlAppStoreCatalog(postgresEngine(fixture.peer));
  expect(await peer.getAdmission(owner, item.id, 1)).toEqual(evidence);
  const outcomes = await Promise.allSettled([
    publishFixtureVersion(fixture.catalog, owner, item.id, version.id, 1),
    peer.withdraw(owner, item.id, 1)
  ]);
  expect(outcomes.filter((v) => v.status === 'fulfilled')).toHaveLength(1);
  const head = (await peer.getItem(owner, item.id))!.head;
  expect(head.revision).toBe(2);
  expect(await peer.getAdmission(owner, item.id, 2)).toEqual(
    head.versionId
      ? expect.objectContaining({
          evidence: expect.objectContaining({
            binding: expect.objectContaining({ versionId: version.id })
          })
        })
      : null
  );
});
it('rolls evidence insertion and head publication back on SQL failure', async () => {
  const { item, version } = await draft();
  await fixture.pool.query(
    `ALTER TABLE plugin_resource_publication_admissions ADD CONSTRAINT deliberate_test_failure CHECK(head_revision<0)`
  );
  await expect(
    publishFixtureVersion(fixture.catalog, owner, item.id, version.id, 0)
  ).rejects.toThrow();
  expect((await fixture.catalog.getItem(owner, item.id))?.head.versionId).toBeNull();
  expect(await service.admission(owner, item.id, 1)).toBeNull();
});
it('does not accept a draft dependency hidden behind another published version', async () => {
  const dep = await draft();
  await publishFixtureVersion(fixture.catalog, owner, dep.item.id, dep.version.id, 0);
  // Append through strict input, retaining the published head.
  const hidden = await fixture.catalog.appendVersion(owner, dep.item.id, {
    label: '2',
    artifactDigest: dep.version.artifactDigest,
    manifest: dep.version.manifest
  });
  const root = await draft();
  const next = await fixture.catalog.appendVersion(owner, root.item.id, {
    label: '2',
    artifactDigest: root.version.artifactDigest,
    manifest: {
      ...appStoreManifestV1Schema.parse(root.version.manifest),
      dependencies: [{ itemId: dep.item.id, versionId: hidden.id }]
    }
  });
  await expect(
    publishFixtureVersion(fixture.catalog, owner, root.item.id, next.id, 0)
  ).rejects.toMatchObject({
    code: 'app_store_unpublished'
  });
  expect((await fixture.catalog.getItem(owner, root.item.id))?.head).toEqual({
    versionId: null,
    revision: 0
  });
  expect(await service.admission(owner, root.item.id, 1)).toBeNull();
});
