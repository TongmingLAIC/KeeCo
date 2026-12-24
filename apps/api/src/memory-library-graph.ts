import {
  canExpandLibraryGraph,
  libraryEntitiesSchema,
  libraryGraphSchema,
  libraryNeighborsSchema,
  type LibraryContent
} from '@keeco/plugins/composition/libraries/memory-library-content';
import type { LibraryCall } from './memory-library-tools.js';

type Summary = Extract<LibraryContent, { view: 'graph' }>;
type Graph = NonNullable<Summary['graph']>;
type Node = Graph['nodes'][number];
type Edge = Graph['edges'][number];
type GraphPreview = (snapshot: Summary) => Promise<void>;

function namesByFrequency(counts: Record<string, number>) {
  return Object.keys(counts).sort((a, b) => counts[b]! - counts[a]! || a.localeCompare(b));
}

function graphSearchTerms(summary: Summary) {
  const types = namesByFrequency(summary.node_types)
    .filter((type) => type !== 'entity')
    .slice(0, 12);
  const sharedPrefixes: string[] = [];
  const initial = new Map<string, number>();
  const other = new Map<string, number>();
  for (const type of types) {
    const chars = type.match(/\p{Script=Han}/gu);
    if (!chars || chars.length < 2) continue;
    if (types.some((otherType) => otherType !== type && otherType.startsWith(type))) {
      sharedPrefixes.push(chars[0]!);
    }
    for (const [i, char] of [...new Set(chars)].entries()) {
      const ranks = i === 0 ? initial : other;
      ranks.set(char, (ranks.get(char) ?? 0) + summary.node_types[type]!);
    }
  }
  const ranked = (scores: Map<string, number>) =>
    [...scores.keys()].sort((a, b) => scores.get(b)! - scores.get(a)!);
  // The search matches labels, not types. Shared characters also match localized labels
  // which contain only part of a compound schema name.
  const terms = [
    ...new Set([
      ...sharedPrefixes.slice(0, 2),
      ...ranked(initial).slice(0, 4),
      ...types.slice(0, 3),
      ...ranked(other).slice(0, 3),
      ...namesByFrequency(summary.relations).slice(0, 2),
      ...types
    ])
  ];
  return 'entity' in summary.node_types
    ? [...terms.filter((term) => term !== 'entity').slice(0, 11), 'entity']
    : terms.slice(0, 12);
}

function smallGraphSearchTerms(summary: Summary) {
  const types = Object.keys(summary.node_types).filter((type) => type !== 'entity');
  const relations = Object.keys(summary.relations).sort(
    (a, b) => summary.relations[b]! - summary.relations[a]!
  );
  const terms = new Set<string>();
  for (const name of [...types, ...relations]) {
    if (!name) continue;
    terms.add(name);
    for (const char of name) {
      if (terms.size === 64) break;
      terms.add(char);
    }
    if (terms.size === 64) break;
  }
  return terms;
}

async function settleReads<T>(reads: Promise<T>[]): Promise<T[]> {
  // The caller closes the shared operation on rejection. Drain its accepted reads first.
  return (await Promise.allSettled(reads)).map((result) => {
    if (result.status === 'rejected') throw result.reason;
    return result.value;
  });
}

