import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { newEntityId } from '@keeco/ids';
import { SqliteDatabase } from '@keeco/storage';
import { SkillService, openSqliteSkillStore, SkillPublicationService } from '@keeco/skills';
import {
  openSqliteAppStoreCatalog,
  openSqliteAppStoreInstallations
} from '@keeco/plugin-platform/resources';
import {
  ExecutionBindingAuthority,
  buildExecutionBinding,
  type ExecutionPrincipal
} from '@keeco/agent-runtime';
import { skillAuthorityOf } from '@keeco/execution-plane';
import { SkillPublicationSource } from '../packages/plugins/dist/modules/skills/publication.js';
import { SkillInstallationHost } from '../packages/plugins/dist/modules/skills/installation-host.js';
import { openSqliteSkillPublicationStore } from './helpers/local-stores.js';

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), 'keeco-native-skill-host-'));
  const db = await SqliteDatabase.open(join(root, 'isolated.sqlite'));
  const catalog = await openSqliteAppStoreCatalog(db),
    installations = await openSqliteAppStoreInstallations(db);
  const service = new SkillService(await openSqliteSkillStore(db));
  const publications = new SkillPublicationService(
    service,
    await openSqliteSkillPublicationStore(db)
  );
  const owner = { kind: 'local-owner' as const, id: newEntityId() },
    tenantId = newEntityId(),
    userId = newEntityId();
  const target = { kind: 'local-device' as const, host: 'desktop' as const, hostId: newEntityId() };
  const proof = {
    kind: 'loopback' as const,
    channel: 'trusted-host' as const,
    verifiedAt: new Date().toISOString()
  };
  const principal = {
    kind: 'local-owner' as const,
    ownerId: owner.id,
    deviceId: target.hostId,
    scope: { tenantId, userId },
    proof
  };
  const executionPrincipal: ExecutionPrincipal = {
    tenantId,
    workspaceId: tenantId,
    subject: { kind: 'user', id: userId },
    source: 'trusted-local',
    delegatedBy: null,
    localOwnerAuthentication: {
      kind: 'local-owner',
      ownerId: owner.id,
      deviceId: target.hostId,
      proof
    }
  };
  const source = new SkillPublicationSource(catalog, service, publications, {
    authorize: async (p) => p.kind === 'local-owner' && p.ownerId === owner.id,
    owner: async (creation) => creation.creator
  });
  let incarnation = newEntityId();
  const host = new SkillInstallationHost(catalog, installations, source, {
    owner,
    target,
    tenantId,
    authorize: async (p) => p.subject.id === userId && !p.accountAuthentication && !p.peerAccess,
    probe: async () => ({ service, incarnation })
  });
  const skill = await service.createNativeFromInstruction(principal, {
    tenantId,
    actor: userId,
    name: 'Review',
    instruction: 'Read the original exact instruction.'
  });
  const publish = (revisionId: string, key: string) =>
    source.publish({
      principal,
      owner,
      tenantId,
      revisionId,
      idempotencyKey: key,
      visibility: 'owner'
    });
  const receipt = await publish(skill.latestRevisionId!, 'first');
  const input = {
    itemId: receipt.item.id,
    versionId: receipt.version.id,
    host: 'desktop' as const,
    versionPolicy: 'fixed' as const,
    configuration: []
  };
  const prepare = async (versionId = receipt.version.id) => {
    await host.requireSupported(owner, { ...input, versionId }, target);
    const plan = await installations.createPlan(owner, { ...input, versionId }, target);
    const committed = await installations.commit(owner, plan.id, plan.id);
    await host.tick();
    return committed.installation.id;
  };
  const authority = new ExecutionBindingAuthority({
    account: null,
    services: null,
    agents: null,
    model: null,
    plugins: null,
    targets: [],
    scope: { tenantId, workspaceId: tenantId },
    skills: skillAuthorityOf(service, host)
  });
  const binding = async (id: string) =>
    buildExecutionBinding({
      agent: null,
      principal: executionPrincipal,
      skills: [await host.resolveInstallation(executionPrincipal, id)],
      model: null,
      tools: [],
      budget: { maxCalls: 4, maxAttemptsPerCall: 2, runDeadlineMs: 60_000 },
      targetRequirements: { networkPolicy: null, deploymentTarget: null, sandboxProvider: null },
      compilerVersion: 'execution-binding-compiler/v1'
    });
  return {
    root,
    db,
    catalog,
    installations,
    service,
    source,
    host,
    skill,
    owner,
    principal,
    executionPrincipal,
    tenantId,
    userId,
    target,
    input,
    receipt,
    publish,
    prepare,
    authority,
    binding,
    restart: () => {
      incarnation = newEntityId();
    },
    close: async () => {
      await host.dispose();
      source.dispose();
      await db.close();
      await rm(root, { recursive: true, force: true });
    }
  };
}

