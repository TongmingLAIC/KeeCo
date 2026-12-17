import { expect, it } from 'vitest';
import type { BoundTool } from '@keeco/agent-runtime';
import { toolResource } from '../../packages/execution-plane/src/enterprise-tool-access.js';
import {
  AGENT_IDS,
  SKILL_IDS,
  bindingOf,
  claimRun,
  makeAuthority,
  refusalOf,
  releaseView,
  skillView,
  submit
} from './fixtures.js';

it('checks the selected resource at admission and again before dispatch or reuse', async () => {
  const agent = { agentId: AGENT_IDS.agentId, installationId: AGENT_IDS.installationId };
  const resources = new Set<string>();
  const fixture = makeAuthority({
    release: releaseView(),
    deps: () => ({
      account: {
        userById: async () => ({ status: 'active' }),
        resourcesAvailable: async (_, refs) => refs.every((r) => resources.has(r.kind + ':' + r.id))
      }
    })
  });
  fixture.state.skills.set(SKILL_IDS.revisionId, skillView());
  const skills = [{ skillId: SKILL_IDS.skillId, revisionId: SKILL_IDS.revisionId }];
  expect(refusalOf(await submit(fixture, { agent })).reason).toBe('agent_selection_unauthorized');
  resources.add('Agent:' + agent.agentId);
  const claim = await claimRun(fixture, { agent });
  expect(await fixture.authority.revalidateForDispatch(claim)).toEqual({ ok: true });
  expect(refusalOf(await submit(fixture, { skills })).reason).toBe('skill_selection_unauthorized');
  resources.add('Skill:' + SKILL_IDS.skillId);
  const existing = bindingOf(await submit(fixture, { skills }));
  resources.clear();
  expect(await fixture.authority.revalidateForDispatch(claim)).toMatchObject({
    ok: false,
    reason: 'agent_selection_unauthorized'
  });
  expect(refusalOf(await submit(fixture, { existing })).reason).toBe(
    'skill_selection_unauthorized'
  );
});

it('derives access from the sealed installation and exact MCP component even if names overlap', () => {
  const pin = (plugin: unknown) => ({ capability: 'web.search', plugin }) as BoundTool;
  expect(toolResource('web.search', pin(null))).toEqual({ kind: 'Plugin', id: 'websearch' });
  expect(toolResource('web.search', pin({ installationId: 'one' }))).toEqual({
    kind: 'Plugin',
    id: 'one'
  });
  const provider = { protocol: 'mcp', sourceId: 'two', sourceRevisionId: 'search' };
  expect(toolResource('web.search', pin({ installationId: 'two', provider }))).toEqual({
    kind: 'Mcp',
    id: 'two/search'
  });
  expect(toolResource('web.search', pin({ installationId: 'one', provider }))).toBeUndefined();
});
