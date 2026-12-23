import { canRetainQueryData } from '@keeco/components/basic/QueryState';
import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { composeContributionHooks, discoverContributions } from '@keeco/shared/pluginUI/discovery';
import type { MaterialSourcesHook } from '@keeco/shared/pluginUI/materialSources';
import { useCallback, useEffect, useState } from 'react';
import { useInfiniteQuery } from '@tanstack/react-query';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { Star } from 'lucide-react';
import { Button } from '@keeco/components/basic';
import { apiQuery } from '@keeco/shared/api';
import { ApiError } from '@keeco/shared/api/errors';
import {
  isOutageError,
  onServiceRecovered,
  useServiceUnavailable
} from '@keeco/shared/api/serviceAvailability';
import { useNativeFileActions } from '@keeco/shared/pluginUI/fileActions';
import { useAuth } from '@keeco/shared/auth';
import { authSubjectId } from '@keeco/shared/auth/subject';
import { interfaceCopy } from '@keeco/shared/interfaceCopy';
import { interfaceLocale } from '@keeco/shared/interfaceLocale';
import { listPersonalHighlights } from '../../shared/api/highlights';
import { highlightSourcePath } from '../session/HighlightsList';
import { FileEntryArtwork, type FileEntry, type FileList } from './FileEntries';
import { DocumentBrowser } from '@keeco/components/advanced/fileExplorer/DocumentBrowser';
import type { FileSystemItem } from './FileSystemExplorer';
import { useFileOpen, useFileBrowserNavigation } from '../../shared/pluginUI/fileNavigation';
import {
  resultListing,
  useSessionDeliveries,
  ResultPreview,
  type Result
} from './SessionDeliveries';
import { FILE_CATALOG_CHANGED } from './fileCatalogOperations';
import { useFileCatalogSync } from './useFileCatalogSync';
import {
  catalogFileKey,
  groupMaterialFiles,
  sessionFileKey,
  type MaterialFileListing
} from './materialFiles';
import { MaterialDetailHeader } from './MaterialsCatalog';

type Row = FileSystemItem & MaterialFileListing & { open: () => void; file?: FileEntry };
const views = [
  { key: 'recent', label: '最近更新' },
  { key: 'favorites', label: '收藏' },
  { key: 'mine', label: '我的条目' },
  { key: 'shared', label: '与我共享' }
] as const;
const useContributedSources = composeContributionHooks(
  discoverContributions<MaterialSourcesHook>(
    'workspace.materialSources',
    import.meta.glob(
      '../../../../packages/plugins/src/modules/**/client/contributions/workspace.materialSources.ts',
      { eager: true, import: 'default' }
    )
  )
);

type ReadingTarget =
  | { kind: 'source'; id: string }
  | { kind: 'result'; result: Result }
  | { kind: 'favorite'; id: string };

