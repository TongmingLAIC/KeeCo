import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { LoadingLogo } from '@keeco/components/basic/LoadingLogo';
import { ContentLoadingIsolation } from '@keeco/components/basic/ContentLoadingBoundary';
import { ListItemButton } from '@keeco/components/basic/ListItemButton';
import { FileTypeIcon } from '@keeco/components/advanced/fileExplorer/FileTypeIcon';
import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { Button as ControlButton, IconButton } from '@keeco/components/basic/Controls';
import {
  useContext,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type CSSProperties,
  type Dispatch,
  type DragEvent,
  type SetStateAction,
  type ReactNode
} from 'react';
import { createPortal } from 'react-dom';
import {
  ContentState,
  Dropdown,
  Input,
  Modal,
  Popover,
  UnifiedSearchInput,
  type InputRef,
  type MenuProps
} from '@keeco/components/basic';
import {
  ArrowUp,
  ChevronDown,
  ChevronRight,
  ClipboardPaste,
  Copy,
  Download,
  FilePlus,
  FolderPlus,
  Home,
  LayoutGrid,
  List,
  MoreHorizontal,
  Eye,
  FolderOpen,
  Search,
  Pencil,
  Plus,
  RefreshCw,
  Scissors,
  Trash2,
  X,
  SlidersHorizontal,
  type LucideIcon
} from 'lucide-react';
import './FileSystemExplorer.css';
import { useFileReadOnlyPresentation } from '@keeco/shared/hooks/useFileReadOnlyPresentation';
import { useMobileForm } from '@keeco/shared/hooks/useMobileForm';
import downloadIcon from '@keeco/shared/assets/mobile/files/download.svg';
import previewIcon from '@keeco/shared/assets/mobile/files/eye.svg';
import openIcon from '@keeco/shared/assets/mobile/files/folder-open.svg';
import viewIcon from '@keeco/shared/assets/mobile/files/menu.svg';
import refreshIcon from '@keeco/shared/assets/mobile/files/refresh-cw.svg';
import moreIcon from '@keeco/shared/assets/mobile/search/ellipsis.svg';
import { DirectoryAddressInput } from './DirectoryAddressInput';
import type { DirectoryDrag } from './DirectoryDrag';
import { FileSystemToolbarContext } from './FileSystemToolbarContext';

export interface FileSystemItem {
  id: string;
  name: string;
  ariaLabel?: string;
  folder?: boolean;
  /** Version-pinned resources can be opened but are outside the editable file catalog. */
  previewOnly?: boolean;
  canPreview?: boolean;
  canDraft?: boolean;
  mediaType?: string;
  icon?: ReactNode;
  modified?: string;
  type?: string;
  secondaryText?: string;
  source?: string;
  size?: string;
  /** Values for page-specific columns passed via `columns`/`columnLabels`. */
  cells?: Record<string, ReactNode>;
}
export type FileSystemAction =
  'create-folder' | 'create-file' | 'rename' | 'copy' | 'move' | 'delete';
export interface FileSystemOperation<T> {
  action: FileSystemAction;
  item?: T;
  name?: string;
}
type Clipboard<T> = { items: T[]; cut: boolean } | undefined;
export interface FileDropLocation<T> {
  path: ReadonlyArray<{ id: string; name: string }>;
  folder?: T;
}
type CreateActions = NonNullable<MenuProps['items']>;
export function FileSystemCreateMenu({
  items,
  disabled,
  primary = false
}: {
  items: CreateActions;
  disabled?: boolean;
  primary?: boolean;
}) {
  return (
    <Dropdown trigger={['click']} menu={{ items }}>
      <ControlButton
        type={primary ? 'primary' : 'text'}
        color="primary"
        aria-haspopup="menu"
        aria-label={interfaceCopy('新建')}
        icon={<Plus size={17} aria-hidden />}
        disabled={disabled}
      >
        {interfaceCopy('新建')}
        <ChevronDown size={13} aria-hidden />
      </ControlButton>
    </Dropdown>
  );
}

export interface FileSystemExplorerProps<T extends FileSystemItem> {
  label: string;
  root?: { name: string; title?: string; icon?: LucideIcon };
  catalogHeading?: boolean;
  items: T[];
  path?: { id: string; name: string }[];
  onNavigate?: (id: string) => void;
  onNavigateAddress?: (value: string, signal: AbortSignal) => Promise<void>;
  addressValue?: string;
  onOpen: (item: T) => void;
  onPreview?: (item: T) => void;
  activeItemId?: string;
  rowActions?: (item: T) => ReactNode;
  /** Owner actions retain their own authorization and conflict handling. */
  itemMenu?: (item: T | undefined) => MenuProps['items'];
  onCommand?: (
    command: 'rename' | 'delete' | 'copy' | 'cut' | 'paste' | 'cancel',
    item?: T
  ) => boolean;
  isCut?: (item: T) => boolean;
  clipboardState?: [Clipboard<T>, Dispatch<SetStateAction<Clipboard<T>>>];
  search?: boolean;
  directorySearch?: { value: string; change(value: string): void };
  errorAction?: ReactNode;
  onRefresh?: () => void | Promise<unknown>;
  onDraft?: (items: T[]) => void;
  onDownload?: (item: T) => void | Promise<unknown>;
  onOperation?: (operation: FileSystemOperation<T>) => Promise<unknown>;
  directoryDrag?: DirectoryDrag<T, FileDropLocation<T>>;
  layout?: 'grid' | 'list';
  onLayoutChange?: (layout: 'grid' | 'list') => void;
  onLoadMore?: () => void;
  loading?: boolean;
  refreshing?: boolean;
  error?: string;
  appendError?: boolean;
  footer?: ReactNode;
  notice?: ReactNode;
  toolbar?: ReactNode;
  directoryMenu?: MenuProps['items'];
  renderMobileHeader?: (search: ReactNode, tools: MenuProps, refreshing: boolean) => ReactNode;
  toolbarContainer?: HTMLElement | null;
  renderCreateMenu?: (actions: CreateActions, busy: boolean) => ReactNode;
  primaryAction?: ReactNode;
  standardControls?: boolean;
  leading?: ReactNode;
  children?: ReactNode;
  compact?: boolean;
  appearance?: 'embedded' | 'workbench';
  showItemCount?: boolean;
  rememberScroll?: boolean;
  browse?: boolean;
  /** Render the shared window toolbar above the list; catalog-style pages pass false. */
  chrome?: boolean;
  emptyText?: string;
  /** Present an empty page in the center of the file pane. */
  centerEmpty?: boolean;
  emptyActions?: ReactNode;
  emptyContent?: ReactNode;
  /** List columns after the name. Defaults to source, modified time and size. */
  columns?: ReadonlyArray<string>;
  /** Headers for columns beyond the builtin type/source/modified/size. */
  columnLabels?: Record<string, string>;
}

