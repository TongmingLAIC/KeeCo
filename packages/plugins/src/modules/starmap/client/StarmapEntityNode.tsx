import { ChevronDown, ChevronRight, CircleDot, Info, Network, Pencil, Plus } from 'lucide-react';
import { Button, IconButton, ListItemButton, SvgActionGroup } from '@keeco/components/basic';
import { interfaceCopy as copy } from '@keeco/shared/interfaceCopy';
import {
  topologyNodeKinds,
  topologyRelationship,
  type ConnectionTopology,
  type TopologyEdge,
  type TopologyNode,
  type TopologySelection
} from './connectionTopology';
import { groupDirectoryMessage } from './starmapGroupDirectoryMessage';
import { TopologyNodeIcon } from './TopologyNodeIcon';
import { TopologyNodeStatus } from './TopologyStatus';
import './StarmapEntityNode.css';

export type Neighbor = ConnectionTopology['neighbors'][number];
type Point = { x: number; y: number };

interface GroupLayout {
  group: Neighbor;
  expanded: boolean;
  hub: Point;
  stackedLabel: boolean;
  height: number;
  members: { entry: Neighbor; point: Point; width: number }[];
}

type PlacedGroup = GroupLayout & {
  left: number;
  top: number;
  width: number;
  continues: boolean;
  lastRow: boolean;
};

export function layoutEntityGroups(
  groups: Neighbor[],
  children: ReadonlyMap<string, Neighbor[]>,
  expanded: ReadonlySet<string> | undefined,
  width: number,
  compact: boolean,
  selectedId?: string
) {
  const result: PlacedGroup[] = [];
  let y = 0;
  for (let index = 0; index < groups.length;) {
    const first = groups[index]!;
    const open = expanded?.has(first.node.id) ?? false;
    const row = [first];
    index++;
    while (
      !open &&
      row.length < (compact ? 2 : 3) &&
      index < groups.length &&
      !expanded?.has(groups[index]!.node.id)
    ) {
      row.push(groups[index++]!);
    }
    const cell = width / row.length;
    const cells = row.map((group) =>
      layoutGroup(group, open, children.get(group.node.id) ?? [], cell, compact)
    );
    const cellCaptionWidth = Math.min(144, cell * 0.92);
    for (const cluster of cells) {
      const selected = cluster.members.find(({ entry }) => entry.node.id === selectedId);
      if (!selected) continue;
      const extra = extraNameHeight(selected.entry.node, selectedId, selected.width);
      if (!extra) continue;
      for (const member of cluster.members) {
        if (member.point.y > selected.point.y) member.point.y += extra;
      }
      cluster.height += extra;
    }
    const height = Math.max(
      ...cells.map((cluster) => {
        const hubWidth = cluster.stackedLabel
          ? cluster.members.length
            ? cell * 0.3
            : cellCaptionWidth
          : cell - 150;
        return cluster.height + extraNameHeight(cluster.group.node, selectedId, hubWidth);
      })
    );
    for (const [column, cluster] of cells.entries()) {
      result.push({
        ...cluster,
        height,
        left: cell * column,
        top: y,
        width: cell,
        continues: column + 1 < row.length,
        lastRow: index === groups.length
      });
    }
    y += result[result.length - 1]!.height;
  }
  return result;
}

function extraNameHeight(
  node: TopologyNode,
  selectedId: string | undefined,
  availableWidth: number
) {
  if (node.id !== selectedId) return 0;
  const textWidth = Array.from(node.name).reduce(
    (total, char) => total + (/^[ -~]$/.test(char) ? 10 : 18),
    0
  );
  return Math.max(0, Math.ceil(textWidth / Math.max(40, availableWidth - 8)) - 2) * 22;
}

export function entityHeaderHeight(data: EntityData) {
  const width = data.width - (data.open ? 122 : data.card ? 110 : 10);
  return (
    (data.open ? 76 : data.card ? 90 : 124) +
    (data.edges.length && !data.card ? 22 : 0) +
    extraNameHeight(
      data.node,
      data.selection?.kind === 'node' ? data.selection.id : undefined,
      width
    )
  );
}

