import { describe, expect, it } from 'vitest';
import { Context } from '@keeco/cordis';
import { InMemoryRunStore } from '@keeco/agent-runtime';
import { CreatorRegistry } from '@keeco/creator-runtime';
import { agentCreatorContribution } from '@keeco/agent-creator';
import { skillCreatorContribution } from '@keeco/skill-creator';
import {
  NativeAgentTools,
  buildWorkerCapabilityRegistrations,
  createSessionApprovalPolicy
} from '@keeco/execution-plane';
import { agentCreatorTools } from '@keeco/plugins/agents';
import { skillCreatorTools } from '@keeco/plugins/skills';
import { creatorSessionOwnedTools } from '@keeco/plugins/authoring';

function creators() {
  const registry = new CreatorRegistry();
  registry.register(agentCreatorContribution());
  registry.register(skillCreatorContribution());
  const options = {
    registry,
    service: () => {
      throw Error('not dispatched');
    },
    catalog: async () => ({})
  };
  const tools = [...agentCreatorTools(options), ...skillCreatorTools(options)];
  return { registry, tools };
}

describe('Creator contributions in an owner-mounted worker', () => {
  it('binds both creators into the existing target and reads its updated sealed inventory', async () => {
    const registrations = buildWorkerCapabilityRegistrations({
      pool: {} as never,
      config: { websearch: { defaultProvider: 'none' } } as never,
      windows: {} as never,
      log: () => {}
    });
    const context = new Context();
    const row = registrations.rows.find(
      (entry) => entry.name === '@keeco/execution-plane/native-tools'
    )!;
    const fiber = context.plugin(row.plugin);
    await fiber;
    try {
      const mounted = context.nativeAgentTools;
      const owner = registrations.provided({
        '@keeco/execution-plane/native-tools': mounted
      }).nativeTools!;
      const { registry, tools } = creators();
      expect(owner.capabilities).not.toContain('agent_creator_create');
      await owner.contribute(tools);
      expect(owner.target).toBe(mounted.target);
      expect(owner.capabilities).toEqual(
        expect.arrayContaining(creatorSessionOwnedTools(registry))
      );
      expect(owner.target.canExecute('skill_creator_test')).toBe(true);
      expect(owner.target.describeCapability?.('agent_creator_create')).toBeTruthy();
      expect(owner.target.describeCapability?.('agent_creator_test')?.executionTimeoutMs).toBe(
        900_000
      );
      expect(owner.target.describeCapability?.('skill_creator_test')?.executionTimeoutMs).toBe(
        900_000
      );
      expect(
        owner.target.describeCapability?.('agent_creator_read')?.executionTimeoutMs
      ).toBeUndefined();
      await expect(owner.contribute(tools)).rejects.toThrow(
        'native_tool_contributions_already_bound'
      );
    } finally {
      await fiber.dispose();
    }
  });

  it('rejects conflicts atomically and never adds a model publication tool', () => {
    const target = new NativeAgentTools({ store: new InMemoryRunStore() });
    const { tools } = creators();
    expect(() =>
      target.bindContributions([...tools, { ...tools[0]!, id: 'agent.finish' }])
    ).toThrow('native_tool_contribution_conflict');
    expect(target.canExecute('agent_creator_create')).toBe(false);
    target.bindContributions(tools);
    expect(target.canExecute('agent_creator_create')).toBe(true);
    expect(target.canExecute('agent_creator_publish')).toBe(false);
    expect(target.canExecute('agent_creator_confirm')).toBe(false);
  });

  it('only waives registered private operations and observes plugin disablement', async () => {
    const { registry } = creators();
    const policy = createSessionApprovalPolicy({
      createdInSession: async () => false,
      sessionOwnedTools: () => creatorSessionOwnedTools(registry)
    });
    const ask = (capabilityId: string) => ({
      runId: 'test-run',
      tenantId: 'test-tenant',
      mode: 'on_demand' as const,
      capabilityId,
      arguments: {}
    });
    expect(await policy.waiver(ask('agent_creator_create'))).toBe('session-owned');
    expect(await policy.waiver(ask('agent_creator_publish'))).toBeNull();
    registry.setEnabled('@keeco/agent-creator', false);
    expect(await policy.waiver(ask('agent_creator_create'))).toBeNull();
    expect(await policy.waiver(ask('skill_creator_create'))).toBe('session-owned');
  });
});
