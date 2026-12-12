import type { ReactNode } from 'react';
import { ArrowLeft, ArrowLeftRight, ArrowRight, X } from 'lucide-react';
import { IconButton, ListItemButton, Select } from '@keeco/components/basic';
import { interfaceCopy as copy } from '@keeco/shared/interfaceCopy';
import { interfaceLocale } from '@keeco/shared/interfaceLocale';
import { isResourceConnectionAvailable } from '@keeco/shared/api/accountResourceCatalog';
import {
  topologyNodeKinds,
  topologyRelationship,
  topologyRoles,
  type TopologyEdge,
  type TopologyNode
} from './connectionTopology';
import { PeerSharing } from './PeerSharing';
import { TopologyNodeIcon } from './TopologyNodeIcon';

export function ConnectionTopologyDetails({
  edge,
  links,
  source,
  target,
  now,
  resources,
  select,
  onClose
}: {
  edge: TopologyEdge;
  links: TopologyEdge[];
  source: string;
  target: string;
  now: number;
  resources?: ReactNode;
  select(id: string): void;
  onClose(): void;
}) {
  const Arrow = edge.kind === 'peer' ? ArrowLeftRight : ArrowRight;
  return (
    <aside tabIndex={-1} className="connection-topology-details" aria-label={copy('关系详情')}>
      <div className="connection-topology-card connection-topology-summary">
        <div className="connection-topology-detail-heading">
          <h3>
            <span>{source}</span>
            <Arrow size={17} aria-hidden />
            <span>{target}</span>
          </h3>
          <IconButton icon={<X size={16} />} label={copy('关闭详情')} onClick={onClose} />
        </div>
        {links.length > 1 && (
          <Select
            aria-label={copy('选择连接')}
            value={edge.id}
            onChange={select}
            options={links.map((link) => ({
              value: link.id,
              label: `${copy(topologyRelationship(link))} · ${copy(link.medium)} · ${copy(link.status)} · ${link.id.slice(-8)}`
            }))}
          />
        )}
        <dl className="connection-topology-facts">
          <div>
            <dt>{copy('关系类型')}</dt>
            <dd>{copy(topologyRelationship(edge))}</dd>
          </div>
          <div>
            <dt>{copy('连接状态')}</dt>
            <dd className="connection-topology-link-status" data-tone={edge.tone}>
              {copy(edge.status)}
            </dd>
          </div>
        </dl>
      </div>
      {(edge.medium || edge.protocol || edge.observedAt) && (
        <dl className="connection-topology-card connection-topology-facts">
          {edge.medium && (
            <div>
              <dt>{copy('连接介质')}</dt>
              <dd>{copy(edge.medium)}</dd>
            </div>
          )}
          {edge.protocol && (
            <div>
              <dt>{copy('数据传输协议')}</dt>
              <dd>{edge.protocol}</dd>
            </div>
          )}
          {edge.observedAt && (
            <div className="connection-topology-fact-wide">
              <dt>{copy('最近探测')}</dt>
              <dd>
                <time dateTime={edge.observedAt}>
                  {new Date(edge.observedAt).toLocaleString(interfaceLocale())}
                </time>
              </dd>
            </div>
          )}
        </dl>
      )}
      {edge.kind === 'peer' && (
        <section className="connection-topology-supply-section">
          <h3>{copy('授权与共享')}</h3>
          <PeerSharing edge={edge} source={source} target={target} now={now} />
        </section>
      )}
      {edge.kind === 'enterprise' &&
        (edge.fromLocal ? (
          resources
        ) : (
          <section className="connection-topology-supply-section">
            <h3>{copy('资源供给')}</h3>
            {isResourceConnectionAvailable(edge.connection) ? (
              <div className="connection-topology-card connection-topology-summary">
                <h4>{copy('会话共享')}</h4>
                <p>{copy('此设备可用你的账号访问会话。')}</p>
              </div>
            ) : (
              <p>{copy('连接确认后可查看两端的授权资源。')}</p>
            )}
          </section>
        ))}
    </aside>
  );
}

export function ConnectionTopologyNodeDetails({
  node,
  parent,
  connections,
  resources,
  onSelect,
  onClose
}: {
  node: TopologyNode;
  parent: TopologyNode | undefined;
  connections: { edge: TopologyEdge; other: TopologyNode }[];
  resources?: ReactNode;
  onSelect(id: string): void;
  onClose(): void;
}) {
  return (
    <aside tabIndex={-1} className="connection-topology-details" aria-label={copy('节点详情')}>
      <div className="connection-topology-card connection-topology-summary">
        <div className="connection-topology-detail-heading">
          <h3>
            <TopologyNodeIcon kind={node.kind} size={18} />
            {node.name}
          </h3>
          <IconButton icon={<X size={16} />} label={copy('关闭详情')} onClick={onClose} />
        </div>
        <dl className="connection-topology-facts">
          <div>
            <dt>{copy('节点类型')}</dt>
            <dd>{copy(topologyNodeKinds[node.kind])}</dd>
          </div>
          <div>
            <dt>{copy('拓扑角色')}</dt>
            <dd>{copy(topologyRoles[node.role])}</dd>
          </div>
          {parent && (node.kind === 'agent-group' || node.kind === 'agent-member') && (
            <div className="connection-topology-fact-wide">
              <dt>{copy(node.kind === 'agent-group' ? '所属实体' : '所属智能体群')}</dt>
              <dd>{parent.name}</dd>
            </div>
          )}
          {node.host && (
            <div className="connection-topology-fact-wide">
              <dt>{copy('服务地址')}</dt>
              <dd>{node.host}</dd>
            </div>
          )}
        </dl>
      </div>
      {resources}
      {(connections.length > 0 ||
        (node.kind !== 'agent-group' && node.kind !== 'agent-member')) && (
        <section className="connection-topology-card connection-topology-supply-section">
          <h3>{copy('连接关系')}</h3>
          {connections.length ? (
            <ul className="connection-topology-node-links">
              {connections.map(({ edge, other }) => {
                const Direction =
                  edge.kind === 'peer'
                    ? ArrowLeftRight
                    : edge.source === node.id
                      ? ArrowRight
                      : ArrowLeft;
                return (
                  <li key={edge.id}>
                    <ListItemButton variant="row" onClick={() => onSelect(edge.id)}>
                      <Direction size={16} aria-hidden />
                      <span>
                        <strong>{other.name}</strong>
                        <small>{copy(topologyRelationship(edge))}</small>
                      </span>
                      <span className="connection-topology-link-status" data-tone={edge.tone}>
                        {copy(edge.status)}
                      </span>
                    </ListItemButton>
                  </li>
                );
              })}
            </ul>
          ) : (
            <p>{copy('没有可查看的连接关系。')}</p>
          )}
        </section>
      )}
    </aside>
  );
}
