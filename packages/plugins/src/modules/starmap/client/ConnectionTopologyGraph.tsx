import {
  Background,
  BaseEdge,
  Controls,
  EdgeLabelRenderer,
  Handle,
  MarkerType,
  Position,
  ReactFlow,
  getBezierPath,
  getSmoothStepPath,
  type Edge,
  type EdgeProps,
  type FitViewOptions,
  type Node,
  type NodeProps,
  type XYPosition
} from '@xyflow/react';
import { useEffect, useId, useRef, useState, type PointerEvent } from 'react';
import { ArrowLeftRight, ArrowRight } from 'lucide-react';
import { ListItemButton, Popover } from '@keeco/components/basic';
import { interfaceCopy as copy } from '@keeco/shared/interfaceCopy';
import { useMobileForm } from '@keeco/shared/hooks/useMobileForm';
import {
  topologyNodeKinds,
  topologyRelationship,
  type ConnectionTopology,
  type TopologyEdge,
  type TopologyNode,
  type TopologySelection
} from './connectionTopology';
import { TopologyNodeIcon } from './TopologyNodeIcon';
import '@xyflow/react/dist/style.css';

type GraphNode = Node<{
  node: TopologyNode;
  active: boolean;
  activate(): void;
}>;

type GraphEdge = Edge<{
  name: string;
  source: string;
  target: string;
  link: TopologyEdge;
  links: readonly TopologyEdge[];
  vertical: boolean;
  upstream: boolean;
  sourceOffset: number;
  targetOffset: number;
  throughCenter: boolean;
  active: boolean;
  activate(): void;
}>;

function ConnectionPreview({ id, data }: { id: string; data: NonNullable<GraphEdge['data']> }) {
  const Direction = data.link.kind === 'peer' ? ArrowLeftRight : ArrowRight;
  return (
    <div id={id} className="connection-topology-popover-content">
      <div className="connection-topology-popover-route">
        <span>{data.source}</span>
        <Direction size={15} aria-hidden />
        <span>{data.target}</span>
      </div>
      {data.links.map((link) => (
        <section className="connection-topology-popover-link" key={link.id}>
          <strong>{copy(topologyRelationship(link))}</strong>
          <dl className="connection-topology-popover-facts">
            <dt>{copy('连接状态')}</dt>
            <dd className="connection-topology-link-status" data-tone={link.tone}>
              {copy(link.status)}
            </dd>
            <dt>{copy('连接介质')}</dt>
            <dd>{copy(link.medium)}</dd>
            {link.protocol && (
              <>
                <dt>{copy('数据传输协议')}</dt>
                <dd>{link.protocol}</dd>
              </>
            )}
          </dl>
        </section>
      ))}
    </div>
  );
}

function ConnectionNode({ data }: NodeProps<GraphNode>) {
  const { node, active, activate } = data;
  return (
    <>
      <Handle id="west" type="target" position={Position.Left} />
      <Handle id="north" type="target" position={Position.Top} />
      <ListItemButton
        variant="row"
        className="connection-topology-node nodrag nopan"
        data-current={node.role === 'current' || undefined}
        data-kind={node.kind}
        aria-label={copy('查看节点 {{v0}}，{{v1}}', {
          v0: node.name,
          v1: copy(topologyNodeKinds[node.kind])
        })}
        aria-pressed={active}
        onClick={activate}
      >
        <span className="connection-topology-node-icon">
          <TopologyNodeIcon kind={node.kind} />
        </span>
        <span className="connection-topology-node-copy">
          <strong title={node.name}>{node.name}</strong>
          <small>
            {copy(
              node.role === 'current'
                ? node.kind === 'service'
                  ? '当前服务'
                  : '当前设备'
                : topologyNodeKinds[node.kind]
            )}
          </small>
        </span>
      </ListItemButton>
      <Handle id="east" type="source" position={Position.Right} />
      <Handle id="south" type="source" position={Position.Bottom} />
    </>
  );
}