function layoutGroup(
  group: Neighbor,
  open: boolean,
  members: Neighbor[],
  width: number,
  compact: boolean
): GroupLayout {
  if (!open)
    return {
      group,
      expanded: false,
      hub: { x: width / 2, y: 42 },
      stackedLabel: true,
      members: [],
      height: 120
    };
  if (!members.length) {
    return {
      group,
      expanded: open,
      hub: { x: 48, y: 34 },
      stackedLabel: false,
      members: [],
      height: 102
    };
  }
  const oneSide = compact || members.length === 1;
  if (!oneSide && members.length === 2) {
    return {
      group,
      expanded: true,
      hub: { x: width / 2, y: 47 },
      stackedLabel: true,
      height: 170,
      members: members.map((entry, index) => ({
        entry,
        width: width * 0.25,
        point: { x: width * (index ? 0.8 : 0.2), y: 95 }
      }))
    };
  }
  const rows = oneSide ? members.length : Math.ceil(members.length / 2);
  const rowHeight = 72;
  const height = Math.max(146, 64 + rows * rowHeight);
  const hub = { x: oneSide ? width * 0.26 : width / 2, y: height / 2 - 12 };
  const memberWidth = oneSide ? Math.min(172, width * 0.44) : width * 0.275;
  const points = members.map((entry, index) => {
    const left = !oneSide && index % 2 === 0;
    const row = oneSide ? index : Math.floor(index / 2);
    const count = oneSide ? rows : left ? rows : Math.floor(members.length / 2);
    return {
      entry,
      width: memberWidth,
      point: {
        x: left ? 22 + memberWidth / 2 : width - 16 - memberWidth / 2,
        y: height / 2 + (row - (count - 1) / 2) * rowHeight
      }
    };
  });
  return { group, expanded: open, hub, stackedLabel: true, members: points, height };
}

export function topologyNodeCount(node: TopologyNode) {
  return node.childCount === undefined
    ? undefined
    : copy(node.kind === 'agent-group' ? '{{v0}} 位成员' : '{{v0}} 个群', { v0: node.childCount });
}

export function topologyNodeLabel(node: TopologyNode) {
  return copy('查看节点 {{v0}}，{{v1}}', {
    v0: node.name,
    v1: [copy(topologyNodeKinds[node.kind]), topologyNodeCount(node)].filter(Boolean).join(' · ')
  });
}

interface EntityData {
  card?: boolean;
  node: TopologyNode;
  edges: TopologyEdge[];
  current: boolean;
  open?: boolean;
  width: number;
  clusters: PlacedGroup[];
  message?: string;
  selection: TopologySelection | null;
  onSelect(selection: TopologySelection): void;
  onInspect?: (node: TopologyNode) => void;
  editGroupAction?: (node: TopologyNode) => (() => void) | undefined;
}

export function entitySize(data: EntityData) {
  if (!data.open) return entityHeaderHeight(data);
  return (
    entityHeaderHeight(data) +
    data.clusters.reduce((h, cluster) => Math.max(h, cluster.top + cluster.height), 0) +
    (data.message ? 56 : 0) +
    (data.editGroupAction?.(data.node) ? 48 : 0)
  );
}

function OwnershipEdge({
  edge,
  child,
  path,
  selection,
  onSelect
}: {
  edge: TopologyEdge;
  child: TopologyNode;
  path: string;
} & Pick<EntityData, 'selection' | 'onSelect'>) {
  return (
    <SvgActionGroup
      className="starmap-ownership-edge nopan nodrag"
      data-kind={edge.kind}
      data-membership-edge={edge.id}
      aria-pressed={selection?.kind === 'edge' && selection.id === edge.id}
      aria-label={copy('查看与 {{v0}} 的连接，{{v1}}', {
        v0: child.name,
        v1: copy(topologyRelationship(edge))
      })}
      onActivate={() => onSelect({ kind: 'edge', id: edge.id })}
    >
      <path d={path} className="starmap-edge-hit" />
      <path d={path} className="starmap-edge-ink" />
    </SvgActionGroup>
  );
}

