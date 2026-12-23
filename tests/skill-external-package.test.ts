import { itWithExternalScanner as it } from './helpers/real-external-scanner.js';
import { expect, vi } from 'vitest';
import { SkillService, openSqliteSkillStore, SkillPublicationService } from '@keeco/skills';
import * as publication from '@keeco/plugins/composition/bindings/skill.publication';
import { ExecutionBindingAuthority, buildExecutionBinding } from '@keeco/agent-runtime';
import { skillAuthorityOf } from '@keeco/execution-plane';
import { openSqliteAppStoreInstallations } from '@keeco/plugin-platform/resources';
import { newEntityId } from '@keeco/ids';
import { externalWorld } from './helpers/external-publication-world.js';
import { openSqliteSkillPublicationStore } from './helpers/local-stores.js';

it('imports the full scanned encrypted package idempotently and reads its original relative references after reopening', async () => {
  const w = await externalWorld();
  let host: publication.SkillInstallationHost | undefined;
  try {
    const input = w.input('Summarize the supplied text using [notes](notes.md).');
    input.files.push({
      path: 'skills/summary/notes.md',
      content: Buffer.from('Keep the original meaning.')
    });
    input.files.push({
      path: 'skills/review/SKILL.md',
      content: Buffer.from(
        '---\nname: review\ndescription: Review text\n---\nReview supplied text.\n'
      )
    });
    input.components.push({
      ...input.components[0]!,
      entryPath: 'skills/review/SKILL.md',
      name: 'Review'
    });
    const queued = await w.service.submit(w.actor, input);
    await w.service.runOnce();
    const done = await w.service.detail(w.owner, queued.id);
    expect(done.status).toBe('published');
    const component = done.components[0]!;
    const raw = await w.service.source.readPublishedPackage(
      w.owner,
      component.itemId!,
      component.versionId!
    );
    const source = {
      schemaVersion: 1 as const,
      owner: w.owner,
      itemId: component.itemId!,
      versionId: component.versionId!,
      intakeId: raw.intakeId,
      entryPath: raw.entryPath,
      inventoryDigest: raw.inventoryDigest,
      sourceEvidenceDigest: raw.sourceEvidenceDigest,
      artifactDigest: raw.artifactDigest
    };
    const port = publication.externalSkillPackageAccess(w.catalog, w.service.source, async () => ({
      owner: w.owner,
      scope: w.actor.scope
    }));
    const open = async () =>
      new SkillService(await openSqliteSkillStore(w.db!), undefined, undefined, port);
    const skills = await open();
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
    const pins = new SkillPublicationService(skills, await openSqliteSkillPublicationStore(w.db!));
    const native = new publication.SkillPublicationSource(w.catalog, skills, pins, {
      authorize: async () => false,
      owner: async () => null
    });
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
    const planInput = {
      itemId: source.itemId,
      versionId: source.versionId,
      host: 'desktop' as const,
      versionPolicy: 'fixed' as const,
      configuration: []
    };
    await host.requireSupported(w.owner, planInput, target);
    expect(await skills.listSkills(w.actor.scope.tenantId)).toEqual([]);
    const plan = await installations.createPlan(w.owner, planInput, target);
    const committed = await installations.commit(w.owner, plan.id, plan.id);
    const imported = vi.spyOn(skills, 'importExternalRevision');
    await host.tick();
    const prepared = await imported.mock.results[0]!.value;
    expect(prepared.skill.latestRevisionId).toBe(prepared.revision.id);
    imported.mockRestore();
    expect(
      await installations.getOperation(w.owner, committed.installation.operationId)
    ).toMatchObject({ phase: 'succeeded', errorCode: null });
    expect(await installations.get(w.owner, committed.installation.id)).toMatchObject({
      realizationState: 'ready'
    });
    const selection = await host.resolveSelection(w.owner, committed.installation.id);
    const first = await skills.importExternalRevision(principal, source);
    expect(selection).toMatchObject({
      skillId: first.skill.id,
      revisionId: first.revision.id,
      storeInstallationId: committed.installation.id
    });
    const executionPrincipal = {
      tenantId: w.actor.scope.tenantId,
      workspaceId: w.actor.scope.tenantId,
      subject: { kind: 'user' as const, id: w.actor.scope.userId },
      source: 'trusted-local' as const,
      delegatedBy: null,
      localOwnerAuthentication: {
        kind: 'local-owner' as const,
        ownerId: principal.ownerId,
        deviceId: principal.deviceId,
        proof: principal.proof
      }
    };
    const authority = new ExecutionBindingAuthority({
      account: null,
      services: null,
      agents: null,
      model: null,
      plugins: null,
      targets: [],
      scope: { tenantId: w.actor.scope.tenantId, workspaceId: w.actor.scope.tenantId },
      skills: skillAuthorityOf(skills, host)
    });
    const pin = await host.resolveInstallation(executionPrincipal, committed.installation.id);
    const bind = (selected: typeof pin) =>
      buildExecutionBinding({
        agent: null,
        principal: executionPrincipal,
        skills: [selected],
        model: null,
        tools: [],
        budget: { maxCalls: 4, maxAttemptsPerCall: 2, runDeadlineMs: 60000 },
        targetRequirements: { networkPolicy: null, deploymentTarget: null, sandboxProvider: null },
        compilerVersion: 'execution-binding-compiler/v1'
      });
    const binding = bind(pin);
    expect(await authority.instructionsFor(binding)).toMatchObject({
      ok: true,
      instructions: [
        { text: input.files.find((f) => f.path === source.entryPath)!.content.toString() }
      ]
    });
    const { storeInstallation: _installation, ...unbound } = pin;
    expect(await authority.instructionsFor(bind(unbound))).toMatchObject({ ok: false });
    expect(
      await authority.instructionsFor(
        bind({
          ...pin,
          storeInstallation: { ...pin.storeInstallation!, installationId: newEntityId() }
        })
      )
    ).toMatchObject({ ok: false });
    const again = await skills.importExternalRevision(principal, source);
    expect(again.revision.id).toBe(first.revision.id);
    expect(again.skill.latestRevisionId).toBe(first.revision.id);
    const access = vi
      .spyOn(port, 'authorize')
      .mockResolvedValueOnce(true)
      .mockResolvedValueOnce(false);
    await expect(skills.importExternalRevision(principal, source)).rejects.toMatchObject({
      code: 'skill_forbidden'
    });
    access.mockRestore();
    const reopened = await open();
    const instruction = await reopened.readInstruction(w.actor.scope.tenantId, first.revision.id);
    expect(instruction.text).toBe(
      input.files.find((f) => f.path === source.entryPath)!.content.toString()
    );
    expect(
      (
        await reopened.readInstruction(w.actor.scope.tenantId, first.revision.id, {
          path: 'notes.md'
        })
      ).text
    ).toBe('Keep the original meaning.');
    expect(
      (
        await reopened.readInstruction(w.actor.scope.tenantId, first.revision.id, {
          path: 'references/package/plugin.json'
        })
      ).text
    ).toBe(input.files[0]!.content.toString());
    expect((first.revision.manifest as { assets: unknown[] }).assets).toHaveLength(
      input.files.length
    );
    const state = JSON.stringify(
      await Promise.all(
        ['skills', 'skill_revisions', 'skill_drafts'].map(
          async (table) =>
            (
              await w.db!.query(`SELECT * FROM ${table} WHERE tenant_id=?`, [
                w.actor.scope.tenantId
              ])
            ).rows
        )
      )
    );
    expect(String(state)).not.toContain('Keep the original meaning.');
    expect(String(state)).not.toContain('Summarize the supplied text using');
    const adapter = skillAuthorityOf(reopened);
    expect(await adapter.getInstruction(w.actor.scope.tenantId, first.revision.id)).toMatchObject({
      sourceTrust: 'external'
    });
    await expect(
      skills.importExternalRevision({ ...principal, ownerId: newEntityId() }, source)
    ).rejects.toMatchObject({ code: 'skill_forbidden' });
    await expect(
      reopened.readInstruction(w.actor.scope.tenantId, first.revision.id, {
        signal: AbortSignal.abort()
      })
    ).rejects.toMatchObject({ code: 'skill_read_canceled' });
    const canceled = new AbortController();
    const openReader = w.artifacts.openReader.bind(w.artifacts);
    let readSignal: AbortSignal | undefined;
    const close = vi.fn();
    const openSpy = vi.spyOn(w.artifacts, 'openReader').mockImplementationOnce(async (...args) => {
      readSignal = args[2]?.signal;
      const opened = await openReader(...args);
      const originalClose = opened.reader.close.bind(opened.reader);
      opened.reader.close = async () => {
        close();
        await originalClose();
      };
      canceled.abort();
      return opened;
    });
    await expect(
      reopened.readInstruction(w.actor.scope.tenantId, first.revision.id, {
        signal: canceled.signal
      })
    ).rejects.toMatchObject({ code: 'skill_read_canceled' });
    await vi.waitFor(() => expect(close).toHaveBeenCalledOnce());
    expect(readSignal?.aborted).toBe(true);
    openSpy.mockRestore();
    await expect(
      reopened.readInstruction(w.actor.scope.tenantId, first.revision.id, { path: '../outside.md' })
    ).rejects.toMatchObject({ code: 'skill_bytes_missing' });
    let finish!: () => void;
    const hold = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const delayed = new SkillService(await openSqliteSkillStore(w.db!), undefined, undefined, {
      ...port,
      read: async (...args) => {
        await hold;
        return port.read(...args);
      }
    });
    await expect(
      delayed.readInstruction(w.actor.scope.tenantId, first.revision.id, { deadlineMs: 10 })
    ).rejects.toMatchObject({ code: 'skill_read_timeout' });
    finish();
    await w.service.control(w.owner, done.id, 'revoke');
    expect(await authority.instructionsFor(binding)).toMatchObject({ ok: false });
    await expect(
      reopened.readInstruction(w.actor.scope.tenantId, first.revision.id)
    ).rejects.toThrow();
    await expect(skills.importExternalRevision(principal, source)).rejects.toThrow();
  } finally {
    await host?.dispose();
    await w.close();
  }
}, 60000);
