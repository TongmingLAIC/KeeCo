import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { SqliteDatabase } from '@keeco/storage';
import {
  AgentAdmissionService,
  CandidateConfigurationService,
  AgentLifecycleService,
  openSqliteAgentPlatformStore
} from '@keeco/agent-platform';
import { openSqliteAppStoreCatalog } from '@keeco/plugin-platform/resources';
import { AgentPublicationSource } from '../packages/plugins/dist/modules/agents/publication.js';
import { seedDerivation } from './helpers/agent-derivation-source.js';

it('does not turn a newly created derivative and successful native admission into upstream publication rights', async () => {
  const root = await mkdtemp(join(tmpdir(), 'keeco-derived-publication-'));
  const db = await SqliteDatabase.open(join(root, 'data.sqlite'));
  try {
    const store = await openSqliteAgentPlatformStore(db),
      h = await seedDerivation(store);
    const catalog = await openSqliteAppStoreCatalog(db);
    const derived = await h.author.createAgent(h.input, h.principal);
    const { candidate } = await h.builder.build(h.actor, {
      agentId: derived.agent.id,
      expectedDraftVersion: 1
    });
    const admission = new AgentAdmissionService(
      store,
      new CandidateConfigurationService(store),
      async () => true
    );
    const admitted = await admission.requestAdmission(h.actor, {
      agentId: derived.agent.id,
      candidateId: candidate.id
    });
    expect(admitted.decision.outcome).toBe('approved');
    const { release } = await new AgentLifecycleService(store).publishRelease({
      tenantId: h.scope.tenantId,
      agentId: derived.agent.id,
      revisionId: admitted.revision!.id,
      channel: 'stable',
      actor: h.actor.userId
    });
    const source = new AgentPublicationSource(catalog, store, {
      authorize: async () => true,
      owner: async (creation) => creation.creator
    });
    const owner = { kind: 'account' as const, id: h.actor.userId };
    await expect(
      source.publish({ principal: h.principal, owner, release, visibility: 'public' })
    ).rejects.toThrow(
      '派生来源需要上游发布权校验（Derived source requires upstream publication rights verification.）。'
    );
    expect(await catalog.listItems(owner, 'agent')).toEqual([]);
  } finally {
    await db.close();
    await rm(root, { recursive: true, force: true });
  }
});
