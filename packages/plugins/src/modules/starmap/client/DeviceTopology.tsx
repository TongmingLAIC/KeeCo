import { useState, type ReactNode } from 'react';
import { Link } from 'react-router-dom';
import { ChevronRight, Network, Plus, Share2 } from 'lucide-react';
import { Button, ListItemButton, Modal } from '@keeco/components/basic';
import { interfaceCopy as copy } from '@keeco/shared/interfaceCopy';
import { TopologyNodeIcon } from './TopologyNodeIcon';
import { TopologyNodeStatus } from './TopologyStatus';
import { starmapConnectionHref } from './marketRoute';
import {
  topologyNodeKinds,
  type ConnectionTopology,
  type TopologyEdge,
  type TopologyNode
} from './connectionTopology';
import './DeviceTopology.css';

export function DeviceTopology({
  current,
  neighbors,
  view,
  local,
  inspect,
  create
}: ConnectionTopology & {
  view: 'list' | 'graph';
  local: boolean;
  inspect(node: TopologyNode): void;
  create: (() => void) | undefined;
}) {
  const [connecting, setConnecting] = useState(false);
  const branches = neighbors.filter(({ node }) => !node.parentId || node.parentId === current.id);
  function tile(node: TopologyNode, edges?: TopologyEdge[]) {
    return (
      <Button
        className="device-topology-tile"
        variant="outlined"
        color={node.id === current.id ? 'primary' : 'default'}
        onClick={() => inspect(node)}
        title={node.name}
        icon={<TopologyNodeIcon kind={node.kind} size={18} />}
      >
        <span className="device-topology-tile-content">
          <strong>{node.name}</strong>
          {edges && <TopologyNodeStatus edges={edges} />}
        </span>
      </Button>
    );
  }
  function row(node: TopologyNode, status: ReactNode) {
    return (
      <ListItemButton key={node.id} variant="cell" onClick={() => inspect(node)}>
        <span className="device-topology-line">
          <span className="device-topology-icon">
            {view === 'graph' ? (
              <Network size={17} aria-hidden />
            ) : (
              <TopologyNodeIcon kind={node.kind} size={17} />
            )}
          </span>
          <strong>{node.name}</strong>
          <span className="device-topology-state">{status}</span>
          <ChevronRight size={16} aria-hidden />
        </span>
      </ListItemButton>
    );
  }
  return (
    <>
      {view === 'graph' && (
        <div className="device-topology-graph" aria-label={copy('拓扑图')} role="group">
          <div className="device-topology-tree">
            {tile(current)}
            {branches.length > 0 && (
              <div className="device-topology-branches">
                {branches.map(({ node, edges }) => (
                  <div key={node.id} data-tone={edges.length === 1 ? edges[0]?.tone : undefined}>
                    {tile(node, edges)}
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>
      )}
      <div className="device-topology-rows" role="group" aria-label={copy('节点列表')}>
        {row(current, copy(view === 'graph' ? '节点详情' : local ? '当前设备' : '当前 KeeCo 服务'))}
        {branches.map(({ node, edges }) =>
          row(
            node,
            view === 'graph' ? (
              copy(topologyNodeKinds[node.kind])
            ) : node.kind === 'agent-group' ? (
              copy('{{v0}} 位成员', { v0: node.childCount ?? 0 })
            ) : (
              <TopologyNodeStatus edges={edges} />
            )
          )
        )}
        <ListItemButton variant="cell" onClick={() => setConnecting(true)}>
          <span className="device-topology-line">
            <span className="device-topology-icon">
              <Plus size={18} aria-hidden />
            </span>
            <strong>{copy('添加连接')}</strong>
            <span>{copy('连接方式')}</span>
            <ChevronRight size={16} aria-hidden />
          </span>
        </ListItemButton>
      </div>
      {create && (
        <Button type="primary" className="device-topology-action" onClick={create}>
          {copy('新建智能体群')}
        </Button>
      )}
      <Modal
        open={connecting}
        title={copy('添加连接')}
        footer={null}
        onCancel={() => setConnecting(false)}
        overlaySize="navigation"
      >
        {(local ? (['devices', 'enterprise'] as const) : (['devices'] as const)).map((section) => (
          <Link key={section} className="device-topology-link" to={starmapConnectionHref(section)}>
            <Share2 size={17} aria-hidden />
            <span>{copy(section === 'devices' ? '管理设备连接' : '管理企业连接')}</span>
            <ChevronRight size={15} aria-hidden />
          </Link>
        ))}
      </Modal>
    </>
  );
}
