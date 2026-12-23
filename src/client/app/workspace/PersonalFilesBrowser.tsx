import {
  NewDocumentButton,
  downloadFileEntry as contributedLink,
  useNativeFileActions
} from '@keeco/shared/pluginUI/fileActions';
import { useTabletForm } from '@keeco/shared/hooks/useTabletForm';
import { UnifiedSearchInput } from '@keeco/components/basic';
import { useFileBrowserNavigation } from '@keeco/shared/pluginUI/fileNavigation';
import { useDraftFilePanelHref } from '@keeco/shared/pluginUI/filePanels';
import { useMobileForm } from '@keeco/shared/hooks/useMobileForm';
import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { canRetainQueryData } from '@keeco/components/basic/QueryState';
import { LoadFailure } from '@keeco/components/basic/LoadFailure';
import { isReportedOutageText, useServiceUnavailable } from '@keeco/shared/api/serviceAvailability';
import type { MenuProps } from '@keeco/components/basic';
import { useCatalogClipboard } from './FileCatalogClipboard';
import { useFileCatalogDrag } from './FileCatalogDrag';
import { FilePreviewContent } from './FilePreviewContent';
import { MobileFilesHeader } from './MobileFilesHeader';
import { MaterialDetailHeader } from './MaterialsCatalog';
import { useMaterialHistory } from './MaterialsNavigation';
import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import {
  formatFileSize,
  formatMaterialTime,
  type FileOrder
} from '@keeco/shared/domain/fileMetadata';
import { Button as ControlButton } from '@keeco/components/basic/Controls';
import { FileText } from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { ComponentProps } from 'react';
import { useLocation, useNavigate, useSearchParams } from 'react-router-dom';
import { apiQuery } from '@keeco/shared/api';
import { hostCapability } from '@keeco/shared/host/hostCapabilities';
import { FILE_CATALOG_CHANGED, useFileCatalogOperation } from './fileCatalogOperations';
import { useFileCatalogSync } from './useFileCatalogSync';
import { DocumentNavigationGuard } from '@keeco/components/advanced/DocumentNavigationGuard';
import { FilePreviewDialog } from './FilePreviewDialog';
import { useFileOpen } from '../../shared/pluginUI/fileNavigation';
import {
  FileEntryArtwork,
  fileAccessFailure,
  readFileDirectory,
  type FileEntry,
  type FileList
} from './FileEntries';
import type { PersonalFilesView } from './useWorkspaceTabs';
import { DocumentBrowser } from '@keeco/components/advanced/fileExplorer/DocumentBrowser';
import { FileSystemToolbarSelect } from '@keeco/components/advanced/fileExplorer/FileSystemToolbarSelect';
import {
  FileSystemCreateMenu,
  type FileDropLocation,
  type FileSystemItem,
  type FileSystemOperation
} from './FileSystemExplorer';
import { useAuth } from '@keeco/shared/auth';
import { useFileReadOnlyPresentation } from '@keeco/shared/hooks/useFileReadOnlyPresentation';

import { FileTypeIcon } from '@keeco/components/advanced/fileExplorer/FileTypeIcon';
import { catalogFileKey, groupMaterialFiles, type MaterialFileListing } from './materialFiles';
import {
  directoryAddressParts,
  directoryAddressPath
} from '@keeco/components/advanced/fileExplorer/directoryAddress';
import {
  resultListing,
  ResultPreview,
  useSessionDeliveries,
  type Result
} from './SessionDeliveries';

type Item = FileSystemItem &
  MaterialFileListing & { entry?: FileEntry; delivery?: Result; bytes?: number };
