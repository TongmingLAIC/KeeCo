import { useEffect, useRef, useState, type KeyboardEvent } from 'react';
import { ChevronRight, Search, Waypoints } from 'lucide-react';
import { Button, ListItemButton, Modal, UnifiedSearchInput } from '@keeco/components/basic';
import { interfaceCopy as copy } from '@keeco/shared/interfaceCopy';
import { topologyNodeKinds, topologyRoles, type TopologyNode } from './connectionTopology';
import { TopologyNodeIcon } from './TopologyNodeIcon';

export function topologyTrail(node: TopologyNode, byId: ReadonlyMap<string, TopologyNode>) {
  const path = [node];
  let parent = node.parentId && byId.get(node.parentId);
  while (parent) {
    path.unshift(parent);
    parent = parent.parentId && byId.get(parent.parentId);
  }
  return path;
}

export function StarmapTrail({
  path,
  canReset,
  visit,
  reset
}: {
  path: TopologyNode[];
  canReset: boolean;
  visit(node: TopologyNode): void;
  reset(): void;
}) {
  const trail = useRef<HTMLElement>(null);
  const location = path.at(-1)?.id;
  useEffect(() => {
    if (trail.current) trail.current.scrollLeft = trail.current.scrollWidth;
  }, [location]);
  return (
    <nav ref={trail} className="starmap-trail" aria-label={copy('浏览位置')}>
      <ol>
        <li>
          {canReset ? (
            <ListItemButton
              variant="navigation"
              className="starmap-trail-link"
              onClick={reset}
              title={copy('返回网络全景')}
            >
              <Waypoints size={17} aria-hidden />
              {copy('网络全景')}
            </ListItemButton>
          ) : (
            <span aria-current="location">
              <Waypoints size={17} aria-hidden />
              {copy('网络全景')}
            </span>
          )}
        </li>
        {path.map((node, index) => (
          <li key={node.id}>
            <ChevronRight size={14} aria-hidden />
            {index === path.length - 1 ? (
              <span aria-current="location" title={node.name}>
                {node.name}
              </span>
            ) : (
              <ListItemButton
                variant="navigation"
                className="starmap-trail-link"
                title={node.name}
                onClick={() => visit(node)}
              >
                {node.name}
              </ListItemButton>
            )}
          </li>
        ))}
      </ol>
    </nav>
  );
}

export function StarmapSearch({
  byId,
  language,
  open,
  loading,
  incomplete,
  onOpenChange,
  choose
}: {
  byId: ReadonlyMap<string, TopologyNode>;
  language: string;
  open: boolean;
  loading: boolean;
  incomplete: boolean;
  onOpenChange(open: boolean): void;
  choose(node: TopologyNode): void;
}) {
  const [value, setValue] = useState('');
  const [limit, setLimit] = useState(50);
  const trigger = useRef<HTMLButtonElement | HTMLAnchorElement>(null);
  const results = useRef<HTMLUListElement>(null);
  const tokens = value.trim().toLocaleLowerCase(language).split(/\s+/).filter(Boolean);
  const matches = open
    ? [...byId.values()].flatMap((node) => {
        const path = topologyTrail(node, byId)
          .slice(0, -1)
          .map((ancestor) => ancestor.name);
        const context = path.length ? path.join(' › ') : copy(topologyRoles[node.role]);
        const words = [node.name, node.host, context, copy(topologyNodeKinds[node.kind])]
          .join(' ')
          .toLocaleLowerCase(language);
        return tokens.every((token) => words.includes(token)) ? [{ node, context }] : [];
      })
    : [];
  function close() {
    onOpenChange(false);
    requestAnimationFrame(() => trigger.current?.focus({ preventScroll: true }));
  }
  function search(term: string) {
    setValue(term);
    setLimit(50);
  }
  function select(node: TopologyNode) {
    choose(node);
    close();
  }
  function move(event: KeyboardEvent) {
    if (event.nativeEvent.isComposing || (event.key !== 'ArrowDown' && event.key !== 'ArrowUp'))
      return;
    const buttons = [...(results.current?.querySelectorAll('button') ?? [])];
    if (!buttons.length) return;
    event.preventDefault();
    const index = buttons.findIndex((button) => button === document.activeElement);
    const next =
      event.key === 'ArrowDown' ? index + 1 : index <= 0 ? buttons.length - 1 : index - 1;
    buttons[next % buttons.length]?.focus();
  }
  return (
    <>
      <Button
        ref={trigger}
        variant="text"
        className="starmap-search-trigger"
        aria-haspopup="dialog"
        aria-label={copy('查找节点')}
        icon={<Search size={17} aria-hidden />}
        onClick={() => {
          search('');
          onOpenChange(true);
        }}
      >
        <span className="starmap-search-label">{copy('查找节点')}</span>
      </Button>
      {open && (
        <Modal open title={copy('查找节点')} overlaySize="compact" footer={null} onCancel={close}>
          <div className="connection-topology-search-dialog" onKeyDown={move}>
            <UnifiedSearchInput
              autoFocus
              placeholder={copy('搜索实体、群或成员')}
              value={value}
              onChange={search}
              onPressEnter={() => {
                if (matches.length === 1) select(matches[0]!.node);
              }}
            />
            <p role="status">
              {loading
                ? copy('正在读取智能体群…')
                : matches.length
                  ? copy('{{v0}} 个节点', { v0: matches.length })
                  : copy('没有匹配的节点。')}
              {incomplete && !loading && ' ' + copy('部分群目录暂不可用。')}
            </p>
            {matches.length > 0 && (
              <ul
                ref={results}
                className="connection-topology-list starmap-search-results"
                aria-label={copy('节点列表')}
              >
                {matches.slice(0, limit).map(({ node, context }) => (
                  <li key={node.id}>
                    <ListItemButton variant="row" onClick={() => select(node)}>
                      <TopologyNodeIcon kind={node.kind} />
                      <span className="connection-topology-list-name">
                        <strong>{node.name}</strong>
                        <small>{context}</small>
                      </span>
                      <span className="starmap-result-kind">
                        {copy(topologyNodeKinds[node.kind])}
                      </span>
                    </ListItemButton>
                  </li>
                ))}
              </ul>
            )}
            {matches.length > limit && (
              <Button type="text" onClick={() => setLimit((count) => count + 50)}>
                {copy('加载更多结果')}
              </Button>
            )}
          </div>
        </Modal>
      )}
    </>
  );
}
