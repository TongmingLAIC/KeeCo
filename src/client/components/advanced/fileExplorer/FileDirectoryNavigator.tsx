import { useEffect, useRef, useState, type ReactNode } from 'react';
import { Button } from '@keeco/components/basic/Controls';
import type { MenuProps } from '@keeco/components/basic';
import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { interfaceCopy } from '@keeco/shared/interfaceCopy';
import { DocumentBrowser } from './DocumentBrowser';
import { appendDirectoryPage, reloadDirectory } from './directoryEntries';
import { directoryAddressParts, directoryAddressPath } from './directoryAddress';
import { formatByteSize } from '../../../shared/domain/artifactPayload';
import type { ExplorerEntry, ExplorerDirectory, DirectoryLoader } from './directoryEntries';
import type {
  FileDropLocation,
  FileSystemExplorerProps,
  FileSystemItem
} from './FileSystemExplorer';

const names = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });
const directoryDragType = 'application/x-keeco-directory-entry';
type DirectoryRow<T extends ExplorerEntry> = FileSystemItem & { entry: T };

export function FileDirectoryNavigator<T extends ExplorerEntry>({
  label,
  root,
  load,
  onOpen,
  onFolder,
  revision,
  onRefresh,
  toolbar,
  directoryMenu,
  notice,
  menu,
  emptyState,
  emptyText,
  onRename,
  onDelete,
  onClipboard,
  onCancelClipboard,
  clipboardActions,
  isCut,
  onRoot,
  onMove,
  rowActions,
  selectedKey,
  preview,
  onReturn,
  directoryPath,
  compact = false,
  previewOnSelect = false,
  renderCreateMenu
}: {
  label: string;
  root?: FileSystemExplorerProps<DirectoryRow<T>>['root'];
  load: DirectoryLoader<T>;
  onOpen: (entry: T, preview: boolean) => void;
  onFolder?: (entry: T) => void;
  onRoot?: () => void;
  onRefresh?: () => void;
  selectedKey?: string;
  revision?: number;
  toolbar?: ReactNode | ((entry: T | null, parent: T | null) => ReactNode);
  directoryMenu?: MenuProps['items'];
  emptyState?: ReactNode;
  emptyText?: string;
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
  previewOnSelect?: boolean;
  preview?: ReactNode;
  onReturn?: () => void;
  directoryPath?: T[];
  compact?: boolean;
  renderCreateMenu?: FileSystemExplorerProps<DirectoryRow<T>>['renderCreateMenu'];
}) {
  const [localPath, setParents] = useState<T[]>([]);
  const parents = directoryPath ?? localPath;
  const parent = parents.at(-1) ?? null;
  const [state, setState] = useState<{
    parent: T | null;
    data?: ExplorerDirectory<T>;
    error?: string;
  }>();
  const [refresh, setRefresh] = useState(0);
  const [moreBusy, setMoreBusy] = useState(false);
  const [moreError, setMoreError] = useState('');
  const paging = useRef<AbortController | null>(null);
  const dragSource = useRef<T | undefined>(undefined);
  const [dragging, setDragging] = useState(false);
  const moving = useRef(false);
  const [moveBusy, setMoveBusy] = useState(false);
  const [moveError, setMoveError] = useState('');
  const current = state?.parent === parent ? state : undefined;
  const latestDirectory = useRef(current);
  latestDirectory.current = current;
  useEffect(() => {
    const controller = new AbortController();
    const previous = latestDirectory.current;
    setMoreBusy(false);
    setMoreError('');
    setState(undefined);
    void reloadDirectory(load, parent, controller.signal, previous?.data?.entries.length).then(
      (data) => {
        if (!controller.signal.aborted) setState({ parent, data });
      },
      (reason: unknown) => {
        if (!controller.signal.aborted)
          setState({
            parent,
            error: reason instanceof Error ? reason.message : interfaceCopy('文件读取失败')
          });
      }
    );
    return () => {
      controller.abort();
      paging.current?.abort();
      paging.current = null;
    };
  }, [load, parent, revision, refresh]);
  const loadMore = async () => {
    const cursor = current?.data?.nextCursor;
    if (!cursor || paging.current) return;
    const controller = new AbortController();
    paging.current = controller;
    setMoreBusy(true);
    setMoreError('');
    try {
      const page = await load(parent, controller.signal, cursor);
      if (!controller.signal.aborted) {
        setState((previous) =>
          previous?.data && previous.parent === parent
            ? {
                parent,
                data: appendDirectoryPage(previous.data, page)
              }
            : previous
        );
      }
    } catch (reason) {
      if (!controller.signal.aborted)
        setMoreError(reason instanceof Error ? reason.message : interfaceCopy('文件读取失败'));
    } finally {
      if (paging.current === controller) {
        paging.current = null;
        setMoreBusy(false);
      }
    }
  };
  const entries = [...(current?.data?.entries ?? [])].sort(
    (a, b) => Number(b.folder) - Number(a.folder) || names.compare(a.name, b.name)
  );
  const statusUsed = entries.some((entry) => entry.badge || entry.badgeLabel);
  const navigate = (next: T[]) => {
    if (!directoryPath) setParents(next);
    if (next.length) onFolder?.(next.at(-1)!);
    else onRoot?.();
  };
  async function navigateAddress(value: string, signal: AbortSignal) {
    const address = directoryAddressPath(value);
    if (!address) throw new Error(interfaceCopy('输入文件夹路径'));
    const location =
      address === label || address.startsWith(label + '/')
        ? '/' + address.slice(label.length + 1)
        : address;
    const parts = directoryAddressParts(
      location,
      parents.map((item) => item.name)
    );
    const next: T[] = [];
    for (const name of parts) {
      let cursor: string | undefined;
      const seen = new Set<string>();
      while (true) {
        const directory = await load(next.at(-1) ?? null, signal, cursor);
        signal.throwIfAborted();
        const folder = directory.entries.find((item) => item.folder && item.name === name);
        if (folder) {
          next.push(folder);
          break;
        }
        cursor = directory.nextCursor;
        if (!cursor || seen.has(cursor)) throw new Error(interfaceCopy('目录不存在或不可访问'));
        seen.add(cursor);
      }
    }
    signal.throwIfAborted();
    navigate(next);
  }
  function destination(location: FileDropLocation<DirectoryRow<T>>) {
    return location.folder?.entry ?? parents.find((item) => item.key === location.path.at(-1)?.id);
  }
  function canDrop(location: FileDropLocation<DirectoryRow<T>>, transfer?: DataTransfer) {
    const source = dragSource.current;
    const target = destination(location);
    return Boolean(
      source &&
      !moving.current &&
      entries.includes(source) &&
      target?.key !== parent?.key &&
      !target?.readOnly &&
      target?.key !== source.key &&
      !location.path.some((entry) => entry.id === source.key) &&
      (!transfer || transfer.types.includes(directoryDragType))
    );
  }
  function endDrag() {
    dragSource.current = undefined;
    setDragging(false);
  }
  const refreshDirectory = () => {
    setRefresh((value) => value + 1);
    onRefresh?.();
  };
  return (
    <DocumentBrowser
      compact={compact}
      browse
      activeItemId={selectedKey}
      rowActions={rowActions ? ({ entry }) => rowActions(entry) : undefined}
      preview={preview ? { key: selectedKey, content: preview, onReturn } : undefined}
      label={label}
      root={root}
      items={entries.map((entry) => ({
        ...entry,
        id: entry.key,
        previewOnly: entry.readOnly,
        type:
          compact && entry.badge ? entry.badge : entry.folder ? interfaceCopy('文件夹') : undefined,
        size:
          typeof entry.sizeBytes === 'number' && !entry.folder
            ? formatByteSize(entry.sizeBytes)
            : '',
        cells: { status: <span title={entry.badgeLabel}>{entry.badge || entry.badgeLabel}</span> },
        entry
      }))}
      path={parents.map((entry) => ({ id: entry.key, name: entry.name }))}
      columns={statusUsed && !compact ? ['status', 'size'] : ['size']}
      columnLabels={{ status: interfaceCopy('状态') }}
      onNavigate={(id) =>
        navigate(id ? parents.slice(0, parents.findIndex((entry) => entry.key === id) + 1) : [])
      }
      onNavigateAddress={navigateAddress}
      onOpen={({ entry }) => {
        if (entry.folder) navigate([...parents, entry]);
        else onOpen(entry, previewOnSelect);
      }}
      onPreview={({ entry }) => onOpen(entry, true)}
      itemMenu={(item) => menu?.(item?.entry ?? null, parent)}
      isCut={(item) => Boolean(isCut?.(item.entry))}
      onCommand={(command, item) => {
        if (command === 'cancel' && onCancelClipboard) {
          onCancelClipboard();
          return true;
        }
        if (command === 'rename' && item && !item.entry.readOnly && onRename) {
          onRename(item.entry);
          return true;
        }
        if (command === 'delete' && item && !item.entry.readOnly && onDelete) {
          onDelete(item.entry);
          return true;
        }
        if (
          (command === 'copy' || command === 'cut' || command === 'paste') &&
          onClipboard &&
          (clipboardActions ?? ['copy', 'cut', 'paste']).includes(command)
        ) {
          if (item?.entry.readOnly || (command !== 'paste' && !item)) return false;
          onClipboard(command, item?.entry ?? null, parent);
          return true;
        }
        return false;
      }}
      onRefresh={refreshDirectory}
      directoryMenu={directoryMenu}
      renderCreateMenu={renderCreateMenu}
      directoryDrag={
        onMove && {
          active: dragging,
          busy: moveBusy,
          start: (rows, transfer) => {
            const source = rows[0]?.entry;
            if (rows.length !== 1 || !source || source.readOnly || moving.current) return false;
            transfer.setData(directoryDragType, 'move');
            transfer.effectAllowed = 'move';
            dragSource.current = source;
            setDragging(true);
            return true;
          },
          end: endDrag,
          canDrop,
          drop: (location, transfer) => {
            const source = dragSource.current;
            if (
              !source ||
              !canDrop(location, transfer) ||
              transfer.getData(directoryDragType) !== 'move'
            )
              return false;
            endDrag();
            moving.current = true;
            setMoveBusy(true);
            setMoveError('');
            void onMove(source, destination(location) ?? null)
              .then(refreshDirectory)
              .catch((reason: unknown) =>
                setMoveError(reason instanceof Error ? reason.message : interfaceCopy('移动失败'))
              )
              .finally(() => {
                moving.current = false;
                setMoveBusy(false);
              });
            return true;
          }
        }
      }
      loading={!current}
      error={current?.error}
      toolbar={typeof toolbar === 'function' ? toolbar(parent, parents.at(-2) ?? null) : toolbar}
      notice={
        moveError ? (
          <StatusNotice tone="error" role="alert">
            {moveError}
          </StatusNotice>
        ) : (
          notice
        )
      }
      footer={
        (current?.data?.notice || moreError || current?.data?.nextCursor) && (
          <>
            {current?.data?.notice && <span role="status">{current.data.notice}</span>}
            {moreError && (
              <StatusNotice as="span" tone="error">
                {moreError}
              </StatusNotice>
            )}
            {current?.data?.nextCursor && (
              <Button loading={moreBusy} onClick={() => void loadMore()}>
                {interfaceCopy('加载更多文件')}
              </Button>
            )}
          </>
        )
      }
      centerEmpty
      emptyContent={emptyState}
      emptyText={emptyText}
    />
  );
}