function dropFolderPath({ path, folder }: FileDropLocation<Item>) {
  return [...path.map((part) => part.id), ...(folder?.entry ? [folder.entry.id] : [])];
}
export function PersonalFilesBrowser({
  compact = false,
  catalog = false,
  onLocationChange,
  compactView,
  onCompactViewChange
}: {
  compact?: boolean;
  catalog?: boolean;
  onLocationChange?: (href: string) => void;
  compactView?: PersonalFilesView;
  onCompactViewChange?: (view: Partial<PersonalFilesView>) => void;
}) {
  useInterfaceLanguage();
  const { user } = useAuth();
  const go = useNavigate();
  const location = useLocation();
  const openInWorkspace = useFileOpen();
  const forget = useMaterialHistory()?.forget;
  const catalogOperation = useFileCatalogOperation();
  const [clipboard, setClipboard] = useCatalogClipboard();
  const drag = useFileCatalogDrag();
  const readOnly = useFileReadOnlyPresentation();
  const draftHref = useDraftFilePanelHref();
  const [routeParams, setRouteParams] = useSearchParams();
  const [localParams, setLocalParams] = useState(new URLSearchParams());
  const params = useMemo(() => {
    if (!compact) return routeParams;
    if (!compactView) return localParams;
    const next = new URLSearchParams(localParams);
    if (compactView.folderId) next.set('folderId', compactView.folderId);
    else next.delete('folderId');
    next.set('layout', compactView.layout);
    return next;
  }, [compact, compactView, localParams, routeParams]);
  const setParams = (next: URLSearchParams) => {
    if (!compact) setRouteParams(next);
    else {
      setLocalParams(next);
      // Change only the acted-on field so rapid navigation and view changes compose.
      const change: Partial<PersonalFilesView> = {};
      if (next.get('folderId') !== params.get('folderId'))
        change.folderId = next.get('folderId') ?? '';
      if (next.get('layout') !== params.get('layout'))
        change.layout = next.get('layout') === 'list' ? 'list' : 'grid';
      if (Object.keys(change).length) onCompactViewChange?.(change);
    }
  };
  const type =
    params.get('type') === 'document'
      ? 'document'
      : params.get('type') === 'attachment'
        ? 'attachment'
        : 'all';
  const folderId = params.get('folderId') ?? '';
  const mobile = useMobileForm();
  const tablet = useTabletForm();
  const fileNavigation = useFileBrowserNavigation();
  const split = tablet && catalog && !compact && Boolean(fileNavigation?.activeFile);
  const catalogRoot = catalog && !mobile && !folderId && !split;
  const mobileCatalog = catalog && !compact && mobile && readOnly;
  const [deliveryId, setDeliveryId] = useState<string>();
  const fileId = params.get('fileId') ?? '';
  const fileKind = params.get('fileKind') ?? '';
  const keyword = params.get('q') ?? '';
  const layout =
    params.get('layout') === 'grid' || (compact && params.get('layout') !== 'list')
      ? 'grid'
      : 'list';
  const [page, setPage] = useState<{ offset: number; syncVersion: string | undefined }>();
  const offset = page?.offset ?? 0;
  const [sort, setSort] = useState<FileOrder>('modified');
  const [directory, setDirectory] = useState<FileList>();
  const deliveries = useSessionDeliveries(
    !folderId && (!directory?.syncVersion || hostCapability('mobileRuntime'))
  );
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState('');
  const interrupted = useServiceUnavailable() && isReportedOutageText(error);
  const [revision, setRevision] = useState(0);
  const [diskRevision, setDiskRevision] = useState(0);
  const refreshDisk = useCallback(() => {
    setPage(undefined);
    setDiskRevision((value) => value + 1);
  }, []);
  useFileCatalogSync(directory?.syncVersion, refreshDisk);
  const recoverMissingDirectory = useRef<(() => void) | undefined>(undefined);
  if (directory?.syncVersion)
    recoverMissingDirectory.current = () => {
      const next = new URLSearchParams(params);
      next.delete('folderId');
      next.delete('fileId');
      next.delete('fileKind');
      setParams(next);
    };
  useEffect(() => {
    const changed = () => {
      setPage(undefined);
      setRevision((value) => value + 1);
    };
    window.addEventListener(FILE_CATALOG_CHANGED, changed);
    return () => window.removeEventListener(FILE_CATALOG_CHANGED, changed);
  }, []);
  const [opened, setOpened] = useState<FileEntry>();
  const [quickPreview, setQuickPreview] = useState<FileEntry>();
  const guard = useRef<(() => boolean | Promise<boolean>) | undefined>(undefined);
  const registerCloseGuard = useCallback(
    (value: (() => boolean | Promise<boolean>) | undefined) => {
      guard.current = value;
    },
    []
  );
  const canLeave = useCallback(() => guard.current?.() ?? true, []);
  useEffect(() => {
    onLocationChange?.(`/files?${params}`);
  }, [params, onLocationChange]);
  useEffect(() => {
    setPage(undefined);
    setDirectory(undefined);
    setLoading(true);
  }, [folderId, type, keyword]);
  useEffect(() => {
    const controller = new AbortController();
    setLoading(true);
    setError('');
    void readFileDirectory(folderId, page?.offset ?? 0, controller.signal, type, keyword)
      .then((data) => {
        if (controller.signal.aborted) return;
        if (page && page.syncVersion !== data.syncVersion) {
          setDirectory(undefined);
          setPage(undefined);
          return;
        }
        setDirectory((current) =>
          page && current ? { ...data, data: [...current.data, ...data.data] } : data
        );
      })
      .catch((reason: unknown) => {
        if (controller.signal.aborted) return;
        const failure = fileAccessFailure(reason);
        if (!canRetainQueryData(reason)) {
          setDirectory(undefined);
          setQuickPreview(undefined);
        }
        if (folderId && recoverMissingDirectory.current && failure === 'missing') {
          recoverMissingDirectory.current();
          return;
        }
        setError(reason instanceof Error ? reason.message : interfaceCopy('文件列表暂时无法加载'));
      })
      .finally(() => {
        if (!controller.signal.aborted) {
          setLoading(false);
          setRefreshing(false);
        }
      });
    return () => controller.abort();
  }, [folderId, page, revision, diskRevision, type, keyword]);
  useEffect(() => {
    setOpened(undefined);
    if (!fileId || (fileKind !== 'attachment' && fileKind !== 'document')) return;
    const controller = new AbortController();
    const consumeLink = () => {
      const removeTarget = (current: URLSearchParams) => {
        const next = new URLSearchParams(current);
        next.delete('fileId');
        next.delete('fileKind');
        return next;
      };
      if (compact) setLocalParams(removeTarget);
      else setRouteParams(removeTarget, { replace: true });
    };
    void apiQuery<FileEntry>('/api/v1/files/entry', {
      query: { kind: fileKind, id: fileId },
      signal: controller.signal
    })
      .then((value) => {
        if (controller.signal.aborted) return;
        if (value.id !== fileId || value.kind !== fileKind)
          throw new Error(interfaceCopy('来源返回的文件不匹配'));
        if (openInWorkspace) {
          openInWorkspace(value);
          consumeLink();
        } else setOpened(value);
      })
      .catch((reason: unknown) => {
        if (controller.signal.aborted) return;
        if (fileAccessFailure(reason)) {
          forget?.({ kind: fileKind, id: fileId });
          consumeLink();
        }
        setError(reason instanceof Error ? reason.message : interfaceCopy('文件无法打开'));
      });
    return () => controller.abort();
  }, [fileId, fileKind, revision, openInWorkspace, compact, setRouteParams, forget]);
  async function navigate(id: string, signal?: AbortSignal) {
    if (!(await canLeave())) return;
    signal?.throwIfAborted();
    setDeliveryId(undefined);
    setQuickPreview(undefined);
    const next = new URLSearchParams(params);
    next.delete('fileId');
    next.delete('fileKind');
    next.delete('q');
    if (!compact) next.set('section', 'self');
    if (id) next.set('folderId', id);
    else next.delete('folderId');
    setParams(next);
    if (id !== folderId) {
      setDirectory(undefined);
      setPage(undefined);
      setLoading(true);
    }
  }
  async function navigateAddress(value: string, signal: AbortSignal) {
    const path = directoryAddressPath(value);
    if (!path) throw new Error(interfaceCopy('输入文件夹路径'));
    const rootName = [interfaceCopy('产物'), interfaceCopy('会话产物')].find(
      (label) => path === label || path.startsWith(label + '/')
    );
    const relativePath = rootName ? '/' + path.slice(rootName.length + 1) : path;
    const ancestors =
      directory?.ancestors ??
      (folderId ? (await readFileDirectory(folderId, 0, signal)).ancestors : []);
    const parts = directoryAddressParts(
      relativePath,
      ancestors.map((part) => part.name)
    );
    let common = 0;
    while (common < ancestors.length && ancestors[common]?.name === parts[common]) common++;
    let id = ancestors[common - 1]?.id ?? '';
    for (const name of parts.slice(common)) {
      const query = name.length <= 200 ? name : '';
      let offset = 0;
      for (;;) {
        const page = await readFileDirectory(id, offset, signal, 'all', query);
        signal.throwIfAborted();
        const folder = page.data.find((entry) => entry.kind === 'folder' && entry.name === name);
        if (folder) {
          id = folder.id;
          break;
        }
        if (!page.hasMore || !page.data.length)
          throw new Error(interfaceCopy('目录不存在或不可访问'));
        offset += page.data.length;
      }
    }
    await navigate(id, signal);
  }
  async function open(item: Item) {
    setQuickPreview(undefined);
    if (item.delivery) {
      if (await canLeave()) setDeliveryId(item.id);
      return;
    }
    if (!item.entry) return;
    setDeliveryId(undefined);
    if (item.entry.kind === 'folder') {
      navigate(item.entry.id);
      return;
    }
    if (!(await canLeave())) return;
    if (openInWorkspace) {
      openInWorkspace(
        folderId && item.entry.parentId === undefined
          ? { ...item.entry, parentId: folderId }
          : item.entry
      );
      return;
    }
    const next = new URLSearchParams(params);
    next.set('fileId', item.entry.id);
    next.set('fileKind', item.entry.kind);
    setParams(next);
  }
  function refresh() {
    if (deliveries.isEnabled) void deliveries.refetch();
    setRefreshing(true);
    setPage(undefined);
    setRevision((value) => value + 1);
  }
  function retryRead() {
    if (page && directory && !fileId) setPage({ ...page });
    else refresh();
  }
  async function operate(operation: FileSystemOperation<Item>) {
    return catalogOperation(
      operation.action,
      operation.item?.entry,
      folderId || null,
      operation.name
    );
  }
  const catalogRow = (entry: FileEntry): Item => ({
    id: catalogFileKey(entry),
    access: 'current',
    versionRef: entry.version ? 'v' + entry.version : undefined,
    date: entry.updatedAt,
    bytes: entry.sizeBytes,
    name: entry.name,
    folder: entry.kind === 'folder',
    canDraft: !entry.localOnly,
    entry,
    icon: <FileEntryArtwork entry={entry} size={mobileCatalog || layout === 'grid' ? 48 : 24} />,
    source: interfaceCopy('产物'),
    modified: entry.updatedAt ? formatMaterialTime(entry.updatedAt) : '—',
    type:
      entry.kind === 'folder'
        ? interfaceCopy('文件夹')
        : interfaceCopy(fileTypeName(entry.name, entry.kind)),
    size:
      entry.kind === 'folder' || entry.sizeBytes === undefined
        ? '—'
        : formatFileSize(entry.sizeBytes)
  });
  const catalogRows = (directory?.data ?? []).map(catalogRow);
  const term = keyword.trim().toLocaleLowerCase();
  const deliveredRows: Item[] = [];
  if (deliveries.isEnabled && canRetainQueryData(deliveries.error)) {
    for (const page of deliveries.data?.pages ?? []) {
      for (const result of page.results) {
        const kind = result.id.startsWith('document:') ? 'document' : 'attachment';
        if (type !== 'all' && type !== kind) continue;
        const bytes = result.description?.contentLength;
        deliveredRows.push({
          ...resultListing(result),
          delivery: result,
          previewOnly: true,
          bytes,
          icon: (
            <FileTypeIcon
              name={result.name}
              mediaType={result.description?.mediaType}
              size={mobileCatalog || layout === 'grid' ? 48 : 24}
            />
          ),
          type: interfaceCopy(fileTypeName(result.name, kind)),
          modified: formatMaterialTime(result.linkedAt),
          size: bytes === undefined ? '—' : formatFileSize(bytes)
        });
      }
    }
  }
  const items = groupMaterialFiles([...catalogRows, ...deliveredRows])
    .filter(
      (row) => row.entry || [row.name, row.source].some((v) => v.toLocaleLowerCase().includes(term))
    )
    .sort((a, b) => {
      if (Boolean(a.folder) !== Boolean(b.folder)) return a.folder ? -1 : 1;
      if (sort === 'name') return a.name.localeCompare(b.name, 'zh-Hans-CN');
      if (sort === 'size') return (b.bytes ?? 0) - (a.bytes ?? 0);
      return (b.date ?? '').localeCompare(a.date ?? '');
    });
  const previewEntry = items.find(
    (item) =>
      item.entry && quickPreview && catalogFileKey(item.entry) === catalogFileKey(quickPreview)
  )?.entry;
  const closePreview = () => {
    setDeliveryId(undefined);
    setQuickPreview(undefined);
  };
  const activeDelivery = items.find((item) => item.id === deliveryId)?.delivery;
  const nextFileOffset =
    !loading && !error && directory?.hasMore && directory.data.length > offset
      ? directory.data.length
      : undefined;
  const hasMoreDeliveries =
    deliveries.isEnabled && deliveries.hasNextPage && !deliveries.isFetching && !deliveries.isError;
  const title = interfaceCopy(type === 'document' ? '文档' : '产物');
  const downloadFileEntry = contributedLink;
  const native = useNativeFileActions(directory);
  const canCreate =
    !!NewDocumentButton && !readOnly && Boolean(directory?.access?.manage) && type !== 'attachment';
  const canManage = directory?.directoriesReady && directory.access?.manage !== false;
  const operationsLoading = !readOnly && !directory && loading;
  const typeFilter = (
    <FileSystemToolbarSelect
      compact={compact}
      label={interfaceCopy('文件类型')}
      value={type}
      options={[
        { value: 'all', label: interfaceCopy('全部类型') },
        { value: 'document', label: interfaceCopy('文档') },
        { value: 'attachment', label: interfaceCopy('附件') }
      ]}
      onChange={(value) => {
        const next = new URLSearchParams(params);
        if (value === 'all') next.delete('type');
        else next.set('type', value);
        setDirectory(undefined);
        setPage(undefined);
        setLoading(true);
        setParams(next);
      }}
    />
  );
  function newDocument(
    renderTrigger?: ComponentProps<NonNullable<typeof NewDocumentButton>>['renderTrigger']
  ) {
    if (!canCreate || !NewDocumentButton) return null;
    return (
      <NewDocumentButton
        renderTrigger={renderTrigger}
        folderLabel={[
          interfaceCopy('产物'),
          ...(directory?.ancestors ?? []).map((folder) => folder.name)
        ].join(' / ')}
        placeInFolder={
          folderId
            ? async (entry) => {
                if (!(await catalogOperation('move', entry, folderId)))
                  throw new Error(interfaceCopy('移动失败'));
                return { ...entry, parentId: folderId };
              }
            : undefined
        }
        onOpen={async (entry) => {
          if (!(await canLeave())) return false;
          refresh();
          if (openInWorkspace) return openInWorkspace(entry);
          setOpened(entry);
          return true;
        }}
      />
    );
  }
  const create = compact ? newDocument() : null;
  function renderCreateMenu(actions: NonNullable<MenuProps['items']>, disabled: boolean) {
    const trigger = (showDocument?: () => void) => {
      const items = [...actions];
      if (showDocument)
        items.splice(actions.length ? 1 : 0, 0, {
          key: 'document',
          label: interfaceCopy('新建文档'),
          icon: <FileText size={16} />,
          onClick: showDocument
        });
      return items.length || operationsLoading ? (
        <FileSystemCreateMenu
          items={items}
          primary={catalogRoot}
          disabled={disabled || !items.length}
        />
      ) : null;
    };
    return canCreate ? newDocument(trigger) : trigger();
  }
  const filtered = Boolean(keyword || type !== 'all');
  function clearFilters() {
    const next = new URLSearchParams(params);
    next.delete('q');
    next.delete('type');
    setParams(next);
  }
  const directorySearch = {
    value: keyword,
    change: (value: string) => {
      const next = new URLSearchParams(params);
      if (value) next.set('q', value);
      else next.delete('q');
      setPage(undefined);
      if (compact) setParams(next);
      else setRouteParams(next, { replace: true });
    }
  };
  const explorer = (
    <DocumentBrowser
      presentation="workbench"
      catalogHeading={catalogRoot}
      {...(catalogRoot ? { columns: ['info', 'modified'] } : {})}
      columnLabels={{ info: interfaceCopy('文件信息') }}
      label={title}
      onNavigateAddress={navigateAddress}
      preview={
        previewEntry
          ? {
              key: catalogFileKey(previewEntry),
              onReturn: closePreview,
              content: (
                <>
                  <MaterialDetailHeader
                    title={previewEntry.name}
                    onBack={closePreview}
                    meta={[title, ...(directory?.ancestors ?? []).map((part) => part.name)].join(
                      ' / '
                    )}
                    actions={
                      <ControlButton onClick={() => void open(catalogRow(previewEntry))}>
                        {interfaceCopy('打开')}
                      </ControlButton>
                    }
                  />
                  <FilePreviewContent
                    key={catalogFileKey(previewEntry)}
                    entry={previewEntry}
                    purpose="input"
                    onClose={closePreview}
                    onFailure={ignorePreviewFailure}
                  />
                </>
              )
            }
          : activeDelivery && {
              key: activeDelivery.id,
              onReturn: closePreview,
              content: (
                <ResultPreview key={activeDelivery.id} row={activeDelivery} onBack={closePreview} />
              )
            }
      }
      emptyText={interfaceCopy(
        filtered ? '没有匹配的文件' : folderId ? '此文件夹为空' : '会话中生成的文件会显示在这里。'
      )}
      emptyActions={
        filtered ? (
          <ControlButton onClick={clearFilters}>{interfaceCopy('清除筛选')}</ControlButton>
        ) : (
          compact && create
        )
      }
      renderCreateMenu={compact ? undefined : renderCreateMenu}
      typeFilter={typeFilter}
      sort={{ value: sort, onChange: setSort }}
      renderMobileHeader={(search, tools, refreshBusy) =>
        mobileCatalog && (
          <MobileFilesHeader
            search={search}
            tools={tools}
            refreshing={refreshBusy}
            folder={directory?.ancestors.at(-1)?.name ?? (folderId ? interfaceCopy('文件夹') : '')}
            onBack={() => void navigate(directory?.ancestors.at(-2)?.id ?? '')}
            value={{ type, layout, sort }}
            rows={directory?.hasMore || !directory ? [] : items}
            filtered={filtered}
            onSort={setSort}
            onChange={(value) => {
              setSort(value.sort);
              if (value.type !== type) setPage(undefined);
              if (value.type === type && value.layout === layout) return;
              const next = new URLSearchParams(params);
              if (value.type === 'all') next.delete('type');
              else next.set('type', value.type);
              next.set('layout', value.layout);
              setParams(next);
            }}
          />
        )
      }
      compactActions={create}
      compact={compact}
      items={
        catalogRoot
          ? items.map((row) => ({
              ...row,
              icon:
                layout === 'list' ? (
                  <FileTypeIcon
                    name={row.name}
                    mediaType={row.entry?.mediaType ?? row.delivery?.description?.mediaType}
                    folder={row.folder}
                    line
                    size={24}
                  />
                ) : (
                  row.icon
                ),
              secondaryText: row.source,
              cells: {
                info: [row.type, row.size === '—' ? null : row.size].filter(Boolean).join(' · ')
              }
            }))
          : mobileCatalog
            ? items.map((row) => ({
                ...row,
                secondaryText:
                  [row.modified, row.size].filter((text) => text && text !== '—').join(' · ') ||
                  row.type
              }))
            : items
      }
      clipboardState={[
        clipboard && { cut: clipboard.cut, items: clipboard.items.map(catalogRow) },
        (update) =>
          setClipboard((previous) => {
            const next =
              typeof update === 'function'
                ? update(previous && { cut: previous.cut, items: previous.items.map(catalogRow) })
                : update;
            return (
              next && {
                cut: next.cut,
                items: next.items.flatMap((item) => (item.entry ? [item.entry] : []))
              }
            );
          })
      ]}
      path={directory?.ancestors ?? []}
      onNavigate={(id) => navigate(id.startsWith('file:') ? folderId : id)}
      onOpen={open}
      onPreview={(item) => {
        if (item.delivery) void open(item);
        else if (item.entry && item.entry.kind !== 'folder') {
          setDeliveryId(undefined);
          setQuickPreview(item.entry);
        }
      }}
      onRefresh={refresh}
      onOperation={canManage ? operate : undefined}
      directoryDrag={
        !compact && drag && !loading && (directory?.ancestors.at(-1)?.id ?? '') === folderId
          ? {
              ...drag,
              start: (rows, transfer) => {
                const entries = rows.flatMap(({ entry }) =>
                  entry ? [{ ...entry, parentId: folderId || null }] : []
                );
                return entries.length === rows.length && drag.start(entries, transfer);
              },
              canDrop: (destination, transfer) =>
                drag.canDrop(dropFolderPath(destination), transfer),
              drop: (destination, transfer) => drag.drop(dropFolderPath(destination), transfer)
            }
          : undefined
      }
      onDraft={
        !compact && !readOnly && draftHref
          ? (selected) =>
              go(draftHref, {
                state: {
                  materialsReturn: location.pathname + location.search,
                  draftSourceOwner: user?.id,
                  draftSources: selected.flatMap(({ entry }) =>
                    entry
                      ? [
                          {
                            id: entry.id,
                            kind: entry.kind,
                            name: entry.name,
                            mediaType: entry.mediaType,
                            version: entry.version
                          }
                        ]
                      : []
                  )
                }
              })
          : undefined
      }
      onDownload={
        downloadFileEntry ? (item) => item.entry && downloadFileEntry(item.entry) : undefined
      }
      itemMenu={native?.enabled ? (item) => native.menu(item?.entry) : undefined}
      layout={layout}
      onLayoutChange={(value) => {
        const next = new URLSearchParams(params);
        next.set('layout', value);
        setParams(next);
      }}
      refreshing={refreshing && Boolean(directory)}
      loading={
        ((loading || interrupted) && !directory) ||
        (loading && Boolean(page)) ||
        (deliveries.isEnabled &&
          (deliveries.isFetchingNextPage ||
            (deliveries.isLoading && (!mobileCatalog || !items.length))))
      }
      onLoadMore={
        nextFileOffset !== undefined || hasMoreDeliveries
          ? () => {
              if (nextFileOffset !== undefined)
                setPage({ offset: nextFileOffset, syncVersion: directory?.syncVersion });
              if (hasMoreDeliveries) void deliveries.fetchNextPage({ cancelRefetch: false });
            }
          : undefined
      }
      error={interrupted ? '' : error}
      appendError={Boolean(page && directory && !fileId)}
      errorAction={
        <>
          <ControlButton onClick={retryRead}>{interfaceCopy('重试')}</ControlButton>
          {folderId && !directory && (
            <ControlButton onClick={() => void navigate('')}>
              {interfaceCopy('返回产物')}
            </ControlButton>
          )}
        </>
      }
      directorySearch={directorySearch}
      footer={
        <>
          {native?.feedback}
          {drag?.notice && (
            <StatusNotice
              as="span"
              tone={drag.notice.tone}
              role={drag.notice.tone === 'error' ? 'alert' : 'status'}
            >
              {drag.notice.message}
            </StatusNotice>
          )}
          {deliveries.isEnabled &&
            (deliveries.isError || deliveries.data?.pages.some((page) => page.partial)) && (
              <StatusNotice as="span" tone="info" role="status">
                {interfaceCopy('部分会话的成果暂不可读')}{' '}
                <ControlButton onClick={() => void deliveries.refetch()}>
                  {interfaceCopy('重试')}
                </ControlButton>
              </StatusNotice>
            )}
        </>
      }
    />
  );
  return (
    <>
      <DocumentNavigationGuard active={Boolean(opened)} canLeave={canLeave} />
      {interrupted && <LoadFailure title={error} onRetry={retryRead} />}
      {split && (
        <div className="tablet-files-search">
          <UnifiedSearchInput
            type="search"
            aria-label={interfaceCopy('搜索文件')}
            placeholder={interfaceCopy('搜索文件')}
            value={keyword}
            onChange={directorySearch.change}
            allowClear
          />
        </div>
      )}
      {explorer}
      {native?.dialog}
      {opened && (
        <FilePreviewDialog
          key={`${opened.kind}:${opened.id}`}
          entry={opened}
          onClose={() => navigate(folderId)}
          registerCloseGuard={registerCloseGuard}
        />
      )}
    </>
  );
}
// The embedded reader renders its own load and retry state.
const ignorePreviewFailure = () => {};
const fileTypeNames: Record<string, string> = {
  doc: '文档',
  docx: '文档',
  md: '文档',
  markdown: '文档',
  txt: '文档',
  xls: '电子表格',
  xlsx: '电子表格',
  csv: '电子表格',
  ppt: '演示文稿',
  pptx: '演示文稿',
  png: '图片',
  jpg: '图片',
  jpeg: '图片',
  webp: '图片',
  gif: '图片',
  pdf: 'PDF 文档',
  mp3: '音频',
  m4a: '音频',
  wav: '音频',
  aac: '音频',
  flac: '音频',
  ogg: '音频'
};
export function fileTypeName(name: string, kind: string) {
  const ext = name.match(/\.([a-z0-9]{1,8})$/i)?.[1]?.toLowerCase();
  return fileTypeNames[ext ?? ''] ?? (kind === 'document' ? '文档' : '附件');
}
export { formatMaterialTime } from '@keeco/shared/domain/fileMetadata';
