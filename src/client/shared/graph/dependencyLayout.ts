export interface Dependency {
  id: string;
  /** Ids this node waits for. Unknown ids are ignored. */
  dependsOn: readonly string[];
}

export interface DependencyLayout<N extends Dependency> {
  /** Nodes grouped by dependency depth, shallowest first. */
  columns: N[][];
  edges: { id: string; source: string; target: string }[];
}

/**
 * Order nodes by dependency depth. A cycle has no depth, so its members share the last
 * column and stay visible with their actual edges instead of being dropped.
 */
export function dependencyLayout<N extends Dependency>(nodes: readonly N[]): DependencyLayout<N> {
  const known = new Set(nodes.map((node) => node.id));
  const remaining = new Map<string, number>();
  const dependents = new Map<string, string[]>();
  const edges: DependencyLayout<N>['edges'] = [];
  const depth = new Map<string, number>();
  const ready: string[] = [];
  for (const node of nodes) {
    const waits = [...new Set(node.dependsOn)].filter((id) => known.has(id));
    remaining.set(node.id, waits.length);
    if (!waits.length) {
      ready.push(node.id);
      depth.set(node.id, 0);
    }
    for (const id of waits) {
      const next = dependents.get(id) ?? [];
      next.push(node.id);
      dependents.set(id, next);
      edges.push({ id: JSON.stringify([id, node.id]), source: id, target: node.id });
    }
  }
  for (const id of ready) {
    for (const next of dependents.get(id) ?? []) {
      depth.set(next, Math.max(depth.get(next) ?? 0, depth.get(id)! + 1));
      const count = remaining.get(next)! - 1;
      remaining.set(next, count);
      if (!count) ready.push(next);
    }
  }
  const last = Math.max(0, ...depth.values()) + 1;
  const columns: N[][] = [];
  for (const node of nodes) {
    const column = remaining.get(node.id) ? last : depth.get(node.id)!;
    (columns[column] ??= []).push(node);
  }
  return { columns, edges };
}
