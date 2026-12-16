import { useId, useMemo, useState } from 'react';
import { Button, ContentState, Disclosure, theme } from '@keeco/components/basic';
import { interfaceCopy as copy } from '@keeco/shared/interfaceCopy';
import type { LibraryContent } from '../library-content';
import { MemoryGraphCanvas } from './MemoryGraphCanvas';

type Overview = Extract<LibraryContent, { view: 'graph' }>;
type Neighborhood = Extract<LibraryContent, { view: 'neighbors' }>;
type Edge = Neighborhood['edges'][number];
type Graph = NonNullable<Overview['graph']>;
type Entity = Graph['nodes'][number];

function ranked(counts: Record<string, number>) {
  return Object.entries(counts).sort(([a, x], [b, y]) => y - x || a.localeCompare(b));
}

function useGraphColors() {
  const { token } = theme.useToken();
  return [
    token.cyan,
    token.geekblue,
    token.purple,
    token.gold,
    token.green,
    token.magenta,
    token.blue,
    token.volcano,
    token.lime,
    token.orange
  ].map((color) => 'color-mix(in srgb, ' + color + ' 74%, var(--keeco-color-text-secondary))');
}

function Distribution({
  counts,
  total,
  entityTypes
}: {
  counts: Record<string, number>;
  total: number;
  entityTypes?: boolean;
}) {
  const colors = useGraphColors();
  const entries = ranked(counts);
  const [expanded, setExpanded] = useState(false);
  const listId = useId();
  const shown = expanded ? entries : entries.slice(0, 6);
  const label = copy(entityTypes ? '实体类型' : '关系类型');
  const colorAt = (index: number) => colors[index % colors.length];
  const sum = entries.reduce((acc, [, count]) => acc + count, 0);
  let end = 0;
  const slices =
    entityTypes && sum
      ? entries.map(([, count], index) => {
          const start = end;
          end += (count / sum) * 100;
          return colorAt(index) + ' ' + start + '% ' + end + '%';
        })
      : [];
  return (
    <section className="library-distribution">
      <h3>{label}</h3>
      <div className={entityTypes ? 'library-type-breakdown' : undefined}>
        {entityTypes && (
          <div
            className="library-ring"
            style={
              slices.length
                ? { backgroundImage: 'conic-gradient(' + slices.join(',') + ')' }
                : undefined
            }
          >
            <div>
              <strong>{total}</strong>
              <span>{copy('实体')}</span>
            </div>
          </div>
        )}
        {!entityTypes && (
          <div className="library-edge-total">
            <strong>{total}</strong>
            <span>{copy('条关系')}</span>
          </div>
        )}
        <dl id={listId} className={entityTypes ? 'library-legend' : 'library-ranks'}>
          {shown.map(([name, count], index) => (
            <div key={name}>
              <dt>
                {entityTypes && <i aria-hidden style={{ background: colorAt(index) }} />}
                {name}
              </dt>
              <dd>
                {!entityTypes && (
                  <span className="library-meter" aria-hidden>
                    <i style={{ width: (100 * count) / Math.max(entries[0][1], 1) + '%' }} />
                  </span>
                )}
                <span>{count}</span>
              </dd>
            </div>
          ))}
        </dl>
      </div>
      {entries.length > 6 && (
        <Button
          type="link"
          size="small"
          aria-expanded={expanded}
          aria-controls={listId}
          onClick={() => setExpanded(!expanded)}
        >
          {copy(expanded ? '收起' : '展开全部')}
        </Button>
      )}
    </section>
  );
}

export function LibraryGraphOverview({
  data,
  selected,
  neighborhood,
  searchNodes,
  onSelect
}: {
  data?: Overview;
  selected?: string;
  neighborhood?: Neighborhood;
  searchNodes?: Entity[];
  onSelect?(id?: string): void;
}) {
  const palette = useGraphColors();
  const base = data?.graph;
  const current =
    selected &&
    neighborhood?.entity === selected &&
    (base?.truncated || !base?.nodes.some((node) => node.id === selected))
      ? neighborhood
      : undefined;
  const graph = useMemo(
    () => (current ? withNeighborhood(base, current, searchNodes) : base),
    [base, current, searchNodes]
  );
  const distribution = data && (
    <div className="library-distributions">
      <Distribution entityTypes total={data.nodes} counts={data.node_types} />
      <Distribution total={data.edges} counts={data.relations} />
    </div>
  );
  if (!graph?.nodes.length) {
    if (!data?.nodes) return <ContentState title={copy('图谱中暂无实体')} />;
    return (
      <div className="memory-graph-view">
        <p className="library-meta">{copy('当前连接仅提供类型统计，可搜索实体查看关系。')}</p>
        {distribution}
      </div>
    );
  }
  const typeNames = new Set([
    ...ranked(data?.node_types ?? {}).map(([name]) => name),
    ...graph.nodes.map((node) => node.type)
  ]);
  const colors = new Map(
    Array.from(typeNames, (name, index) => [
      name,
      name ? palette[index % palette.length] : 'var(--keeco-color-text-tertiary)'
    ])
  );
  const names = new Map(graph.nodes.map((node) => [node.id, node.label || node.id]));
  const neighborhoodOnly = !data || !base?.nodes.length;
  const title = copy(neighborhoodOnly ? '实体邻域' : '关系全图');
  const detailEdges = graph.edges.filter(
    (edge) =>
      (edge.source === selected || edge.target === selected) &&
      names.has(edge.source) &&
      names.has(edge.target)
  );
  const count = copy('{{nodes}} 个实体 · {{edges}} 条关系', {
    nodes: neighborhoodOnly ? graph.nodes.length : data.nodes,
    edges: neighborhoodOnly ? graph.edges.length : data.edges
  });
  return (
    <div className="memory-graph-view">
      <section className="memory-graph-panel">
        <header className="memory-graph-heading">
          <h3>{title}</h3>
          <span className="library-meta">{count}</span>
          {graph.truncated && !neighborhoodOnly && (
            <span className="library-meta">
              {copy('当前展示 {{nodes}} 个实体、{{edges}} 条关系', {
                nodes: graph.nodes.length,
                edges: graph.edges.length
              })}
            </span>
          )}
        </header>
        <MemoryGraphCanvas
          graph={graph}
          title={title}
          colors={colors}
          selected={selected}
          onSelect={(id) => onSelect?.(id)}
        />
        <ul className="memory-graph-legend" aria-label={copy('实体类型')}>
          {Array.from(colors).map(([type, color]) => (
            <li key={type}>
              <i style={{ background: color }} aria-hidden />
              {type || copy('类型未知')}
            </li>
          ))}
        </ul>
      </section>
      {selected && names.has(selected) && (
        <RelationDetails
          entity={selected}
          names={names}
          edges={detailEdges}
          partial={current ? current.truncated : graph.truncated}
          onSelect={(id) => onSelect?.(id)}
        />
      )}
      {distribution && (
        <Disclosure className="memory-graph-breakdown">
          <Disclosure.Summary>{copy('类型分布')}</Disclosure.Summary>
          {distribution}
        </Disclosure>
      )}
    </div>
  );
}

