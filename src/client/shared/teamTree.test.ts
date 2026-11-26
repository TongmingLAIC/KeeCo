import { describe, expect, it } from 'vitest';
import {
  buildTeamTree,
  directChildTeamIds,
  formatTeamPath,
  resolveInheritedLimit,
  resolveModelPoolSource,
  teamAncestors,
  teamSubtreeIds
} from './teamTree';
import type { TeamGovernanceNode } from './api/types';

function team(partial: Partial<TeamGovernanceNode> & { id: string }): TeamGovernanceNode {
  return {
    name: partial.id,
    status: 'active',
    externalSource: '',
    externalOrgId: '',
    externalTeamId: '',
    memberCount: 0,
    activeCount: 0,
    monthlyTokenLimit: 0,
    monthlyCostLimitCents: 0,
    memberMonthlyTokenLimit: 0,
    memberMonthlyCostLimitCents: 0,
    createdAt: '2026-07-07T00:00:00Z',
    ...partial
  };
}

const teams: TeamGovernanceNode[] = [
  team({ id: 'root', memberMonthlyTokenLimit: 1000 }),
  team({ id: 'mid', parentTeamId: 'root', memberMonthlyCostLimitCents: 500 }),
  team({ id: 'leaf', parentTeamId: 'mid' }),
  team({ id: 'other' })
];

describe('buildTeamTree', () => {
  it('nests children under parents and keeps orphans as roots', () => {
    const tree = buildTeamTree(teams);
    expect(tree.map((t) => t.id).sort()).toEqual(['other', 'root']);
    const root = tree.find((t) => t.id === 'root');
    expect(root?.children?.[0].id).toBe('mid');
    expect(root?.children?.[0].children?.[0].id).toBe('leaf');
  });

  it('shows cyclic teams and their descendants without dropping parent IDs', () => {
    const tree = buildTeamTree([
      team({ id: 'leaf', parentTeamId: 'b' }),
      team({ id: 'b', parentTeamId: 'a' }),
      team({ id: 'a', parentTeamId: 'b' }),
      team({ id: 'self', parentTeamId: 'self' })
    ]);
    expect(tree).toMatchObject([
      {
        id: 'b',
        parentTeamId: 'a',
        children: [{ id: 'leaf' }, { id: 'a', parentTeamId: 'b' }]
      },
      { id: 'self', parentTeamId: 'self' }
    ]);
    expect(() => JSON.stringify(tree)).not.toThrow();
  });
});

describe('teamAncestors', () => {
  it('returns nearest ancestor first', () => {
    expect(teamAncestors(teams, 'leaf').map((t) => t.id)).toEqual(['mid', 'root']);
    expect(teamAncestors(teams, 'root')).toEqual([]);
  });
});

describe('formatTeamPath', () => {
  it('formats the complete root-to-leaf hierarchy', () => {
    const namedTeams = [
      team({ id: 'root', name: '研发中心' }),
      team({ id: 'mid', name: '平台组', parentTeamId: 'root' }),
      team({ id: 'leaf', name: '后端团队', parentTeamId: 'mid' })
    ];

    expect(formatTeamPath(namedTeams, 'leaf')).toBe('研发中心 / 平台组 / 后端团队');
  });

  it('stops safely for missing parents and cycles', () => {
    const orphan = [team({ id: 'orphan', name: '孤立团队', parentTeamId: 'missing' })];
    const cyclic = [
      team({ id: 'a', name: '团队 A', parentTeamId: 'b' }),
      team({ id: 'b', name: '团队 B', parentTeamId: 'a' })
    ];

    expect(formatTeamPath(orphan, 'orphan')).toBe('孤立团队');
    expect(formatTeamPath(cyclic, 'a')).toBe('团队 B / 团队 A');
    expect(formatTeamPath(teams, null, '未分配团队')).toBe('未分配团队');
  });
});

describe('teamSubtreeIds', () => {
  it('includes self and all descendants', () => {
    expect([...teamSubtreeIds(teams, 'root')].sort()).toEqual(['leaf', 'mid', 'root']);
    expect([...teamSubtreeIds(teams, 'leaf')]).toEqual(['leaf']);
  });
});

describe('directChildTeamIds', () => {
  it('returns only immediate children', () => {
    expect(directChildTeamIds(teams, 'root')).toEqual(['mid']);
    expect(directChildTeamIds(teams, 'mid')).toEqual(['leaf']);
    expect(directChildTeamIds(teams, 'leaf')).toEqual([]);
  });
});

describe('resolveInheritedLimit', () => {
  it('prefers own value, then nearest ancestor non-zero value', () => {
    const tokenAtLeaf = resolveInheritedLimit(teams, 'leaf', (t) => t.memberMonthlyTokenLimit);
    expect(tokenAtLeaf).toMatchObject({ value: 1000, own: false });
    expect(tokenAtLeaf.source?.id).toBe('root');

    const costAtLeaf = resolveInheritedLimit(teams, 'leaf', (t) => t.memberMonthlyCostLimitCents);
    expect(costAtLeaf.source?.id).toBe('mid');

    const tokenAtRoot = resolveInheritedLimit(teams, 'root', (t) => t.memberMonthlyTokenLimit);
    expect(tokenAtRoot).toMatchObject({ value: 1000, own: true });

    const unset = resolveInheritedLimit(teams, 'other', (t) => t.memberMonthlyTokenLimit);
    expect(unset).toMatchObject({ value: 0, own: false });
    expect(unset.source).toBeUndefined();
  });
});

describe('resolveModelPoolSource', () => {
  it('finds nearest configured layer, falling back to tenant pool', () => {
    const configured = new Set(['root']);
    expect(resolveModelPoolSource(teams, 'leaf', configured)?.id).toBe('root');
    expect(resolveModelPoolSource(teams, 'leaf', new Set(['leaf']))?.id).toBe('leaf');
    expect(resolveModelPoolSource(teams, 'leaf', new Set())).toBeUndefined();
  });
});
