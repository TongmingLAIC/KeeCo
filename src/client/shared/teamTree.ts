import type { TeamGovernanceNode } from './api/types';

/** 带子节点的团队树节点（AntD Table 树形数据可直接使用 children 字段）。 */
export interface TeamTreeNode extends TeamGovernanceNode {
  children?: TeamTreeNode[];
}

/**
 * 把扁平团队列表构建为团队树（根团队在顶层）。
 * parent 缺失或指向不存在节点的团队按根团队处理，保证任何数据都能渲染。
 */
export function buildTeamTree(teams: TeamGovernanceNode[]): TeamTreeNode[] {
  const nodes = new Map<string, TeamTreeNode>();
  for (const team of teams) {
    nodes.set(team.id, { ...team });
  }
  const parents = new Map<string, TeamTreeNode>();
  for (const node of nodes.values()) {
    const parent = node.parentTeamId ? nodes.get(node.parentTeamId) : undefined;
    if (parent) parents.set(node.id, parent);
  }
  // A legacy cycle has no natural root. Cut one display edge per cycle so all
  // teams remain reachable while preserving the parent IDs from the server.
  const visited = new Set<string>();
  for (const id of nodes.keys()) {
    const path = new Set<string>();
    let current: string | undefined = id;
    while (current !== undefined && !visited.has(current)) {
      if (path.has(current)) {
        parents.delete(current);
        break;
      }
      path.add(current);
      current = parents.get(current)?.id;
    }
    for (const member of path) visited.add(member);
  }
  const roots: TeamTreeNode[] = [];
  for (const node of nodes.values()) {
    const parent = parents.get(node.id);
    if (parent) {
      (parent.children ??= []).push(node);
    } else {
      roots.push(node);
    }
  }
  return roots;
}

/** 返回团队的祖先链（直属上级在前，根团队在后）；含防环保护。 */
export function teamAncestors(teams: TeamGovernanceNode[], teamId: string): TeamGovernanceNode[] {
  const byId = new Map(teams.map((t) => [t.id, t]));
  const out: TeamGovernanceNode[] = [];
  const seen = new Set<string>([teamId]);
  let current = byId.get(teamId);
  while (current?.parentTeamId) {
    const parent = byId.get(current.parentTeamId);
    if (!parent || seen.has(parent.id)) break;
    out.push(parent);
    seen.add(parent.id);
    current = parent;
  }
  return out;
}

/** 返回从根团队到当前团队的可读路径；缺失父节点或环不会阻断展示。 */
export function formatTeamPath(
  teams: TeamGovernanceNode[],
  teamId?: string | null,
  fallback = ''
): string {
  if (!teamId) return fallback;
  const byId = new Map(teams.map((team) => [team.id, team]));
  const path: string[] = [];
  const seen = new Set<string>();
  let current = byId.get(teamId);
  while (current && !seen.has(current.id)) {
    path.unshift(current.name);
    seen.add(current.id);
    current = current.parentTeamId ? byId.get(current.parentTeamId) : undefined;
  }
  return path.join(' / ') || fallback;
}

/** 返回以 teamId 为根的子树中所有团队 ID（含自身），用于父团队选择时排除环。 */
export function teamSubtreeIds(teams: TeamGovernanceNode[], teamId: string): Set<string> {
  const childrenOf = new Map<string, string[]>();
  for (const team of teams) {
    if (!team.parentTeamId) continue;
    const list = childrenOf.get(team.parentTeamId) ?? [];
    list.push(team.id);
    childrenOf.set(team.parentTeamId, list);
  }
  const out = new Set<string>();
  const stack = [teamId];
  while (stack.length > 0) {
    const id = stack.pop() as string;
    if (out.has(id)) continue;
    out.add(id);
    for (const child of childrenOf.get(id) ?? []) {
      stack.push(child);
    }
  }
  return out;
}

/** 返回指定团队的直属子团队 ID 列表。 */
export function directChildTeamIds(teams: TeamGovernanceNode[], teamId: string): string[] {
  return teams.filter((team) => team.parentTeamId === teamId).map((team) => team.id);
}

/** 某个数值字段沿祖先链的继承来源。 */
export interface TeamInheritedValue {
  /** 生效值；0 表示整条链都未设置。 */
  value: number;
  /** 提供该值的团队；undefined 表示回落到全员标准额度（或未设置）。 */
  source?: TeamGovernanceNode;
  /** 是否为本团队直接设置（非继承）。 */
  own: boolean;
}

/** 解析团队某个额度字段的继承结果：本团队非零优先，否则沿祖先链取最近非零。 */
export function resolveInheritedLimit(
  teams: TeamGovernanceNode[],
  teamId: string,
  pick: (team: TeamGovernanceNode) => number
): TeamInheritedValue {
  const byId = new Map(teams.map((t) => [t.id, t]));
  const self = byId.get(teamId);
  if (self && pick(self) > 0) {
    return { value: pick(self), source: self, own: true };
  }
  for (const ancestor of teamAncestors(teams, teamId)) {
    if (pick(ancestor) > 0) {
      return { value: pick(ancestor), source: ancestor, own: false };
    }
  }
  return { value: 0, own: false };
}

/**
 * 解析团队模型池的继承来源：本团队配置了模型池（configuredTeamIds 含自身）时用自身，
 * 否则沿祖先链找最近配置层；整条链未配置返回 undefined（回落租户全局模型池）。
 */
export function resolveModelPoolSource(
  teams: TeamGovernanceNode[],
  teamId: string,
  configuredTeamIds: ReadonlySet<string>
): TeamGovernanceNode | undefined {
  const byId = new Map(teams.map((t) => [t.id, t]));
  const self = byId.get(teamId);
  if (self && configuredTeamIds.has(self.id)) return self;
  for (const ancestor of teamAncestors(teams, teamId)) {
    if (configuredTeamIds.has(ancestor.id)) return ancestor;
  }
  return undefined;
}