it.each(['disable', 'uninstall', 'source', 'catalog-revoke', 'dispose'] as const)(
  'prepares actual native SkillService bytes and refuses installed consumption after %s',
  async (boundary) => {
    const f = await fixture();
    try {
      const plan = await f.installations.createPlan(f.owner, f.input, f.target);
      const pending = await f.installations.commit(f.owner, plan.id, 'pending');
      await expect(f.host.resolveSelection(f.owner, pending.installation.id)).rejects.toThrow();
      await f.host.tick();
      const binding = await f.binding(pending.installation.id);
      expect(await f.host.resolveSelection(f.owner, pending.installation.id)).toEqual({
        skillId: f.skill.id,
        revisionId: f.skill.latestRevisionId,
        storeInstallationId: pending.installation.id,
        storeInstallationRevisionId: binding.skills[0]!.storeInstallation!.installationRevisionId
      });
      expect(await f.authority.instructionsFor(binding)).toMatchObject({
        ok: true,
        instructions: [{ text: 'Read the original exact instruction.' }]
      });
      await expect(
        f.host.resolveInstallation(
          {
            ...f.executionPrincipal,
            localOwnerAuthentication: {
              ...f.executionPrincipal.localOwnerAuthentication!,
              ownerId: newEntityId()
            }
          },
          pending.installation.id
        )
      ).rejects.toThrow();
      if (boundary === 'disable' || boundary === 'uninstall') {
        const current = (await f.installations.get(f.owner, pending.installation.id))!;
        await f.installations.control(f.owner, current.id, {
          action: boundary,
          expectedRevision: current.controlRevision,
          idempotencyKey: boundary
        });
      } else if (boundary === 'source') {
        await f.service.revokeRevision({
          tenantId: f.tenantId,
          revisionId: f.skill.latestRevisionId!,
          actor: f.userId,
          reasonCode: 'withdrawn'
        });
      } else if (boundary === 'catalog-revoke') {
        const item = (await f.catalog.getItem(f.owner, f.receipt.item.id))!;
        await f.catalog.revokeVersion(f.owner, item.id, f.receipt.version.id, item.head.revision);
      } else await f.host.dispose();
      expect(await f.authority.instructionsFor(binding)).toMatchObject({
        ok: false,
        reason: 'skill_revoked'
      });
      if (boundary === 'disable' || boundary === 'uninstall') {
        await f.host.tick();
        expect(
          (
            await f.installations.getOperation(
              f.owner,
              (await f.installations.get(f.owner, pending.installation.id))!.operationId
            )
          )?.phase
        ).toBe('succeeded');
      }
    } finally {
      await f.close();
    }
  }
);

