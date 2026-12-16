import { expect, it } from 'vitest';
import { newEntityId } from '@keeco/ids';
import {
  AgentAuthoringService,
  NativeAgentBuildService,
  ConstructionService,
  readCandidateSourceChain,
  type AgentPlatformStore
} from '@keeco/agent-platform';
import { seedAgentSource } from './agent-source-evidence.js';

export async function seedDerivation(store: AgentPlatformStore) {
  const { scope, agent } = await seedAgentSource(store);
  const builder = new NativeAgentBuildService(store, async () => true);
  const { candidate } = await builder.build(scope, { agentId: agent.id, expectedDraftVersion: 1 });
  const actor = { ...scope, userId: newEntityId() };
  const principal = {
    kind: 'account' as const,
    accountId: actor.userId,
    scope: actor,
    proof: { kind: 'session' as const, sessionId: newEntityId() }
  };
  // Tenant-wide display-name uniqueness: the derived draft carries its own
  // name instead of the upstream's — the upstream spec otherwise stays verbatim.
  const sourceSpec = (await store.getDraft(scope.tenantId, agent.id))!.spec;
  const input = {
    tenantId: scope.tenantId,
    actor: actor.userId,
    name: 'Derivative',
    spec: { ...sourceSpec, metadata: { ...sourceSpec.metadata, name: 'Derivative' } },
    sourceCandidate: { id: candidate.id, digest: candidate.candidateDigest }
  };
  const author = new AgentAuthoringService(
    store,
    () => new Date(),
    async (who, resource) =>
      who.kind === 'account' &&
      who.accountId === actor.userId &&
      resource.tenantId === scope.tenantId
  );
  // Each derivative in one tenant needs its own display name under the
  // tenant-wide uniqueness rule; nextInput() hands out the next free one.
  let derivativeCount = 0;
  const nextInput = (): typeof input => {
    derivativeCount += 1;
    const name = derivativeCount === 1 ? 'Derivative' : `Derivative ${derivativeCount}`;
    const spec = structuredClone(input.spec);
    return {
      ...structuredClone(input),
      name,
      spec: { ...spec, metadata: { ...spec.metadata, name } }
    };
  };
  return { scope, agent, candidate, actor, principal, input, nextInput, author, builder };
}