export function MaterialsLibrary() {
  const { user } = useAuth();
  const owner = [authSubjectId(user), user?.tenantId];
  const navigate = useNavigate();
  const [params, setParams] = useSearchParams();
  const view = views.find((v) => v.key === params.get('view'))?.key ?? 'recent';
  const term = params.get('q') ?? '';
  const setOption = (key: string, value: string) => {
    const next = new URLSearchParams(params);
    if (value) next.set(key, value);
    else next.delete(key);
    setParams(next, { replace: true });
  };
  const recent = view === 'recent',
    mine = view === 'mine';
  const [selected, setSelected] = useState<ReadingTarget>();
  const openFile = useFileOpen();
  const browser = useFileBrowserNavigation();
  const [revision, setRevision] = useState(0);
  const refresh = useCallback(() => setRevision((value) => value + 1), []);
  useEffect(() => {
    window.addEventListener(FILE_CATALOG_CHANGED, refresh);
    return () => window.removeEventListener(FILE_CATALOG_CHANGED, refresh);
  }, [refresh]);
  const files = useInfiniteQuery({
    queryKey: ['material-file-library', ...owner, term, revision],
    enabled: recent || mine,
    initialPageParam: 0,
    queryFn: ({ pageParam, signal }) =>
      apiQuery<FileList>('/api/v1/files', {
        query: { view: 'library', query: term, offset: pageParam },
        signal
      }),
    getNextPageParam: (last, pages) =>
      last.hasMore ? pages.reduce((n, p) => n + p.data.length, 0) : undefined,
    retry: false
  });
  useFileCatalogSync(recent || mine ? files.data?.pages[0]?.syncVersion : undefined, refresh);
  const native = useNativeFileActions(files.data?.pages[0]);
  const contributed = useContributedSources({ view, owner }).flat();
  const favorites = useInfiniteQuery({
    queryKey: ['material-favorites', ...owner, term],
    enabled: recent || view === 'favorites',
    initialPageParam: undefined as string | undefined,
    queryFn: ({ pageParam }) =>
      listPersonalHighlights({ cursor: pageParam, q: term, hidden: 'visible', status: 'active' }),
    getNextPageParam: (last) => last.nextCursor ?? undefined,
    retry: false
  });
  const results = useSessionDeliveries(recent);
  const rows: Row[] = [];
  if ((recent || mine) && canRetainQueryData(files.error))
    for (const entry of files.data?.pages.flatMap((p) => p.data) ?? [])
      rows.push({
        id: catalogFileKey(entry),
        file: entry,
        access: 'current',
        versionRef: entry.version ? 'v' + entry.version : undefined,
        name: entry.name,
        folder: entry.kind === 'folder',
        icon: <FileEntryArtwork entry={entry} />,
        source: interfaceCopy('产物'),
        date: entry.updatedAt,
        open: () => {
          if (entry.kind === 'folder')
            navigate('/files?section=self&folderId=' + encodeURIComponent(entry.id));
          else void openFile?.(entry);
        }
      });
  const sourceEntries = contributed.flatMap(({ query, entries }) =>
    query.isEnabled && canRetainQueryData(query.error) ? entries : []
  );
  const selectedEntry =
    selected?.kind === 'source' ? sourceEntries.find(({ id }) => id === selected.id) : undefined;
  for (const { id, name, source, icon, date } of sourceEntries)
    rows.push({
      id,
      name,
      source,
      icon,
      date,
      open: () => setSelected({ kind: 'source', id })
    });
  const stars =
    favorites.isEnabled && canRetainQueryData(favorites.error)
      ? (favorites.data?.pages.flatMap((p) => p.highlights) ?? [])
      : [];
  for (const star of stars)
    rows.push({
      id:
        star.source.kind === 'artifact_version' && star.source.locator?.resourceId
          ? sessionFileKey(star.source.locator.resourceId)
          : 'favorite:' + star.id,
      versionRef: star.source.locator?.versionRef,
      access: star.source.available ? undefined : 'unavailable',
      matchedFavorite: true,
      name: star.title,
      source: interfaceCopy('收藏夹'),
      date: star.createdAt,
      icon: <Star />,
      open: () => {
        setSelected({ kind: 'favorite', id: star.id });
        void favorites.refetch();
      }
    });
  if (recent && canRetainQueryData(results.error))
    for (const result of results.data?.pages.flatMap((p) => p.results) ?? [])
      rows.push({
        ...resultListing(result),
        mediaType: result.description?.mediaType,
        open: () => setSelected({ kind: 'result', result })
      });
  const entries = groupMaterialFiles(rows)
    .filter(
      (r) =>
        r.matchedFavorite ||
        r.name.toLocaleLowerCase().includes(term.trim().toLocaleLowerCase()) ||
        r.source?.toLocaleLowerCase().includes(term.trim().toLocaleLowerCase())
    )
    .sort((a, b) => (b.date ?? '').localeCompare(a.date ?? '') || a.name.localeCompare(b.name))
    .map((r) => ({
      ...r,
      modified: r.date ? new Date(r.date).toLocaleDateString(interfaceLocale()) : undefined
    }));
  const active = [
    { order: 10, label: '产物', query: files },
    ...contributed,
    { order: 40, label: '收藏夹', query: favorites },
    { order: 60, label: '会话交付记录', query: results }
  ]
    .filter(({ query }) => query.isEnabled)
    .sort((a, b) => a.order - b.order);
  const partial =
    results.isEnabled && !results.isError && results.data?.pages.some((p) => p.partial);
  const failed = active.flatMap(({ label: name, query: q }) => {
    if (!q.isError && !(q === results && partial)) return [];
    const append = 'isFetchNextPageError' in q && q.isFetchNextPageError && q.hasNextPage;
    return [
      {
        name: interfaceCopy(name),
        error: q.error,
        fetching: q.isFetching,
        append,
        retry: () =>
          append ? q.fetchNextPage({ cancelRefetch: false }) : q.refetch({ cancelRefetch: false })
      }
    ];
  });
  const interrupted =
    useServiceUnavailable() && (partial || failed.some(({ error }) => isOutageError(error)));
  const refetchResults = results.refetch;
  useEffect(() => {
    // A partial delivery page counts as a successful read in the query cache.
    if (partial && interrupted)
      return onServiceRecovered(() => void refetchResults({ cancelRefetch: false }));
  }, [interrupted, partial, refetchResults]);
  const loading = active.some(({ query: q }) => q.isPending) || (interrupted && !entries.length);
  const appendFailed = failed.length > 0 && failed.every((source) => source.append);
  let error: string | undefined;
  if (failed.length && !interrupted && (entries.length || !loading)) {
    const names = failed
      .map((source) => source.name)
      .join(interfaceLocale() === 'zh-CN' ? '、' : ', ');
    const denied = failed.every(({ error }) => error instanceof ApiError && error.status === 403);
    error =
      partial && failed.length === 1
        ? interfaceCopy('部分会话的成果暂不可读')
        : [
            names,
            appendFailed ? interfaceCopy('下一页') : undefined,
            interfaceCopy(denied ? '暂无查看权限' : '暂不可用')
          ]
            .filter(Boolean)
            .join(' · ');
  }
  const star =
    selected?.kind === 'favorite' ? stars.find((row) => row.id === selected.id) : undefined;
  const closePreview = () => setSelected(undefined);
  const more = [files, favorites, results].filter(
    (q) => q.isEnabled && q.hasNextPage && !q.isError
  );
  return (
    <div className="materials-library materials-library-all">
      <DocumentBrowser
        preview={{
          onReturn: closePreview,
          content: selectedEntry ? (
            selectedEntry.preview(closePreview)
          ) : selected?.kind === 'result' ? (
            <ResultPreview key={selected.result.id} row={selected.result} onBack={closePreview} />
          ) : selected?.kind === 'favorite' && !star ? (
            <>
              <Button onClick={closePreview}>{interfaceCopy('返回列表')}</Button>
              <StatusNotice
                as="p"
                tone={favorites.isFetching ? 'loading' : 'warning'}
                role="status"
              >
                {interfaceCopy(favorites.isFetching ? '正在读取收藏…' : '收藏不存在或无法访问')}
              </StatusNotice>
            </>
          ) : star ? (
            <>
              <MaterialDetailHeader
                title={star.title}
                backLabel={interfaceCopy('返回列表')}
                onBack={closePreview}
              />
              {star.source.available ? (
                <>
                  {star.excerptDrifted && (
                    <StatusNotice as="p" tone="warning" role="status">
                      {interfaceCopy('原文已变化，以上引用是收藏时的原文。')}
                    </StatusNotice>
                  )}
                  <p>{star.excerpt || star.note || star.reason}</p>
                  {highlightSourcePath(star) && (
                    <Button variant="outlined" onClick={() => navigate(highlightSourcePath(star)!)}>
                      {interfaceCopy('打开来源')}
                    </Button>
                  )}
                </>
              ) : (
                <StatusNotice as="p" tone="warning" role="status">
                  {interfaceCopy('来源不可用')}
                </StatusNotice>
              )}
            </>
          ) : null
        }}
        toolbar={
          <div className="tm-option-pills" role="group" aria-label={interfaceCopy('全部资料筛选')}>
            {views.map(({ key, label }) => (
              <Button
                key={key}
                aria-pressed={view === key}
                onClick={() => {
                  browser?.showDirectory();
                  closePreview();
                  setOption('view', key);
                }}
              >
                {interfaceCopy(label)}
              </Button>
            ))}
          </div>
        }
        label={interfaceCopy('全部资料')}
        items={entries}
        itemMenu={native?.enabled ? (row) => native.menu(row?.file) : undefined}
        columns={['source', 'modified']}
        onOpen={(row) => {
          closePreview();
          browser?.showDirectory();
          row.open();
        }}
        loading={loading && !error}
        error={error}
        appendError={appendFailed}
        errorAction={
          <Button
            loading={failed.some((source) => source.fetching)}
            onClick={() => void Promise.all(failed.map((source) => source.retry()))}
          >
            {interfaceCopy('重试')}
          </Button>
        }
        onRefresh={() => Promise.all(active.map(({ query }) => query.refetch()))}
        emptyText={interfaceCopy(
          (!active.length && contributed.find((source) => source.emptyText)?.emptyText) ||
            (term ? '没有匹配的资料' : '暂无资料')
        )}
        footer={
          <>
            {native?.feedback}
            {more.length > 0 && (
              <Button
                loading={more.some((q) => q.isFetchingNextPage)}
                disabled={more.some((q) => q.isFetching)}
                onClick={() => void Promise.all(more.map((q) => q.fetchNextPage()))}
              >
                {interfaceCopy('加载更多')}
              </Button>
            )}
          </>
        }
      />
      {native?.dialog}
    </div>
  );
}
