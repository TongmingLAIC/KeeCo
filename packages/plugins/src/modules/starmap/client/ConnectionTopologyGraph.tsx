import {
  Background,
  BackgroundVariant,
  BaseEdge,
  Controls,
  EdgeLabelRenderer,
  Handle,
  MarkerType,
  Position,
  ReactFlow,
  getBezierPath,
  getSmoothStepPath,
  getViewportForBounds,
  useReactFlow,
  useStore,
  type Edge,
  type EdgeProps,
  type FitViewOptions,
  type Node,
  type NodeProps,
  type Rect,
  type XYPosition
} from '@xyflow/react';
import { useEffect, useId, useMemo, useRef, useState, type PointerEvent } from 'react';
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
  type TopologyTone,
  type TopologySelection
} from './connectionTopology';
import { groupDirectoryMessage } from './starmapGroupDirectoryMessage';
import type { GroupDirectoryState } from './useStarmapAgentGroups';
import {
  entityHeaderHeight,
  entitySize,
  layoutEntityGroups,
  StarmapEntityNode,
  topologyNodeLabel,
  type EntityData,
  type Neighbor
} from './StarmapEntityNode';
import { TopologyNodeIcon } from './TopologyNodeIcon';
import { TopologySignal, TopologyStatus } from './TopologyStatus';
import '@xyflow/react/dist/style.css';

type GraphNode = Node<{
  node: TopologyNode;
  active: boolean;

  entity?: EntityData;
  activate(): void;
}>;

type GraphEdge = Edge<{
  name: string;
  source: string;
  target: string;
  link: TopologyEdge;
  links: readonly TopologyEdge[];
  vertical: boolean;
  named: boolean;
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
            <dd>
              <TopologyStatus edge={link} />
            </dd>
            {link.medium && (
              <>
                <dt>{copy('连接介质')}</dt>
                <dd>{copy(link.medium)}</dd>
              </>
            )}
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
  const landmark = data.entity && !data.entity.open && !data.entity.card;
  const west = landmark ? { left: 'calc(50% - 26px)', top: 28 } : undefined;
  const east = landmark ? { right: 'calc(50% - 26px)', top: 28 } : undefined;
  const north = landmark
    ? { top: 2 }
    : data.entity?.open
      ? { left: 'var(--starmap-site-x)', top: entityHeaderHeight(data.entity) / 2 - 27 }
      : undefined;
  return (
    <>
      <Handle id="west" type="target" position={Position.Left} style={west} />
      <Handle id="north" type="target" position={Position.Top} style={north} />
      {data.entity ? (
        <StarmapEntityNode {...data.entity} />
      ) : (
        <ListItemButton
          variant="row"
          className="connection-topology-node nodrag nopan"
          data-kind={node.kind}
          aria-label={topologyNodeLabel(node)}
          aria-pressed={active}
          onClick={activate}
        >
          <span className="connection-topology-node-icon">
            <TopologyNodeIcon kind={node.kind} />
          </span>
          <span className="connection-topology-node-copy">
            <strong title={node.name}>{node.name}</strong>
            <small>{copy(topologyNodeKinds[node.kind])}</small>
          </span>
        </ListItemButton>
      )}
      <Handle id="east" type="source" position={Position.Right} style={east} />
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
  const named = data.named || active;
  const tone = multiple && !active ? 'neutral' : link.tone;
  const phase = multiple && !active ? undefined : link.phase;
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
        data-phase={phase}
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
            stroke: edgeStroke(tone),
            strokeWidth: active ? 2.75 : 1.75,
            strokeLinecap: 'round',
            strokeDasharray:
              tone === 'success'
                ? undefined
                : tone === 'progress'
                  ? '6 5'
                  : tone === 'danger'
                    ? '8 5 2 5'
                    : '2 5'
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
            data-named={named || undefined}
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
            {named ? (
              <span className="starmap-edge-caption" aria-hidden>
                <TopologySignal phase={phase} />
                {label}
              </span>
            ) : multiple ? (
              <span className="connection-topology-edge-count" aria-hidden>
                {links.length}
              </span>
            ) : (
              <span className="connection-topology-edge-signal" aria-hidden>
                <TopologySignal phase={phase} />
              </span>
            )}
          </ListItemButton>
        </Popover>
      </EdgeLabelRenderer>
    </>
  );
}

const nodeTypes = { topology: ConnectionNode };
const edgeTypes = { topology: ConnectionEdge };
const edgeStroke = (tone: TopologyTone) =>
  ({
    neutral: 'var(--starmap-network-line)',
    progress: 'var(--keeco-color-primary)',
    success: 'var(--keeco-color-success-on-soft)',
    warning: 'var(--keeco-color-warning-on-soft)',
    danger: 'var(--keeco-color-danger-on-soft)'
  })[tone];