/** Legacy MCP has no enumeration. Only edges returned by the active library can enter this graph. */
async function discoverGraph(
  invoke: LibraryCall,
  summary: Summary,
  extended: boolean,
  onPreview?: GraphPreview
): Promise<Graph> {
  // Stop scheduling round trips on high-latency peers. An in-flight call retains its MCP timeout.
  const started = performance.now();
  const deadline = started + (extended ? 120_000 : 2500);
  const width = extended ? 6 : 1;
  const timeLeft = () => performance.now() < deadline;
  const nodes = new Map<string, Node>();
  const edges: Edge[] = [];
  const multiplicity = new Map<string, number>();
  const relationCounts = new Map<string, number>();
  const snapshot = (truncated: boolean): Graph => ({
    nodes: [...nodes.values()],
    edges: [...edges],
    truncated
  });
  let sentPreview = false;
  const complete = () => nodes.size === summary.nodes && edges.length === summary.edges;
  const pending = new Set<string>();
  const knownDegree = new Map<string, number>();
  const addNode = (id: string, metadata?: Node) => {
    if (nodes.has(id)) {
      if (metadata) nodes.set(id, metadata);
      return;
    }
    if (nodes.size === 300) return;
    nodes.set(id, metadata ?? { id, label: id, type: '' });
    pending.add(id);
  };

  function addEdges(incident: Edge[]) {
    const observed = new Map<string, number>();
    for (const edge of incident) {
      if (edges.length === 1500) break;
      addNode(edge.source);
      addNode(edge.target);
      if (!nodes.has(edge.source) || !nodes.has(edge.target)) continue;
      const key = JSON.stringify([edge.source, edge.target, edge.relation, edge.weight ?? null]);
      const count = (observed.get(key) ?? 0) + 1;
      observed.set(key, count);
      // The same edge is visible from both ends. Parallel edges within one result are distinct.
      if (count > (multiplicity.get(key) ?? 0)) {
        multiplicity.set(key, count);
        edges.push(edge);
        relationCounts.set(edge.relation, (relationCounts.get(edge.relation) ?? 0) + 1);
        knownDegree.set(edge.source, (knownDegree.get(edge.source) ?? 0) + 1);
        if (edge.source !== edge.target)
          knownDegree.set(edge.target, (knownDegree.get(edge.target) ?? 0) + 1);
      }
    }
  }

  let remainingCalls = extended ? 150 : 40;
  let remainingNeighbors = extended ? 150 : 32;
  async function search(query: string) {
    remainingCalls--;
    const result = libraryEntitiesSchema.parse(
      await invoke('graph_search_entities', { query, top_k: 20 })
    );
    return result.entities.slice(0, 20);
  }
  function searchBatch(queries: string[]) {
    const reads = [];
    for (const query of queries) {
      if (!remainingCalls || !timeLeft()) break;
      reads.push(search(query));
    }
    return settleReads(reads);
  }
  async function neighbors(entity: string, direction: 'both' | 'out') {
    remainingCalls--;
    remainingNeighbors--;
    const result = libraryNeighborsSchema.parse(
      await invoke('graph_neighbors', {
        entity,
        direction,
        limit: extended ? Math.max(1, Math.min(500, 2 * summary.edges)) : 100
      })
    );
    if (result.entity !== entity) throw new Error('Unexpected neighbor response');
    return result.edges.filter((edge) => edge.source === entity || edge.target === entity);
  }

  const canExpand = () =>
    summary.edges > edges.length &&
    remainingCalls > 0 &&
    remainingNeighbors > 0 &&
    edges.length < 1500 &&
    timeLeft();

  function takePending(seed?: string) {
    let id = seed;
    if (id === undefined) {
      // Repeatedly observed endpoints can connect several branches. On ties, expand breadth-first.
      let bestDegree = 1;
      for (const candidate of pending) {
        const degree = knownDegree.get(candidate) ?? 0;
        if (id === undefined || degree > bestDegree) {
          id = candidate;
          bestDegree = Math.max(1, degree);
        }
      }
    }
    if (id === undefined) return;
    pending.delete(id);
    return id;
  }

  async function expandBatch(seed?: string) {
    const ids: string[] = [];
    const reads = [];
    while (ids.length < width && pending.size && canExpand()) {
      const id = takePending(ids.length ? undefined : seed)!;
      ids.push(id);
      reads.push(neighbors(id, 'both'));
    }
    const pages = await settleReads(reads);
    for (const incident of pages) addEdges(incident.filter((edge) => edge.source !== edge.target));
    // LinkeeMem returns self-loops once for each direction. A one-way read gives their true count.
    const loops = [];
    for (const [i, incident] of pages.entries()) {
      if (!canExpand()) break;
      if (incident.some((edge) => edge.source === edge.target)) {
        loops.push(neighbors(ids[i]!, 'out'));
      }
    }
    for (const page of await settleReads(loops))
      addEdges(page.filter((edge) => edge.source === edge.target));
  }

  async function expandPending() {
    while (canExpand() && pending.size) await expandBatch();
  }

  const vocabulary = smallGraphSearchTerms(summary);
  const terms = new Set(
    extended
      ? [
          ...graphSearchTerms(summary)
            .filter((term) => vocabulary.has(term))
            .slice(0, width),
          ...vocabulary
        ]
      : graphSearchTerms(summary)
  );
  function nextTerms() {
    let candidates = terms;
    if (extended && !pending.size && edges.length && edges.length < summary.edges) {
      // A fully expanded component cannot yield the missing relations. Their names can
      // seed a disjoint component before we exhaust the rest of the bounded vocabulary.
      const missing = namesByFrequency(summary.relations)
        .filter((name) => (relationCounts.get(name) ?? 0) < summary.relations[name]!)
        .flatMap((name) => [name, ...name]);
      candidates = new Set([...missing.filter((term) => terms.has(term)), ...terms]);
    }
    const batch = [...candidates].slice(0, width);
    for (const term of batch) terms.delete(term);
    return batch;
  }
  while (terms.size) {
    if (!extended && performance.now() - started >= 750) await expandPending();
    if (!timeLeft() || !remainingCalls || nodes.size >= Math.min(summary.nodes, 300)) break;
    const hits = (await searchBatch(nextTerms())).flat();
    for (const node of hits) addNode(node.id, node);
    const seed = hits.find((node) => pending.has(node.id));
    if (canExpand() && pending.size) await expandBatch(seed?.id);
    if (extended && onPreview && !sentPreview && nodes.size && !complete()) {
      await onPreview({ ...summary, graph: snapshot(true) });
      sentPreview = true;
    }
    if (extended) {
      while (canExpand() && pending.size) {
        const before = nodes.size;
        await expandBatch();
        if (nodes.size === before) break;
      }
    }
  }
  await expandPending();

  const allRelations =
    [...relationCounts.keys()].every((name) => Object.hasOwn(summary.relations, name)) &&
    Object.entries(summary.relations).every(
      ([name, count]) => (relationCounts.get(name) ?? 0) === count
    );
  const truncated = !complete() || !allRelations;
  if (extended && !truncated) {
    const missing = new Set(
      [...nodes.values()].filter((node) => !node.type).map((node) => node.id)
    );
    if (missing.size && onPreview) await onPreview({ ...summary, graph: snapshot(false) });
    while (missing.size && remainingCalls && timeLeft()) {
      const ids = [...missing].slice(0, width);
      for (const id of ids) missing.delete(id);
      for (const hits of await searchBatch(ids)) {
        for (const hit of hits) {
          if (nodes.get(hit.id)?.type === '' && hit.type) {
            nodes.set(hit.id, hit);
            missing.delete(hit.id);
          }
        }
      }
    }
  }
  return snapshot(truncated);
}

