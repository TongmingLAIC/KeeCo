import { useEffect, useState } from 'react';
import { useInfiniteQuery, useQuery } from '@tanstack/react-query';
import { Link } from 'react-router-dom';
import {
  Button,
  ContentState,
  ListItemButton,
  LoadFailure,
  LoadingLogo
} from '@keeco/components/basic';
import { canRetainQueryData } from '@keeco/components/basic/QueryState';
import { FileTypeIcon } from '@keeco/components/advanced/fileExplorer/FileTypeIcon';
import { apiCommand, apiQuery } from '@keeco/shared/api';
import { ApiError } from '@keeco/shared/api/errors';
import type { FileEntry } from '@keeco/shared/api/types/files';
import { interfaceCopy as copy } from '@keeco/shared/interfaceCopy';
import { formatMaterialTime } from '@keeco/shared/domain/fileMetadata';
import next from '@keeco/shared/assets/mobile/chevronRight.svg';
import { useWorkspaceChrome } from '@keeco/shared/pluginUI/workspaceChrome';

type Match = Pick<FileEntry, 'id' | 'kind'> & {
  title: string;
  category: string;
  excerpt: string;
  updatedAt: string;
};
type Page = { items: Match[]; unavailable: string[]; hasMore: boolean };

export function NativeFiles({
  owner,
  query,
  onClear
}: {
  owner: string;
  query: string;
  onClear: () => void;
}) {
  const { FilePreviewDialog } = useWorkspaceChrome();
  const [ready, setReady] = useState(!query);
  const [opened, setOpened] = useState<Match>();
  useEffect(() => {
    if (!query) return;
    const timer = window.setTimeout(() => setReady(true), 220);
    return () => window.clearTimeout(timer);
  }, [query]);
  const files = useInfiniteQuery({
    queryKey: ['native-knowledge-files', owner, query],
    enabled: ready,
    retry: false,
    gcTime: 0,
    networkMode: 'always',
    initialPageParam: 0,
    queryFn: async ({ signal, pageParam, client, queryKey }) => {
      try {
        const page = await apiCommand<Page>(
          '/api/v1/search/query',
          { category: 'files', query, offset: pageParam, limit: 20 },
          { signal }
        );
        if (page.unavailable.includes('files')) throw new Error(copy('文件列表暂时无法加载'));
        return page;
      } catch (error) {
        if (!signal.aborted && (!(error instanceof ApiError) || !canRetainQueryData(error)))
          client.setQueryData(queryKey, { pages: [], pageParams: [] });
        throw error;
      }
    },
    getNextPageParam: (last, _, offset) =>
      last.hasMore && last.items.length && offset + last.items.length <= 10000
        ? offset + last.items.length
        : undefined
  });
  const rows = new Map<string, Match>();
  if (files.data)
    for (const page of files.data.pages)
      for (const match of page.items) {
        if (match.category === 'files' && ['attachment', 'document', 'folder'].includes(match.kind))
          rows.set(match.kind + ':' + match.id, match);
      }
  const selected = opened && rows.get(opened.kind + ':' + opened.id);
  const entry = useQuery({
    queryKey: ['native-knowledge-entry', owner, selected?.kind, selected?.id],
    enabled: !!selected,
    retry: false,
    gcTime: 0,
    networkMode: 'always',
    queryFn: async ({ signal }) => {
      if (!selected || selected.kind === 'folder') throw new Error(copy('文件无法打开'));
      const file = await apiQuery<FileEntry>('/api/v1/files/entry', {
        query: { kind: selected.kind, id: selected.id },
        signal
      });
      if (file.kind !== selected.kind || file.id !== selected.id)
        throw new Error(copy('文件无法打开'));
      return file;
    }
  });

  const failure = files.isError && (
    <LoadFailure
      title={copy('文件列表暂时无法加载')}
      onRetry={rows.size && files.isFetchNextPageError ? files.fetchNextPage : files.refetch}
      isFetching={files.isFetching}
    />
  );
  if (files.isPending) return <ContentState busy title={copy('正在读取资料…')} />;
  if (failure && !rows.size) return failure;
  if (!rows.size)
    return (
      <ContentState
        title={copy(query ? '没有匹配的结果' : '暂无文件')}
        actions={query && <Button onClick={onClear}>{copy('清除搜索')}</Button>}
      />
    );
  return (
    <>
      <div className="mobile-knowledge-list">
        {Array.from(rows, ([key, file]) => {
          const opening = selected === file && entry.isPending;
          const body = (
            <span className="mobile-knowledge-row">
              <span>
                <FileTypeIcon name={file.title} folder={file.kind === 'folder'} size={24} />
              </span>
              <span>
                <strong>{file.title}</strong>
                <small>
                  {file.excerpt ||
                    (file.updatedAt && formatMaterialTime(file.updatedAt)) ||
                    copy(file.kind === 'folder' ? '文件夹' : '文件')}
                </small>
              </span>
              {opening ? (
                <LoadingLogo size={18} aria-label={copy('正在读取资料…')} />
              ) : (
                <img src={next} alt="" />
              )}
            </span>
          );
          return file.kind === 'folder' ? (
            <Link key={key} to={'/files?folderId=' + encodeURIComponent(file.id)}>
              {body}
            </Link>
          ) : (
            <ListItemButton
              variant="row"
              key={key}
              aria-busy={opening || undefined}
              onClick={() => {
                if (selected === file && entry.isError) void entry.refetch();
                else setOpened(file);
              }}
            >
              {body}
            </ListItemButton>
          );
        })}
      </div>
      {failure}
      {files.hasNextPage && !failure && (
        <Button
          className="mobile-knowledge-next"
          type="link"
          loading={files.isFetchingNextPage}
          onClick={() => void files.fetchNextPage({ cancelRefetch: false })}
        >
          {copy('加载更多')}
        </Button>
      )}
      {selected && entry.isError && (
        <LoadFailure
          title={copy('文件无法打开')}
          onRetry={entry.refetch}
          isFetching={entry.isFetching}
        />
      )}
      {selected && entry.isSuccess && (
        <FilePreviewDialog
          purpose="input"
          entry={entry.data}
          onClose={() => setOpened(undefined)}
          registerCloseGuard={() => {}}
        />
      )}
    </>
  );
}