function portOffset(index: number, count: number, span = 54) {
  return (index - (count - 1) / 2) * Math.min(32, span / Math.max(1, count - 1));
}

interface PlacedNode extends GraphNode {
  width: number;
  height: number;
}

function FitTopology({
  layoutKey,
  target,
  owner,
  bounds,
  exploring,
  navigationRevision,
  hasSelection
}: {
  layoutKey: string;
  target: XYPosition;
  owner: PlacedNode;
  bounds: Rect;
  exploring: boolean;
  navigationRevision: number;
  hasSelection: boolean;
}) {
  const { setViewport, getViewport, viewportInitialized } = useReactFlow();
  const canvas = useStore((state) => state.domNode);
  const width = useStore((state) => state.width);
  const height = useStore((state) => state.height);
  useEffect(() => {
    if (!canvas) return;
    const reveal = (event: FocusEvent) => {
      const element = event.target;
      if (
        !(element instanceof Element) ||
        !element.matches(':focus-visible') ||
        !element.closest('.react-flow__node, .react-flow__edgelabel-renderer')
      )
        return;
      const rect = element.getBoundingClientRect();
      const bounds = canvas.getBoundingClientRect();
      if (!bounds.width || !bounds.height) return;
      const dx =
        Math.max(0, bounds.left + 12 - rect.left) - Math.max(0, rect.right - bounds.right + 12);
      const dy =
        Math.max(0, bounds.top + 12 - rect.top) - Math.max(0, rect.bottom - bounds.bottom + 52);
      if (dx || dy) {
        const view = getViewport();
        void setViewport({ ...view, x: view.x + dx, y: view.y + dy });
      }
    };
    canvas.addEventListener('focusin', reveal);
    return () => canvas.removeEventListener('focusin', reveal);
  }, [canvas, getViewport, setViewport]);
  const lastNavigation = useRef(navigationRevision);
  const geometry = useRef({ target, owner, bounds, hasSelection });
  geometry.current = { target, owner, bounds, hasSelection };
  useEffect(() => {
    if (!viewportInitialized || !width || !height) return;
    const { target: anchor, owner: box, bounds: all } = geometry.current;
    const navigating =
      lastNavigation.current !== navigationRevision && geometry.current.hasSelection;
    lastNavigation.current = navigationRevision;
    const availableWidth = width - 24;
    const availableHeight = height - 90;
    if (
      (!exploring || (all.width <= availableWidth && all.height <= availableHeight)) &&
      !navigating
    ) {
      void setViewport(
        getViewportForBounds(all, width, height, 0.02, 1, {
          x: '12px',
          top: '24px',
          bottom: '66px'
        })
      );
      return;
    }
    const zoom = Math.min(1, Math.max(0.25, availableWidth / box.width));
    const x = box.position.x;
    const y = box.height * zoom <= availableHeight ? box.position.y : anchor.y;
    void setViewport({ zoom, x: width / 2 - x * zoom, y: (height - 42) / 2 - y * zoom });
  }, [viewportInitialized, width, height, layoutKey, exploring, navigationRevision, setViewport]);
  return null;
}

