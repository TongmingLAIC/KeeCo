import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import {
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type DragEvent,
  type Key,
  type ReactNode
} from 'react';
import { Dropdown, type MenuProps } from '@keeco/components/basic';
import { IconButton } from '@keeco/components/basic/Controls';
import {
  ChevronsDownUp,
  Ellipsis,
  Eye,
  FolderOpen,
  FolderTree,
  LocateFixed,
  RefreshCw
} from 'lucide-react';
import type { ListRef } from '@rc-component/virtual-list';
import { ExplorerTree, type ExplorerTreeNode } from './molecule/ExplorerTree';
import { FileTypeIcon } from './FileTypeIcon';
import { FileTreeFind, fileTreePath } from './FileTreeFind';
import { FileNavigationDismiss } from './FileNavigationRail';
import './FileNavigator.css';
import { readFileExpansion, writeFileExpansion } from './fileNavigationStorage';

export interface ExplorerEntry {
  key: string;
  name: string;
  ariaLabel?: string;
  /** Human-readable location for truncated names; never an entity key. */
  pathLabel?: string;
  folder: boolean;
  sizeBytes?: number | null;
  mediaType?: string;
  badge?: string;
  badgeLabel?: string;
  /** Reference entries cannot participate in filesystem mutations or transfers. */
  readOnly?: boolean;
}
export interface ExplorerDirectory<T> {
  entries: T[];
  notice?: string;
  nextCursor?: string;
}
export interface FileNavigatorProps<T extends ExplorerEntry> {
  label: string;
  load: (parent: T | null, signal: AbortSignal, cursor?: string) => Promise<ExplorerDirectory<T>>;
  onOpen: (entry: T, preview: boolean) => void;
  onFolder?: (entry: T) => void;
  /** Some inspection views, such as Git changes, follow selection immediately. */
  previewOnSelect?: boolean;
  /** In a file workspace the row navigates; the disclosure arrow only expands. */
  browseOnClick?: boolean;
  rootLabel?: string;
  onEntrySelect?: (entry: T, parent: T | null) => void;
  onRoot?: () => void;
  onFolderPath?: (ancestors: T[]) => void;
  dismissOnFolder?: boolean;
  selectedKey?: string;
  /** Authoritative ancestor entries, root to parent, for revealing an active file. */
  reveal?: T[];
  /** Branches initially expanded by the owning view; refresh preserves user choices. */
  defaultExpanded?: T[];
  /** Account/workspace/resource-scoped UI key. Never used to load a resource directly. */
  expansionScope?: string;
  revision?: number;
  toolbar?: ReactNode | ((entry: T | null, parent: T | null) => ReactNode);
  emptyState?: ReactNode;
  rowActions?: (entry: T) => ReactNode;
  notice?: ReactNode;
  menu?: (entry: T | null, parent: T | null) => MenuProps['items'];
  onRename?: (entry: T) => void;
  onDelete?: (entry: T) => void;
  onClipboard?: (action: 'copy' | 'cut' | 'paste', entry: T | null, parent: T | null) => void;
  clipboardActions?: readonly ('copy' | 'cut' | 'paste')[];
  onCancelClipboard?: () => void;
  isCut?: (entry: T) => boolean;
  onMove?: (entry: T, parent: T | null) => Promise<void>;
  onRefresh?: () => void;
}

const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });
const ROOT = '';
const MORE = '/load-more/';

export function appendDirectoryPage<T extends ExplorerEntry>(
  current: ExplorerDirectory<T>,
  page: ExplorerDirectory<T>
): ExplorerDirectory<T> {
  const entries = new Map(current.entries.map((entry) => [entry.key, entry]));
  for (const entry of page.entries) entries.set(entry.key, entry);
  return { ...page, entries: [...entries.values()] };
}

export async function reloadDirectory<T extends ExplorerEntry>(
  load: FileNavigatorProps<T>['load'],
  parent: T | null,
  signal: AbortSignal,
  previousLength = 0
): Promise<ExplorerDirectory<T>> {
  let result = await load(parent, signal);
  while (!signal.aborted && result.nextCursor && result.entries.length < previousLength) {
    const next = await load(parent, signal, result.nextCursor);
    if (next.nextCursor === result.nextCursor) break;
    result = appendDirectoryPage(result, next);
  }
  return result;
}