function ConnectionEdge({ data, id, markerStart, markerEnd, ...positions }: EdgeProps<GraphEdge>) {
  const previewId = useId();
  const [previewOpen, setPreviewOpen] = useState(false);
  const leaveTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const showPreview = previewOpen && !data?.active;

  useEffect(() => () => clearTimeout(leaveTimer.current), []);
  useEffect(() => {
    if (!showPreview) return;
    const dismiss = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setPreviewOpen(false);
    };
    window.addEventListener('keydown', dismiss);
    return () => window.removeEventListener('keydown', dismiss);
  }, [showPreview]);

  function openPreview() {
    if (data?.active) return;
    clearTimeout(leaveTimer.current);
    setPreviewOpen(true);
  }

  function enterPreview(event: PointerEvent) {
    if (event.pointerType !== 'touch') openPreview();
  }

  function leavePreview() {
    clearTimeout(leaveTimer.current);
    leaveTimer.current = setTimeout(() => setPreviewOpen(false), 180);
  }

  function closePreview() {
    clearTimeout(leaveTimer.current);
    setPreviewOpen(false);
  }

  if (!data) return null;
  const { name, link, links, active, upstream, vertical, throughCenter, activate } = data;
  const multiple = links.length > 1;
  const label = multiple
    ? copy('{{v0}} 条连接', { v0: links.length })
    : copy(topologyRelationship(link));
  const tone = multiple && !active ? 'neutral' : link.tone;
  const openDetails = () => {
    closePreview();
    activate();
  };
  const endpoints = {
    ...positions,
    sourceX: positions.sourceX + (vertical ? data.sourceOffset : 0),
    targetX: positions.targetX + (vertical ? data.targetOffset : 0),
    sourceY: positions.sourceY + (vertical ? 0 : data.sourceOffset),
    targetY: positions.targetY + (vertical ? 0 : data.targetOffset)
  };
  const [path, labelX, labelY] = throughCenter
    ? getSmoothStepPath({
        ...endpoints,
        borderRadius: 12,
        offset: 10,
        centerY: upstream ? endpoints.sourceY + 26 : endpoints.targetY - 26
      })
    : getBezierPath(endpoints);
  const x = throughCenter ? (upstream ? endpoints.sourceX : endpoints.targetX) : labelX;
  const y = throughCenter ? (upstream ? endpoints.sourceY + 18 : endpoints.targetY - 18) : labelY;
  return (
    <>
      <g
        className="connection-topology-edge-line"
        onPointerEnter={enterPreview}
        onPointerLeave={leavePreview}
        onClick={closePreview}
      >
        <BaseEdge
          id={id}
          path={path}
          {...(markerStart ? { markerStart } : {})}
          {...(markerEnd ? { markerEnd } : {})}
          style={{
            stroke: edgeStroke(active),
            strokeWidth: active ? 2.25 : 1.5,
            strokeDasharray:
              link.kind === 'agent-client' ? '2 4' : tone === 'success' ? undefined : '5 4'
          }}
        />
      </g>
      <EdgeLabelRenderer>
        <Popover
          trigger={[]}
          open={showPreview}
          destroyOnHidden
          classNames={{ root: 'connection-topology-popover' }}
          content={() => (
            <div onPointerEnter={enterPreview} onPointerLeave={leavePreview}>
              <ConnectionPreview id={previewId} data={data} />
            </div>
          )}
        >
          <ListItemButton
            variant="row"
            className="connection-topology-edge nopan nodrag"
            data-tone={tone}
            aria-label={copy('查看与 {{v0}} 的连接，{{v1}}', {
              v0: name,
              v1: multiple ? label : [label, copy(link.status)].join(' · ')
            })}
            aria-describedby={showPreview ? previewId : undefined}
            aria-pressed={active}
            style={{ left: x, top: y }}
            onPointerEnter={enterPreview}
            onPointerLeave={leavePreview}
            onFocus={(event) => {
              if (event.currentTarget.matches(':focus-visible')) openPreview();
            }}
            onBlur={leavePreview}
            onClick={openDetails}
          >
            {multiple ? (
              <span className="connection-topology-edge-count" aria-hidden>
                {links.length}
              </span>
            ) : (
              <span className="connection-topology-edge-light" aria-hidden />
            )}
          </ListItemButton>
        </Popover>
      </EdgeLabelRenderer>
    </>
  );
}

const nodeTypes = { topology: ConnectionNode };
const edgeTypes = { topology: ConnectionEdge };
const edgeStroke = (active: boolean) =>
  active ? 'var(--keeco-color-primary)' : 'var(--keeco-color-text-tertiary)';

function portOffset(index: number, count: number, span = 54) {
  return (index - (count - 1) / 2) * Math.min(32, span / Math.max(1, count - 1));
}