/** Shared desktop file interactions; adapters own persistence and authorization. */
export function FileSystemExplorer<T extends FileSystemItem>({
  label,
  root,
  items: allItems,
  path = [],
  onNavigate,
  onNavigateAddress,
  addressValue,
  onOpen,
  onPreview,
  activeItemId,
  rowActions,
  itemMenu,
  onCommand,
  isCut,
  search = true,
  clipboardState,
  directorySearch,
  errorAction,
  onRefresh,
  onDownload,
  onDraft,
  onOperation: requestedOperation,
  directoryDrag,
  layout: controlledLayout,
  onLayoutChange,
  onLoadMore,
  loading,
  refreshing,
  error,
  appendError,
  footer,
  notice: ownerNotice,
  toolbar,
  directoryMenu,
  renderMobileHeader,
  toolbarContainer: toolbarTarget,
  renderCreateMenu,
  primaryAction,
  standardControls = false,
  leading,
  children,
  compact = false,
  appearance,
  browse = false,
  chrome = true,
  catalogHeading = false,
  emptyText,
  centerEmpty = false,
  emptyActions,
  emptyContent,
  showItemCount = !compact,
  rememberScroll = true,
  columns,
  columnLabels
}: FileSystemExplorerProps<T>) {
  useInterfaceLanguage();
  const inheritedToolbar = useContext(FileSystemToolbarContext);
  const workbench = appearance === 'workbench';
  const embedded = appearance === 'embedded';
  const desktop = embedded || workbench;
  const toolbarContainer =
    toolbarTarget === undefined && workbench ? inheritedToolbar : toolbarTarget;
  const waitingForToolbar = toolbarTarget === undefined && toolbarContainer === null;
  const [query, setQuery] = useState('');
  const container = useRef<HTMLDivElement>(null);
  const [narrow, setNarrow] = useState(false);
  useLayoutEffect(() => {
    const node = toolbarContainer ?? container.current;
    if (!node) return;
    const measure = (width: number) => {
      if (width > 0) setNarrow(width < (workbench ? 960 : 720));
    };
    measure(node.clientWidth);
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(([entry]) => {
      if (entry) measure(entry.contentRect.width);
    });
    observer.observe(node);
    return () => observer.disconnect();
  }, [workbench, toolbarContainer]);
  const [searching, setSearching] = useState(false);
  const [editingAddress, setEditingAddress] = useState(false);
  const searchButton = useRef<HTMLButtonElement>(null);
  const searchInput = useRef<InputRef>(null);
  const addressEditButton = useRef<HTMLButtonElement>(null);
  const addressInput = useRef<InputRef>(null);
  const term = (directorySearch?.value ?? query).trim().toLocaleLowerCase();
  const [localLayout, setLocalLayout] = useState<'grid' | 'list'>('list');
  const layout = controlledLayout ?? localLayout;
  const matchingItems =
    term && !directorySearch
      ? allItems.filter((item) => item.name.toLocaleLowerCase().includes(term))
      : allItems;
  const items = [
    ...matchingItems.filter((item) => item.folder),
    ...matchingItems.filter((item) => !item.folder)
  ];
  const empty = !error && !loading && !onLoadMore && !items.length;
  const centered = centerEmpty && empty;
  const blockingError = Boolean(error && !items.length && !children);
  const pageFailed = Boolean(appendError && error && items.length && !children);
  const retryActions =
    errorAction ??
    (onRefresh && (
      <ControlButton onClick={() => void refresh()}>{interfaceCopy('重试')}</ControlButton>
    ));
  const readOnly = useFileReadOnlyPresentation();
  const mobile = useMobileForm();
  const phoneBrowser = mobile && readOnly && workbench;
  const phoneCatalog = phoneBrowser && Boolean(renderMobileHeader);
  const countVisible =
    !phoneBrowser && showItemCount && !centered && (items.length > 0 || (!loading && !error));
  const onOperation = readOnly ? undefined : requestedOperation;
  const fileDrag = readOnly ? undefined : directoryDrag;
  const bulk =
    !phoneBrowser && (standardControls || (!readOnly && Boolean(onOperation || onDraft)));
  const [selected, setSelected] = useState<string[]>([]);
  const ownClipboard = useState<Clipboard<T>>();
  const [clipboard, setClipboard] = clipboardState ?? ownClipboard;
  const [dialog, setDialog] = useState<{ action: FileSystemAction; items: T[] }>();
  const [name, setName] = useState('');
  const [busy, setBusy] = useState(false);
  const [refreshPending, setRefreshPending] = useState(false);
  const refreshBusy = refreshing || refreshPending;
  const operationsBusy = busy || Boolean(fileDrag?.busy);
  const [notice, setNotice] = useState('');
  const [dropTarget, setDropTarget] = useState<string | null>(null);
  const surface = useRef<HTMLDivElement>(null);
  const listEnd = useRef<HTMLDivElement>(null);
  const anchor = useRef<string | undefined>(undefined);
  const operating = useRef(false);
  const location = path.map((part) => part.id).join('/');
  const dragging = Boolean(fileDrag?.active);
  const canAppend = !dragging && !loading && !refreshBusy && !error;
  useEffect(() => {
    const root = surface.current;
    const end = listEnd.current;
    if (!onLoadMore || !root || !end || !canAppend || typeof IntersectionObserver === 'undefined')
      return;
    const observer = new IntersectionObserver(
      ([entry]) => {
        if (!entry?.isIntersecting) return;
        observer.disconnect();
        onLoadMore();
      },
      { root, rootMargin: '0px 0px 80px' }
    );
    observer.observe(end);
    return () => {
      observer.disconnect();
      observer.takeRecords();
    };
  }, [canAppend, onLoadMore]);
  useEffect(() => {
    if (!dragging) setDropTarget(null);
  }, [dragging]);
  useEffect(() => {
    setSelected([]);
    setNotice('');
    setQuery('');
    setSearching(false);
    setEditingAddress(false);
    anchor.current = undefined;
  }, [location]);
  useEffect(() => {
    const node = surface.current;
    if (!node || !rememberScroll) return;
    const key = `keeco.materials.scroll:${label}:${location}`;
    const saved = (() => {
      try {
        return Number(sessionStorage.getItem(key));
      } catch {
        return 0;
      }
    })();
    if (Number.isFinite(saved) && saved > 0) node.scrollTop = saved;
    const remember = () => {
      try {
        sessionStorage.setItem(key, String(node.scrollTop));
      } catch {
        /* The open list stays usable when storage is blocked. */
      }
    };
    node.addEventListener('scroll', remember, { passive: true });
    return () => node.removeEventListener('scroll', remember);
  }, [label, location, rememberScroll]);
  const selection = items.filter((item) => selected.includes(item.id));
  function dropDirectory(key: string, destination: FileDropLocation<T>) {
    const drag = fileDrag;
    if (!drag || operationsBusy) return {};
    const over = (event: DragEvent<HTMLElement>) => {
      if (key === 'content' && (event.target as HTMLElement).closest('[data-entry-id]')) {
        setDropTarget(null);
        return;
      }
      const allowed = drag.canDrop(destination, event.dataTransfer);
      if (allowed) {
        event.preventDefault();
        event.stopPropagation();
      }
      event.dataTransfer.dropEffect = allowed ? 'move' : 'none';
      setDropTarget(allowed ? key : null);
    };
    return {
      'data-file-drop': dragging && dropTarget === key ? true : undefined,
      onDragEnter: over,
      onDragOver: over,
      onDragLeave: (event: DragEvent<HTMLElement>) => {
        if (!(
          event.relatedTarget instanceof Node && event.currentTarget.contains(event.relatedTarget)
        ))
          setDropTarget((current) => (current === key ? null : current));
      },
      onDrop: (event: DragEvent<HTMLElement>) => {
        if (key === 'content' && (event.target as HTMLElement).closest('[data-entry-id]')) return;
        if (drag.drop(destination, event.dataTransfer)) {
          event.preventDefault();
          event.stopPropagation();
          setSelected([]);
        }
      }
    };
  }
  const fields = [...(columns ?? ['source', 'modified', 'size'])];
  const fieldLabel: Record<string, string> = {
    type: interfaceCopy('类型'),
    source: interfaceCopy('来源'),
    modified: interfaceCopy('修改时间'),
    size: interfaceCopy('大小'),
    ...columnLabels
  };
  const fieldWidth: Record<string, string> = {
    type: '88px',
    source: '176px',
    modified: embedded ? '9rem' : '116px',
    size: '88px',
    content: '88px',
    status: '96px',
    flag: '88px'
  };
  const listGrid = fields.map((field) => fieldWidth[field] ?? '96px').join(' ');
  function updateSearch(value: string) {
    if (directorySearch) directorySearch.change(value);
    else setQuery(value);
    setSelected([]);
  }
  function closeSearch() {
    setSearching(false);
    updateSearch('');
    requestAnimationFrame(() => (desktop ? surface : searchButton).current?.focus());
  }
  function closeAddress() {
    setEditingAddress(false);
    requestAnimationFrame(() => addressEditButton.current?.focus({ preventScroll: true }));
  }
  const editAddress = () => setEditingAddress(true);
  function view(next: 'grid' | 'list') {
    setLocalLayout(next);
    onLayoutChange?.(next);
  }
  function ask(action: FileSystemAction, targets: T[] = []) {
    if (operationsBusy || targets.some((item) => item.previewOnly)) return;
    setNotice('');
    setName(
      action === 'rename'
        ? (targets[0]?.name ?? '')
        : action === 'create-file'
          ? interfaceCopy('新建文本文件.txt')
          : interfaceCopy('新建文件夹')
    );
    setDialog({ action, items: targets });
  }
  async function run(operations: FileSystemOperation<T>[]) {
    if (!onOperation || operating.current || fileDrag?.busy) return false;
    operating.current = true;
    setBusy(true);
    setNotice('');
    let completed = 0;
    try {
      for (const operation of operations) {
        if ((await onOperation(operation)) === false) throw new Error(interfaceCopy('操作已取消'));
        completed++;
      }
      setSelected([]);
      try {
        await onRefresh?.();
      } catch {
        setNotice(interfaceCopy('操作已完成，列表刷新失败，请刷新查看。'));
      }
      return true;
    } catch (reason) {
      const pending = operations
        .slice(completed)
        .flatMap((operation) => (operation.item ? [operation.item] : []));
      setSelected(pending.map((item) => item.id));
      if (completed) {
        const done = new Set(
          operations
            .slice(0, completed)
            .flatMap((operation) => (operation.item ? [operation.item.id] : []))
        );
        setClipboard((value) =>
          value ? { ...value, items: value.items.filter((item) => !done.has(item.id)) } : value
        );
        setDialog((value) =>
          value ? { ...value, items: value.items.filter((item) => !done.has(item.id)) } : value
        );
      }
      const message = reason instanceof Error ? reason.message : interfaceCopy('操作失败，请重试');
      setNotice(
        completed
          ? interfaceCopy('已完成 {{v0}} 项，其余 {{v1}} 项未完成：{{v2}}', {
              v0: completed,
              v1: operations.length - completed,
              v2: message
            })
          : message
      );
      try {
        await onRefresh?.();
      } catch {
        /* Keep the original operation error visible. */
      }
      return false;
    } finally {
      operating.current = false;
      setBusy(false);
    }
  }
  async function paste() {
    if (!clipboard) return;
    if (
      (await run(
        clipboard.items.map((item) => ({ action: clipboard.cut ? 'move' : 'copy', item }))
      )) &&
      clipboard.cut
    )
      setClipboard(undefined);
  }
  function copy(targets: T[], cut: boolean) {
    if (targets.some((item) => item.previewOnly)) return;
    setClipboard({ items: targets, cut });
    setNotice(
      interfaceCopy('已{{v0}} {{v1}} 个项目，可进入目标文件夹后粘贴', {
        v0: cut ? interfaceCopy('剪切') : interfaceCopy('复制'),
        v1: targets.length
      })
    );
  }
  async function download(item: T) {
    try {
      await onDownload?.(item);
    } catch (reason) {
      setNotice(reason instanceof Error ? reason.message : interfaceCopy('下载失败，请重试'));
    }
  }
  async function refresh() {
    if (!onRefresh || refreshBusy) return;
    try {
      const pending = onRefresh();
      if (pending) {
        setRefreshPending(true);
        await pending;
      }
    } catch {
      setNotice(interfaceCopy('刷新失败，请重试'));
    } finally {
      setRefreshPending(false);
    }
  }
  const viewItems = [
    {
      key: 'list',
      label: interfaceCopy('{{v0}}列表', { v0: layout === 'list' ? '✓ ' : '' }),
      icon: <List size={15} />,
      onClick: () => view('list')
    },
    {
      key: 'grid',
      label: interfaceCopy('{{v0}}卡片', { v0: layout === 'grid' ? '✓ ' : '' }),
      icon: <LayoutGrid size={15} />,
      onClick: () => view('grid')
    }
  ];
  function editCommands(targets: T[]) {
    const writable = Boolean(onOperation) && !operationsBusy;
    const editableSelection =
      writable && targets.length > 0 && targets.every((item) => !item.previewOnly);
    const ownerItems =
      onCommand && !readOnly && !operationsBusy && targets.length <= 1
        ? itemMenu?.(targets[0])
        : undefined;
    const ownerCanRun = (command: string) =>
      ownerItems?.some(
        (item) =>
          item && 'key' in item && item.key === command && !('disabled' in item && item.disabled)
      );
    const execute = (
      command: 'cut' | 'copy' | 'paste' | 'rename' | 'delete',
      fallback: () => void
    ) => {
      if (ownerCanRun(command)) onCommand?.(command, targets[0]);
      else fallback();
    };
    return {
      cut: {
        key: 'cut',
        label: interfaceCopy('剪切'),
        icon: <Scissors size={15} />,
        disabled: !editableSelection && !ownerCanRun('cut'),
        onClick: () => execute('cut', () => copy(targets, true))
      },
      copy: {
        key: 'copy',
        label: interfaceCopy('复制'),
        icon: <Copy size={15} />,
        disabled: !editableSelection && !ownerCanRun('copy'),
        onClick: () => execute('copy', () => copy(targets, false))
      },
      paste: {
        key: 'paste',
        label: interfaceCopy('粘贴'),
        icon: <ClipboardPaste size={15} />,
        disabled: (!writable || !clipboard) && !ownerCanRun('paste'),
        onClick: () => execute('paste', () => void paste())
      },
      rename: {
        key: 'rename',
        label: interfaceCopy('重命名'),
        icon: <Pencil size={15} />,
        disabled: (!editableSelection || targets.length !== 1) && !ownerCanRun('rename'),
        onClick: () => execute('rename', () => ask('rename', targets))
      },
      delete: {
        key: 'delete',
        label: interfaceCopy('删除'),
        icon: <Trash2 size={15} />,
        danger: true,
        disabled: !editableSelection && !ownerCanRun('delete'),
        onClick: () => execute('delete', () => ask('delete', targets))
      }
    };
  }
  const createFolderAction = {
    key: 'new-folder',
    label: interfaceCopy('新建文件夹'),
    icon: <FolderPlus size={16} />,
    disabled: !onOperation || operationsBusy,
    onClick: () => ask('create-folder')
  };
  const createFileAction = {
    key: 'new-file',
    label: interfaceCopy('新建文本文件'),
    icon: <FilePlus size={16} />,
    disabled: !onOperation || operationsBusy,
    onClick: () => ask('create-file')
  };
  function menu(targets: T[], toolbarMenu = false): MenuProps {
    const editableSelection = targets.every((item) => !item.previewOnly);
    // Owner menu keys may match built-in keys; retain their capability checks.
    const ownerItems = targets.length <= 1 ? (itemMenu?.(targets[0]) ?? []) : [];
    const edits = editCommands(targets);
    const toolbarKeys =
      toolbarMenu && workbench && !phoneBrowser
        ? new Set([
            'refresh',
            'view',
            'new-folder',
            ...(renderCreateMenu ? ['new-file'] : []),
            ...(!narrow && !catalogHeading ? ['preview', ...Object.keys(edits)] : [])
          ])
        : toolbarMenu && embedded && renderCreateMenu
          ? new Set(['owner:new-folder', 'owner:new-file'])
          : undefined;
    return {
      items: (
        [
          {
            key: 'open',
            label: interfaceCopy('打开'),
            icon: phoneCatalog && <img src={openIcon} alt="" />,
            disabled: targets.length !== 1,
            onClick: () => targets[0] && onOpen(targets[0])
          },
          ...(onPreview
            ? [
                {
                  key: 'preview',
                  label: interfaceCopy('快速预览'),
                  icon: phoneCatalog ? <img src={previewIcon} alt="" /> : <Eye size={15} />,
                  disabled:
                    targets.length !== 1 || targets[0]?.folder || targets[0]?.canPreview === false,
                  onClick: () => targets[0] && onPreview(targets[0])
                }
              ]
            : []),
          ...ownerItems.map((entry) =>
            entry && 'key' in entry ? { ...entry, key: `owner:${entry.key}` } : entry
          ),
          ...((toolbarMenu || (embedded && targets.length === 0)) && directoryMenu?.length
            ? [{ type: 'divider' as const }, ...directoryMenu]
            : []),
          ...(onDraft &&
          !readOnly &&
          editableSelection &&
          targets.length &&
          targets.length <= 15 &&
          targets.every((item) => !item.folder && item.canDraft !== false)
            ? [
                {
                  key: 'draft',
                  label: interfaceCopy('用模板起草'),
                  onClick: () => onDraft(targets)
                }
              ]
            : []),
          { type: 'divider' },
          {
            key: 'refresh',
            label: interfaceCopy('刷新'),
            icon: phoneCatalog ? <img src={refreshIcon} alt="" /> : <RefreshCw size={15} />,
            disabled: !onRefresh || busy || loading || refreshBusy,
            onClick: () => void refresh()
          },
          {
            key: 'view',
            label: interfaceCopy('查看方式'),
            icon: phoneCatalog ? <img src={viewIcon} alt="" /> : <List size={15} />,
            children: viewItems
          },
          ...(toolbarMenu && (embedded || phoneBrowser || catalogHeading) && onNavigateAddress
            ? [
                {
                  key: 'address',
                  label: interfaceCopy('输入文件夹路径'),
                  extra: 'Ctrl / ⌘ L',
                  onClick: editAddress
                }
              ]
            : []),
          { type: 'divider' },
          createFolderAction,
          { ...createFileAction, label: interfaceCopy('新建文件') },
          { type: 'divider' },
          edits.cut,
          edits.copy,
          edits.paste,
          edits.rename,
          ...(onDownload && editableSelection
            ? [
                {
                  key: 'download',
                  label: interfaceCopy('下载'),
                  icon: phoneCatalog ? <img src={downloadIcon} alt="" /> : <Download size={15} />,
                  disabled:
                    targets.length !== 1 || targets[0]?.folder || targets[0]?.canPreview === false,
                  onClick: () => targets[0] && void download(targets[0])
                }
              ]
            : []),
          { type: 'divider' },
          edits.delete,
          ...(desktop && bulk
            ? [
                { type: 'divider' as const },
                {
                  key: 'select-all',
                  label: interfaceCopy('全选'),
                  disabled: !items.length || selection.length === items.length,
                  onClick: () => setSelected(items.map((item) => item.id))
                },
                {
                  key: 'clear-selection',
                  label: interfaceCopy('取消选择'),
                  disabled: !selection.length,
                  onClick: () => setSelected([])
                }
              ]
            : [])
        ] satisfies NonNullable<MenuProps['items']>
      ).filter((item, index, all) => {
        const available = (entry: typeof item) => {
          if (!entry) return false;
          if ('type' in entry && entry.type === 'divider') return true;
          if (toolbarKeys?.has(String(entry.key))) return false;
          if (
            (embedded || compact || phoneBrowser) &&
            'disabled' in entry &&
            entry.disabled &&
            !String(entry.key).startsWith('owner:')
          )
            return false;
          if (entry.key === 'refresh') return Boolean(onRefresh);
          if (
            ['new-folder', 'new-file', 'cut', 'copy', 'paste', 'rename', 'delete'].includes(
              String(entry.key)
            )
          )
            return Boolean(onOperation);
          return true;
        };
        if (!available(item)) return false;
        if (!item || !('type' in item) || item.type !== 'divider') return Boolean(item);
        const before = all.slice(0, index).filter(available).at(-1);
        const after = all.slice(index + 1).find(available);
        return (
          !(before && 'type' in before && before.type === 'divider') &&
          Boolean(before) &&
          !(after && 'type' in after && after.type === 'divider') &&
          Boolean(after)
        );
      })
    };
  }
  const fullAddress = workbench && onNavigateAddress ? addressValue : undefined;
  const compactPath = path.length > (narrow ? (embedded ? 1 : 2) : 4);
  const RootIcon = root?.icon ?? (workbench ? Home : FolderOpen);
  const editablePath = embedded && Boolean(onNavigateAddress);
  const editableRoot = editablePath && !path.length;
  const editAddressLabel = interfaceCopy('输入文件夹路径');
  const rootName = root?.name ?? label;
  const rootTitle = root?.title ?? (editableRoot ? editAddressLabel : rootName);
  const address = leading ?? (
    <nav className="file-system-path" aria-label={interfaceCopy('文件夹路径')}>
      {onNavigate ? (
        <ControlButton
          {...dropDirectory('root', { path: [] })}
          ref={editableRoot ? addressEditButton : undefined}
          className={editableRoot ? 'file-system-path-edit' : undefined}
          onClick={editableRoot ? editAddress : () => onNavigate('')}
          aria-current={!path.length ? 'page' : undefined}
          aria-description={editableRoot ? editAddressLabel : undefined}
          title={rootTitle}
        >
          <RootIcon size={workbench ? 15 : 16} aria-hidden />
          <span>{rootName}</span>
        </ControlButton>
      ) : (
        <span className="file-system-root-label" title={rootTitle} aria-current="page">
          <RootIcon size={16} aria-hidden />
          <span>{rootName}</span>
        </span>
      )}
      {onNavigate && (compactPath || (fullAddress && path.length > 1)) && (
        <Dropdown
          trigger={['click']}
          menu={{
            items: path.slice(0, -1).map((part) => ({
              key: part.id,
              label: part.name,
              onClick: () => onNavigate(part.id)
            }))
          }}
        >
          <IconButton label={interfaceCopy('文件夹路径')} icon={<MoreHorizontal size={15} />} />
        </Dropdown>
      )}
      {onNavigate &&
        !fullAddress &&
        (compactPath ? path.slice(-1) : path).map((part) => {
          const current = part.id === path.at(-1)?.id;
          const editable = editablePath && current;
          return (
            <span className="file-system-crumb" key={part.id}>
              <ChevronRight size={13} aria-hidden />
              <ControlButton
                {...dropDirectory(part.id, {
                  path: path.slice(0, path.findIndex((entry) => entry.id === part.id) + 1)
                })}
                ref={editable ? addressEditButton : undefined}
                className={editable ? 'file-system-path-edit' : undefined}
                onClick={editable ? editAddress : () => onNavigate(part.id)}
                aria-current={current ? 'page' : undefined}
                aria-description={editable ? editAddressLabel : undefined}
                title={editable ? editAddressLabel : part.name}
              >
                <span className="file-system-crumb-name">{part.name}</span>
              </ControlButton>
            </span>
          );
        })}
      {fullAddress && <ChevronRight size={13} aria-hidden />}
      {workbench && onNavigateAddress && (!phoneBrowser || fullAddress) && (
        <ControlButton
          ref={addressEditButton}
          type="text"
          className="file-system-address-trigger"
          aria-label={editAddressLabel}
          title={fullAddress}
          onClick={editAddress}
        >
          {fullAddress && <span>{fullAddress}</span>}
        </ControlButton>
      )}
    </nav>
  );
  const find = (
    <div className="file-system-find">
      <UnifiedSearchInput
        ref={searchInput}
        presentation={
          phoneCatalog ? 'mobile' : embedded || compact || phoneBrowser ? 'navigation' : 'default'
        }
        autoFocus={!desktop && searching}
        aria-label={interfaceCopy('查找当前列表')}
        placeholder={interfaceCopy('搜索文件')}
        value={directorySearch?.value ?? query}
        onChange={updateSearch}
        onKeyDown={(event) => {
          if (event.key === 'Escape' && !event.nativeEvent.isComposing && event.keyCode !== 229) {
            event.stopPropagation();
            closeSearch();
          }
        }}
      />
      {!desktop && (
        <IconButton
          label={interfaceCopy('关闭搜索')}
          icon={<X size={15} />}
          onClick={closeSearch}
        />
      )}
    </div>
  );
  const ownerTools =
    toolbar &&
    (narrow ? (
      <Popover
        trigger="click"
        placement="bottomRight"
        content={<div className="file-system-owner-tools">{toolbar}</div>}
      >
        <IconButton label={interfaceCopy('目录工具')} icon={<SlidersHorizontal size={17} />} />
      </Popover>
    ) : (
      <div className="file-system-owner-tools">{toolbar}</div>
    ));
  const refreshButton = onRefresh && (
    <IconButton
      label={interfaceCopy('刷新文件列表')}
      icon={<RefreshCw size={16} />}
      loading={Boolean(refreshBusy)}
      disabled={busy || loading}
      onClick={() => void refresh()}
    />
  );
  const createFolder = onOperation && (
    <IconButton
      label={interfaceCopy('新建文件夹')}
      icon={<FolderPlus size={17} />}
      disabled={busy}
      onClick={() => ask('create-folder')}
    />
  );
  const create =
    primaryAction ??
    (renderCreateMenu
      ? renderCreateMenu(onOperation ? [createFolderAction, createFileAction] : [], operationsBusy)
      : createFolder);
  const directoryAddress =
    editingAddress && onNavigateAddress ? (
      <DirectoryAddressInput
        key={location}
        input={addressInput}
        location={addressValue ?? '/' + path.map((part) => part.name).join('/')}
        onNavigate={onNavigateAddress}
        onClose={closeAddress}
      />
    ) : (
      address
    );
  const parentFolder = onNavigate && (workbench || path.length > 0) && (
    <IconButton
      {...(path.length ? dropDirectory('up', { path: path.slice(0, -1) }) : {})}
      label={interfaceCopy('上级文件夹')}
      icon={<ArrowUp size={16} />}
      disabled={!path.length}
      onClick={() => onNavigate(path.at(-2)?.id ?? '')}
    />
  );
  const moreActions = (
    <Dropdown menu={menu(selection, true)} trigger={['click']}>
      <IconButton label={interfaceCopy('文件操作')} icon={<MoreHorizontal size={18} />} />
    </Dropdown>
  );
  const { key: pasteKey, ...pasteCommand } = editCommands(selection).paste;
  const mobileHeader =
    phoneBrowser && chrome && renderMobileHeader?.(search && find, menu([], true), refreshBusy);
  const desktopToolbar = mobileHeader ? (
    (path.length > 0 || editingAddress) && directoryAddress
  ) : phoneBrowser ? (
    <div className="file-system-mobile-browse">
      {(path.length > 0 || editingAddress) && directoryAddress}
      <div className="file-system-mobile-search">
        {search && find}
        <Dropdown
          trigger={['click']}
          menu={menu([], true)}
          popupRender={(items) => (
            <>
              {toolbar && <div className="file-system-mobile-filters">{toolbar}</div>}
              {items}
            </>
          )}
        >
          <IconButton
            ref={fullAddress ? undefined : addressEditButton}
            label={interfaceCopy('目录工具')}
            aria-busy={refreshBusy || undefined}
            icon={refreshBusy ? <LoadingLogo size={18} /> : <SlidersHorizontal size={18} />}
          />
        </Dropdown>
      </div>
    </div>
  ) : catalogHeading ? (
    <header className="file-system-chrome file-catalog-header">
      {editingAddress ? directoryAddress : <h1>{label}</h1>}
      <div className="file-catalog-tools">
        {ownerTools}
        {refreshButton}
        <Dropdown menu={{ items: viewItems }} trigger={['click']}>
          <IconButton
            label={interfaceCopy('查看方式')}
            icon={layout === 'grid' ? <LayoutGrid size={17} /> : <List size={17} />}
          />
        </Dropdown>
        {moreActions}
      </div>
      {search && find}
      {create}
    </header>
  ) : embedded ? (
    <div className="file-system-chrome is-embedded">
      <div className="file-system-embedded-bar">
        <div className="file-system-location">
          {parentFolder}
          {directoryAddress}
        </div>
        <div className="file-system-embedded-tools">
          {search && find}
          {ownerTools}
          {!pasteCommand.disabled && (
            <div role="group" aria-label={interfaceCopy('所选文件操作')}>
              <IconButton key={pasteKey} {...pasteCommand} />
            </div>
          )}
          {create}
          {moreActions}
        </div>
      </div>
    </div>
  ) : (
    <div className="file-system-chrome">
      <div className="file-system-address-bar">
        <div className="file-system-location">
          {parentFolder}
          {refreshButton}
          {directoryAddress}
        </div>
        {search && find}
      </div>
      <div className="file-system-toolbar">
        {create && <div className="file-system-command-group">{create}</div>}
        {!narrow && onOperation && (
          <div
            className="file-system-command-group"
            role="group"
            aria-label={interfaceCopy('所选文件操作')}
          >
            {Object.values(editCommands(selection)).map(({ key, ...command }) => (
              <IconButton key={key} {...command} />
            ))}
          </div>
        )}
        <div className="file-system-tools">
          {ownerTools}
          <Dropdown menu={{ items: viewItems }} trigger={['click']}>
            <ControlButton
              type="text"
              icon={<List size={16} />}
              aria-label={interfaceCopy('查看方式')}
              className="file-system-view-menu"
            >
              <span className="file-system-tool-label">{interfaceCopy('查看方式')}</span>
              <ChevronDown size={13} aria-hidden />
            </ControlButton>
          </Dropdown>
          {moreActions}
        </div>
        {!narrow && onPreview && (
          <ControlButton
            type="text"
            icon={<Eye size={16} />}
            disabled={
              selection.length !== 1 || selection[0]?.folder || selection[0]?.canPreview === false
            }
            onClick={() => onPreview?.(selection[0]!)}
          >
            {interfaceCopy('快速预览')}
          </ControlButton>
        )}
      </div>
    </div>
  );
  return (
    <div
      ref={container}
      className={`file-system-explorer${compact ? ' is-compact' : ''}${desktop ? ' is-desktop' : ''}${embedded ? ' is-embedded' : ''}`}
      data-phone-browser={phoneBrowser || undefined}
      data-mobile-catalog={mobileHeader ? true : undefined}
      onKeyDown={(event) => {
        if (
          chrome &&
          desktop &&
          onNavigateAddress &&
          (event.ctrlKey || event.metaKey) &&
          !event.shiftKey &&
          !event.altKey &&
          !event.nativeEvent.isComposing &&
          event.key.toLowerCase() === 'l'
        ) {
          event.preventDefault();
          if (editingAddress) addressInput.current?.focus({ cursor: 'all' });
          else editAddress();
        }
      }}
    >
      {chrome &&
        desktop &&
        !waitingForToolbar &&
        (toolbarContainer ? createPortal(desktopToolbar, toolbarContainer) : desktopToolbar)}
      {chrome && !desktop && selection.length === 0 && (
        <div className="file-system-toolbar">
          {search && (searching || Boolean(term)) ? find : address}
          <div
            className="file-system-tools"
            role="group"
            aria-label={interfaceCopy('文件显示方式')}
          >
            {search && !searching && !term && (
              <IconButton
                ref={searchButton}
                label={interfaceCopy('查找当前列表')}
                icon={<Search size={17} />}
                onClick={() => setSearching(true)}
              />
            )}
            {!narrow && (
              <span className="file-system-view-switch">
                <IconButton
                  label={interfaceCopy('卡片视图')}
                  icon={<LayoutGrid size={17} />}
                  aria-pressed={layout === 'grid'}
                  onClick={() => view('grid')}
                />
                <IconButton
                  label={interfaceCopy('列表视图')}
                  icon={<List size={17} />}
                  aria-pressed={layout === 'list'}
                  onClick={() => view('list')}
                />
              </span>
            )}
            {!narrow && refreshButton}
            {moreActions}
            {createFolder}
            {clipboard && onOperation && (
              <ControlButton disabled={busy} onClick={() => void paste()}>
                {interfaceCopy('粘贴')}
              </ControlButton>
            )}
            {ownerTools}
          </div>
        </div>
      )}
      {!desktop && selection.length > 0 && (
        <div
          className="file-system-selection"
          role="toolbar"
          aria-label={interfaceCopy('所选文件操作')}
        >
          {address}
          <span>{interfaceCopy('已选择 {{v0}} 个项目', { v0: selection.length })}</span>
          {selection.length === 1 && (
            <ControlButton onClick={() => onOpen(selection[0]!)}>
              {interfaceCopy('打开')}
            </ControlButton>
          )}
          {onPreview &&
            selection.length === 1 &&
            !selection[0]!.folder &&
            selection[0]!.canPreview !== false && (
              <ControlButton onClick={() => onPreview(selection[0]!)}>
                <Eye size={16} />
                {interfaceCopy('快速预览')}
              </ControlButton>
            )}
          {!narrow && onOperation && selection.every((item) => !item.previewOnly) && (
            <>
              <ControlButton disabled={busy} onClick={() => copy(selection, false)}>
                {interfaceCopy('复制')}
              </ControlButton>
              <ControlButton disabled={busy} onClick={() => copy(selection, true)}>
                {interfaceCopy('剪切')}
              </ControlButton>
              {selection.length === 1 && (
                <ControlButton disabled={busy} onClick={() => ask('rename', selection)}>
                  {interfaceCopy('重命名')}
                </ControlButton>
              )}
              <ControlButton disabled={busy} onClick={() => ask('delete', selection)}>
                {interfaceCopy('删除')}
              </ControlButton>
            </>
          )}
          {moreActions}
          {ownerTools}
          <ControlButton onClick={() => setSelected([])}>{interfaceCopy('取消选择')}</ControlButton>
        </div>
      )}
      {error && !blockingError && !pageFailed && (
        <StatusNotice
          tone="warning"
          placement={children ? 'inline' : 'overlay'}
          role="alert"
          actions={retryActions}
        >
          {error}
        </StatusNotice>
      )}
      {notice && (
        <p className="file-system-notice" role="status">
          {notice}
        </p>
      )}
      {ownerNotice}
      {children ?? (
        <Dropdown menu={menu([])} trigger={['contextMenu']}>
          <div
            {...dropDirectory('content', { path })}
            ref={surface}
            className="file-system-content"
            tabIndex={0}
            aria-label={interfaceCopy('{{v0}}文件区域', { v0: label })}
            aria-busy={loading || refreshBusy || operationsBusy || undefined}
            onClick={(event) => {
              if (!(event.target as HTMLElement).closest('.file-system-entry, .file-system-check'))
                setSelected([]);
            }}
            onKeyDown={(event) => {
              // Independent controls keep their native keyboard behavior.
              if (
                event.target !== event.currentTarget &&
                !(event.target as HTMLElement).closest('.file-system-entry-open')
              )
                return;
              if ((event.target as HTMLElement).closest('input,textarea,[contenteditable="true"]'))
                return;
              const mod = event.ctrlKey || event.metaKey;
              const key = event.key.toLowerCase();
              if (chrome && search && mod && key === 'f' && !event.altKey && !event.shiftKey) {
                event.preventDefault();
                setSelected([]);
                if (desktop) searchInput.current?.focus();
                else setSearching(true);
                return;
              }
              const command =
                mod && key === 'c'
                  ? 'copy'
                  : mod && key === 'x'
                    ? 'cut'
                    : mod && key === 'v'
                      ? 'paste'
                      : key === 'f2'
                        ? 'rename'
                        : key === 'delete'
                          ? 'delete'
                          : key === 'escape'
                            ? 'cancel'
                            : undefined;
              const focused = items.find(
                (entry) =>
                  entry.id ===
                  (event.target as HTMLElement).closest<HTMLElement>('[data-entry-id]')?.dataset
                    .entryId
              );
              if (
                command &&
                selection.length <= 1 &&
                onCommand?.(command, selection[0] ?? focused)
              ) {
                event.preventDefault();
                return;
              }
              const previewItem = focused ?? (selection.length === 1 ? selection[0] : undefined);
              if (
                key === ' ' &&
                previewItem &&
                onPreview &&
                !previewItem.folder &&
                previewItem.canPreview !== false
              ) {
                event.preventDefault();
                onPreview(previewItem);
              }
              if (['arrowdown', 'arrowup', 'home', 'end'].includes(key) && !event.altKey) {
                event.preventDefault();
                const buttons = Array.from(
                  surface.current?.querySelectorAll<HTMLButtonElement>('.file-system-entry-open') ??
                    []
                );
                const current = buttons.indexOf(event.target as HTMLButtonElement);
                const next =
                  key === 'home'
                    ? 0
                    : key === 'end'
                      ? items.length - 1
                      : Math.max(
                          0,
                          Math.min(items.length - 1, current + (key === 'arrowdown' ? 1 : -1))
                        );
                const item = items[next];
                if (item) {
                  if (event.shiftKey) {
                    const start = Math.max(
                      0,
                      items.findIndex((entry) => entry.id === anchor.current)
                    );
                    setSelected(
                      items
                        .slice(Math.min(start, next), Math.max(start, next) + 1)
                        .map((entry) => entry.id)
                    );
                  } else {
                    setSelected([item.id]);
                    anchor.current = item.id;
                  }
                  buttons[next]?.focus();
                }
              }
              if (mod && key === 'a') {
                event.preventDefault();
                setSelected(items.map((item) => item.id));
              }
              if (mod && onOperation && selection.length && (key === 'c' || key === 'x')) {
                event.preventDefault();
                copy(selection, key === 'x');
              }
              if (mod && key === 'v' && onOperation) {
                event.preventDefault();
                void paste();
              }
              if (key === 'f2' && selection.length === 1 && onOperation) {
                event.preventDefault();
                ask('rename', selection);
              }
              if (key === 'delete' && selection.length && onOperation) {
                event.preventDefault();
                ask('delete', selection);
              }
              if (
                key === 'enter' &&
                selection.length === 1 &&
                !(event.target as HTMLElement).closest('button')
              ) {
                event.preventDefault();
                onOpen(selection[0]!);
              }
              if (key === 'escape') setSelected([]);
              if (event.altKey && key === 'arrowup') {
                event.preventDefault();
                onNavigate?.(path.at(-2)?.id ?? '');
              }
            }}
          >
            {mobileHeader}
            <div
              hidden={centered || Boolean(error && !items.length)}
              className="file-system-entries"
              data-layout={layout}
              data-bulk={bulk}
              data-row-actions={Boolean(rowActions) || undefined}
              data-columns={fields.join(' ')}
              role="list"
              aria-label={interfaceCopy('文件列表')}
              style={{ '--materials-grid': listGrid } as CSSProperties}
            >
              {layout === 'list' && (
                <div className="file-system-columns">
                  {bulk && (
                    <input
                      type="checkbox"
                      className="file-system-check"
                      aria-label={interfaceCopy('全选')}
                      disabled={!items.length}
                      ref={(input) => {
                        if (input)
                          input.indeterminate =
                            selection.length > 0 && selection.length < items.length;
                      }}
                      checked={items.length > 0 && selection.length === items.length}
                      onChange={(event) =>
                        setSelected(event.target.checked ? items.map((item) => item.id) : [])
                      }
                    />
                  )}
                  <span>{interfaceCopy('名称')}</span>
                  {fields.map((field) => (
                    <span key={field} data-column={field}>
                      {fieldLabel[field]}
                    </span>
                  ))}
                  <span className="file-system-columns-menu" />
                </div>
              )}
              {items.map((item, index) => (
                <Dropdown
                  key={item.id}
                  trigger={['contextMenu']}
                  menu={menu(selected.includes(item.id) ? selection : [item])}
                >
                  <div
                    {...(item.folder && !item.previewOnly
                      ? dropDirectory(item.id, { path, folder: item })
                      : {})}
                    role="listitem"
                    data-entry-id={item.id}
                    className={`file-system-entry${selected.includes(item.id) || activeItemId === item.id ? ' is-selected' : ''}${isCut?.(item) || (clipboard?.cut && clipboard.items.some((entry) => entry.id === item.id)) ? ' is-cut' : ''}`}
                    onContextMenu={(event) => {
                      event.stopPropagation();
                      if (!selected.includes(item.id)) setSelected([item.id]);
                    }}
                  >
                    {bulk && (
                      <input
                        type="checkbox"
                        className="file-system-check"
                        aria-label={interfaceCopy('选择 {{v0}}', { v0: item.name })}
                        checked={selected.includes(item.id)}
                        onChange={(event) => {
                          anchor.current = item.id;
                          const checked = event.target.checked;
                          setSelected((current) =>
                            checked
                              ? [...new Set([...current, item.id])]
                              : current.filter((id) => id !== item.id)
                          );
                        }}
                      />
                    )}
                    <ListItemButton
                      className="file-system-entry-open"
                      variant="row"
                      title={item.name}
                      aria-label={item.ariaLabel ?? item.name}
                      aria-description={item.secondaryText}
                      aria-current={activeItemId === item.id || undefined}
                      aria-pressed={selected.includes(item.id)}
                      draggable={fileDrag && !item.previewOnly ? !operationsBusy : undefined}
                      onDragStart={
                        fileDrag && !item.previewOnly
                          ? (event) => {
                              const entries = selected.includes(item.id) ? selection : [item];
                              if (
                                operationsBusy ||
                                entries.some((entry) => entry.previewOnly) ||
                                !fileDrag.start(entries, event.dataTransfer)
                              )
                                event.preventDefault();
                            }
                          : undefined
                      }
                      onDragEnd={fileDrag?.end}
                      onClick={(event) => {
                        if (!event.shiftKey) anchor.current = item.id;
                        if (event.shiftKey && selected.length) {
                          const start = Math.max(
                            0,
                            items.findIndex((entry) => entry.id === anchor.current)
                          );
                          setSelected(
                            items
                              .slice(Math.min(start, index), Math.max(start, index) + 1)
                              .map((entry) => entry.id)
                          );
                        } else if (event.ctrlKey || event.metaKey)
                          setSelected((current) =>
                            current.includes(item.id)
                              ? current.filter((id) => id !== item.id)
                              : [...current, item.id]
                          );
                        else {
                          anchor.current = item.id;
                          if (
                            event.detail <= 1 &&
                            (readOnly ||
                              browse ||
                              (event.target as HTMLElement).closest(
                                '.file-system-name, .file-system-artwork'
                              ))
                          ) {
                            setSelected([]);
                            onOpen(item);
                          } else setSelected([item.id]);
                        }
                      }}
                      onKeyDown={(event) => {
                        if (event.key === 'Enter' && !readOnly) {
                          event.preventDefault();
                          onOpen(item);
                        }
                      }}
                      onDoubleClick={
                        readOnly || browse
                          ? undefined
                          : (event) => {
                              if (
                                !(event.target as HTMLElement).closest(
                                  '.file-system-name, .file-system-artwork'
                                )
                              )
                                onOpen(item);
                            }
                      }
                    >
                      <span className="file-system-artwork">
                        {item.icon ?? (
                          <FileTypeIcon
                            name={item.name}
                            mediaType={item.mediaType}
                            line={desktop && layout === 'list'}
                            folder={item.folder}
                            size={layout === 'grid' ? 48 : 24}
                          />
                        )}
                      </span>
                      <span className="file-system-name">
                        {item.name}
                        {(item.secondaryText ?? item.type) &&
                          (desktop ||
                            (!fields.includes('type') &&
                              (compact || (browse && layout === 'list')))) && (
                            <small className="file-system-type">
                              {item.secondaryText ?? item.type}
                            </small>
                          )}
                      </span>
                      {fields.map((field) =>
                        field === 'modified' ? (
                          <time key={field} data-column={field} title={item.modified}>
                            {item.modified || '—'}
                          </time>
                        ) : (
                          <small
                            key={field}
                            data-column={field}
                            className={
                              field === 'source'
                                ? 'file-system-source'
                                : field === 'type'
                                  ? 'file-system-type'
                                  : undefined
                            }
                          >
                            {(field === 'source'
                              ? item.source
                              : field === 'type'
                                ? item.type
                                : field === 'size'
                                  ? item.size
                                  : item.cells?.[field]) ?? '—'}
                          </small>
                        )
                      )}
                    </ListItemButton>
                    <div className="file-system-entry-actions">
                      {rowActions?.(item)}
                      <Dropdown
                        trigger={['click']}
                        rootClassName={mobileHeader ? 'mobile-file-actions' : undefined}
                        menu={menu(selected.includes(item.id) ? selection : [item])}
                      >
                        <IconButton
                          className="file-system-entry-menu"
                          label={
                            mobileHeader
                              ? interfaceCopy('{{v0}} 的更多操作', { v0: item.name })
                              : interfaceCopy('更多操作')
                          }
                          icon={
                            mobileHeader ? (
                              <img className="mobile-file-symbol" src={moreIcon} alt="" />
                            ) : (
                              <MoreHorizontal size={16} />
                            )
                          }
                        />
                      </Dropdown>
                    </div>
                  </div>
                </Dropdown>
              ))}
            </div>
            {blockingError ? (
              <ContentState
                layout="fill"
                tone="error"
                title={interfaceCopy('文件列表读取失败')}
                description={error}
                actions={retryActions}
              />
            ) : items.length && (pageFailed || loading) ? (
              <div className="file-system-append">
                {pageFailed ? (
                  <StatusNotice
                    className="file-system-append-error"
                    tone="warning"
                    role="alert"
                    actions={retryActions}
                  >
                    {error}
                  </StatusNotice>
                ) : (
                  <span role="status" aria-label={interfaceCopy('正在加载文件…')}>
                    <LoadingLogo size={18} />
                  </span>
                )}
              </div>
            ) : loading ? (
              <ContentLoadingIsolation>
                <ContentState layout="fill" busy title={interfaceCopy('正在加载文件…')} />
              </ContentLoadingIsolation>
            ) : null}
            {centered
              ? (!term && emptyContent) || (
                  <ContentState
                    layout="fill"
                    title={label}
                    description={
                      term
                        ? interfaceCopy('没有匹配的文件')
                        : (emptyText ?? interfaceCopy('这里还没有文件'))
                    }
                    icon={term ? <Search aria-hidden /> : undefined}
                    actions={
                      emptyActions ||
                      (term && (
                        <ControlButton onClick={closeSearch}>
                          {interfaceCopy('清除搜索')}
                        </ControlButton>
                      ))
                    }
                  />
                )
              : empty && (
                  <p className="file-system-empty">
                    {term
                      ? interfaceCopy('没有匹配的文件')
                      : emptyText || interfaceCopy('这里还没有文件')}
                  </p>
                )}
            {onLoadMore && <div ref={listEnd} aria-hidden="true" />}
          </div>
        </Dropdown>
      )}
      {countVisible || footer ? (
        <footer className="file-system-status">
          {countVisible && (!catalogHeading || selection.length > 0) ? (
            <span>
              {items.length} {interfaceCopy(' 个项目')}
              {selection.length
                ? interfaceCopy(' · 已选择 {{v0}} 个项目', { v0: selection.length })
                : ''}
            </span>
          ) : null}
          {footer}
        </footer>
      ) : null}
      <Modal
        open={Boolean(dialog)}
        title={
          dialog?.action === 'delete'
            ? interfaceCopy('删除所选项目')
            : dialog?.action === 'rename'
              ? interfaceCopy('重命名')
              : dialog?.action === 'create-file'
                ? interfaceCopy('新建文件')
                : interfaceCopy('新建文件夹')
        }
        okText={dialog?.action === 'delete' ? interfaceCopy('删除') : interfaceCopy('保存')}
        cancelText={interfaceCopy('取消')}
        confirmLoading={busy}
        okButtonProps={{ danger: dialog?.action === 'delete' }}
        onCancel={() => !busy && setDialog(undefined)}
        onOk={async () => {
          if (!dialog) return;
          if (
            dialog.action !== 'delete' &&
            (!name.trim() ||
              /[/\\]/.test(name) ||
              [...name].some((character) => character.charCodeAt(0) <= 31) ||
              name === '.' ||
              name === '..')
          ) {
            setNotice(interfaceCopy('请输入有效名称，不能包含斜杠或控制字符'));
            return;
          }
          const operations = dialog.items.length
            ? dialog.items.map((item) => ({ action: dialog.action, item, name: name.trim() }))
            : [{ action: dialog.action, name: name.trim() }];
          if (await run(operations)) setDialog(undefined);
        }}
      >
        {dialog?.action === 'delete' ? (
          <p>
            {interfaceCopy('删除 ')}
            {dialog.items.length}{' '}
            {interfaceCopy(' 个项目？文件夹内的项目也会删除。历史引用仍会保留。')}
          </p>
        ) : (
          <>
            <Input
              autoFocus
              aria-label={interfaceCopy('名称')}
              value={name}
              maxLength={255}
              onChange={(event) => setName(event.target.value)}
            />
            {dialog?.action === 'create-file' && (
              <p>{interfaceCopy('支持新建文本文件（.txt）和 Markdown 文件（.md）。')}</p>
            )}
          </>
        )}
        {notice && (
          <StatusNotice as="p" tone="error" role="alert">
            {notice}
          </StatusNotice>
        )}
      </Modal>
    </div>
  );
}
