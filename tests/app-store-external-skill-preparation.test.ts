import { itWithExternalScanner as it } from './helpers/real-external-scanner.js';
import { AsyncResource } from 'node:async_hooks';
import { expect, vi } from 'vitest';
import { SkillService, openSqliteSkillStore, SkillPublicationService } from '@keeco/skills';
import * as publication from '@keeco/plugins/composition/bindings/skill.publication';
import { openSqliteAppStoreInstallations } from '@keeco/plugin-platform/resources';
import { newEntityId } from '@keeco/ids';
import { externalWorld } from './helpers/external-publication-world.js';
import { openSqliteSkillPublicationStore } from './helpers/local-stores.js';

it('refuses original Skill writes when an external install is disabled at the actual import boundary', async () => {
  const w = await externalWorld();
  const outside = new AsyncResource('independent-install-control');
  let host: publication.SkillInstallationHost | undefined;
  try {
    const queued = await w.service.submit(w.actor, w.input('Summarize the supplied text.'));
    await w.service.runOnce();
    const done = await w.service.detail(w.owner, queued.id);
    expect(done.status).toBe('published');
    const source = done.components[0]!;
    const access = publication.externalSkillPackageAccess(
      w.catalog,
      w.service.source,
      async () => ({ owner: w.owner, scope: w.actor.scope })
    );
    const skills = new SkillService(
      await openSqliteSkillStore(w.db!),
      undefined,
      undefined,
      access
    );
    const principal = {
      kind: 'local-owner' as const,
      ownerId: w.owner.id,
      deviceId: newEntityId(),
      scope: w.actor.scope,
      proof: {
        kind: 'loopback' as const,
        channel: 'loopback' as const,
        verifiedAt: new Date().toISOString()
      }
    };
    const installations = await openSqliteAppStoreInstallations(w.db!);
    const native = new publication.SkillPublicationSource(
      w.catalog,
      skills,
      new SkillPublicationService(skills, await openSqliteSkillPublicationStore(w.db!)),
      { authorize: async () => false, owner: async () => null }
    );
    const external = new publication.ExternalSkillPublicationSource(
      w.catalog,
      w.service.source,
      skills,
      async () => principal
    );
    const target = {
      kind: 'local-device' as const,
      host: 'desktop' as const,
      hostId: principal.deviceId
    };
    const incarnation = newEntityId();
    host = new publication.SkillInstallationHost(w.catalog, installations, native, {
      owner: w.owner,
      target,
      tenantId: w.actor.scope.tenantId,
      externalSource: external,
      authorize: async (p) => p.subject.id === w.actor.scope.userId,
      probe: async () => ({ service: skills, incarnation })
    });
    const plan = await installations.createPlan(
      w.owner,
      {
        itemId: source.itemId!,
        versionId: source.versionId!,
        host: 'desktop',
        versionPolicy: 'fixed',
        configuration: []
      },
      target
    );
    const committed = await installations.commit(w.owner, plan.id, 'isolated-race');
    const original = skills.importExternalRevision.bind(skills);
    const imported = vi
      .spyOn(skills, 'importExternalRevision')
      .mockImplementationOnce(async (...args) => {
        await outside.runInAsyncScope(() =>
          installations.control(w.owner, committed.installation.id, {
            action: 'disable',
            expectedRevision: committed.installation.controlRevision,
            idempotencyKey: 'stop-before-import'
          })
        );
        return original(...args);
      });
    await host.tick();
    expect(imported).toHaveBeenCalledOnce();
    expect(await skills.listSkills(w.actor.scope.tenantId)).toEqual([]);
    expect(await installations.get(w.owner, committed.installation.id)).toMatchObject({
      desiredState: 'disabled',
      admissionOpen: false
    });
    expect(await installations.getOperation(w.owner, committed.operation.id)).toMatchObject({
      phase: 'superseded'
    });
  } finally {
    vi.restoreAllMocks();
    await host?.dispose();
    outside.emitDestroy();
    await w.close();
  }
});