it('keeps accepted instruction bytes across updates, re-prepares after restart, and still rejects revoked old sources', async () => {
  const f = await fixture();
  try {
    const id = await f.prepare(),
      old = await f.binding(id);
    const first = await f.service.getRevision(f.tenantId, f.skill.latestRevisionId!);
    const next = await f.service.publishNativeRevision(f.principal, {
      tenantId: f.tenantId,
      skillId: f.skill.id,
      actor: f.userId,
      manifest: {
        ...(first.manifest as object),
        instructionTemplate: 'Read the updated instruction.'
      } as never
    });
    const published = await f.publish(next.revision.id, 'second');
    expect(await f.prepare(published.version.id)).toBe(id);
    const current = await f.binding(id);
    expect(current.skills[0]!.revisionId).toBe(next.revision.id);
    const originalRevision = old.skills[0]!.storeInstallation!.installationRevisionId;
    expect(
      await f.host.resolveInstallation(f.executionPrincipal, id, f.skill.id, originalRevision)
    ).toMatchObject({
      revisionId: first.id,
      storeInstallation: { installationRevisionId: originalRevision }
    });
    const follow = await f.installations.createPlan(
      f.owner,
      {
        ...f.input,
        versionId: published.version.id,
        versionPolicy: 'follow-installed'
      },
      f.target
    );
    await f.installations.commit(f.owner, follow.id, follow.id);
    await f.host.tick();
    expect(await f.host.resolveSelection(f.owner, id)).not.toHaveProperty(
      'storeInstallationRevisionId'
    );
    expect(
      await f.host.resolveInstallation(f.executionPrincipal, id, f.skill.id, originalRevision)
    ).toMatchObject({ revisionId: next.revision.id });
    expect(await f.authority.instructionsFor(old)).toMatchObject({
      ok: true,
      instructions: [{ text: 'Read the original exact instruction.' }]
    });
    expect(await f.authority.instructionsFor(current)).toMatchObject({
      ok: true,
      instructions: [{ text: 'Read the updated instruction.' }]
    });
    f.restart();
    expect(await f.authority.instructionsFor(old)).toMatchObject({ ok: false });
    await f.host.tick();
    expect(await f.authority.instructionsFor(old)).toMatchObject({ ok: true });
    await f.service.revokeRevision({
      tenantId: f.tenantId,
      revisionId: first.id,
      actor: f.userId,
      reasonCode: 'withdrawn'
    });
    expect(await f.authority.instructionsFor(old)).toMatchObject({
      ok: false,
      reason: 'skill_revoked'
    });
  } finally {
    await f.close();
  }
});

it('reads the installation list once per preparation scan while retaining actual admission', async () => {
  const f = await fixture();
  try {
    const installed = await f.prepare();
    const list = vi.spyOn(f.installations, 'list');
    await f.host.tick();
    expect(list).toHaveBeenCalledTimes(1);
    list.mockRestore();
    expect(await f.host.resolveInstallation(f.executionPrincipal, installed)).toMatchObject({
      storeInstallation: { installationId: installed }
    });
  } finally {
    await f.close();
  }
});

it('selects only the installed revision and isolates existing bindings from pending, failed and revoked updates', async () => {
  const f = await fixture();
  try {
    const id = await f.prepare();
    const old = await f.binding(id);
    const first = await f.service.getRevision(f.tenantId, f.skill.latestRevisionId!);
    const next = await f.service.publishNativeRevision(f.principal, {
      tenantId: f.tenantId,
      skillId: f.skill.id,
      actor: f.userId,
      manifest: {
        ...(first.manifest as object),
        instructionTemplate: 'New installed bytes.'
      } as never
    });
    const published = await f.publish(next.revision.id, 'candidate');
    expect((await f.binding(id)).skills[0]!.revisionId).toBe(first.id);
    const plan = await f.installations.createPlan(
      f.owner,
      { ...f.input, versionId: published.version.id },
      f.target
    );
    await f.installations.commit(f.owner, plan.id, 'pending-update');
    expect((await f.binding(id)).skills[0]!.revisionId).toBe(first.id);
    expect(await f.authority.instructionsFor(old)).toMatchObject({ ok: true });
    const preparation = vi
      .spyOn(f.host, 'requireSupported')
      .mockRejectedValueOnce(new Error('candidate unavailable'));
    await f.host.tick();
    preparation.mockRestore();
    expect((await f.binding(id)).skills[0]!.revisionId).toBe(first.id);
    expect(await f.authority.instructionsFor(old)).toMatchObject({ ok: true });
    const failed = (await f.installations.get(f.owner, id))!;
    expect((await f.installations.getOperation(f.owner, failed.operationId))?.phase).toBe('failed');
    await f.installations.retry(f.owner, failed.operationId);
    await f.host.tick();
    expect((await f.binding(id)).skills[0]!.revisionId).toBe(next.revision.id);
    const item = (await f.catalog.getItem(f.owner, published.item.id))!;
    await f.catalog.revokeVersion(f.owner, item.id, published.version.id, item.head.revision);
    await expect(f.binding(id)).rejects.toThrow();
    expect(await f.authority.instructionsFor(old)).toMatchObject({
      ok: true,
      instructions: [{ text: 'Read the original exact instruction.' }]
    });
    await expect(
      f.host.assertInstallation(f.executionPrincipal, {
        ...old.skills[0]!,
        storeInstallation: {
          ...old.skills[0]!.storeInstallation!,
          installationRevisionId: newEntityId()
        }
      })
    ).rejects.toThrow();
  } finally {
    await f.close();
  }
});