/** One virtualized tree for all file owners. Adapters retain resource and operation authority. */
export function FileNavigator<T extends ExplorerEntry>({
  label,
  load,
  onOpen,
  onFolder,
  previewOnSelect = false,
  browseOnClick = false,
  rootLabel,
  onRoot,
  onEntrySelect,
  onFolderPath,
  dismissOnFolder,
  selectedKey,
  reveal,
  defaultExpanded,
  expansionScope,
  revision = 0,
  toolbar,
  emptyState,
  rowActions,
  notice,
  menu,
  onRename,
  onDelete,
  onClipboard,
  clipboardActions = ['copy', 'cut', 'paste'],
  onCancelClipboard,
  isCut,
  onMove,
  onRefresh
}: FileNavigatorProps<T>) {
  const interfaceLanguage = useInterfaceLanguage();
  const dismissNavigation = useContext(FileNavigationDismiss);
  const openEntry = (entry: T, preview: boolean) => {
    onOpen(entry, preview);
    dismissNavigation?.();
  };
  const [directories, setDirectories] = useState<Record<string, ExplorerDirectory<T>>>({});
  const cache = useRef(directories);
  const [expanded, setExpanded] = useState<Key[]>([]);
  const [selected, setSelected] = useState<Key[]>([]);
  const [activeKey, setActiveKey] = useState<Key | null>(null);
  const [contextKey, setContextKey] = useState<string | null>(null);
  const [contextOpen, setContextOpen] = useState(false);
  const [error, setError] = useState('');
  const [refreshing, setRefreshing] = useState(false);
  const [moveBusy, setMoveBusy] = useState(false);
  const busy = refreshing || moveBusy;
  const [dragKey, setDragKey] = useState<string | null>(null);
  const [dropKey, setDropKey] = useState<string | null>(null);
  const [rootDropActive, setRootDropActive] = useState(false);
  const dragSource = useRef<{ entry: T; parent: T | null; signal: AbortSignal } | null>(null);
  const moving = useRef(false);
  const [foldersOnly, setFoldersOnly] = useState(false);
  const [focusRequest, setFocusRequest] = useState(0);
  const [height, setHeight] = useState(600);
  const viewport = useRef<HTMLDivElement>(null);
  const tree = useRef<ListRef>(null);
  const life = useRef(new AbortController());
  const pending = useRef(new Map<string, Promise<void>>());
  const refreshSequence = useRef(0);
  const pendingReveal = useRef<string | null>(null);
  const [revealRequest, setRevealRequest] = useState(0);
  const navigationSequence = useRef(0);
  const revealEntries = useRef(reveal);
  revealEntries.current = reveal;
  const revealSignature = JSON.stringify(reveal?.map((entry) => entry.key) ?? []);
  const nodes = useMemo(() => {
    const values = new Map<string, { entry: T; parent: T | null }>();
    const visit = (parent: T | null) => {
      for (const entry of directories[parent?.key ?? ROOT]?.entries ?? []) {
        values.set(entry.key, { entry, parent });
        if (entry.folder) visit(entry);
      }
    };
    visit(null);
    return values;
  }, [directories]);
  useEffect(() => {
    // A removed/moved menu target must not silently become a root-directory menu.
    if (contextKey && !nodes.has(contextKey)) setContextOpen(false);
  }, [contextKey, nodes]);
  const read = useCallback(
    (parent: T | null, force = false, more = false): Promise<void> => {
      const key = parent?.key ?? ROOT;
      const previous = cache.current[key];
      if (more ? !previous?.nextCursor : !force && previous) return Promise.resolve();
      const signal = life.current.signal;
      const existing = pending.current.get(key);
      if (existing) {
        if (!force) return existing;
        // A revision arriving during a read invalidates that read's snapshot.
        // Finish it, then fetch again; deduplication must not swallow refreshes.
        return existing
          .catch(() => {})
          .then(() => {
            if (!signal.aborted) return read(parent, true);
          });
      }
      const listing =
        more && previous
          ? load(parent, signal, previous.nextCursor).then((page) =>
              appendDirectoryPage(previous, page)
            )
          : reloadDirectory(load, parent, signal, previous?.entries.length);
      const request = listing
        .then((result) => {
          if (signal.aborted) return;
          const next = { ...cache.current, [key]: result };
          const observedKeys = new Set(result.entries.map((entry) => entry.key));
          // Stable file identities survive moves. A fresh parent listing replaces
          // old parent references immediately, even while those branches refresh.
          // Keep each moved folder's own cache so expansion and children survive.
          for (const [parentKey, directory] of Object.entries(next)) {
            if (parentKey === key) continue;
            const entries = directory.entries.filter((entry) => !observedKeys.has(entry.key));
            if (entries.length !== directory.entries.length)
              next[parentKey] = { ...directory, entries };
          }
          cache.current = next;
          setDirectories(cache.current);
        })
        .catch((reason) => {
          // A previous owner's request must not surface an error in the new tree.
          if (!signal.aborted) throw reason;
        })
        .finally(() => {
          if (pending.current.get(key) === request) pending.current.delete(key);
        });
      pending.current.set(key, request);
      return request;
    },
    [load]
  );
  const loadMore = (key: string) => {
    const parentKey = key.slice(MORE.length);
    const parent = parentKey ? nodes.get(parentKey)?.entry : null;
    if (parent === undefined) return;
    setError('');
    void read(parent, false, true).catch((reason) => {
      setError(reason instanceof Error ? reason.message : interfaceCopy('目录读取失败'));
    });
  };
  const readUntil = useCallback(
    async (parent: T | null, child: string, current: () => boolean) => {
      await read(parent);
      const key = parent?.key ?? ROOT;
      while (current()) {
        const listing = cache.current[key];
        if (!listing || listing.entries.some((entry) => entry.key === child)) return;
        if (!listing.nextCursor) return;
        await read(parent, false, true);
        if (cache.current[key]?.nextCursor === listing.nextCursor) return;
      }
    },
    [read]
  );
  const refresh = useCallback(async () => {
    const signal = life.current.signal;
    const sequence = ++refreshSequence.current;
    const current = () => !signal.aborted && sequence === refreshSequence.current;
    setRefreshing(true);
    setError('');
    try {
      await read(null, true);
      if (!current()) return;
      // Refresh loaded branches without collapsing the user's navigation.
      const queue = [...(cache.current[ROOT]?.entries ?? [])];
      while (queue.length && current()) {
        const entry = queue.shift()!;
        if (!entry.folder || !cache.current[entry.key]) continue;
        await read(entry, true);
        queue.push(...cache.current[entry.key].entries);
      }
    } catch (reason) {
      if (current())
        setError(reason instanceof Error ? reason.message : interfaceCopy('目录读取失败'));
    } finally {
      if (current()) setRefreshing(false);
    }
  }, [read]);
  useEffect(() => {
    life.current = new AbortController();
    cache.current = {};
    pending.current.clear();
    setDirectories({});
    const restored = readFileExpansion(expansionScope);
    setExpanded(restored);
    pendingReveal.current = null;
    setSelected([]);
    setActiveKey(null);
    setContextKey(null);
    setContextOpen(false);
    dragSource.current = null;
    moving.current = false;
    setMoveBusy(false);
    setDragKey(null);
    setDropKey(null);
    setRootDropActive(false);
    void refresh();
    return () => life.current.abort();
  }, [load, expansionScope]); // A new owner/adapter is a new tree. Revisions retain navigation.
  useEffect(() => {
    let active = true;
    void (async () => {
      for (const parent of defaultExpanded ?? []) {
        await read(parent);
        if (!active) return;
        setExpanded((keys) => [...new Set([...keys, parent.key])]);
      }
    })().catch((reason) => {
      if (active) setError(String(reason));
    });
    return () => {
      active = false;
    };
  }, [defaultExpanded, read]);
  const lastRevision = useRef(revision);
  useEffect(() => {
    if (lastRevision.current !== revision) {
      lastRevision.current = revision;
      void refresh();
    }
  }, [revision, refresh]);
  useEffect(() => {
    pendingReveal.current = selectedKey ?? null;
    if (selectedKey) {
      setSelected([selectedKey]);
      setActiveKey(selectedKey);
    }
    let active = true;
    const sequence = navigationSequence.current;
    const current = () => active && sequence === navigationSequence.current;
    void (async () => {
      let previous: T | null = null;
      for (const parent of revealEntries.current ?? []) {
        if (!current()) return;
        await readUntil(previous, parent.key, current);
        if (!current()) return;
        previous = parent;
        setExpanded((keys) => [...new Set([...keys, parent.key])]);
      }
      if (selectedKey && current()) await readUntil(previous, selectedKey, current);
    })().catch((reason) => {
      if (active) setError(String(reason));
    });
    return () => {
      active = false;
    };
  }, [selectedKey, revealSignature, readUntil, revealRequest, expansionScope]);
  useEffect(() => {
    const key = pendingReveal.current;
    let node = key ? nodes.get(key) : undefined;
    if (!node) return;
    while (node.parent) {
      if (!expanded.includes(node.parent.key)) return;
      node = nodes.get(node.parent.key);
      if (!node) return;
    }
    tree.current?.scrollTo({ key: key! });
    pendingReveal.current = null;
  }, [nodes, expanded, selectedKey, revealRequest, foldersOnly]);
  useEffect(() => {
    if (!viewport.current || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(([entry]) => {
      if (entry) setHeight(Math.max(120, entry.contentRect.height));
    });
    observer.observe(viewport.current);
    return () => observer.disconnect();
  }, []);
  const treeData = useMemo(() => {
    const build = (parent: T | null): ExplorerTreeNode[] | undefined => {
      const directory = directories[parent?.key ?? ROOT];
      if (!directory) return;
      const rows: ExplorerTreeNode[] = directory.entries
        .filter((entry) => !foldersOnly || entry.folder)
        .sort((a, b) => Number(b.folder) - Number(a.folder) || collator.compare(a.name, b.name))
        .map((entry) => {
          return {
            id: entry.key,
            name: entry.name,
            label: entry.ariaLabel ?? entry.name,
            folder: entry.folder,
            cut: isCut?.(entry),
            drop: dropKey === entry.key,
            movable: Boolean(onMove && !entry.readOnly),
            title: () => {
              const items = menu?.(entry, parent) ?? [];
              return (
                <span className="file-navigator-title" title={entry.pathLabel ?? entry.name}>
                  <span>{entry.name}</span>
                  {entry.badge && (
                    <span
                      className="file-navigator-badge"
                      data-status={entry.badge}
                      aria-label={entry.badgeLabel}
                      title={entry.badgeLabel}
                    >
                      {entry.badge}
                    </span>
                  )}
                  {(rowActions || items.length > 0) && (
                    <span
                      className="file-navigator-row-actions"
                      onClick={(event) => event.stopPropagation()}
                      onDoubleClick={(event) => event.stopPropagation()}
                    >
                      {rowActions?.(entry)}
                      {items.length > 0 && (
                        <Dropdown
                          autoFocus
                          trigger={['click']}
                          menu={{ items }}
                          onOpenChange={(open) => {
                            if (open) {
                              setSelected([entry.key]);
                              setActiveKey(entry.key);
                            }
                          }}
                        >
                          <IconButton
                            label={interfaceCopy('文件操作：{{v0}}', { v0: entry.name })}
                            icon={<Ellipsis size={15} />}
                          />
                        </Dropdown>
                      )}
                    </span>
                  )}
                </span>
              );
            },
            icon: (
              <FileTypeIcon
                name={entry.name}
                mediaType={entry.mediaType}
                folder={entry.folder}
                expanded={expanded.includes(entry.key)}
              />
            ),
            ...(entry.folder && expanded.includes(entry.key) && directories[entry.key]
              ? { children: build(entry) }
              : {})
          };
        });
      if (directory.nextCursor) {
        const label = interfaceCopy('加载更多文件');
        rows.push({
          id: MORE + (parent?.key ?? ROOT),
          name: label,
          label,
          folder: false,
          movable: false,
          title: () => label,
          icon: <Ellipsis size={15} aria-hidden />
        });
      }
      return rows;
    };
    return build(null) ?? [];
  }, [
    directories,
    expanded,
    rowActions,
    menu,
    isCut,
    onMove,
    dropKey,
    interfaceLanguage,
    foldersOnly
  ]);
  const contextEntry = contextKey ? nodes.get(contextKey) : undefined;
  const isVisible = (key: string) => {
    let node = nodes.get(key);
    if (!node || (foldersOnly && !node.entry.folder)) return false;
    while (node.parent) {
      if (!expanded.includes(node.parent.key)) return false;
      node = nodes.get(node.parent.key);
      if (!node) return false;
    }
    return true;
  };
  useEffect(() => {
    const signal = life.current.signal;
    if (!cache.current[ROOT]) return;
    // Resolve expansion hints through fresh parent listings. This also restores
    // nested branches when a previously collapsed ancestor is opened later.
    for (const key of expanded) {
      const entry = nodes.get(String(key))?.entry;
      if (
        !entry?.folder ||
        !isVisible(entry.key) ||
        cache.current[entry.key] ||
        pending.current.has(entry.key)
      )
        continue;
      void read(entry).catch((reason) => {
        if (!signal.aborted)
          setError(reason instanceof Error ? reason.message : interfaceCopy('目录读取失败'));
      });
    }
  }, [nodes, expanded, read]);
  const changeExpanded = (keys: Key[]) => {
    pendingReveal.current = null;
    navigationSequence.current += 1;
    setExpanded(keys);
    writeFileExpansion(expansionScope, keys.map(String));
    let node = nodes.get(String(activeKey ?? selected[0]));
    let visibleEntry = node?.entry;
    while (node?.parent) {
      if (!keys.includes(node.parent.key)) visibleEntry = node.parent;
      node = nodes.get(node.parent.key);
    }
    if (visibleEntry && visibleEntry.key !== (activeKey ?? selected[0])) {
      // Keep keyboard commands on a visible row when its descendants collapse.
      setActiveKey(visibleEntry.key);
      setSelected([visibleEntry.key]);
    }
  };
  const visitFolder = (entry: T) => {
    onFolder?.(entry);
    if (onFolderPath) onFolderPath(fileTreePath(nodes, entry));
    if (dismissOnFolder) dismissNavigation?.();
  };
  const toggleFolder = (entry: T, open = !expanded.includes(entry.key)) => {
    if (!isVisible(entry.key)) return;
    if (open === expanded.includes(entry.key)) return;
    changeExpanded(
      open ? [...new Set([...expanded, entry.key])] : expanded.filter((key) => key !== entry.key)
    );
    if (open) void read(entry).catch((reason) => setError(String(reason)));
  };
  const selectEntry = (entry: T) => {
    setSelected([entry.key]);
    setActiveKey(entry.key);
    onEntrySelect?.(entry, nodes.get(entry.key)?.parent ?? null);
  };
  const enterFolder = (entry: T) => {
    toggleFolder(entry, true);
    selectEntry(entry);
    visitFolder(entry);
  };
  const canMove = (sourceKey: Key, targetKey: Key | null) => {
    if (!onMove || busy || moving.current) return false;
    const source = nodes.get(String(sourceKey));
    const target = targetKey === null ? null : nodes.get(String(targetKey));
    const drag = dragSource.current;
    if (
      !source ||
      source.entry.readOnly ||
      target?.entry.readOnly ||
      !drag ||
      drag.signal.aborted ||
      drag.entry !== source.entry ||
      drag.parent?.key !== source.parent?.key ||
      !isVisible(source.entry.key)
    )
      return false;
    if (targetKey !== null && (!target?.entry.folder || !isVisible(target.entry.key))) return false;
    // Files are sorted by name. A drop chooses a directory, never a sibling order.
    let parent = target?.entry ?? null;
    if (parent?.key === source.parent?.key || (!parent && !source.parent)) return false;
    while (parent) {
      if (parent.key === source.entry.key) return false;
      parent = nodes.get(parent.key)?.parent ?? null;
    }
    return true;
  };
  const endDrag = () => {
    dragSource.current = null;
    setDragKey(null);
    setDropKey(null);
    setRootDropActive(false);
  };
  useEffect(() => {
    if (!dragKey || !dropKey || expanded.includes(dropKey) || !canMove(dragKey, dropKey)) return;
    const target = nodes.get(dropKey)!.entry;
    const signal = life.current.signal;
    const timer = window.setTimeout(() => {
      if (signal.aborted) return;
      changeExpanded([...new Set([...expanded, dropKey])]);
      void read(target).catch((reason) => {
        if (!signal.aborted)
          setError(reason instanceof Error ? reason.message : interfaceCopy('目录读取失败'));
      });
    }, 800);
    return () => window.clearTimeout(timer);
  }, [dragKey, dropKey, expanded, nodes, read, busy]);
  const rowDropTarget = (event: DragEvent<HTMLElement>) =>
    (event.target as HTMLElement).closest<HTMLElement>('[data-file-key]')?.dataset.fileKey;
  const overDirectory = (event: DragEvent<HTMLElement>) => {
    const key = rowDropTarget(event);
    if (!key) {
      setDropKey(null);
      return;
    }
    // The tree's default drop geometry reorders siblings by horizontal offset.
    // A file explorer chooses the actual directory row, regardless of indentation.
    event.stopPropagation();
    setRootDropActive(false);
    if (dragKey && canMove(dragKey, key)) {
      event.preventDefault();
      event.dataTransfer.dropEffect = 'move';
      setDropKey(key);
    } else {
      event.dataTransfer.dropEffect = 'none';
      setDropKey(null);
    }
  };
  const moveEntry = (sourceKey: Key, targetKey: Key | null) => {
    if (!canMove(sourceKey, targetKey)) {
      endDrag();
      return;
    }
    const source = nodes.get(String(sourceKey))!.entry;
    const parent = targetKey === null ? null : nodes.get(String(targetKey))!.entry;
    const signal = life.current.signal;
    endDrag();
    moving.current = true;
    setMoveBusy(true);
    setError('');
    void Promise.resolve()
      .then(() => {
        if (!signal.aborted) return onMove!(source, parent);
      })
      .then(() => {
        if (!signal.aborted) return refresh();
      })
      .catch((reason) => {
        if (!signal.aborted) setError(String(reason));
      })
      .finally(() => {
        if (!signal.aborted) {
          moving.current = false;
          setMoveBusy(false);
        }
      });
  };
  const rootDragOver = (event: DragEvent<HTMLElement>) => {
    if ((event.target as HTMLElement).closest('[data-file-key]')) return;
    if (dragKey && canMove(dragKey, null)) {
      event.preventDefault();
      event.dataTransfer.dropEffect = 'move';
      setRootDropActive(true);
    }
  };
  const rootDrop = (event: DragEvent<HTMLElement>) => {
    if ((event.target as HTMLElement).closest('[data-file-key]')) return;
    if (dragKey && canMove(dragKey, null)) {
      event.preventDefault();
      event.stopPropagation();
      moveEntry(dragKey, null);
    }
  };
  const canDropAtRoot = dragKey !== null && canMove(dragKey, null);
  const currentNode = nodes.get(String(activeKey ?? selected[0]));
  const location =
    browseOnClick || previewOnSelect
      ? []
      : fileTreePath(nodes, currentNode?.entry).map((entry) => entry.name);
  const listForSearch = useCallback(
    (parent: T | null, signal: AbortSignal, cursor?: string) => {
      const cached = cache.current[parent?.key ?? ROOT];
      return cached && cursor === undefined
        ? Promise.resolve(cached)
        : load(parent, signal, cursor);
    },
    [load]
  );
  async function locateEntry(entry: T, parents: T[]) {
    const owner = life.current.signal;
    const sequence = ++navigationSequence.current;
    const current = () => !owner.aborted && sequence === navigationSequence.current;
    try {
      let previous: T | null = null;
      for (const parent of parents) {
        await readUntil(previous, parent.key, current);
        if (!current()) return;
        previous = parent;
      }
      await readUntil(previous, entry.key, current);
      if (!current()) return;
      if (
        !cache.current[parents.at(-1)?.key ?? ROOT]?.entries.some(
          (candidate) => candidate.key === entry.key
        )
      ) {
        setError(interfaceCopy('文件不存在或不可访问'));
        return;
      }
      if (!entry.folder) setFoldersOnly(false);
      const branch = browseOnClick && entry.folder ? [...parents, entry] : parents;
      changeExpanded([...new Set([...expanded, ...branch.map((parent) => parent.key)])]);
      pendingReveal.current = entry.key;
      viewport.current?.querySelector<HTMLElement>('[role="tree"]')?.focus({ preventScroll: true });
      setSelected([entry.key]);
      setActiveKey(entry.key);
      onEntrySelect?.(entry, parents.at(-1) ?? null);
      if (browseOnClick && entry.folder) {
        onFolder?.(entry);
        onFolderPath?.([...parents, entry]);
        if (dismissOnFolder) dismissNavigation?.();
      } else if (browseOnClick) openEntry(entry, true);
    } catch (reason) {
      if (!owner.aborted) setError(String(reason));
    }
  }
  const directoryActions = [
    ...(selectedKey
      ? [
          {
            key: 'locate',
            label: interfaceCopy('定位当前文件'),
            icon: <LocateFixed size={15} />,
            onClick: () => {
              setFoldersOnly(false);
              setRevealRequest((value) => value + 1);
            }
          }
        ]
      : []),
    {
      key: 'collapse',
      label: interfaceCopy('折叠全部文件夹'),
      icon: <ChevronsDownUp size={15} />,
      onClick: () => changeExpanded([])
    },
    {
      key: 'refresh',
      label: interfaceCopy('刷新{{v0}}', { v0: label }),
      icon: <RefreshCw size={15} />,
      disabled: busy,
      onClick: () => (onRefresh ? onRefresh() : void refresh())
    }
  ];
  return (
    <section className="file-navigator" aria-label={label} aria-busy={busy}>
      <header className="file-navigator-header">
        <span
          title={
            canDropAtRoot
              ? interfaceCopy('将 {{v0}} 移到根目录', { v0: dragSource.current!.entry.name })
              : label
          }
          aria-label={canDropAtRoot ? interfaceCopy('移到根目录') : undefined}
          data-root-drop={canDropAtRoot ? (rootDropActive ? 'active' : 'available') : undefined}
          onDragOver={rootDragOver}
          onDragLeave={() => setRootDropActive(false)}
          onDrop={rootDrop}
        >
          {browseOnClick ? interfaceCopy(foldersOnly ? '仅文件夹' : '文件目录') : label}
        </span>
        <div>
          {typeof toolbar === 'function'
            ? toolbar(currentNode?.entry ?? null, currentNode?.parent ?? null)
            : toolbar}
          {browseOnClick ? (
            <>
              <Dropdown
                trigger={['click']}
                menu={{
                  items: [
                    {
                      key: 'folders',
                      label: interfaceCopy(foldersOnly ? '显示文件和文件夹' : '仅显示文件夹'),
                      icon: <FolderTree size={15} />,
                      onClick: () => {
                        if (!foldersOnly && currentNode && !currentNode.entry.folder) {
                          const parent = currentNode.parent;
                          setActiveKey(parent?.key ?? null);
                          setSelected(parent ? [parent.key] : []);
                        }
                        setFoldersOnly(!foldersOnly);
                      }
                    },
                    ...directoryActions
                  ]
                }}
              >
                <IconButton label={interfaceCopy('目录操作')} icon={<Ellipsis size={16} />} />
              </Dropdown>
            </>
          ) : (
            directoryActions.map((action) => (
              <IconButton
                key={action.key}
                label={action.label}
                icon={action.icon}
                disabled={action.disabled}
                onClick={action.onClick}
              />
            ))
          )}
        </div>
      </header>
      {!previewOnSelect && (
        <FileTreeFind
          key={expansionScope}
          focusRequest={focusRequest}
          list={listForSearch}
          nodes={nodes}
          locate={locateEntry}
        />
      )}
      {browseOnClick && onRoot && rootLabel && (
        <button
          type="button"
          className="file-navigator-root"
          title={rootLabel}
          aria-label={interfaceCopy('返回{{v0}}根目录', { v0: rootLabel })}
          aria-current={!selectedKey ? 'location' : undefined}
          onClick={() => {
            setSelected([]);
            setActiveKey(null);
            onRoot();
            dismissNavigation?.();
          }}
        >
          <FolderOpen size={16} aria-hidden />
          <span>{rootLabel}</span>
        </button>
      )}
      {notice}
      <Dropdown
        autoFocus
        destroyOnHidden
        trigger={menu ? ['contextMenu'] : []}
        open={contextOpen && (!contextKey || Boolean(contextEntry))}
        onOpenChange={setContextOpen}
        menu={{
          onClick: () => setContextOpen(false),
          items:
            contextKey && !contextEntry
              ? []
              : (menu?.(contextEntry?.entry ?? null, contextEntry?.parent ?? null) ?? [])
        }}
      >
        <div
          ref={viewport}
          className="file-navigator-viewport"
          onDragStartCapture={(event) => {
            // Keep the existing drag's end handler mounted while a move runs.
            // Block only new gestures before the tree attaches its drag listeners.
            if (busy || moving.current) {
              event.preventDefault();
              event.stopPropagation();
            }
          }}
          onDragEnterCapture={overDirectory}
          onDragOverCapture={overDirectory}
          onDragLeaveCapture={(event) => {
            const row = (event.target as HTMLElement).closest('[data-file-key]');
            if (!row?.contains(event.relatedTarget as Node | null)) setDropKey(null);
          }}
          onDropCapture={(event) => {
            const key = rowDropTarget(event);
            if (!key) return;
            event.preventDefault();
            event.stopPropagation();
            moveEntry(dragKey ?? '', key);
          }}
          onDragOver={rootDragOver}
          onDragLeave={() => setRootDropActive(false)}
          onDrop={rootDrop}
          onContextMenuCapture={(event) => {
            const key =
              (event.target as HTMLElement).closest<HTMLElement>('[data-file-key]')?.dataset
                .fileKey ?? null;
            if (key && !isVisible(key)) {
              event.preventDefault();
              event.stopPropagation();
              return;
            }
            setContextKey(key);
            if (key) {
              setSelected([key]);
              setActiveKey(key);
            }
          }}
          onKeyDownCapture={(event) => {
            // Menu portals have their own keyboard handling; never turn a menu key
            // into a command on whichever row happened to be active previously.
            if (!event.currentTarget.contains(event.target as Node)) return;
            if ((event.target as HTMLElement).closest('.file-navigator-row-actions')) {
              event.stopPropagation();
              return;
            }
            if (
              !previewOnSelect &&
              event.key === '/' &&
              !event.ctrlKey &&
              !event.metaKey &&
              !event.nativeEvent.isComposing
            ) {
              event.preventDefault();
              setFocusRequest((n) => n + 1);
              return;
            }
            const activeEntry = nodes.get(String(activeKey ?? selected[0]))?.entry;
            const entry = activeEntry && isVisible(activeEntry.key) ? activeEntry : undefined;
            if (String(activeKey).startsWith(MORE) && !event.nativeEvent.isComposing) {
              if (event.key === 'Enter' || event.key === ' ') {
                event.preventDefault();
                if (!event.repeat) loadMore(String(activeKey));
              }
              return;
            }
            if (event.key === 'Escape' && onCancelClipboard && !contextOpen) {
              event.preventDefault();
              event.stopPropagation();
              onCancelClipboard();
              return;
            }
            if ((event.key === 'ContextMenu' || (event.shiftKey && event.key === 'F10')) && menu) {
              event.preventDefault();
              event.stopPropagation();
              const row =
                [...event.currentTarget.querySelectorAll<HTMLElement>('[data-file-key]')].find(
                  (element) => element.dataset.fileKey === entry?.key
                ) ?? event.currentTarget;
              const bounds = row.getBoundingClientRect();
              row.dispatchEvent(
                new MouseEvent('contextmenu', {
                  bubbles: true,
                  clientX: bounds.x + 24,
                  clientY: bounds.y + 14
                })
              );
            }
            if (
              (event.metaKey || event.ctrlKey) &&
              !event.altKey &&
              !event.shiftKey &&
              !event.nativeEvent.isComposing &&
              onClipboard &&
              !entry?.readOnly &&
              ['c', 'x', 'v'].includes(event.key.toLowerCase()) &&
              clipboardActions.includes(
                event.key.toLowerCase() === 'c'
                  ? 'copy'
                  : event.key.toLowerCase() === 'x'
                    ? 'cut'
                    : 'paste'
              )
            ) {
              event.preventDefault();
              event.stopPropagation();
              onClipboard(
                event.key.toLowerCase() === 'c'
                  ? 'copy'
                  : event.key.toLowerCase() === 'x'
                    ? 'cut'
                    : 'paste',
                entry ?? null,
                entry ? (nodes.get(entry.key)?.parent ?? null) : null
              );
            }
            if (event.key === 'Delete' && entry && !entry.readOnly && onDelete) {
              event.preventDefault();
              event.stopPropagation();
              onDelete(entry);
            }
            if (event.nativeEvent.isComposing) return;
            if (event.key === ' ' && entry && !entry.folder) {
              event.preventDefault();
              event.stopPropagation();
              if (!event.repeat) openEntry(entry, true);
              return;
            }
            if (event.key === 'Enter' && entry) {
              event.preventDefault();
              event.stopPropagation();
              if (entry.folder) enterFolder(entry);
              else openEntry(entry, false);
            }
            if (event.key === 'F2' && !entry?.readOnly && onRename) {
              if (entry) {
                event.preventDefault();
                onRename(entry);
              }
            }
          }}
        >
          <ExplorerTree
            listRef={tree}
            label={label}
            data={treeData}
            height={height}
            expandedKeys={expanded}
            selectedKey={selected[0]}
            activeKey={activeKey}
            onActive={setActiveKey}
            onExpand={(key, open) => {
              const entry = nodes.get(key)?.entry;
              if (entry) toggleFolder(entry, open);
            }}
            onSelect={(key, event) => {
              if (key.startsWith(MORE)) {
                if (event.detail <= 1) {
                  setActiveKey(key);
                  loadMore(key);
                }
                return;
              }
              const entry = nodes.get(key)?.entry;
              if (!entry || !isVisible(entry.key)) return;
              if (event.detail > 1) return;
              selectEntry(entry);
              const direct =
                browseOnClick ||
                previewOnSelect ||
                Boolean(dismissNavigation) ||
                ('pointerType' in event.nativeEvent && event.nativeEvent.pointerType === 'touch');
              if (entry.folder) {
                if (browseOnClick && !dismissNavigation && (onFolder || onFolderPath)) {
                  toggleFolder(entry, true);
                  visitFolder(entry);
                } else {
                  toggleFolder(entry);
                  if (previewOnSelect) visitFolder(entry);
                }
              } else if (direct) openEntry(entry, true);
            }}
            onOpen={(key) => {
              const entry = nodes.get(key)?.entry;
              if (!entry || !isVisible(entry.key)) return;
              if (entry.folder) {
                if (!browseOnClick || dismissNavigation) enterFolder(entry);
              } else openEntry(entry, false);
            }}
            onDragStart={(key, event) => {
              const source = nodes.get(key);
              if (!source || source.entry.readOnly || busy || moving.current) {
                event.preventDefault();
                return;
              }
              dragSource.current = { ...source, signal: life.current.signal };
              setDragKey(source.entry.key);
              event.dataTransfer.effectAllowed = 'move';
            }}
            onDragEnd={endDrag}
          />
          {!busy &&
            !error &&
            directories[ROOT] &&
            treeData.length === 0 &&
            ((foldersOnly && directories[ROOT].entries.length ? (
              <p className="file-navigator-empty">{interfaceCopy('此目录没有子文件夹')}</p>
            ) : (
              emptyState
            )) ?? <p className="file-navigator-empty">{interfaceCopy('此文件夹为空')}</p>)}
        </div>
      </Dropdown>
      {!previewOnSelect && !browseOnClick && currentNode && (
        <div className="file-navigator-location">
          <div title={location.join(' / ')} aria-label={interfaceCopy('当前位置')}>
            <FolderTree size={14} aria-hidden />
            <span dir="auto">/ {location.join(' / ')}</span>
          </div>
          {(!currentNode.entry.folder || onFolder || onFolderPath) && (
            <button
              type="button"
              aria-label={
                currentNode.entry.folder
                  ? interfaceCopy('进入{{v0}}', { v0: currentNode.entry.name })
                  : interfaceCopy('预览')
              }
              onClick={() => {
                if (currentNode.entry.folder) enterFolder(currentNode.entry);
                else openEntry(currentNode.entry, true);
              }}
            >
              {currentNode.entry.folder ? <FolderOpen size={14} /> : <Eye size={14} />}
              {interfaceCopy(currentNode.entry.folder ? '打开文件夹' : '预览')}
            </button>
          )}
        </div>
      )}
      {busy && !directories[ROOT] && <p role="status">{interfaceCopy('正在读取文件…')}</p>}
      {error && (
        <StatusNotice as="div" tone="error" className="file-navigator-error" role="alert">
          {error}
          <button onClick={() => void refresh()}>{interfaceCopy('重试')}</button>
        </StatusNotice>
      )}
      {Object.values(directories).some((directory) => directory.notice) && (
        <StatusNotice as="p" tone="info" role="status" className="file-navigator-notice">
          {[
            ...new Set(
              Object.values(directories)
                .map((directory) => directory.notice)
                .filter(Boolean)
            )
          ].join('；')}
        </StatusNotice>
      )}
    </section>
  );
}
