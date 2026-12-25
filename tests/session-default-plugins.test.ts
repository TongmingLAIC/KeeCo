import { recordedResultFacts } from '@keeco/plugins/composition/recorded-results';
import { expect, it, vi } from 'vitest';
import { newEntityId } from '@keeco/ids';
import {
  AgentRunService,
  buildExecutionBinding,
  catalogDelegateDigest,
  InMemoryRunStore
} from '@keeco/agent-runtime';
import { createAgentRunSessionExecutionPort } from '@keeco/execution-plane';
import type { InstalledSkillEntry, SessionPluginSelection } from '@keeco/contracts';
import { selectedPluginSkills } from '../apps/api/src/session-catalog.js';

const core: SessionPluginSelection = {
  cordis: { sourceNamespace: 'keeco-data', packageKey: 'keeco-data' },
  operations: ['data.status', 'data.ingest', 'data.query']
};
const actor = {
  type: 'human' as const,
  id: 'user',
  authorityCeiling: { tenantId: 'tenant', workspaceId: 'workspace' }
};
function harness() {
  const runStore = new InMemoryRunStore();
  const runs = new AgentRunService({
    store: runStore,
    targets: [],
    authority: 'test',
    scope: { tenantId: 'tenant', workspaceId: 'workspace' },
    workerId: 'worker'
  });
  const prepare = vi.spyOn(runs, 'prepareSessionExecution').mockResolvedValue({
    outcome: 'refused',
    reason: 'test_observed_submission',
    message: 'Submission observed before execution'
  });
  const defaults = vi.fn(async () => [core]);
  const namedSkill = vi.fn(async () => [{ skillId: 'review-skill', revisionId: 'review-rev' }]);
  const catalogDelegates = vi.fn(async () => []);
  const pluginSkills = vi.fn(async () => [
    { kind: 'skill' as const, id: 'other/guide', skills: [{ skillId: 'guide', revisionId: 'r1' }] }
  ]);
  const port = createAgentRunSessionExecutionPort({
    recordedResults: recordedResultFacts,
    runs,
    runStore,
    workspaceId: 'workspace',
    nativeTools: [],
    onDemandPluginContext: true,
    defaultSessionPlugins: defaults,
    namedSkill,
    catalogDelegates,
    pluginSkills,
    externalAgents: { require: async () => {} },
    resolveAgent: async () => ({ agentId: 'agent', installationId: 'installed-agent' })
  });
  return { port, defaults, prepare, namedSkill, catalogDelegates, pluginSkills };
}
const input = {
  actor,
  kind: 'advance' as const,
  idempotencyKey: 'test',
  prompt: 'Analyze my file',
  plugins: []
};
it('adds host defaults before the ordinary binding is sealed', async () => {
  const h = harness();
  await h.port.preflight(input);
  expect(h.defaults).toHaveBeenCalledOnce();
  expect(h.prepare.mock.calls[0]?.[1]).toMatchObject({
    plugins: [],
    automaticPlugins: [core],
    onDemandPluginContext: true
  });
});
it('keeps an explicit subset and other selections without widening or duplicating the core plugin', async () => {
  const h = harness();
  const plugins = [
    { ...core, operations: ['data.status'] },
    {
      cordis: { sourceNamespace: 'other', packageKey: 'other' },
      operations: ['read']
    }
  ];
  await h.port.preflight({ ...input, plugins });
  expect(h.prepare.mock.calls[0]?.[1]?.plugins).toEqual(plugins);
});
it('offers the skills of a selected plugin and nothing else from the catalog', async () => {
  const h = harness();
  const plugins = [
    { cordis: { sourceNamespace: 'other', packageKey: 'other' }, operations: ['read'] }
  ];
  h.prepare.mockImplementation(async (_request, context) => ({
    outcome: 'resolved',
    binding: buildExecutionBinding({
      principal: context!.principal!,
      agent: null,
      model: null,
      tools: [],
      skills: [],
      budget: { maxCalls: 5, maxAttemptsPerCall: 1, runDeadlineMs: 60000 },
      targetRequirements: { deploymentTarget: null, networkPolicy: null, sandboxProvider: null },
      compilerVersion: 'execution-binding-compiler/v1'
    })
  }));
  const result = await h.port.preflight({ ...input, plugins });
  expect(h.pluginSkills).toHaveBeenCalledWith(expect.anything(), plugins);
  expect(h.catalogDelegates).not.toHaveBeenCalled();
  const [skill] = await h.pluginSkills.mock.results[0]!.value;
  expect(result).toMatchObject({
    ok: true,
    executionBinding: {
      catalogCandidates: [{ kind: 'skill', id: skill!.id, digest: catalogDelegateDigest(skill!) }]
    }
  });
  if (result.ok) expect(result.executionBinding).not.toHaveProperty('workspaceSkillDiscovery');
});
it('finds the skills of an installed plugin and of a bundled product by their package', async () => {
  const skill = (memberKey: string, installationId: string, packageKey: string, model = true) =>
    ({
      name: memberKey,
      skillId: memberKey,
      state: 'ready',
      invocation: { model, user: false },
      source: { kind: 'standard', installationId, packageKey, memberKey },
      versions: [{ label: '1', selections: [{ skillId: memberKey, revisionId: 'r1' }] }]
    }) as unknown as InstalledSkillEntry;
  const read = selectedPluginSkills(async () => ({
    data: [
      skill('report', 'documents-1', '@keeco/plugins/documents'),
      skill('hidden', 'documents-1', '@keeco/plugins/documents', false),
      skill('echo', 'portable-1', 'portable'),
      skill('other', 'portable-2', 'portable')
    ],
    unavailable: []
  }));
  const ids = async (plugin: SessionPluginSelection) =>
    (
      await read({ tenantId: 'tenant', subject: { kind: 'user', id: 'user' } } as never, [plugin])
    ).map(({ id }) => id);
  const cordis = (sourceNamespace: string) => ({
    cordis: { sourceNamespace, packageKey: 'office' },
    operations: []
  });
  expect(await ids(cordis('bundled'))).toEqual(['report']);
  expect(await ids(cordis('elsewhere'))).toEqual([]);
  expect(await ids({ installationId: 'portable-1', controlVersion: 1, operations: [] })).toEqual([
    'echo'
  ]);
});
it('does not add host defaults, connection fallback, or on-demand plugin context to a queued selection with []', async () => {
  const h = harness();
  await h.port.preflight({ ...input, kind: 'queue' });
  expect(h.defaults).not.toHaveBeenCalled();
  expect(h.prepare).toHaveBeenCalledOnce();
  expect(h.prepare.mock.calls[0]?.[1]?.plugins).toEqual([]);
  expect(h.prepare.mock.calls[0]?.[1]?.automaticPlugins).toBeUndefined();
  expect(h.prepare.mock.calls[0]?.[1]?.includeConnectionTools).toBe(false);
  expect(h.prepare.mock.calls[0]?.[1]?.onDemandPluginContext).toBe(false);

  const omittedHarness = harness();
  const { plugins: _omitted, ...omittedInput } = input;
  await omittedHarness.port.preflight({ ...omittedInput, kind: 'queue' });
  expect(omittedHarness.defaults).toHaveBeenCalledOnce();
  expect(omittedHarness.prepare.mock.calls[0]?.[1]?.onDemandPluginContext).toBe(true);
});
it('still resolves a queued /skill-name reference while skipping host defaults', async () => {
  const h = harness();
  await h.port.preflight({ ...input, kind: 'queue', prompt: '/review the diff' });
  expect(h.namedSkill).toHaveBeenCalledWith(expect.anything(), 'review');
  expect(h.defaults).not.toHaveBeenCalled();
  expect(h.prepare.mock.calls[0]?.[1]?.skills).toEqual([
    { skillId: 'review-skill', revisionId: 'review-rev' }
  ]);
});
it('still publishes queued workspace skill discovery while skipping host defaults', async () => {
  const h = harness();
  await h.port.preflight({ ...input, kind: 'queue' });
  expect(h.catalogDelegates).toHaveBeenCalledOnce();
  expect(h.defaults).not.toHaveBeenCalled();
});
for (const lane of ['external', 'agent', 'service'] as const) {
  it(`does not add ordinary defaults to the ${lane} lane`, async () => {
    const h = harness();
    await h.port.preflight({
      ...input,
      ...(lane === 'external' ? { externalAgent: 'codex' as const } : {}),
      ...(lane === 'agent' ? { agentId: 'agent' } : {}),
      ...(lane === 'service' ? { actor: { ...actor, type: 'service' as const } } : {})
    });
    expect(h.defaults).not.toHaveBeenCalled();
    expect(h.prepare).toHaveBeenCalledOnce();
    expect(h.prepare.mock.calls[0]?.[1]?.plugins).toEqual([]);
  });
}

it('carries host-attested owner evidence into the shared session binding admission', async () => {
  const h = harness();
  const proof = {
    kind: 'local-owner' as const,
    ownerId: newEntityId(),
    deviceId: newEntityId(),
    proof: {
      kind: 'loopback' as const,
      channel: 'trusted-host' as const,
      verifiedAt: new Date().toISOString()
    }
  };
  await h.port.preflight({
    ...input,
    actor: {
      ...actor,
      authorityCeiling: { ...actor.authorityCeiling, localOwnerAuthentication: proof }
    }
  });
  expect(h.prepare.mock.calls[0]?.[1]?.principal).toMatchObject({
    source: 'trusted-local',
    localOwnerAuthentication: proof
  });
  expect(h.prepare.mock.calls[0]?.[1]?.principal).not.toHaveProperty('accountAuthentication');
});
