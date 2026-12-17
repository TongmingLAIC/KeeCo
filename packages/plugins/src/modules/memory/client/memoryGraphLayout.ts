import { forceCollide, forceLink, forceManyBody, forceSimulation, forceX, forceY } from 'd3-force';
import type { LibraryContent } from '../library-content';

export type GraphSnapshot = NonNullable<Extract<LibraryContent, { view: 'graph' }>['graph']>;
type GraphNode = GraphSnapshot['nodes'][number];
type PlacedNode = GraphNode & { x: number; y: number; radius: number; degree: number };

function edgeCurve(source: PlacedNode, target: PlacedNode, lane: number) {
  if (source === target) {
    const { x, y, radius } = source;
    const reach = 22 + 50 * Math.tanh(lane / 4);
    return {
      path: `M ${x - radius} ${y} C ${x - reach * 2} ${y - reach * 2}, ${x + reach * 2} ${y - reach * 2}, ${x + radius + 2} ${y}`,
      x,
      y: y - reach * 1.5
    };
  }
  const dx = target.x - source.x;
  const dy = target.y - source.y;
  const length = Math.hypot(dx, dy) || 1;
  const bend = 120 * Math.tanh(lane / 4) * (source.id < target.id ? 1 : -1);
  const cx = (source.x + target.x) / 2 - (dy / length) * bend;
  const cy = (source.y + target.y) / 2 + (dx / length) * bend;
  const inset = (node: PlacedNode) => {
    const distance = Math.hypot(cx - node.x, cy - node.y) || 1;
    const fraction = (node.radius + 2) / distance;
    return { x: node.x + (cx - node.x) * fraction, y: node.y + (cy - node.y) * fraction };
  };
  const start = inset(source),
    end = inset(target);
  return {
    path: `M ${start.x} ${start.y} Q ${cx} ${cy} ${end.x} ${end.y}`,
    x: (start.x + 2 * cx + end.x) / 4,
    y: (start.y + 2 * cy + end.y) / 4
  };
}

export function layoutMemoryGraph(graph: GraphSnapshot) {
  const nodes = graph.nodes.map((node, i) => ({
    ...node,
    x: Math.sqrt(i) * Math.cos(i * 2.4) * 18,
    y: Math.sqrt(i) * Math.sin(i * 2.4) * 12,
    degree: 0,
    radius: 7
  }));
  const byId = new Map(nodes.map((node) => [node.id, node]));
  const groups = new Map<string, number>();
  const links = graph.edges.flatMap((edge) => {
    const source = byId.get(edge.source),
      target = byId.get(edge.target);
    if (!source || !target) return [];
    source.degree++;
    target.degree++;
    const key = JSON.stringify([source.id, target.id].sort());
    const lane = groups.get(key) ?? 0;
    groups.set(key, lane + 1);
    return [{ source, target, edge, key, lane }];
  });
  for (const node of nodes) node.radius += Math.min(7, Math.sqrt(node.degree) * 1.5);

  forceSimulation(nodes)
    .stop()
    .force('links', forceLink(links.filter((link) => link.source !== link.target)).distance(110))
    .force('spacing', forceManyBody().strength(-300))
    .force('overlap', forceCollide(33))
    .force('x', forceX().strength(0.035))
    .force('y', forceY().strength(0.11))
    .tick(110);

  const edges = links.map(({ source, target, edge, key, lane }, index) => ({
    ...edge,
    index,
    ...edgeCurve(source, target, source === target ? lane : lane - ((groups.get(key) ?? 1) - 1) / 2)
  }));
  const left = Math.min(
    0,
    ...nodes.map((node) => node.x - 65),
    ...edges.map((edge) => edge.x - 16)
  );
  const right = Math.max(
    0,
    ...nodes.map((node) => node.x + 65),
    ...edges.map((edge) => edge.x + 16)
  );
  const top = Math.min(0, ...nodes.map((node) => node.y - 32), ...edges.map((edge) => edge.y - 16));
  const bottom = Math.max(
    0,
    ...nodes.map((node) => node.y + 36),
    ...edges.map((edge) => edge.y + 16)
  );
  return {
    nodes,
    edges,
    byId,
    bounds: { x: left, y: top, width: right - left, height: bottom - top }
  };
}
