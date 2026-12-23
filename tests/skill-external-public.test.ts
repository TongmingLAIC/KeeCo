import { itWithExternalScanner as it } from './helpers/real-external-scanner.js';
import { expect } from 'vitest';
import { newEntityId } from '@keeco/ids';
import { SkillService, openSqliteSkillStore } from '@keeco/skills';
import { SqliteRunStore } from '@keeco/agent-runtime';
import { openSqliteAppStoreInstallations } from '@keeco/plugin-platform/resources';
import { externalSkillPackageAccess } from '@keeco/plugins/composition/bindings/skill.publication';
import { localResourceInsights } from '../apps/api/src/plugin-resource-insights.js';
import { externalWorld } from './helpers/external-publication-world.js';

it('retains the publisher identity for a public external skill consumed by another local owner', async () => {
  const w = await externalWorld();
  try {
    const queued = await w.service.submit(w.actor, { ...w.input(), visibility: 'public' });
    await w.service.runOnce();
    const published = await w.service.detail(w.owner, queued.id);
    expect(published.status).toBe('published');
    const component = published.components[0]!;
    const original = await w.service.source.readPublishedPackage(
      w.owner,
      component.itemId!,
      component.versionId!
    );
    const source = {
      schemaVersion: 1 as const,
      owner: w.owner,
      itemId: component.itemId!,
      versionId: component.versionId!,
      intakeId: original.intakeId,
      entryPath: original.entryPath,
      inventoryDigest: original.inventoryDigest,
      sourceEvidenceDigest: original.sourceEvidenceDigest,
      artifactDigest: original.artifactDigest
    };
    for (const file of original.files) file.content.fill(0);
    const owner = { kind: 'local-owner' as const, id: newEntityId() };
    const scope = { tenantId: newEntityId(), userId: newEntityId() };
    const principal = {
      kind: 'local-owner' as const,
      ownerId: owner.id,
      deviceId: newEntityId(),
      scope,
      proof: {
        kind: 'loopback' as const,
        channel: 'trusted-host' as const,
        verifiedAt: new Date().toISOString()
      }
    };
    const access = externalSkillPackageAccess(w.catalog, w.service.source, async () => ({
      owner,
      scope
    }));
    const skills = new SkillService(
      await openSqliteSkillStore(w.db!),
      undefined,
      undefined,
      access
    );
    const imported = await skills.importExternalRevision(principal, source);
    expect(imported.revision.tenantId).toBe(scope.tenantId);
    expect(imported.revision.externalSource?.owner).toEqual(w.owner);
    expect((await skills.readInstruction(scope.tenantId, imported.revision.id)).text).toContain(
      'Summarize the supplied text.'
    );
    await expect(access.read(scope.tenantId, { ...source, owner })).rejects.toThrow();
    await expect(
      skills.readInstruction(w.actor.scope.tenantId, imported.revision.id)
    ).rejects.toThrow();
    const installations = await openSqliteAppStoreInstallations(w.db!);
    const plan = await installations.createPlan(
      owner,
      {
        itemId: source.itemId,
        versionId: source.versionId,
        host: 'desktop',
        versionPolicy: 'fixed',
        configuration: []
      },
      { kind: 'local-device', host: 'desktop', hostId: principal.deviceId }
    );
    const committed = await installations.commit(owner, plan.id, plan.id);
    await SqliteRunStore.open(w.db!);
    const insights = localResourceInsights({
      db: w.db!,
      catalog: w.catalog,
      currentOwner: async () => ({ ownerId: owner.id, ...scope })
    });
    expect(await insights.usage(committed.installation, { limit: 30 })).toEqual({
      available: true,
      records: [],
      nextCursor: null
    });
    await w.service.control(w.owner, published.id, 'revoke');
    await expect(skills.readInstruction(scope.tenantId, imported.revision.id)).rejects.toThrow();
  } finally {
    await w.close();
  }
}, 60000);