export async function readLibraryGraph(
  invoke: LibraryCall,
  hasOverview: boolean,
  completeSmallGraph = false,
  onPreview?: GraphPreview
): Promise<Summary> {
  const summary = {
    view: 'graph' as const,
    ...libraryGraphSchema.parse(await invoke(hasOverview ? 'graph_overview' : 'graph_schema', {}))
  };
  if (summary.graph) return summary;
  const graph = await discoverGraph(
    invoke,
    summary,
    completeSmallGraph && canExpandLibraryGraph(summary.nodes, summary.edges),
    onPreview
  );
  return { ...summary, graph };
}

export async function readLibraryNeighbors(invoke: LibraryCall, entity: string) {
  async function page(direction: 'both' | 'out') {
    const result = libraryNeighborsSchema.parse(
      await invoke('graph_neighbors', { entity, direction, limit: 30 })
    );
    if (result.entity !== entity) throw new Error('Unexpected neighbor response');
    return result;
  }
  const result = await page('both');
  const edges = result.edges.filter((edge) => edge.source === entity || edge.target === entity);
  const isLoop = (edge: Edge) => edge.source === entity && edge.target === entity;
  if (!edges.some(isLoop)) return { view: 'neighbors' as const, ...result, edges };
  // The upstream both-direction read emits a self-loop once per direction.
  const outgoing = await page('out');
  return {
    view: 'neighbors' as const,
    entity,
    truncated: result.truncated || outgoing.truncated,
    edges: [...edges.filter((edge) => !isLoop(edge)), ...outgoing.edges.filter(isLoop)]
  };
}