it.each(['catalog', 'intake'] as const)(
  'consumes retained external skill bytes after scan expiry and publisher shutdown, but honors %s security revocation',
  async (boundary) => {
    const w = await externalWorld();
    let host: publication.SkillInstallationHost | undefined;
    try {
      const queued = await w.service.submit(w.actor, w.input('Keep the installed instruction.'));
      await w.service.runOnce();
      const done = await w.service.detail(w.owner, queued.id);
      expect(done.status).toBe('published');
      const source = done.components[0]!;
      const skills = new SkillService(
        await openSqliteSkillStore(w.db!),
        undefined,
        undefined,
        publication.externalSkillPackageAccess(w.catalog, w.service.source, async () => ({
          owner: w.owner,
          scope: w.actor.scope
        }))
      );
      const principal = {
        kind: 'local-owner' as const,
        ownerId: w.owner.id,
        deviceId: newEntityId(),
        scope: w.actor.scope,
        proof: {
          kind: 'loopback' as const,
          channel: 'loopback' as const,
          verifiedAt: new Date().toISOString()
        }
      };
      const installations = await openSqliteAppStoreInstallations(w.db!);
      const native = new publication.SkillPublicationSource(
        w.catalog,
        skills,
        new SkillPublicationService(skills, await openSqliteSkillPublicationStore(w.db!)),
        { authorize: async () => false, owner: async () => null }
      );
      const target = {
        kind: 'local-device' as const,
        host: 'desktop' as const,
        hostId: principal.deviceId
      };
      const incarnation = newEntityId();
      host = new publication.SkillInstallationHost(w.catalog, installations, native, {
        owner: w.owner,
        target,
        tenantId: w.actor.scope.tenantId,
        externalSource: new publication.ExternalSkillPublicationSource(
          w.catalog,
          w.service.source,
          skills,
          async () => principal
        ),
        authorize: async (p) => p.subject.id === w.actor.scope.userId,
        probe: async () => ({ service: skills, incarnation })
      });
      const plan = await installations.createPlan(
        w.owner,
        {
          itemId: source.itemId!,
          versionId: source.versionId!,
          host: 'desktop',
          versionPolicy: 'fixed',
          configuration: []
        },
        target
      );
      const installed = await installations.commit(w.owner, plan.id, 'retained');
      await host.tick();
      const execution = {
        tenantId: w.actor.scope.tenantId,
        workspaceId: w.actor.scope.tenantId,
        subject: { kind: 'user' as const, id: w.actor.scope.userId },
        source: 'trusted-local' as const,
        delegatedBy: null,
        localOwnerAuthentication: {
          kind: 'local-owner' as const,
          ownerId: w.owner.id,
          deviceId: target.hostId,
          proof: principal.proof
        }
      };
      const pin = await host.resolveInstallation(execution, installed.installation.id);
      w.setNow(Date.now() + 365 * 24 * 60 * 60 * 1000);
      await expect(
        w.service.source.readPublishedPackage(w.owner, source.itemId!, source.versionId!)
      ).rejects.toThrow();
      const item = (await w.catalog.getItem(w.owner, source.itemId!))!;
      await w.catalog.withdraw(w.owner, item.id, item.head.revision);
      await w.service.dispose();
      // A later scan generation is management state, not a replacement for the accepted receipt.
      await w.state.change(queued.id, (job) => {
        job.state.generation += 1;
        job.state.status = 'scanning';
        job.state.attemptId = newEntityId();
      });
      const publishRead = vi
        .spyOn(w.service.source, 'readPublishedPackage')
        .mockRejectedValue(new Error('publisher offline'));
      await expect(host.assertInstallation(execution, pin)).resolves.toBeUndefined();
      expect(
        (await host.resolveInstallation(execution, installed.installation.id)).revisionId
      ).toBe(pin.revisionId);
      expect(
        (await skills.readOnly().readInstruction(w.actor.scope.tenantId, pin.revisionId)).text
      ).toContain('Keep the installed instruction.');
      expect(publishRead).not.toHaveBeenCalled();
      const withdrawn = (await w.catalog.getItem(w.owner, item.id))!;
      if (boundary === 'catalog')
        await w.catalog.revokeVersion(w.owner, item.id, source.versionId!, withdrawn.head.revision);
      else
        await w.state.change(queued.id, (job) => {
          job.revokedAt = new Date().toISOString();
        });
      await expect(host.assertInstallation(execution, pin)).rejects.toThrow();
      await expect(
        skills.readOnly().readInstruction(w.actor.scope.tenantId, pin.revisionId)
      ).rejects.toThrow();
    } finally {
      vi.restoreAllMocks();
      await host?.dispose();
      await w.close();
    }
  }
);