it('reads installed bytes without publication services and still observes current authorization', async () => {
  const f = await fixture();
  try {
    const id = await f.prepare();
    const binding = await f.binding(id);
    f.source.dispose();
    const verify = vi.spyOn(f.source, 'verify').mockRejectedValue(new Error('market offline'));
    const published = vi
      .spyOn(f.catalog, 'isVersionPublished')
      .mockRejectedValue(new Error('market offline'));
    expect(await f.authority.instructionsFor(binding)).toMatchObject({ ok: true });
    expect((await f.binding(id)).skills[0]!.revisionId).toBe(binding.skills[0]!.revisionId);
    expect(verify).not.toHaveBeenCalled();
    expect(published).not.toHaveBeenCalled();
    f.restart();
    await f.host.tick();
    expect(await f.authority.instructionsFor(binding)).toMatchObject({ ok: true });
    const installation = (await f.installations.get(f.owner, id))!;
    await f.installations.control(f.owner, id, {
      action: 'disable',
      expectedRevision: installation.controlRevision,
      idempotencyKey: 'disable-offline'
    });
    expect(await f.authority.instructionsFor(binding)).toMatchObject({
      ok: false,
      reason: 'skill_revoked'
    });
  } finally {
    vi.restoreAllMocks();
    await f.close();
  }
});

