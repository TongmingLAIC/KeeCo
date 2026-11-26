import { expect, it, vi } from 'vitest';
import { newEntityId } from '@keeco/ids';
import { AgentRunService, InMemoryRunStore } from '@keeco/agent-runtime';
import { createAgentRunSessionExecutionPort } from '@keeco/execution-plane';
import type { SessionPluginSelection } from '@keeco/contracts';

const core: SessionPluginSelection = {
  cordis: { sourceNamespace: 'keeco-data', packageKey: 'keeco-data' },
  operations: ['data.status', 'data.ingest', 'data.query']
};
const actor = {
  type: 'human' as const,
  id: 'user',
  authorityCeiling: { tenantId: 'tenant', workspaceId: 'workspace' }
};
function harness(h2h = false) {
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
  const port = createAgentRunSessionExecutionPort({
    runs,
    runStore,
    workspaceId: 'workspace',
    nativeTools: [],
    onDemandPluginContext: true,
    defaultSessionPlugins: defaults,
    namedSkill,
    catalogDelegates,
    externalAgents: { require: async () => {} },
    resolveAgent: async () => ({ agentId: 'agent', installationId: 'installed-agent' }),
    h2h: { isSession: async () => h2h }
  });
  return { port, defaults, prepare, namedSkill, catalogDelegates };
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
for (const lane of ['external', 'agent', 'companion', 'service'] as const) {
  it(`does not add ordinary defaults to the ${lane} lane`, async () => {
    const h = harness(lane === 'companion');
    await h.port.preflight({
      ...input,
      ...(lane === 'external' ? { externalAgent: 'codex' as const } : {}),
      ...(lane === 'agent' ? { agentId: 'agent' } : {}),
      ...(lane === 'companion' ? { sessionId: 'companion' } : {}),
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
