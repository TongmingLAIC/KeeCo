import { useQuery } from '@tanstack/react-query';
import { ChevronRight, Files, HardDrive, Layers3 } from 'lucide-react';
import { ListToolbar } from '@keeco/components/advanced/PageSkeletons';
import { MetricCard, MetricGrid } from '@keeco/components/advanced/MetricCard';
import { FileTypeIcon } from '@keeco/components/advanced/fileExplorer/FileTypeIcon';
import {
  Button,
  ContentState,
  ListItemButton,
  Select,
  StatusNotice
} from '@keeco/components/basic';
import { apiCommand } from '@keeco/shared/api/client';
import { ApiError, apiProblemCode } from '@keeco/shared/api/errors';
import { compareFileOrder, formatFileSize } from '@keeco/shared/domain/fileMetadata';
import { interfaceCopy as copy } from '@keeco/shared/interfaceCopy';
import type { LibraryContent } from '../library-content';

type Documents = Extract<LibraryContent, { view: 'documents' }>;
type IndexCount = Extract<LibraryContent, { view: 'documentIndex' }>;
const folders = [
  ['notes/', '笔记'],
  ['uploads/', '上传文件']
] as const;

export function MemoryLibraryDocuments({
  items,
  identity,
  installationId,
  showIndex,
  order,
  onOrderChange,
  open
}: {
  items: Documents['items'];
  identity: string;
  installationId: string;
  showIndex: boolean;
  order: 'name' | 'size';
  onOrderChange(order: 'name' | 'size'): void;
  open(source: string): void;
}) {
  const index = useQuery({
    queryKey: ['linkeemem-content', identity, installationId, 'documentIndex'],
    queryFn: ({ signal }) =>
      apiCommand<IndexCount>(
        `/api/v1/standard-plugins/mcp-registrations/${encodeURIComponent(installationId)}/library-content`,
        { view: 'documentIndex' },
        { signal }
      ),
    enabled: showIndex,
    gcTime: 0,
    retry: false
  });
  const sizeKnown = items.every(({ size }) => size >= 0);
  const files = items
    .map(({ path, source, size }) => ({
      path,
      source,
      name: path.slice(path.indexOf('/') + 1),
      sizeBytes: size
    }))
    .sort(compareFileOrder(order));
  const indexError = index.error instanceof ApiError ? apiProblemCode(index.error) : undefined;
  return (
    <div className="library-document-directory">
      <MetricGrid label={copy('知识库概览')}>
        <MetricCard label={copy('文档')} value={items.length} icon={Files} />
        {sizeKnown && (
          <MetricCard
            label={copy('文件总大小')}
            value={formatFileSize(items.reduce((sum, item) => sum + item.size, 0))}
            icon={HardDrive}
          />
        )}
        {showIndex && (
          <MetricCard
            label={copy('索引分块')}
            value={index.data?.chunks}
            icon={Layers3}
            loading={index.isPending}
            unavailable={index.isError}
          />
        )}
      </MetricGrid>
      {showIndex && index.isError && (
        <StatusNotice
          tone="error"
          actions={<Button onClick={() => void index.refetch()}>{copy('重试')}</Button>}
        >
          {copy(
            indexError === 'library_index_rebuild_required'
              ? '记忆库索引需要在 LinkeeMem 中重建'
              : '无法读取索引分块数'
          )}
        </StatusNotice>
      )}
      {files.length > 1 && (
        <ListToolbar>
          <Select<'name' | 'size'>
            aria-label={copy('排序')}
            value={order}
            onChange={onOrderChange}
            options={[
              { value: 'name', label: copy('按名称排序') },
              { value: 'size', label: copy('按大小排序') }
            ]}
          />
        </ListToolbar>
      )}
      {folders.map(([folder, label]) => {
        const group = files.filter(({ path }) => path.startsWith(folder));
        return (
          group.length > 0 && (
            <section key={folder} aria-label={copy(label)}>
              <h2>
                {copy(label)} <small className="library-document-count">{group.length}</small>
              </h2>
              <ul>
                {group.map(({ source, name, sizeBytes }) => (
                  <li key={source}>
                    <ListItemButton
                      variant="navigation"
                      className="library-document-row"
                      onClick={() => open(source)}
                      aria-label={name}
                      data-library-item={source}
                    >
                      <FileTypeIcon name={name} size={24} />
                      <span>{name}</span>
                      {sizeBytes >= 0 && <small>{formatFileSize(sizeBytes)}</small>}
                      <ChevronRight size={16} aria-hidden />
                    </ListItemButton>
                  </li>
                ))}
              </ul>
            </section>
          )
        );
      })}
      {!files.length && <ContentState title={copy('库中暂无笔记或上传文档')} />}
    </div>
  );
}