function withNeighborhood(
  base: Graph | undefined,
  current: Neighborhood,
  searchNodes?: Entity[]
): Graph {
  const { entity } = current;
  const direct = (edge: Edge) => edge.source === entity || edge.target === entity;
  const visible = base?.edges ?? [];
  const returned = current.edges.filter(direct);
  const incident = mergeDirectEdges(returned, visible.filter(direct), current.truncated);
  const nodes = new Map(base?.nodes.map((node) => [node.id, node]));
  const hits = new Map(searchNodes?.map((node) => [node.id, node]));
  const addNode = (id: string) => {
    const existing = nodes.get(id);
    const hit = hits.get(id);
    if (!existing || hit)
      nodes.set(id, {
        id,
        label: hit?.label && hit.label !== id ? hit.label : existing?.label || id,
        type: existing?.type || hit?.type || ''
      });
  };
  addNode(entity);
  for (const edge of incident) {
    addNode(edge.source);
    addNode(edge.target);
  }
  return {
    nodes: [...nodes.values()],
    edges: [...visible.filter((edge) => !direct(edge)), ...incident],
    truncated: true
  };
}

function mergeDirectEdges(neighbors: Edge[], visible: Edge[], partial: boolean) {
  const remaining = new Set(visible.keys());
  const take = (edge: Edge, exact: boolean) => {
    for (const index of remaining) {
      const known = visible[index]!;
      if (
        known.source !== edge.source ||
        known.target !== edge.target ||
        known.relation !== edge.relation
      )
        continue;
      const weightMatches = exact
        ? (known.weight ?? null) === (edge.weight ?? null)
        : known.weight == null || edge.weight == null;
      if (!weightMatches) continue;
      remaining.delete(index);
      return known;
    }
  };
  // Older neighbor reads omit weight. Match exact weights first so an unknown cannot consume a distinct parallel edge.
  const matches = neighbors.map((edge) => take(edge, true));
  const edges = neighbors.map((edge, index) => {
    const match = matches[index] ?? take(edge, false);
    return edge.weight == null && match?.weight != null ? { ...edge, weight: match.weight } : edge;
  });
  return partial ? [...edges, ...Array.from(remaining, (index) => visible[index]!)] : edges;
}

function RelationDetails({
  entity,
  names,
  edges,
  partial,
  onSelect
}: {
  entity: string;
  names: Map<string, string>;
  edges: Edge[];
  partial: boolean;
  onSelect(id: string): void;
}) {
  return (
    <section className="memory-graph-detail" aria-label={copy('关系详情')}>
      <header className="memory-graph-detail-heading">
        <h3 tabIndex={-1} data-current-entity>
          {names.get(entity) || entity}
        </h3>
        <span className="library-meta">
          {partial
            ? copy('已加载 {{count}} 条直接关系', { count: edges.length })
            : copy('关系数：{{count}}', { count: edges.length })}
        </span>
      </header>
      {edges.length > 0 ? (
        <RelationTable entity={entity} edges={edges} names={names} onSelect={onSelect} />
      ) : (
        !partial && <p className="library-meta">{copy('这个实体暂无关联')}</p>
      )}
    </section>
  );
}

function RelationTable({
  entity,
  edges,
  names,
  onSelect
}: {
  entity: string;
  edges: Edge[];
  names?: Map<string, string>;
  onSelect(id: string): void;
}) {
  return (
    <table aria-label={copy('关系详情')}>
      <thead>
        <tr>
          {['方向', '关系类型', '关联实体', '权重'].map((heading) => (
            <th key={heading} scope="col">
              {copy(heading)}
            </th>
          ))}
        </tr>
      </thead>
      <tbody>
        {edges.map((edge, index) => {
          const outgoing = edge.source === entity;
          const other = outgoing ? edge.target : edge.source;
          const loop = other === entity;
          return (
            <tr key={index}>
              <td>{copy(loop ? '自身关系' : outgoing ? '出向' : '入向')}</td>
              <td>{edge.relation}</td>
              <td>
                {loop ? (
                  names?.get(entity) || entity
                ) : (
                  <Button type="link" inline size="small" onClick={() => onSelect(other)}>
                    {names?.get(other) || other}
                  </Button>
                )}
              </td>
              <td>{edge.weight ?? '—'}</td>
            </tr>
          );
        })}
      </tbody>
    </table>
  );
}