export function ConnectionTopologyGraph({
  current,
  neighbors,
  selection,
  onSelect
}: ConnectionTopology & {
  selection: TopologySelection | null;
  onSelect(selection: TopologySelection): void;
}) {
  const vertical = useMobileForm();
  const sparse = neighbors.length <= 3;
  const fit: FitViewOptions = {
    padding: vertical ? { x: '12px', top: '8px', bottom: '56px' } : 0.12,
    maxZoom: !vertical && sparse ? 1.1 : 1
  };
  const width = vertical ? 158 : 224;
  const nodes: GraphNode[] = [
    {
      id: current.id,
      type: 'topology',
      width: width + (vertical ? 12 : 16),
      position: { x: 0, y: 0 },
      data: {
        node: current,
        active: selection?.kind === 'node' && selection.id === current.id,
        activate: () => onSelect({ kind: 'node', id: current.id })
      }
    }
  ];
  const edges: GraphEdge[] = [];
  const names = new Map([
    [current.id, current.name],
    ...neighbors.map(({ node }) => [node.id, node.name] as const)
  ]);
  function add(
    { node, edges: links }: ConnectionTopology['neighbors'][number],
    position: XYPosition,
    offset = 0,
    throughCenter = false
  ) {
    const activeLink =
      selection?.kind === 'edge' ? links.find((link) => link.id === selection.id) : undefined;
    const link = activeLink ?? links[0]!;
    const stacked = vertical || link.kind === 'agent-client' || link.kind === 'agent';
    const upstream = node.role === 'upstream';
    const marker = {
      type: MarkerType.ArrowClosed,
      width: 12,
      height: 12,
      color: edgeStroke(Boolean(activeLink))
    };
    nodes.push({
      id: node.id,
      type: 'topology',
      width,
      position,
      data: {
        node,
        active: selection?.kind === 'node' && selection.id === node.id,
        activate: () => onSelect({ kind: 'node', id: node.id })
      }
    });
    edges.push({
      id: node.id,
      type: 'topology',
      source: link.source,
      target: link.target,
      sourceHandle: stacked ? 'south' : 'east',
      targetHandle: stacked ? 'north' : 'west',
      markerEnd: marker,
      ...(link.kind === 'peer' ? { markerStart: marker } : {}),
      data: {
        name: node.name,
        source: names.get(link.source) ?? '',
        target: names.get(link.target) ?? '',
        link,
        links,
        vertical: stacked,
        upstream,
        sourceOffset: upstream ? 0 : offset,
        targetOffset: upstream ? offset : 0,
        throughCenter,
        active: Boolean(activeLink),
        activate: () => onSelect({ kind: 'edge', id: link.id })
      }
    });
  }

  const agentClient = neighbors.find(({ node }) => node.kind === 'agent-client');
  const direct = neighbors.filter(({ node }) => !node.parentId && node.kind !== 'agent-client');
  for (const upstream of [true, false]) {
    const lane = direct.filter(({ node }) => (node.role === 'upstream') === upstream);
    const direction = upstream ? -1 : 1;
    lane.forEach((neighbor, index) => {
      if (!vertical) {
        const row = index - (lane.length - 1) / 2;
        add(
          neighbor,
          { x: direction * (sparse ? 408 : 372), y: row * 120 },
          portOffset(index, lane.length)
        );
        return;
      }
      const row = Math.floor(index / 2);
      const single = index % 2 === 0 && index + 1 === lane.length;
      const x = single && (upstream || !agentClient) ? 0 : index % 2 === 0 ? -90 : 90;
      // The gap between the compact columns carries the edges from the farther rows.
      const offset = row > 0 ? portOffset(index - 2, lane.length - 2, 14) : Math.sign(x) * 27;
      add(neighbor, { x, y: direction * (132 + row * 126) }, offset, row > 0);
    });
  }
  if (agentClient) {
    const y = 136 + Math.max(0, ...nodes.map((node) => node.position.y));
    add(agentClient, { x: 0, y });
    const agents = neighbors.filter(({ node }) => node.parentId === agentClient.node.id);
    const columns = vertical ? 2 : 3;
    agents.forEach((neighbor, index) => {
      const row = Math.floor(index / columns);
      const count = Math.min(columns, agents.length - row * columns);
      const column = index % columns;
      add(
        neighbor,
        { x: (column - (count - 1) / 2) * (vertical ? 180 : 246), y: y + 132 + row * 110 },
        portOffset(column, count)
      );
    });
  }

  return (
    <div
      className="connection-topology-canvas"
      data-compact={vertical || undefined}
      role="group"
      aria-label={copy('节点拓扑')}
    >
      <ReactFlow
        key={JSON.stringify([vertical, ...nodes.map(({ id }) => id)])}
        nodes={nodes}
        edges={edges}
        nodeTypes={nodeTypes}
        edgeTypes={edgeTypes}
        nodeOrigin={[0.5, 0.5]}
        fitView
        fitViewOptions={fit}
        minZoom={Math.min(0.35, 1 / (neighbors.length + 1))}
        maxZoom={1.6}
        nodesDraggable={false}
        nodesConnectable={false}
        nodesFocusable={false}
        edgesFocusable={false}
        elementsSelectable={false}
        disableKeyboardA11y
        panActivationKeyCode={null}
        preventScrolling={false}
        zoomOnScroll={false}
        zoomOnDoubleClick={false}
        proOptions={{ hideAttribution: true }}
        ariaLabelConfig={{
          'controls.ariaLabel': copy('拓扑缩放'),
          'controls.zoomIn.ariaLabel': copy('放大'),
          'controls.zoomOut.ariaLabel': copy('缩小'),
          'controls.fitView.ariaLabel': copy('适应画布')
        }}
        onEdgeClick={(_, edge) => edge.data?.activate()}
      >
        <Background gap={24} size={1} color="var(--keeco-color-split)" />
        <Controls
          showInteractive={false}
          fitViewOptions={fit}
          orientation={vertical ? 'horizontal' : 'vertical'}
          position={vertical ? 'bottom-right' : 'bottom-left'}
        />
      </ReactFlow>
    </div>
  );
}