export function ConnectionTopologyGraph({
  current,
  neighbors,
  selection,
  expanded,
  onSelect,
  directoryStates,
  editGroupAction,
  onInspect,
  fitOverview = false,
  standalone = false,
  navigationRevision = 0
}: ConnectionTopology & {
  selection: TopologySelection | null;
  expanded?: ReadonlySet<string>;
  navigationRevision?: number;
  fitOverview?: boolean;
  standalone?: boolean;
  directoryStates?: ReadonlyMap<string, GroupDirectoryState>;
  editGroupAction?: EntityData['editGroupAction'];
  onInspect?: EntityData['onInspect'];
  onSelect(selection: TopologySelection): void;
}) {
  const vertical = useMobileForm();
  const fit = useMemo<FitViewOptions>(
    () => ({
      padding: vertical ? { x: '10px', top: '12px', bottom: '54px' } : 0.13,
      maxZoom: 1
    }),
    [vertical]
  );
  const children = new Map<string, Neighbor[]>();
  for (const neighbor of neighbors) {
    const parent = neighbor.node.parentId;
    if (!parent) continue;
    const list = children.get(parent);
    if (list) list.push(neighbor);
    else children.set(parent, [neighbor]);
  }
  const outer = neighbors.filter(
    ({ node }) =>
      node.kind !== 'agent-group' && (node.kind !== 'agent-member' || node.role === 'candidate')
  );
  const placed = new Map<string, PlacedNode>();
  for (const { node, edges } of [{ node: current, edges: [] }, ...outer]) {
    const currentNode = node.id === current.id;
    const open = node.expandable && expanded ? expanded.has(node.id) : undefined;
    const isEntity = node.kind === 'device' || node.kind === 'service';
    const card = standalone && isEntity && !open;
    const width = open ? (vertical ? 300 : 470) : vertical ? 148 : card ? 248 : 194;
    const message = open ? groupDirectoryMessage(node, directoryStates?.get(node.id)) : undefined;
    const entity: EntityData | undefined = isEntity
      ? {
          node,
          edges,
          current: currentNode,
          card,
          width,
          selection,
          onSelect,
          ...(open !== undefined && { open }),
          ...(message && { message }),
          ...(onInspect && { onInspect }),
          ...(editGroupAction && { editGroupAction }),
          clusters: layoutEntityGroups(
            (children.get(node.id) ?? []).filter(({ node: child }) => child.kind === 'agent-group'),
            children,
            expanded,
            width - 2,
            vertical,
            selection?.kind === 'node' ? selection.id : undefined
          )
        }
      : undefined;
    const height = entity ? entitySize(entity) : vertical ? 72 : 76;
    placed.set(node.id, {
      id: node.id,
      type: 'topology',
      style: { pointerEvents: 'auto' },
      width,
      height,
      initialHeight: height,
      position: { x: 0, y: 0 },
      data: {
        node,
        active: selection?.kind === 'node' && selection.id === node.id,
        ...(entity && { entity }),
        activate: () => onSelect({ kind: 'node', id: node.id })
      }
    });
  }
  const center = placed.get(current.id)!;
  const client = outer.find(({ node }) => node.kind === 'agent-client');
  const direct = outer.filter(({ node }) => !node.parentId && node.kind !== 'agent-client');
  const offsets = new Map<string, number>();
  const routed = new Set<string>();
  function verticalLane(
    boxes: PlacedNode[],
    parent: PlacedNode,
    sign: number,
    edgeY = parent.position.y + (sign * parent.height) / 2
  ) {
    let y = edgeY + sign * (vertical ? 48 : 82);
    for (let i = 0; i < boxes.length; i += 2) {
      const row = boxes.slice(i, i + 2);
      for (const [column, box] of row.entries()) {
        const side = column ? 1 : -1;
        const single = boxes.length === 1;
        box.position = {
          x: parent.position.x + (single ? 0 : side * (18 + box.width / 2)),
          y: y + (sign * box.height) / 2
        };
        if (i > 0) routed.add(box.id);
        offsets.set(
          box.id,
          i > 0 ? portOffset(i + column - 2, boxes.length - 2, 16) : single ? 0 : side * 22
        );
      }
      y += sign * (Math.max(...row.map((box) => box.height)) + (vertical ? 48 : 80));
    }
  }
  const hosted = client ? placed.get(client.node.id) : undefined;
  const downstream = direct.filter(({ node }) => node.role !== 'upstream');
  for (const upstream of [true, false]) {
    const lane = direct
      .filter(({ node }) => (node.role === 'upstream') === upstream)
      .map(({ node }) => placed.get(node.id)!);
    const sign = upstream ? -1 : 1;
    if (vertical) {
      if (!upstream && hosted && lane.length <= 1) lane.push(hosted);
      verticalLane(lane, center, sign);
      continue;
    }
    const height = lane.reduce((sum, box) => sum + box.height + 38, -38);
    let start = -height / 2;
    for (const [index, box] of lane.entries()) {
      box.position = {
        x: sign * (center.width / 2 + 116 + box.width / 2),
        y: start + box.height / 2
      };
      start += box.height + 38;
      offsets.set(box.id, portOffset(index, lane.length));
    }
  }
  if (hosted) {
    if (!vertical || downstream.length > 1) {
      const bottom = Math.max(
        center.height / 2,
        ...(vertical ? downstream : direct).map(({ node }) => {
          const box = placed.get(node.id)!;
          return box.position.y + box.height / 2;
        })
      );
      hosted.position = { x: 0, y: bottom + 90 + hosted.height / 2 };
    }
    const agents = (children.get(hosted.id) ?? []).map(({ node }) => placed.get(node.id)!);
    if (!vertical && agents.length === 3) {
      agents.forEach((box, index) => {
        box.position = {
          x: hosted.position.x + (index - 1) * (box.width + 34),
          y: hosted.position.y + hosted.height / 2 + 90 + box.height / 2
        };
        offsets.set(box.id, portOffset(index, 3));
      });
    } else {
      const baseline = Math.max(
        hosted.position.y + hosted.height / 2,
        ...downstream.map(({ node }) => {
          const box = placed.get(node.id)!;
          return box.position.y + box.height / 2;
        })
      );
      verticalLane(agents, hosted, 1, baseline);
    }
  }
  const nodes = [...placed.values()];
  const edges: GraphEdge[] = outer.map(({ node, edges: links }) => {
    const active =
      selection?.kind === 'edge' ? links.find((link) => link.id === selection.id) : undefined;
    const link = active ?? links[0]!;
    const upstream = node.role === 'upstream';
    const stacked = vertical || link.kind === 'agent' || link.kind === 'agent-client';
    const laneOffset = offsets.get(node.id) ?? 0;
    const currentPortIsLandmark = !stacked && center.data.entity && !center.data.entity.open;
    const offset = currentPortIsLandmark ? Math.max(-8, Math.min(8, laneOffset)) : laneOffset;
    const marker = {
      type: MarkerType.ArrowClosed,
      width: 12,
      height: 12,
      color: edgeStroke(links.length > 1 && !active ? 'neutral' : link.tone)
    };
    return {
      id: node.id,
      type: 'topology',
      source: link.source,
      target: link.target,
      sourceHandle: stacked ? 'south' : 'east',
      targetHandle: stacked ? 'north' : 'west',
      markerEnd: marker,
      ...(link.kind === 'peer' && { markerStart: marker }),
      data: {
        name: node.name,
        source: placed.get(link.source)?.data.node.name ?? '',
        target: placed.get(link.target)?.data.node.name ?? '',
        link,
        links,
        vertical: stacked,
        named:
          direct.length <= 4 &&
          (link.kind === 'enterprise' ||
            (link.kind === 'peer' && (!vertical || downstream.length === 1))),
        upstream,
        sourceOffset: upstream ? 0 : offset,
        targetOffset: upstream ? offset : 0,
        throughCenter: routed.has(node.id),
        active: !!active,
        activate: () => onSelect({ kind: 'edge', id: link.id })
      }
    };
  });
  const left = Math.min(...nodes.map((box) => box.position.x - box.width / 2));
  const top = Math.min(...nodes.map((box) => box.position.y - box.height / 2));
  const bounds = {
    x: left,
    y: top,
    width: Math.max(...nodes.map((box) => box.position.x + box.width / 2)) - left,
    height: Math.max(...nodes.map((box) => box.position.y + box.height / 2)) - top
  };
  let owner = center;
  let target = center.position;
  for (const box of nodes) {
    if (selection?.id === box.id || (!selection && box.id === center.id)) {
      owner = box;
      target =
        box.height > 330
          ? { x: box.position.x, y: box.position.y - box.height / 2 + 130 }
          : box.position;
    }
    const y =
      box.position.y - box.height / 2 + (box.data.entity ? entityHeaderHeight(box.data.entity) : 0);
    for (const cluster of box.data.entity?.clusters ?? []) {
      const member = cluster.members.find(({ entry }) => selection?.id === entry.node.id);
      if (member || selection?.id === cluster.group.node.id) {
        owner = box;
        const point = member?.point ?? cluster.hub;
        target = {
          x: box.position.x - box.width / 2 + cluster.left + point.x,
          y: y + cluster.top + point.y
        };
      }
    }
  }
  const layoutKey = JSON.stringify(
    nodes.map(({ id, width, height, data }) => [
      id,
      width,
      height,
      data.entity?.clusters.map((cluster) => [cluster.group.node.id, cluster.expanded])
    ])
  );
  return (
    <div
      className="connection-topology-canvas"
      data-compact={vertical || undefined}
      role="group"
      aria-label={copy('节点拓扑')}
    >
      <ReactFlow
        nodes={nodes}
        edges={edges}
        nodeTypes={nodeTypes}
        edgeTypes={edgeTypes}
        nodeOrigin={[0.5, 0.5]}
        minZoom={Math.min(0.3, 1 / (nodes.length + 1))}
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
        <FitTopology
          layoutKey={layoutKey}
          bounds={bounds}
          owner={owner}
          target={target}
          exploring={Boolean(expanded?.size) && !fitOverview}
          navigationRevision={navigationRevision}
          hasSelection={selection?.kind === 'node'}
        />
        <Background
          variant={standalone ? BackgroundVariant.Lines : BackgroundVariant.Dots}
          gap={standalone ? 36 : 24}
          size={1.1}
          color="var(--starmap-map-dot)"
        />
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