function AgentCluster({
  cluster,
  selection,
  onSelect,
  editGroupAction
}: {
  cluster: PlacedGroup;
} & Pick<EntityData, 'selection' | 'onSelect' | 'editGroupAction'>) {
  const {
    group: { node, edges },
    hub,
    stackedLabel,
    members,
    expanded,
    height,
    width,
    top,
    left,
    continues,
    lastRow
  } = cluster;
  const edit = expanded && editGroupAction?.(node);
  const Disclosure = expanded ? ChevronDown : ChevronRight;
  const selected = selection?.kind === 'node' && selection.id === node.id;
  const branchY = stackedLabel ? 10 : hub.y;
  const groupPath = stackedLabel
    ? `M ${left ? 0 : 9} ${branchY} H ${hub.x - 8} Q ${hub.x} ${branchY} ${hub.x} ${branchY + 8} V ${hub.y}`
    : `M 9 ${hub.y} H ${hub.x}`;
  return (
    <div
      className="starmap-cluster"
      data-group-id={node.id}
      data-open={expanded || undefined}
      role="group"
      aria-label={node.name}
      style={{ height, width, top, left }}
    >
      <svg className="starmap-cluster-lines" width={width} height={height}>
        {!left && (
          <path d={`M 9 0 V ${lastRow ? branchY : height}`} className="starmap-entity-trunk" />
        )}
        {continues && (
          <path d={`M ${hub.x - 8} ${branchY} H ${width}`} className="starmap-entity-trunk" />
        )}
        <OwnershipEdge
          edge={edges[0]!}
          child={node}
          path={groupPath}
          selection={selection}
          onSelect={onSelect}
        />
        {members.map(({ entry, point }) => {
          const side = point.x < hub.x ? -1 : 1;
          const start = hub.x + side * 18;
          const end = point.x - side * 14;
          const middle = (start + end) / 2;
          const path = `M ${start} ${hub.y} C ${middle} ${hub.y}, ${middle} ${point.y}, ${end} ${point.y}`;
          return (
            <OwnershipEdge
              key={entry.node.id}
              edge={entry.edges[0]!}
              child={entry.node}
              path={path}
              selection={selection}
              onSelect={onSelect}
            />
          );
        })}
      </svg>
      <ListItemButton
        variant="row"
        className="starmap-hub nodrag nopan"
        data-stacked={stackedLabel || undefined}
        data-orbit={members.length > 0 || undefined}
        aria-label={topologyNodeLabel(node)}
        aria-expanded={node.expandable ? expanded : undefined}
        aria-pressed={selected}
        title={node.name}
        style={{ left: hub.x, top: hub.y }}
        onClick={() => onSelect({ kind: 'node', id: node.id })}
      >
        <span className="starmap-hub-symbol">
          <Network size={20} aria-hidden />
        </span>
        <span className="starmap-hub-caption">
          <strong>{node.name}</strong>
          <span>
            {topologyNodeCount(node)}
            {node.expandable && <Disclosure size={12} aria-hidden />}
          </span>
        </span>
      </ListItemButton>
      {expanded && !node.childCount && (
        <div className="starmap-cluster-empty">{groupDirectoryMessage(node)}</div>
      )}
      {edit && (
        <IconButton
          label={copy('编辑智能体群')}
          icon={<Pencil size={15} aria-hidden />}
          className="starmap-inline-action starmap-edit-group nodrag nopan"
          style={members.length ? { left: hub.x + 22, top: 2 } : undefined}
          onClick={edit}
        />
      )}
      {members.map(({ entry, point, width: memberWidth }) => (
        <ListItemButton
          variant={current && !open ? 'media-row' : 'row'}
          key={entry.node.id}
          className="starmap-member nodrag nopan"
          aria-label={topologyNodeLabel(entry.node)}
          title={entry.node.name}
          aria-pressed={selection?.kind === 'node' && selection.id === entry.node.id}
          style={{ left: point.x, top: point.y, width: memberWidth }}
          onClick={() => onSelect({ kind: 'node', id: entry.node.id })}
        >
          <TopologyNodeIcon kind={entry.node.kind} size={16} />
          <span>{entry.node.name}</span>
        </ListItemButton>
      ))}
    </div>
  );
}

