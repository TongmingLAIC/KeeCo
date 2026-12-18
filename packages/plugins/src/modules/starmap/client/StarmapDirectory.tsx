import { useId } from 'react';
import {
  ArrowDownLeft,
  ArrowLeftRight,
  ArrowUpRight,
  ChevronDown,
  ChevronRight,
  Info,
  Layers3,
  Network,
  Pencil,
  Plus
} from 'lucide-react';
import { Button, IconButton, ListItemButton } from '@keeco/components/basic';
import { interfaceCopy as copy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import {
  topologyRoles,
  topologyRelationship,
  type ConnectionTopology,
  type TopologyNode,
  type TopologySelection
} from './connectionTopology';
import { observationTime } from './StarmapNetwork';
import { TopologyNodeIcon } from './TopologyNodeIcon';
import { TopologyStatus } from './TopologyStatus';
import { groupDirectoryMessage } from './starmapGroupDirectoryMessage';
import type { GroupDirectoryState } from './useStarmapAgentGroups';
import './StarmapDirectory.css';

type Entry = ConnectionTopology['neighbors'][number];
const lanes = [
  { role: 'upstream', icon: ArrowDownLeft },
  { role: 'candidate', icon: Layers3 },
  { role: 'downstream', icon: ArrowUpRight },
  { role: 'peer', icon: ArrowLeftRight },
  { role: 'hosted', icon: Network }
] as const;

interface DirectoryProps extends ConnectionTopology {
  standalone?: boolean;
  observedAt?: string;
  selection: TopologySelection | null;
  expanded: ReadonlySet<string>;
  directoryStates: ReadonlyMap<string, GroupDirectoryState>;
  editGroupAction(node: TopologyNode): (() => void) | undefined;
  onInspect(node: TopologyNode): void;
  onSelect(value: TopologySelection): void;
}

function ConnectionLines({
  entry,
  standalone,
  selection,
  onSelect
}: { entry: Entry } & Pick<DirectoryProps, 'selection' | 'onSelect' | 'standalone'>) {
  const language = useInterfaceLanguage();
  return (
    <div className="starmap-dir-links">
      {entry.edges.map((edge) => (
        <ListItemButton
          variant="row"
          key={edge.id}
          aria-pressed={selection?.kind === 'edge' && selection.id === edge.id}
          title={[
            copy(topologyRelationship(edge)),
            copy(edge.medium),
            edge.protocol,
            copy(edge.status)
          ]
            .filter(Boolean)
            .join(' · ')}
          onClick={() => onSelect({ kind: 'edge', id: edge.id })}
        >
          <span className="starmap-dir-link">
            <span className="starmap-dir-transport">
              <span>{copy(edge.medium)}</span>
              {edge.protocol && <small>{edge.protocol}</small>}
            </span>
            <TopologyStatus edge={edge} />
            {standalone && (
              <time className="starmap-col" dateTime={edge.observedAt}>
                {observationTime(edge.observedAt, language)}
              </time>
            )}
          </span>
        </ListItemButton>
      ))}
    </div>
  );
}

export function StarmapDirectory({
  current,
  neighbors,
  standalone,
  observedAt,
  selection,
  expanded,
  directoryStates,
  editGroupAction,
  onInspect,
  onSelect
}: DirectoryProps) {
  const prefix = useId();
  const language = useInterfaceLanguage();
  const children = new Map<string, Entry[]>();
  for (const entry of neighbors) {
    const parent = entry.node.parentId;
    if (!parent) continue;
    const list = children.get(parent);
    if (list) list.push(entry);
    else children.set(parent, [entry]);
  }
  const sections = lanes
    .map((lane) => ({
      ...lane,
      entries: neighbors.filter(({ node }) => node.role === lane.role)
    }))
    .filter(({ entries }) => entries.length);
  const pressed = (node: TopologyNode) => selection?.kind === 'node' && selection.id === node.id;
  const select = (node: TopologyNode) => onSelect({ kind: 'node', id: node.id });
  function disclosure(node: TopologyNode) {
    if (!node.expandable) return null;
    return expanded.has(node.id) ? (
      <ChevronDown size={15} aria-hidden />
    ) : (
      <ChevronRight size={15} aria-hidden />
    );
  }

  function directory(node: TopologyNode) {
    if (!expanded.has(node.id)) return null;
    const groups = children.get(node.id) ?? [];
    const edit = editGroupAction(node);
    const message = groupDirectoryMessage(node, directoryStates.get(node.id));
    return (
      <div className="starmap-dir-branch">
        <div className="starmap-dir-branch-head">
          <span>
            <Layers3 size={15} aria-hidden />
            {copy('智能体群')}
            {node.childCount !== undefined && <small>{node.childCount}</small>}
          </span>
          {edit && (
            <Button type="text" size="small" onClick={edit} icon={<Plus size={14} aria-hidden />}>
              {copy('新建智能体群')}
            </Button>
          )}
        </div>
        {message && (
          <p className="starmap-dir-message" role="status">
            {message}
          </p>
        )}
        {groups.length > 0 && (
          <ul className="starmap-dir-groups" aria-label={copy('智能体群')}>
            {groups.map(({ node: group }) => {
              const members = children.get(group.id) ?? [];
              const open = expanded.has(group.id);
              const edit = editGroupAction(group);
              const empty = open && groupDirectoryMessage(group);
              return (
                <li key={group.id}>
                  <div
                    className="starmap-dir-group-row"
                    data-selected={pressed(group) || undefined}
                  >
                    <ListItemButton
                      variant="row"
                      aria-pressed={pressed(group)}
                      aria-expanded={open}
                      onClick={() => select(group)}
                    >
                      <span className="starmap-dir-pick">
                        <span className="starmap-dir-small-mark">
                          <TopologyNodeIcon kind={group.kind} size={16} />
                        </span>
                        <strong>{group.name}</strong>
                        <small>{copy('{{v0}} 位成员', { v0: group.childCount ?? 0 })}</small>
                        {disclosure(group)}
                      </span>
                    </ListItemButton>
                    {open && edit && (
                      <IconButton
                        label={copy('编辑智能体群')}
                        icon={<Pencil size={15} />}
                        onClick={edit}
                      />
                    )}
                  </div>
                  {empty && (
                    <p className="starmap-dir-message" role="status">
                      {empty}
                    </p>
                  )}
                  {open && members.length > 0 && (
                    <ul className="starmap-dir-members" aria-label={copy('群成员')}>
                      {members.map(({ node: member }) => (
                        <li key={member.id}>
                          <ListItemButton
                            variant="row"
                            aria-pressed={pressed(member)}
                            onClick={() => select(member)}
                          >
                            <span className="starmap-dir-member">
                              <TopologyNodeIcon kind={member.kind} size={16} />
                              <span>{member.name}</span>
                            </span>
                          </ListItemButton>
                        </li>
                      ))}
                    </ul>
                  )}
                </li>
              );
            })}
          </ul>
        )}
      </div>
    );
  }

  function entryRow(entry: Entry) {
    const { node, edges } = entry;
    const agent = node.kind === 'agent' || node.kind === 'agent-client';
    const registrations = node.kind === 'agent-client' ? children.get(node.id) : undefined;
    const relation = edges[0] && copy(topologyRelationship(edges[0]));
    return (
      <li key={node.id} className="starmap-dir-entry" data-kind={node.kind}>
        <div
          className="starmap-dir-row"
          data-selected={pressed(node) || undefined}
          data-open={expanded.has(node.id) || undefined}
        >
          <ListItemButton
            variant="row"
            onClick={() => select(node)}
            aria-expanded={node.expandable ? expanded.has(node.id) : undefined}
            aria-pressed={pressed(node)}
          >
            <span className="starmap-dir-identity">
              <span className="starmap-dir-mark" data-kind={node.kind}>
                <TopologyNodeIcon kind={node.kind} size={20} />
              </span>
              <span className="starmap-dir-name">
                <strong>
                  {node.name} {disclosure(node)}
                </strong>
                <small>
                  {[
                    relation,
                    node.host !== node.name && node.host,
                    node.childCount !== undefined && copy('{{v0}} 个群', { v0: node.childCount })
                  ]
                    .filter(Boolean)
                    .map((item, index) => (
                      <span key={index}>{item}</span>
                    ))}
                </small>
              </span>
            </span>
          </ListItemButton>
          {standalone && <span className="starmap-col">{copy(topologyRoles[node.role])}</span>}
          <ConnectionLines
            standalone={standalone}
            entry={entry}
            selection={selection}
            onSelect={onSelect}
          />
          {standalone && !agent ? (
            <Button
              presentation="inline-link"
              className="starmap-dir-info"
              type="link"
              onClick={() => onInspect(node)}
            >
              {copy('节点详情')}
            </Button>
          ) : (
            !agent && (
              <IconButton
                presentation="inline-link"
                className="starmap-dir-info"
                label={copy('节点详情')}
                icon={<Info size={17} />}
                onClick={() => onInspect(node)}
              />
            )
          )}
        </div>
        {!agent && directory(node)}
        {registrations?.length ? (
          <ul className="starmap-dir-registrations" aria-label={copy('接入智能体')}>
            {registrations.map(entryRow)}
          </ul>
        ) : null}
      </li>
    );
  }

  return (
    <ul className="starmap-directory" aria-label={copy('节点列表')}>
      <li className="starmap-dir-origin">
        {standalone && (
          <div className="starmap-grid-header" aria-hidden>
            {['实体', '类型', '连接方式', '状态', '最近检测', '操作'].map((item) => (
              <span key={item}>{copy(item)}</span>
            ))}
          </div>
        )}
        <div className="starmap-dir-origin-bar">
          <ListItemButton
            variant="row"
            aria-expanded={expanded.has(current.id)}
            aria-pressed={pressed(current)}
            onClick={() => select(current)}
          >
            <span className="starmap-dir-origin-pick">
              <span className="starmap-dir-origin-mark">
                <TopologyNodeIcon kind={current.kind} size={24} />
              </span>
              <span className="starmap-dir-name">
                <strong>{current.name}</strong>
                <small>
                  {copy(current.kind === 'device' ? '当前设备' : '当前服务')}{' '}
                  <span aria-hidden>·</span>{' '}
                  {current.childCount === undefined
                    ? copy('智能体群')
                    : copy('{{v0}} 个群', { v0: current.childCount })}{' '}
                  {disclosure(current)}
                </small>
              </span>
            </span>
          </ListItemButton>
          {standalone && (
            <>
              <span className="starmap-col">
                {copy(current.kind === 'device' ? '本机' : '服务节点')}
              </span>
              <span className="starmap-col">{copy('本地')}</span>
              <span className="starmap-col">
                {copy(current.kind === 'device' ? '当前设备' : '当前服务')}
              </span>
              <time className="starmap-col" dateTime={observedAt}>
                {observationTime(observedAt, language)}
              </time>
            </>
          )}
          {sections.length > 0 && (
            <nav className="starmap-dir-index" aria-label={copy('连接关系')}>
              {sections.map(({ role, entries, icon: Icon }) => (
                <ListItemButton
                  variant="cell"
                  key={role}
                  onClick={() => {
                    const heading = document.getElementById(prefix + role);
                    heading?.focus({ preventScroll: true });
                    heading?.scrollIntoView?.({ block: 'nearest' });
                  }}
                >
                  <span className="starmap-dir-jump">
                    <span>
                      <Icon size={15} aria-hidden />
                      {copy(topologyRoles[role])}
                    </span>
                    <strong>{entries.length}</strong>
                  </span>
                </ListItemButton>
              ))}
            </nav>
          )}
          {standalone ? (
            <Button
              presentation="inline-link"
              className="starmap-dir-info"
              type="link"
              onClick={() => onInspect(current)}
            >
              {copy('节点详情')}
            </Button>
          ) : (
            <IconButton
              presentation="inline-link"
              className="starmap-dir-info"
              label={copy('节点详情')}
              icon={<Info size={17} />}
              onClick={() => onInspect(current)}
            />
          )}
        </div>
        {directory(current)}
        {sections.length > 0 && (
          <div className="starmap-dir-columns" aria-hidden>
            <span>{copy('连接关系')}</span>
            <span>{copy('实体')}</span>
            <span>{copy('连接方式')}</span>
            <span>{copy('连接状态')}</span>
          </div>
        )}
      </li>
      {sections.map(({ role, entries, icon: Icon }) => (
        <li className="starmap-dir-section" key={role}>
          <div className="starmap-dir-section-head">
            <h3 id={prefix + role} tabIndex={-1}>
              <Icon size={17} aria-hidden />
              {copy(topologyRoles[role])}
              <small>{entries.length}</small>
            </h3>
            <div className="starmap-dir-route" aria-hidden>
              <span>{role === 'peer' ? '↔' : role === 'upstream' ? '→' : '←'}</span>
              {current.name}
            </div>
            <span aria-hidden>{role === 'candidate' ? null : copy('连接方式')}</span>
            <span aria-hidden>{copy(role === 'candidate' ? '分组状态' : '连接状态')}</span>
          </div>
          <ul className="starmap-dir-entries" aria-label={copy(topologyRoles[role])}>
            {entries.map(entryRow)}
          </ul>
        </li>
      ))}
    </ul>
  );
}
