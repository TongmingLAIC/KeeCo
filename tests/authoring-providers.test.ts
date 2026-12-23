import { expect, it } from 'vitest';
import { agentCreatorContribution } from '@keeco/agent-creator';
import { skillCreatorContribution } from '@keeco/skill-creator';
import { agentOptimizerContribution } from '@keeco/agent-optimizer';
import { skillOptimizerContribution } from '@keeco/skill-optimizer';
import { OptimizationRegistry } from '@keeco/optimization-runtime';
import {
  boundCreatorDomain,
  creatorPluginRegistrations
} from '../packages/execution-plane/src/creator-code.js';
import { createPersonalOptimizationServices } from '../packages/execution-plane/src/optimization-platform.js';

it('refuses missing or cross-wired retained creator implementations', () => {
  const agent = agentCreatorContribution();
  const skill = skillCreatorContribution();
  const contributions = new Map([[agent.pin.plugin, agent]]);
  expect(() => creatorPluginRegistrations({ contributions })).toThrow(
    'authoring_provider_mismatch'
  );
  contributions.set(skill.pin.plugin, agent);
  expect(() => creatorPluginRegistrations({ contributions })).toThrow(
    'authoring_provider_mismatch'
  );
  contributions.set(skill.pin.plugin, skill);
  expect(creatorPluginRegistrations({ contributions }).map((entry) => entry.name)).toEqual([
    skill.pin.plugin,
    agent.pin.plugin
  ]);
  expect(() => boundCreatorDomain({} as never, 'skill', agent.pin, {})).toThrow(
    'creator_domain_binding_missing'
  );
  expect(() => boundCreatorDomain({} as never, 'agent', agent.pin, {})).toThrow(
    'creator_code_factory_missing'
  );
});

it('dispatches a replacement optimizer command only while it is uniquely registered', async () => {
  const registry = new OptimizationRegistry();
  const host = createPersonalOptimizationServices({
    registry,
    storage: { canAuthor: async () => true } as never,
    skills: {} as never,
    models: {} as never,
    modelPolicy: {} as never,
    modelCall: async () => {
      throw new Error('no model call');
    }
  });
  const resolve = (text: string) =>
    host.commands.resolve(
      { tenantId: 'tenant', subject: { kind: 'user', id: 'owner' } } as never,
      text
    );
  const strategy = { ...skillOptimizerContribution(), command: 'revise-instructions' };
  const remove = registry.register(strategy);
  await expect(resolve('/skill-optimize')).resolves.toBeNull();
  await expect(resolve('/revise-instructions review')).resolves.toMatchObject({
    kind: strategy.kind,
    pin: strategy.pin,
    requirement: 'review'
  });
  const removeConflict = registry.register({
    ...agentOptimizerContribution(),
    command: strategy.command
  });
  await expect(resolve('/revise-instructions')).rejects.toThrow('optimization_command_conflict');
  removeConflict();
  remove();
  await expect(resolve('/revise-instructions')).resolves.toBeNull();
});