it('publishes a native skill composition on the same item with immutable contained versions', async () => {
  const f = await fixture();
  try {
    const child = await f.service.createNativeFromInstruction(f.principal, {
      tenantId: f.tenantId,
      actor: f.userId,
      name: 'Second',
      instruction: 'Read the second exact instruction.'
    });
    const childPublication = await f.source.publish({
      principal: f.principal,
      owner: f.owner,
      tenantId: f.tenantId,
      revisionId: child.latestRevisionId!,
      idempotencyKey: 'child',
      visibility: 'owner'
    });
    const input = {
      principal: f.principal,
      owner: f.owner,
      tenantId: f.tenantId,
      revisionId: f.skill.latestRevisionId!,
      idempotencyKey: 'composition',
      visibility: 'owner' as const,
      composition: {
        contains: [
          {
            key: 'second',
            itemId: childPublication.item.id,
            versionId: childPublication.version.id
          }
        ]
      }
    };
    const before = JSON.stringify(
      await f.catalog.getVersion(f.owner, f.receipt.item.id, f.receipt.version.id)
    );
    const composed = await f.source.publish(input);
    expect(composed.item.id).toBe(f.receipt.item.id);
    expect(composed.version.manifest).toMatchObject({
      schemaVersion: 2,
      application: { position: 'standalone', display: 'application' },
      composition: {
        provides: [{ key: 'primary', kind: 'skill' }],
        contains: input.composition.contains
      }
    });
    expect(await f.source.publish(input)).toEqual(composed);
    expect(
      JSON.stringify(await f.catalog.getVersion(f.owner, f.receipt.item.id, f.receipt.version.id))
    ).toBe(before);
    const changed = {
      ...input,
      composition: { contains: [{ ...input.composition.contains[0]!, key: 'renamed' }] }
    };
    await expect(f.source.publish(changed)).rejects.toMatchObject({
      code: 'app_store_idempotency_conflict'
    });
    await f.host.requireSupported(
      f.owner,
      { ...f.input, versionId: composed.version.id },
      f.target
    );
    const plan = await f.installations.createPlan(
      f.owner,
      { ...f.input, versionId: composed.version.id },
      f.target
    );
    expect(plan.graph.map((node) => node.itemId)).toEqual([
      f.receipt.item.id,
      childPublication.item.id
    ]);
    const pending = await f.installations.commit(f.owner, plan.id, 'composed-install');
    await f.host.tick();
    expect((await f.installations.get(f.owner, pending.installation.id))?.realizationState).toBe(
      'ready'
    );
    const selections = await f.host.resolveSelections(f.owner, pending.installation.id);
    const selectedRevision = (await f.installations.get(f.owner, pending.installation.id))!
      .effectiveRevisionId;
    expect(selections).toEqual([
      {
        skillId: f.skill.id,
        revisionId: f.skill.latestRevisionId,
        storeInstallationId: pending.installation.id,
        storeInstallationRevisionId: selectedRevision
      },
      {
        skillId: child.id,
        revisionId: child.latestRevisionId,
        storeInstallationId: pending.installation.id,
        storeInstallationRevisionId: selectedRevision
      }
    ]);
    const pins = await Promise.all(
      selections.map((selection) =>
        f.host.resolveInstallation(
          f.executionPrincipal,
          selection.storeInstallationId,
          selection.skillId
        )
      )
    );
    expect(pins.map((pin) => pin.storeInstallation?.itemId)).toEqual([
      f.receipt.item.id,
      childPublication.item.id
    ]);
    const binding = buildExecutionBinding({
      agent: null,
      principal: f.executionPrincipal,
      skills: pins,
      model: null,
      tools: [],
      budget: { maxCalls: 4, maxAttemptsPerCall: 2, runDeadlineMs: 60000 },
      targetRequirements: { networkPolicy: null, deploymentTarget: null, sandboxProvider: null },
      compilerVersion: 'execution-binding-compiler/v1'
    });
    expect(await f.authority.instructionsFor(binding)).toMatchObject({
      ok: true,
      instructions: [
        { text: 'Read the original exact instruction.' },
        { text: 'Read the second exact instruction.' }
      ]
    });
    const firstChild = await f.service.getRevision(f.tenantId, child.latestRevisionId!);
    const changedChild = await f.service.publishNativeRevision(f.principal, {
      tenantId: f.tenantId,
      skillId: child.id,
      actor: f.userId,
      manifest: {
        ...(firstChild.manifest as object),
        instructionTemplate: 'Updated second instruction.'
      } as never
    });
    const childUpdate = await f.publish(changedChild.revision.id, 'child-update');
    const update = await f.source.publish({
      ...input,
      idempotencyKey: 'composition-update',
      composition: {
        contains: [
          { key: 'second', itemId: childUpdate.item.id, versionId: childUpdate.version.id }
        ]
      }
    });
    const updatedPlan = await f.installations.createPlan(
      f.owner,
      {
        ...f.input,
        installationId: pending.installation.id,
        versionId: update.version.id
      },
      f.target
    );
    await f.installations.commit(f.owner, updatedPlan.id, 'composition-update-install');
    expect(await f.host.resolveSelections(f.owner, pending.installation.id)).toEqual(selections);
    await f.host.tick();
    const updatedSelections = await f.host.resolveSelections(f.owner, pending.installation.id);
    expect(updatedSelections[1]?.revisionId).toBe(changedChild.revision.id);
    expect(await f.authority.instructionsFor(binding)).toMatchObject({
      ok: true,
      instructions: [
        { text: 'Read the original exact instruction.' },
        { text: 'Read the second exact instruction.' }
      ]
    });
    f.source.dispose();
    f.restart();
    await expect(f.host.resolveSelections(f.owner, pending.installation.id)).rejects.toThrow();
    await f.host.tick();
    expect(await f.host.resolveSelections(f.owner, pending.installation.id)).toEqual(
      updatedSelections.map((selection) => ({
        ...selection,
        storeInstallationRevisionId: expect.any(String)
      }))
    );
    for (const selection of updatedSelections)
      expect(
        await f.host.resolveInstallation(
          f.executionPrincipal,
          pending.installation.id,
          selection.skillId,
          selection.storeInstallationRevisionId
        )
      ).toMatchObject({
        revisionId: selection.revisionId,
        storeInstallation: { installationRevisionId: selection.storeInstallationRevisionId }
      });
    expect(await f.authority.instructionsFor(binding)).toMatchObject({ ok: true });
    await f.service.revokeRevision({
      tenantId: f.tenantId,
      revisionId: changedChild.revision.id,
      actor: f.userId,
      reasonCode: 'withdrawn'
    });
    await expect(f.host.resolveSelections(f.owner, pending.installation.id)).rejects.toThrow();
    expect(await f.authority.instructionsFor(binding)).toMatchObject({ ok: true });
    const current = (await f.installations.get(f.owner, pending.installation.id))!;
    await f.installations.control(f.owner, current.id, {
      action: 'uninstall',
      expectedRevision: current.controlRevision,
      idempotencyKey: 'composed-uninstall'
    });
    await f.host.tick();
    expect((await f.installations.get(f.owner, current.id))?.realizationState).toBe('uninstalled');
    expect(await f.authority.instructionsFor(binding)).toMatchObject({
      ok: false,
      reason: 'skill_revoked'
    });
    expect((await f.service.readInstruction(f.tenantId, child.latestRevisionId!)).text).toBe(
      'Read the second exact instruction.'
    );
  } finally {
    await f.close();
  }
});