export function StarmapEntityNode(data: EntityData) {
  const {
    node,
    current,
    open,
    onSelect,
    onInspect,
    editGroupAction,
    selection,
    clusters,
    message
  } = data;
  const create = open && editGroupAction?.(node);
  const Disclosure = open ? ChevronDown : ChevronRight;
  const kind = current
    ? node.kind === 'service'
      ? '当前服务'
      : '当前设备'
    : topologyNodeKinds[node.kind];
  return (
    <div
      className="starmap-entity"
      role="group"
      aria-label={node.name}
      data-entity-id={node.id}
      data-current={current || undefined}
      data-entity-kind={node.kind}
      data-tone={data.edges.length === 1 ? data.edges[0]?.tone : undefined}
      data-open={open || undefined}
    >
      <div className="starmap-entity-header" style={{ height: entityHeaderHeight(data) - 2 }}>
        {open && clusters.length > 0 && (
          <svg className="starmap-landmark-wire" viewBox="0 0 48 18" aria-hidden>
            <path d="M 41 0 V 4 Q 41 9 36 9 H 15 Q 9 9 9 15 V 18" />
          </svg>
        )}
        <ListItemButton
          variant="row"
          className="starmap-entity-button nodrag nopan"
          aria-label={topologyNodeLabel(node)}
          aria-description={
            data.edges.length ? data.edges.map((edge) => copy(edge.status)).join(' · ') : undefined
          }
          aria-expanded={open}
          aria-pressed={selection?.kind === 'node' && selection.id === node.id}
          title={node.name}
          onClick={() => onSelect({ kind: 'node', id: node.id })}
        >
          <span className="starmap-entity-summary">
            <span className="starmap-entity-symbol">
              <TopologyNodeIcon kind={node.kind} size={24} />
            </span>
            <span className="starmap-entity-caption">
              <strong>{node.name}</strong>
              <small>
                {[copy(kind), topologyNodeCount(node)].filter(Boolean).join(' · ')}
                {open !== undefined && <Disclosure size={13} aria-hidden />}
              </small>
              {data.edges.length > 0 && <TopologyNodeStatus edges={data.edges} />}
            </span>
          </span>
        </ListItemButton>
        {onInspect && (
          <IconButton
            className="starmap-inline-action nodrag nopan"
            label={copy('节点详情')}
            icon={<Info size={17} aria-hidden />}
            onClick={() => onInspect(node)}
          />
        )}
      </div>
      {open && (
        <>
          {clusters.length > 0 && (
            <div
              className="starmap-cluster-field"
              style={{
                height: clusters[clusters.length - 1]!.top + clusters[clusters.length - 1]!.height
              }}
            >
              {clusters.map((cluster) => (
                <AgentCluster key={cluster.group.node.id} {...data} cluster={cluster} />
              ))}
            </div>
          )}
          {message && (
            <p className="starmap-entity-message" role="status">
              <CircleDot size={15} aria-hidden />
              {message}
            </p>
          )}
          {create && (
            <div className="starmap-entity-footer">
              <Button
                color="primary"
                variant="text"
                onClick={create}
                className="starmap-create-group nodrag nopan"
                icon={<Plus size={16} aria-hidden />}
              >
                {copy('新建智能体群')}
              </Button>
            </div>
          )}
        </>
      )}
    </div>
  );
}

export type { EntityData };
