import { pluginDialogSlots } from '@keeco/components/advanced/market/PluginWorkspaceDialog';
import { useEffect, useId, useRef, useState, type KeyboardEvent } from 'react';
import { ChevronRight, Search, Share2, Waypoints } from 'lucide-react';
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
            <Button
              type="text"
              size="small"
              hoverStyle="highlight"
              onClick={reset}
              title={copy('返回网络全景')}
              icon={<Waypoints size={17} aria-hidden />}
            >
              {copy('网络全景')}
            </Button>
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
              <Button
                type="text"
                size="small"
                hoverStyle="highlight"
                title={node.name}
                onClick={() => visit(node)}
              >
                {node.name}
              </Button>
            )}
          </li>
        ))}
      </ol>
    </nav>
  );
}

export function StarmapSearch({
  standalone,
  enterprise,
  byId,
  language,
  open,
  loading,
  incomplete,
  onOpenChange,
  choose
}: {
  standalone?: boolean;
  enterprise?: boolean;
  byId: ReadonlyMap<string, TopologyNode>;
  language: string;
  open: boolean;
  loading: boolean;
  incomplete: boolean;
  onOpenChange(open: boolean): void;
  choose(node: TopologyNode): void;
}) {
  const searchId = useId();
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
  const nameCounts = new Map<string, number>();
  if (enterprise) {
    for (const { node } of matches) nameCounts.set(node.name, (nameCounts.get(node.name) ?? 0) + 1);
  }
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
        presentation={standalone ? 'search-trigger' : undefined}
        className="starmap-search-trigger"
        aria-haspopup="dialog"
        aria-label={copy('查找节点')}
        icon={<Search size={17} aria-hidden />}
        onClick={() => {
          search('');
          onOpenChange(true);
        }}
      >
        <span className="starmap-search-label">
          {copy(standalone ? '搜索实体、群或成员' : '查找节点')}
        </span>
      </Button>
      {open && (
        <Modal
          classNames={pluginDialogSlots}
          open
          title={
            enterprise ? (
              <span className="starmap-search-heading">
                <Share2 size={20} aria-hidden />
                {copy('查找节点')}
              </span>
            ) : (
              copy('查找节点')
            )
          }
          overlaySize={enterprise ? 'standard' : 'compact'}
          footer={
            enterprise ? (
              <>
                <Button onClick={close}>{copy('取消')}</Button>
                <Button type="primary" onClick={close}>
                  {copy('返回织星')}
                </Button>
              </>
            ) : null
          }
          onCancel={close}
        >
          <div
            className="connection-topology-search-dialog"
            data-enterprise={enterprise || undefined}
            onKeyDown={move}
          >
            {enterprise && (
              <label htmlFor={searchId}>
                {copy('查找')}
                {matches.length > 2 && <span aria-hidden> ({matches.length})</span>}
              </label>
            )}
            <UnifiedSearchInput
              id={searchId}
              showLeadingIcon={!enterprise}
              autoFocus
              placeholder={copy('搜索实体、群或成员')}
              value={value}
              onChange={search}
              onPressEnter={() => {
                if (matches.length === 1) select(matches[0]!.node);
              }}
            />
            <p
              role="status"
              className={
                enterprise && matches.length && !loading && !incomplete
                  ? 'keeco-visually-hidden'
                  : undefined
              }
            >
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
                      {enterprise ? (
                        <span className="starmap-result-kind">
                          {copy(topologyNodeKinds[node.kind])}
                        </span>
                      ) : (
                        <TopologyNodeIcon kind={node.kind} />
                      )}
                      <span className="connection-topology-list-name" title={context}>
                        <strong>{node.name}</strong>
                        <small
                          className={
                            enterprise && nameCounts.get(node.name) === 1
                              ? 'keeco-visually-hidden'
                              : undefined
                          }
                        >
                          {context}
                        </small>
                      </span>
                      {enterprise ? (
                        <ChevronRight size={16} aria-hidden />
                      ) : (
                        <span className="starmap-result-kind">
                          {copy(topologyNodeKinds[node.kind])}
                        </span>
                      )}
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