it.each(['renewal', 'receipt-write'] as const)(
  'does not replace the effective revision when a composed native source changes at %s',
  async (boundary) => {
    const f = await fixture();
    try {
      const id = await f.prepare();
      const effective = (await f.installations.get(f.owner, id))!.effectiveRevisionId;
      const child = await f.service.createNativeFromInstruction(f.principal, {
        tenantId: f.tenantId,
        actor: f.userId,
        name: 'Fenced child',
        instruction: 'Original child.'
      });
      const included = await f.publish(child.latestRevisionId!, 'fenced-child');
      const composed = await f.source.publish({
        principal: f.principal,
        owner: f.owner,
        tenantId: f.tenantId,
        revisionId: f.skill.latestRevisionId!,
        idempotencyKey: 'fenced-composition',
        visibility: 'owner',
        composition: {
          contains: [{ key: 'child', itemId: included.item.id, versionId: included.version.id }]
        }
      });
      const plan = await f.installations.createPlan(
        f.owner,
        { ...f.input, installationId: id, versionId: composed.version.id },
        f.target
      );
      await f.installations.commit(f.owner, plan.id, 'fenced-update');
      let changed = false;
      if (boundary === 'renewal') {
        const renew = f.installations.renewPreparation.bind(f.installations);
        vi.spyOn(f.installations, 'renewPreparation').mockImplementation(async (...args) => {
          if (!changed) {
            changed = true;
            await f.service.revokeRevision({
              tenantId: f.tenantId,
              revisionId: child.latestRevisionId!,
              actor: f.userId,
              reasonCode: 'withdrawn'
            });
          }
          return renew(...args);
        });
      } else {
        // A write inside the original completion transaction must also roll back
        // readiness, its receipt, and the source mutation together.
        await f.db
          .query(`CREATE TRIGGER change_skill_at_receipt BEFORE INSERT ON plugin_resource_install_receipts
          BEGIN UPDATE skill_owner_state SET revision=revision+1; END`);
      }
      await f.host.tick();
      if (boundary === 'renewal') expect(changed).toBe(true);
      const current = (await f.installations.get(f.owner, id))!;
      expect(current.effectiveRevisionId).toBe(effective);
      expect((await f.installations.getOperation(f.owner, current.operationId))?.phase).toBe(
        'failed'
      );
      expect(await f.authority.instructionsFor(await f.binding(id))).toMatchObject({ ok: true });
    } finally {
      vi.restoreAllMocks();
      await f.close();
    }
  }
);
