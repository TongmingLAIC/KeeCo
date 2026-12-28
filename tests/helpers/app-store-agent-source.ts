import { testHost, testScope, testReceipt } from './app-store-preparation.js';
import { expect, it, vi } from 'vitest';
import { newEntityId } from '@keeco/ids';
import {
  AgentAuthoringService,
  NativeAgentBuildService,
  AgentAdmissionService,
  CandidateConfigurationService,
  AgentLifecycleService,
  ConstructionService,
  type AgentPlatformStore
} from '@keeco/agent-platform';
import {
  AppStoreManagementService,
  type AppStoreCatalog,
  type AppStoreInstallations
} from '@keeco/plugin-platform/resources';
import { AgentPublicationSource } from '../../packages/plugins/dist/modules/agents/publication.js';
import { FeishuCalendarSource } from '../../packages/plugins/dist/modules/feishu/calendar-source.js';
import { seedAgentSource } from './agent-source-evidence.js';

export function agentStoreSourceContract(
  make: () => Promise<{
    store: AgentPlatformStore;
    catalog: AppStoreCatalog;
    installations: AppStoreInstallations;
    failPublication(enabled: boolean): Promise<void>;
    close(): Promise<void>;
  }>
) {
  async function world() {
    const fixture = await make();
    const { store, catalog, installations } = fixture;
    const { scope, agent, author } = await seedAgentSource(store);
    const owner = { kind: 'account' as const, id: scope.userId };
    const principal = {
      kind: 'account' as const,
      accountId: owner.id,
      scope,
      proof: { kind: 'session' as const, sessionId: newEntityId() }
    };
    let allowed = true;
    const source = new AgentPublicationSource(catalog, store, {
      authorize: async (p, resource) =>
        allowed &&
        p.kind === 'account' &&
        p.accountId === owner.id &&
        p.scope.userId === resource.createdBy,
      owner: async (creation, resource) =>
        resource.tenantId === scope.tenantId && creation.scope.userId === resource.createdBy
          ? creation.creator
          : null
    });
    const lifecycle = new AgentLifecycleService(store);
    const admission = new AgentAdmissionService(
      store,
      new CandidateConfigurationService(store),
      async (actor, resource) => actor.userId === resource.createdBy
    );
    async function release() {
      const draft = (await store.getDraft(scope.tenantId, agent.id))!;
      const { candidate } = await new NativeAgentBuildService(
        store,
        async (actor, resource) => actor.userId === resource.createdBy
      ).build(scope, { agentId: agent.id, expectedDraftVersion: draft.version });
      const result = await admission.requestAdmission(scope, {
        agentId: agent.id,
        candidateId: candidate.id
      });
      expect(result.decision.outcome).toBe('approved');
      return {
        candidate,
        decision: result.decision,
        ...(await lifecycle.publishRelease({
          tenantId: scope.tenantId,
          agentId: agent.id,
          revisionId: result.revision!.id,
          channel: 'stable',
          actor: scope.userId
        }))
      };
    }
    async function edit(text: string) {
      const draft = (await store.getDraft(scope.tenantId, agent.id))!;
      return author.updateDraft({
        tenantId: scope.tenantId,
        agentId: agent.id,
        actor: scope.userId,
        expectedVersion: draft.version,
        spec: { ...draft.spec, instructions: { system: text } }
      });
    }
    return {
      ...fixture,
      scope,
      agent,
      author,
      owner,
      principal,
      source,
      lifecycle,
      admission,
      release,
      edit,
      deny() {
        allowed = false;
      },
      management: new AppStoreManagementService(catalog, installations, {
        source
      })
    };
  }
  it('keeps the original v1 Agent source readable after withdrawal without a Skill resolver', async () => {
    const w = await world();
    try {
      const original = await w.release();
      const published = await w.source.publish({
        owner: w.owner,
        principal: w.principal,
        release: original.release,
        visibility: 'owner'
      });
      const ready = await w.source.resolvePublished(
        w.owner,
        published.item.id,
        published.version.id
      );
      expect(published.version.manifest.schemaVersion).toBe(1);
      await w.catalog.withdraw(w.owner, published.item.id, published.item.head.revision);
      await expect(
        w.source.resolvePublished(w.owner, published.item.id, published.version.id)
      ).rejects.toMatchObject({ code: 'app_store_unpublished' });
      const retained = await w.source.resolveInstalled(
        w.owner,
        published.item.id,
        published.version.id
      );
      expect(retained.release.id).toBe(original.release.id);
      expect(retained.artifact).toEqual(ready.artifact);
      expect(retained.dependencyBindings).toEqual([]);
      expect(retained.artifactDigest).toBe(published.version.artifactDigest);
    } finally {
      await w.close();
    }
  });
  for (const action of ['withdraw', 'revoke'] as const) {
    it(`recovers a fresh developer release after ${action}, without reviving stale intents or old receipts`, async () => {
      const w = await world();
      try {
        const first = await w.release();
        const before = await w.source.publish({
          principal: w.principal,
          owner: w.owner,
          release: first.release,
          visibility: 'owner'
        });
        await w.edit('Unaccepted before control change');
        const stale = await w.release();
        await w.failPublication(true);
        await expect(
          w.source.publish({
            principal: w.principal,
            owner: w.owner,
            release: stale.release,
            visibility: 'owner'
          })
        ).rejects.toThrow();
        await w.failPublication(false);
        const controlled =
          action === 'withdraw'
            ? await w.management.withdraw(w.owner, before.item.id, before.item.head.revision)
            : await w.management.revoke(
                w.owner,
                before.item.id,
                before.version.id,
                before.item.head.revision
              );
        await expect(
          w.source.publish({
            principal: w.principal,
            owner: w.owner,
            release: stale.release,
            visibility: 'owner'
          })
        ).rejects.toThrow();
        expect(
          await w.source.publish({
            principal: w.principal,
            owner: w.owner,
            release: first.release,
            visibility: 'owner'
          })
        ).toEqual(before);
        expect((await w.catalog.getItem(w.owner, before.item.id))!.head).toEqual(controlled.head);
        await w.edit('Fresh explicitly authorized recovery');
        const fresh = await w.release();
        const recovered = await w.source.publish({
          principal: w.principal,
          owner: w.owner,
          release: fresh.release,
          visibility: 'public'
        });
        expect(recovered.item.id).toBe(before.item.id);
        expect(recovered.version.id).not.toBe(before.version.id);
        expect(recovered.item.head.revision).toBe(controlled.head.revision + 1);
        expect(recovered.item.visibility).toBe('public');
        expect(
          (await w.catalog.getVersion(w.owner, before.item.id, before.version.id))!.revokedAt !==
            null
        ).toBe(action === 'revoke');
        expect(
          await w.catalog.getVersion(
            { kind: 'account', id: newEntityId() },
            before.item.id,
            before.version.id
          )
        ).toBeNull();
        expect(
          await w.source.publish({
            principal: w.principal,
            owner: w.owner,
            release: first.release,
            visibility: 'owner'
          })
        ).toEqual(before);
        await expect(
          w.source.publish({
            principal: w.principal,
            owner: w.owner,
            release: stale.release,
            visibility: 'owner'
          })
        ).rejects.toThrow();
        expect((await w.catalog.getItem(w.owner, before.item.id))!.head).toEqual(
          recovered.item.head
        );
      } finally {
        await w.failPublication(false);
        await w.close();
      }
    });
  }
  it('fences recovery against a control change after reservation, including a caller supplying the new CAS revision', async () => {
    const w = await world();
    try {
      const first = await w.release();
      const before = await w.source.publish({
        principal: w.principal,
        owner: w.owner,
        release: first.release,
        visibility: 'owner'
      });
      const withdrawn = await w.management.withdraw(
        w.owner,
        before.item.id,
        before.item.head.revision
      );
      await w.edit('Recovery races a later control operation');
      const fresh = await w.release();
      const input = {
        principal: w.principal,
        owner: w.owner,
        release: fresh.release,
        visibility: 'public' as const
      };
      const write = w.catalog.publishAdmitted.bind(w.catalog);
      let attempt: Parameters<AppStoreCatalog['publishAdmitted']> | undefined;
      const overlap = vi
        .spyOn(w.catalog, 'publishAdmitted')
        .mockImplementationOnce(async (...args) => {
          attempt = args;
          await w.management.withdraw(w.owner, before.item.id, withdrawn.head.revision);
          return write(...args);
        });
      await expect(w.source.publish(input)).rejects.toMatchObject({
        code: 'app_store_revision_conflict'
      });
      overlap.mockRestore();
      const current = (await w.catalog.getItem(w.owner, before.item.id))!;
      expect(current.head).toEqual({ versionId: null, revision: withdrawn.head.revision + 1 });
      expect(current.visibility).toBe('owner');
      expect(
        await w.catalog.getAdmission(w.owner, before.item.id, current.head.revision)
      ).toBeNull();
      const source = (await w.catalog.getSource(w.owner, before.item.id, attempt![2]))!;
      expect(source.publicationHead).toEqual(withdrawn.head);
      // The actual adapter checks the persisted intent; a fresh numeric CAS cannot launder it.
      await expect(
        write(
          attempt![0],
          attempt![1],
          attempt![2],
          current.head.revision,
          attempt![4],
          attempt![5]
        )
      ).rejects.toMatchObject({ code: 'app_store_revision_conflict' });
      await expect(w.source.publish(input)).rejects.toMatchObject({
        code: 'app_store_revision_conflict'
      });
      expect(
        await w.catalog.getItem({ kind: 'account', id: newEntityId() }, before.item.id)
      ).toBeNull();
    } finally {
      vi.restoreAllMocks();
      await w.close();
    }
  });
  it('checks the observed head atomically before reserving a fresh recovery intent', async () => {
    const w = await world();
    try {
      const first = await w.release();
      const before = await w.source.publish({
        principal: w.principal,
        owner: w.owner,
        release: first.release,
        visibility: 'owner'
      });
      const withdrawn = await w.management.withdraw(
        w.owner,
        before.item.id,
        before.item.head.revision
      );
      await w.edit('Recovery observed an earlier empty head');
      const fresh = await w.release();
      const reserve = w.catalog.reserveSource.bind(w.catalog);
      vi.spyOn(w.catalog, 'reserveSource').mockImplementationOnce(async (...args) => {
        await w.management.withdraw(w.owner, before.item.id, withdrawn.head.revision);
        return reserve(...args);
      });
      await expect(
        w.source.publish({
          principal: w.principal,
          owner: w.owner,
          release: fresh.release,
          visibility: 'public'
        })
      ).rejects.toMatchObject({ code: 'app_store_revision_conflict' });
      expect(await w.catalog.listVersions(w.owner, before.item.id)).toHaveLength(1);
    } finally {
      vi.restoreAllMocks();
      await w.close();
    }
  });
  it('does not turn recovery into an ownership, authoring or incoming-source revocation bypass', async () => {
    const w = await world();
    try {
      const first = await w.release();
      const before = await w.source.publish({
        principal: w.principal,
        owner: w.owner,
        release: first.release,
        visibility: 'owner'
      });
      await w.management.withdraw(w.owner, before.item.id, before.item.head.revision);
      await w.edit('Incoming recovery requires live source');
      const fresh = await w.release();
      const input = {
        principal: w.principal,
        owner: w.owner,
        release: fresh.release,
        visibility: 'public' as const
      };
      await expect(
        w.source.publish({ ...input, owner: { kind: 'account', id: newEntityId() } })
      ).rejects.toThrow('发布不能转移来源所有权。');
      await w.lifecycle.revokeRelease({
        tenantId: w.scope.tenantId,
        releaseId: fresh.release.id,
        reasonCode: 'incoming-source-revoked',
        actor: w.scope.userId
      });
      await expect(w.source.publish(input)).rejects.toThrow('已被撤销');
      await w.edit('Current publisher authority is separate');
      const authorizedSource = await w.release();
      w.deny();
      await expect(
        w.source.publish({ ...input, release: authorizedSource.release })
      ).rejects.toThrow('编写权限');
      expect((await w.catalog.getItem(w.owner, before.item.id))!.head.versionId).toBeNull();
      expect(await w.catalog.listVersions(w.owner, before.item.id)).toHaveLength(1);
    } finally {
      await w.close();
    }
  });
  it('cannot reclassify withdrawn native infrastructure as a recoverable developer source', async () => {
    const w = await world();
    try {
      const native = await new FeishuCalendarSource(w.catalog).ensure(w.owner);
      const source = (await w.catalog.getSource(w.owner, native.item.id, native.version.id))!;
      const withdrawn = await w.catalog.withdraw(
        w.owner,
        native.item.id,
        native.item.head.revision
      );
      const { itemId: _item, versionId: _version, ...definition } = source;
      await expect(
        w.catalog.reserveSource(w.owner, {
          ...definition,
          schemaVersion: 2,
          sourceClass: 'developer-tool',
          publicationHead: withdrawn.head,
          revision: 'attempted-class-change',
          predecessor: null,
          version: {
            ...definition.version,
            label: 'attempted-class-change',
            manifest: { ...definition.version.manifest, systemEssential: false }
          }
        })
      ).rejects.toMatchObject({ code: 'app_store_source_drift' });
      expect((await w.catalog.getItem(w.owner, native.item.id))!.head).toEqual(withdrawn.head);
      expect(await w.catalog.hasNativeProvenance(w.owner, native.item.id)).toBe(true);
    } finally {
      await w.close();
    }
  });
  it('keeps exact old provenance and receipt after private-to-public upgrade, with no private version exposure', async () => {
    const w = await world();
    try {
      const first = await w.release();
      const privateReceipt = await w.source.publish({
        principal: w.principal,
        owner: w.owner,
        release: first.release,
        visibility: 'owner'
      });
      await w.edit('Updated public release');
      const second = await w.release();
      const publicReceipt = await w.source.publish({
        principal: w.principal,
        owner: w.owner,
        release: second.release,
        visibility: 'public'
      });
      expect(publicReceipt.item.id).toBe(privateReceipt.item.id);
      const other = { kind: 'account' as const, id: newEntityId() };
      expect(
        await w.catalog.getVersion(other, privateReceipt.item.id, privateReceipt.version.id)
      ).toBeNull();
      expect(
        await w.catalog.getVersion(other, publicReceipt.item.id, publicReceipt.version.id)
      ).toEqual(publicReceipt.version);
      const plan = {
        itemId: publicReceipt.item.id,
        versionId: privateReceipt.version.id,
        host: 'desktop' as const,
        versionPolicy: 'fixed' as const,
        configuration: []
      };
      await expect(w.installations.createPlan(other, plan, testHost)).rejects.toThrow();
      await expect(w.management.createPlan(other, plan, testHost)).rejects.toThrow();
      await w.management.createPlan(
        other,
        { ...plan, versionId: publicReceipt.version.id },
        testHost
      );
      expect(
        await w.source.publish({
          principal: w.principal,
          owner: w.owner,
          release: first.release,
          visibility: 'owner'
        })
      ).toEqual(privateReceipt);
      expect((await w.catalog.getItem(w.owner, publicReceipt.item.id))!.head).toEqual(
        publicReceipt.item.head
      );
      await expect(
        w.source.publish({
          principal: w.principal,
          owner: w.owner,
          release: first.release,
          visibility: 'public'
        })
      ).rejects.toMatchObject({ code: 'app_store_idempotency_conflict' });
      // New process service still reads the durable receipt; no mutable draft reconstruction.
      const restarted = new AgentPublicationSource(w.catalog, w.store, {
        authorize: async () => true,
        owner: async (creation) => creation.creator
      });
      expect(
        await restarted.publish({
          principal: w.principal,
          owner: w.owner,
          release: first.release,
          visibility: 'owner'
        })
      ).toEqual(privateReceipt);
    } finally {
      await w.close();
    }
  });
  it('concurrent identical publication intents reuse one source, version and accepted head', async () => {
    const w = await world();
    try {
      const built = await w.release();
      const input = {
        principal: w.principal,
        owner: w.owner,
        release: built.release,
        visibility: 'owner' as const
      };
      const receipts = await Promise.all([w.source.publish(input), w.source.publish(input)]);
      expect(receipts[1]).toEqual(receipts[0]);
      expect(receipts[0]!.item.head.revision).toBe(1);
    } finally {
      await w.close();
    }
  });
  it('keeps public scope private until proof/head commit and recovers the same interrupted version', async () => {
    const w = await world();
    try {
      const first = await w.release();
      const before = await w.source.publish({
        principal: w.principal,
        owner: w.owner,
        release: first.release,
        visibility: 'owner'
      });
      await w.edit('Public candidate after private head');
      const second = await w.release();
      await w.failPublication(true);
      await expect(
        w.source.publish({
          principal: w.principal,
          owner: w.owner,
          release: second.release,
          visibility: 'public'
        })
      ).rejects.toThrow();
      const current = (await w.catalog.getItem(w.owner, before.item.id))!;
      expect(current).toEqual(before.item);
      const other = { kind: 'account' as const, id: newEntityId() };
      expect(await w.catalog.getItem(other, before.item.id)).toBeNull();
      const versions = await w.catalog.listVersions(w.owner, before.item.id);
      expect(versions).toHaveLength(2);
      const reserved = versions.find((version) => version.id !== before.version.id)!;
      expect(await w.catalog.getAdmission(w.owner, before.item.id, 2)).toBeNull();
      await w.failPublication(false);
      const retry = await w.source.publish({
        principal: w.principal,
        owner: w.owner,
        release: second.release,
        visibility: 'public'
      });
      expect(retry.version.id).toBe(reserved.id);
      expect(retry.item.id).toBe(before.item.id);
      expect(retry.item.visibility).toBe('public');
      expect(await w.catalog.getVersion(other, before.item.id, before.version.id)).toBeNull();
    } finally {
      await w.failPublication(false);
      await w.close();
    }
  });
  it('does not launder imported construction through native compilation or a later draft edit', async () => {
    const w = await world();
    try {
      const clean = await w.release();
      const draft = (await w.store.getDraft(w.scope.tenantId, w.agent.id))!;
      const construction = new ConstructionService(w.store, { coordinator: { dispatch() {} } });
      const { run } = await construction.startConstruction(w.scope, {
        agentId: w.agent.id,
        expectedDraftVersion: draft.version,
        idempotencyKey: 'imported-source',
        source: {
          kind: 'template',
          version: 'template/v1',
          template: { revisionDigest: `sha256:${'e'.repeat(64)}`, spec: draft.spec }
        }
      });
      await construction.executeConstruction(w.scope.tenantId, run.id);
      await w.edit('User edited imported content');
      const imported = await w.release();
      await expect(
        w.source.publish({
          principal: w.principal,
          owner: w.owner,
          release: imported.release,
          visibility: 'owner'
        })
      ).rejects.toThrow('外部来源校验');
      const accepted = await w.source.publish({
        principal: w.principal,
        owner: w.owner,
        release: clean.release,
        visibility: 'owner'
      });
      expect(
        (await w.catalog.getAdmission(w.owner, accepted.item.id, 1))?.evidence.scan
      ).toBeNull();
      expect(
        JSON.parse(
          (await w.catalog.getSource(w.owner, accepted.item.id, accepted.version.id))!.artifact
        ).source.source.constructions
      ).toEqual([]);
    } finally {
      await w.close();
    }
  });
  it('does not revive an interrupted older candidate after another release advances the head', async () => {
    const w = await world();
    try {
      const first = await w.release();
      await w.source.publish({
        principal: w.principal,
        owner: w.owner,
        release: first.release,
        visibility: 'owner'
      });
      await w.edit('Interrupted second release');
      const second = await w.release();
      await w.failPublication(true);
      await expect(
        w.source.publish({
          principal: w.principal,
          owner: w.owner,
          release: second.release,
          visibility: 'owner'
        })
      ).rejects.toThrow();
      await w.failPublication(false);
      await w.edit('Third release advances the head');
      const third = await w.release();
      const current = await w.source.publish({
        principal: w.principal,
        owner: w.owner,
        release: third.release,
        visibility: 'owner'
      });
      await expect(
        w.source.publish({
          principal: w.principal,
          owner: w.owner,
          release: second.release,
          visibility: 'owner'
        })
      ).rejects.toMatchObject({ code: 'app_store_revision_conflict' });
      expect((await w.catalog.getItem(w.owner, current.item.id))!.head).toEqual(current.item.head);
    } finally {
      await w.failPublication(false);
      await w.close();
    }
  });
  it('checks current authoring authority separately from creator evidence and rejects crossowner/public export', async () => {
    const w = await world();
    try {
      const { release } = await w.release();
      await expect(
        w.source.publish({
          principal: w.principal,
          owner: { kind: 'enterprise', id: newEntityId() },
          release,
          visibility: 'public'
        })
      ).rejects.toThrow('发布不能转移来源所有权。');
      await expect(
        w.source.publish({
          principal: { ...w.principal, accountId: newEntityId() },
          owner: w.owner,
          release,
          visibility: 'owner'
        })
      ).rejects.toThrow('编写权限');
      w.deny();
      await expect(
        w.source.publish({ principal: w.principal, owner: w.owner, release, visibility: 'owner' })
      ).rejects.toThrow('编写权限');
      expect(
        (await w.catalog.listItems(w.owner, 'agent')).filter((item) => item.owner.id === w.owner.id)
      ).toEqual([]);
    } finally {
      await w.close();
    }
  });
  it('rejects fresh work after exact decision revoke and preserves accepted commit/release replies', async () => {
    const w = await world();
    try {
      const built = await w.release();
      const receipt = await w.source.publish({
        principal: w.principal,
        owner: w.owner,
        release: built.release,
        visibility: 'owner'
      });
      const input = {
        itemId: receipt.item.id,
        versionId: receipt.version.id,
        host: 'desktop' as const,
        versionPolicy: 'fixed' as const,
        configuration: []
      };
      const plan = await w.management.createPlan(w.owner, input, testHost);
      const committed = await w.management.commit(w.owner, plan.id, 'accepted-before-revocation');
      await w.admission.revoke(w.scope, {
        agentId: w.agent.id,
        candidateId: built.candidate.id,
        decisionId: built.decision.id
      });
      expect(await w.management.commit(w.owner, plan.id, 'accepted-before-revocation')).toEqual(
        committed
      );
      await expect(
        w.management.commit(w.owner, plan.id, 'fresh-after-revocation')
      ).rejects.toThrow();
      await expect(w.management.createPlan(w.owner, input, testHost)).rejects.toThrow();
      await expect(
        w.source.revalidate(w.owner, [{ itemId: receipt.item.id, versionId: receipt.version.id }])
      ).rejects.toThrow('已被撤销');
      expect(
        await w.source.publish({
          principal: w.principal,
          owner: w.owner,
          release: built.release,
          visibility: 'owner'
        })
      ).toEqual(receipt);
      await w.management.withdraw(w.owner, receipt.item.id, receipt.item.head.revision);
      expect(
        await w.source.publish({
          principal: w.principal,
          owner: w.owner,
          release: built.release,
          visibility: 'owner'
        })
      ).toEqual(receipt);
      expect((await w.catalog.getItem(w.owner, receipt.item.id))!.head.versionId).toBeNull();
    } finally {
      await w.close();
    }
  });
  it('fails closed for legacy missing creation history and excludes personal-use audience', async () => {
    const w = await world();
    try {
      const built = await w.release();
      const { release } = await w.lifecycle.publishRelease({
        tenantId: w.scope.tenantId,
        agentId: w.agent.id,
        revisionId: built.release.revisionId,
        actor: w.scope.userId,
        channel: 'stable',
        audience: 'personal'
      });
      await expect(
        w.source.publish({ principal: w.principal, owner: w.owner, release, visibility: 'owner' })
      ).rejects.toThrow('explicit store release');
      const legacy = await new AgentAuthoringService(w.store).createAgent({
        tenantId: w.scope.tenantId,
        actor: w.scope.userId,
        name: 'Historical'
      });
      await expect(
        w.source.authorizeResource(w.principal, w.scope.tenantId, legacy.agent.id, w.owner)
      ).rejects.toThrow('migration');
      await expect(
        w.source.authorizeResource(w.principal, w.scope.tenantId, newEntityId(), w.owner)
      ).rejects.toThrow('migration');
    } finally {
      await w.close();
    }
  });
  it('refuses an unaccepted release when revocation predates the publication request', async () => {
    const w = await world();
    try {
      const built = await w.release();
      await w.lifecycle.revokeRelease({
        tenantId: w.scope.tenantId,
        releaseId: built.release.id,
        reasonCode: 'before-publication',
        actor: w.scope.userId
      });
      await expect(
        w.source.publish({
          principal: w.principal,
          owner: w.owner,
          release: built.release,
          visibility: 'owner'
        })
      ).rejects.toThrow('已被撤销');
      expect(
        (await w.catalog.listItems(w.owner, 'agent')).filter((item) => item.owner.id === w.owner.id)
      ).toEqual([]);
    } finally {
      await w.close();
    }
  });
  it('retains an exact effective foreign installation after withdrawal, but not after source revocation', async () => {
    const w = await world();
    try {
      const built = await w.release();
      const receipt = await w.source.publish({
        principal: w.principal,
        owner: w.owner,
        release: built.release,
        visibility: 'public'
      });
      const consumer = { kind: 'account' as const, id: newEntityId() };
      const input = {
        itemId: receipt.item.id,
        versionId: receipt.version.id,
        host: 'desktop' as const,
        versionPolicy: 'fixed' as const,
        configuration: []
      };
      const plan = await w.management.createPlan(consumer, input, testHost);
      const committed = await w.management.commit(consumer, plan.id, 'foreign-install');
      let claim = (await w.installations.claimPreparation(
        30000,
        await testScope(w.installations, consumer)
      ))!;
      while (claim.id !== committed.operation.id) {
        await w.installations.failPreparation(
          claim.id,
          claim.attempt,
          'isolated_prior_test',
          await testScope(w.installations, consumer)
        );
        claim = (await w.installations.claimPreparation(
          30000,
          await testScope(w.installations, consumer)
        ))!;
      }
      // Persistence protocol exercise only; this does not assert actual host preparation.
      expect(
        await w.installations.completePreparation(
          claim.id,
          claim.attempt,
          testReceipt(claim, {
            kind: 'content',
            reference: receipt.version.artifactDigest
          }),
          await testScope(w.installations, consumer)
        )
      ).toBe(true);
      await w.management.withdraw(w.owner, receipt.item.id, receipt.item.head.revision);
      await expect(w.management.createPlan(consumer, input, testHost)).resolves.toMatchObject({
        requiresPublishedHead: false
      });
      const disabled = await w.management.control(consumer, committed.installation.id, {
        action: 'disable',
        expectedRevision: committed.installation.controlRevision,
        idempotencyKey: 'disable-before-revoke'
      });
      await w.lifecycle.revokeRelease({
        tenantId: w.scope.tenantId,
        releaseId: built.release.id,
        reasonCode: 'source-revoked',
        actor: w.scope.userId
      });
      await expect(w.management.createPlan(consumer, input, testHost)).rejects.toThrow('已被撤销');
      await expect(
        w.management.control(consumer, committed.installation.id, {
          action: 'enable',
          expectedRevision: disabled.installation.controlRevision,
          idempotencyKey: 'enable-after-revoke'
        })
      ).rejects.toThrow('已被撤销');
      expect(await w.management.commit(consumer, plan.id, 'foreign-install')).toEqual(committed);
    } finally {
      await w.close();
    }
  });
  it('exposes the overlapping domain-revoke/store-publication boundary without granting new acquisition', async () => {
    const w = await world();
    try {
      const built = await w.release();
      const write = w.catalog.publishAdmitted.bind(w.catalog);
      const overlap = vi
        .spyOn(w.catalog, 'publishAdmitted')
        .mockImplementationOnce(async (...args) => {
          // The real verifier already finished. Schedule a real domain write before the real catalog write.
          await w.lifecycle.revokeRelease({
            tenantId: w.scope.tenantId,
            releaseId: built.release.id,
            reasonCode: 'concurrent-revoke',
            actor: w.scope.userId
          });
          return write(...args);
        });
      const receipt = await w.source.publish({
        principal: w.principal,
        owner: w.owner,
        release: built.release,
        visibility: 'owner'
      });
      overlap.mockRestore();
      expect(receipt.item.head.versionId).toBe(receipt.version.id);
      await expect(
        w.management.createPlan(
          w.owner,
          {
            itemId: receipt.item.id,
            versionId: receipt.version.id,
            host: 'desktop',
            versionPolicy: 'fixed',
            configuration: []
          },
          testHost
        )
      ).rejects.toThrow('已被撤销');
      await expect(
        w.source.revalidate(w.owner, [{ itemId: receipt.item.id, versionId: receipt.version.id }])
      ).rejects.toThrow('已被撤销');
    } finally {
      vi.restoreAllMocks();
      await w.close();
    }
  });
}
