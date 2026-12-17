import { afterEach, describe, expect, it } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SqliteDatabase } from '@keeco/storage';
import {
  AgentAuthoringService,
  InMemoryAgentPlatformStore,
  readCandidateSourceChain,
  authorityDigest,
  openSqliteAgentPlatformStore
} from '@keeco/agent-platform';
import { newEntityId } from '@keeco/ids';
import { agentDerivationContract, seedDerivation } from './helpers/agent-derivation-source.js';
const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});
describe('derivation in memory', () =>
  agentDerivationContract(async () => new InMemoryAgentPlatformStore()));
describe('derivation in isolated SQLite', () =>
  agentDerivationContract(async () => {
    const root = await mkdtemp(join(tmpdir(), 'keeco-derivation-'));
    cleanup.push(() => rm(root, { recursive: true, force: true }));
    const db = await SqliteDatabase.open(join(root, 'data.sqlite'));
    cleanup.push(() => db.close());
    return openSqliteAgentPlatformStore(db);
  }));
it('preserves missing upstream history instead of upgrading a historical candidate to a new origin', async () => {
  const store = new InMemoryAgentPlatformStore(),
    h = await seedDerivation(store);
  const { sourceEvidence: _proof, ...body } = h.candidate;
  const legacy = {
    ...body,
    id: newEntityId(),
    candidateDigest: authorityDigest(body.behaviorDigest)
  };
  await store.insertCandidate(legacy);
  const result = await h.author.createAgent(
    { ...h.nextInput(), sourceCandidate: { id: legacy.id, digest: legacy.candidateDigest } },
    h.principal
  );
  const built = await h.builder.build(h.actor, {
    agentId: result.agent.id,
    expectedDraftVersion: 1
  });
  const chain = await readCandidateSourceChain(store, h.scope.tenantId, built.candidate.id);
  expect(chain.creation?.creator.id).toBe(h.actor.userId);
  expect(chain.upstream[0]?.evidence).toBeNull();
  expect(chain.upstream[0]?.creation).toBeNull();
  const maps = structuredClone(store.snapshot());
  const candidates = new Map(maps.candidates);
  for (const [key, value] of candidates)
    if ((value as { id: string }).id === legacy.id) candidates.delete(key);
  store.restore({ ...maps, candidates });
  await expect(
    readCandidateSourceChain(store, h.scope.tenantId, built.candidate.id)
  ).rejects.toThrow();
});
it('resolves the same upstream after SQLite close and reopen', async () => {
  const root = await mkdtemp(join(tmpdir(), 'keeco-derivation-reopen-'));
  cleanup.push(() => rm(root, { recursive: true, force: true }));
  const path = join(root, 'data.sqlite');
  let db = await SqliteDatabase.open(path);
  cleanup.push(() => db.close());
  const store = await openSqliteAgentPlatformStore(db),
    h = await seedDerivation(store);
  const result = await h.author.createAgent(h.input, h.principal);
  const built = await h.builder.build(h.actor, {
    agentId: result.agent.id,
    expectedDraftVersion: 1
  });
  const expected = await readCandidateSourceChain(store, h.scope.tenantId, built.candidate.id);
  await db.close();
  db = await SqliteDatabase.open(path);
  expect(
    await readCandidateSourceChain(
      await openSqliteAgentPlatformStore(db),
      h.scope.tenantId,
      built.candidate.id
    )
  ).toEqual(expected);
});

it('refuses an additional ancestor before persisting a lineage beyond the traversal bound', async () => {
  const store = new InMemoryAgentPlatformStore(),
    h = await seedDerivation(store);
  let sourceCandidate = h.input.sourceCandidate;
  for (let level = 1; level <= 32; level++) {
    const created = await h.author.createAgent({ ...h.nextInput(), sourceCandidate }, h.principal);
    const built = await h.builder.build(h.actor, {
      agentId: created.agent.id,
      expectedDraftVersion: 1
    });
    sourceCandidate = { id: built.candidate.id, digest: built.candidate.candidateDigest };
  }
  expect(
    (await readCandidateSourceChain(store, h.scope.tenantId, sourceCandidate.id)).maxDepth
  ).toBe(32);
  const before = (await store.listAgents(h.scope.tenantId, { limit: 200 })).length;
  await expect(
    h.author.createAgent({ ...h.input, sourceCandidate }, h.principal)
  ).rejects.toMatchObject({ code: 'agent_source_evidence_invalid' });
  expect((await store.listAgents(h.scope.tenantId, { limit: 200 })).length).toBe(before);
});

it('captures the requested source before asynchronous authorization and rechecks its original records', async () => {
  const store = new InMemoryAgentPlatformStore(),
    h = await seedDerivation(store);
  const original = structuredClone(h.input);
  const author = new AgentAuthoringService(
    store,
    () => new Date(),
    async () => {
      h.input.sourceCandidate.id = newEntityId();
      return true;
    }
  );
  const created = await author.createAgent(h.input, h.principal);
  expect(
    (await store.getDraft(h.scope.tenantId, created.agent.id))?.sourceEvidence?.derivations?.[0]
      ?.candidateId
  ).toBe(original.sourceCandidate.id);
  const deleting = new AgentAuthoringService(
    store,
    () => new Date(),
    async () => {
      const maps = structuredClone(store.snapshot());
      store.restore({ ...maps, creationEvidence: new Map() });
      return true;
    }
  );
  const before = await store.listAgents(h.scope.tenantId);
  await expect(deleting.createAgent(original, h.principal)).rejects.toMatchObject({
    code: 'agent_source_evidence_invalid'
  });
  expect(await store.listAgents(h.scope.tenantId)).toEqual(before);
});