export function agentDerivationContract(make: () => Promise<AgentPlatformStore>) {
  it('pins another creator without transferring their ownership and resolves transitive sources', async () => {
    const store = await make(),
      h = await seedDerivation(store);
    const first = await h.author.createAgent(h.nextInput(), h.principal);
    const draft = (await store.getDraft(h.scope.tenantId, first.agent.id))!;
    expect(draft.sourceEvidence?.derivations).toEqual([
      {
        agentId: h.agent.id,
        candidateId: h.candidate.id,
        candidateDigest: h.candidate.candidateDigest
      }
    ]);
    expect((await store.getCreationEvidence(h.scope.tenantId, first.agent.id))?.creator.id).toBe(
      h.actor.userId
    );
    expect((await store.getCreationEvidence(h.scope.tenantId, h.agent.id))?.creator.id).toBe(
      h.scope.userId
    );
    const built = await h.builder.build(h.actor, {
      agentId: first.agent.id,
      expectedDraftVersion: 1
    });
    const second = await h.author.createAgent(
      {
        ...h.nextInput(),
        sourceCandidate: { id: built.candidate.id, digest: built.candidate.candidateDigest }
      },
      h.principal
    );
    const child = await h.builder.build(h.actor, {
      agentId: second.agent.id,
      expectedDraftVersion: 1
    });
    const chain = await readCandidateSourceChain(store, h.scope.tenantId, child.candidate.id);
    expect(chain.upstream.map((node) => node.candidateId)).toEqual([
      built.candidate.id,
      h.candidate.id
    ]);
    expect(chain.upstream.map((node) => node.creation?.creator.id)).toEqual([
      h.actor.userId,
      h.scope.userId
    ]);
  });

  it('preserves the upstream through edits and subsequent imported construction', async () => {
    const store = await make(),
      h = await seedDerivation(store);
    const created = await h.author.createAgent(h.input, h.principal);
    const draft = (await store.getDraft(h.scope.tenantId, created.agent.id))!;
    const edited = await h.author.updateDraft({
      tenantId: h.scope.tenantId,
      agentId: created.agent.id,
      actor: h.actor.userId,
      expectedVersion: 1,
      spec: draft.spec,
      avatarRef: '/derived.svg'
    });
    const construction = new ConstructionService(store, { coordinator: { dispatch() {} } });
    const { run } = await construction.startConstruction(h.actor, {
      agentId: created.agent.id,
      expectedDraftVersion: edited.version,
      idempotencyKey: 'derived-import',
      source: {
        kind: 'template',
        version: 'template/v1',
        template: {
          revisionDigest: `sha256:${'a'.repeat(64)}`,
          spec: edited.spec
        }
      }
    });
    await construction.executeConstruction(h.scope.tenantId, run.id);
    const final = (await store.getDraft(h.scope.tenantId, created.agent.id))!;
    expect(final.sourceEvidence?.derivations).toEqual(draft.sourceEvidence?.derivations);
    expect(final.sourceEvidence?.constructions).toHaveLength(1);
    const built = await h.builder.build(h.actor, {
      agentId: created.agent.id,
      expectedDraftVersion: final.version
    });
    expect(
      (await readCandidateSourceChain(store, h.scope.tenantId, built.candidate.id)).upstream[0]
        ?.candidateId
    ).toBe(h.candidate.id);
    await expect(
      Promise.resolve().then(() =>
        store.saveDraft(
          {
            ...final,
            version: final.version + 1,
            sourceEvidence: { ...final.sourceEvidence!, derivations: undefined }
          },
          final.version
        )
      )
    ).rejects.toThrow();
  });

  it('denies missing, revoked and cross-scope authorization without leaving a new agent', async () => {
    const store = await make(),
      h = await seedDerivation(store);
    const before = await store.listAgents(h.scope.tenantId);
    await expect(
      new AgentAuthoringService(store).createAgent(h.input, h.principal)
    ).rejects.toMatchObject({ code: 'agent_derivation_forbidden' });
    await expect(h.author.createAgent(h.input)).rejects.toMatchObject({
      code: 'agent_derivation_forbidden'
    });
    let calls = 0;
    const revoked = new AgentAuthoringService(
      store,
      () => new Date(),
      async () => ++calls === 1
    );
    await expect(revoked.createAgent(h.input, h.principal)).rejects.toMatchObject({
      code: 'agent_derivation_forbidden'
    });
    const foreign = await seedDerivation(store);
    await expect(
      h.author.createAgent(
        { ...h.input, sourceCandidate: foreign.input.sourceCandidate },
        h.principal
      )
    ).rejects.toMatchObject({ code: 'agent_derivation_forbidden' });
    await expect(
      h.author.createAgent(
        {
          ...h.input,
          sourceCandidate: { ...h.input.sourceCandidate, digest: `sha256:${'f'.repeat(64)}` }
        },
        h.principal
      )
    ).rejects.toThrow();
    expect(await store.listAgents(h.scope.tenantId)).toEqual(before);
  });

  it('binds idempotency to the upstream and rechecks authority on retries', async () => {
    const store = await make(),
      h = await seedDerivation(store);
    const input = { ...h.input, idempotencyKey: 'derived-create' };
    const first = await h.author.createAgent(input, h.principal);
    expect(await h.author.createAgent(input, h.principal)).toEqual({
      agent: await store.getAgent(h.scope.tenantId, first.agent.id),
      replayed: true
    });
    const { sourceCandidate: _source, ...without } = input;
    await expect(h.author.createAgent(without, h.principal)).rejects.toMatchObject({
      code: 'agent_idempotency_conflict'
    });
    await expect(
      new AgentAuthoringService(
        store,
        () => new Date(),
        async () => false
      ).createAgent(input, h.principal)
    ).rejects.toMatchObject({ code: 'agent_derivation_forbidden' });
    const built = await h.builder.build(h.actor, {
      agentId: first.agent.id,
      expectedDraftVersion: 1
    });
    await expect(
      h.author.createAgent(
        {
          ...input,
          sourceCandidate: { id: built.candidate.id, digest: built.candidate.candidateDigest }
        },
        h.principal
      )
    ).rejects.toMatchObject({ code: 'agent_idempotency_conflict' });
  });
}
