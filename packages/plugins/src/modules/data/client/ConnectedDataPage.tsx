import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import './ConnectedDataPage.css';
import { spectrumIcons } from '@keeco/shared/icons/SpectrumIcon';
import { ChevronRight, Trash2, TriangleAlert } from 'lucide-react';
import { FileTypeIcon } from '@keeco/components/advanced/fileExplorer/FileTypeIcon';
import { MaterialPreviewLayout } from '@keeco/components/advanced/resourceDocument/MaterialPreviewLayout';
import {
  MaterialDetailHeader,
  MaterialsHeadingTools,
  MaterialsState
} from '@keeco/components/advanced/resourceDocument/MaterialsCatalog';
import { ListItemButton } from '@keeco/components/basic/ListItemButton';
import { useFileReadOnlyPresentation } from '@keeco/shared/hooks/useFileReadOnlyPresentation';
import { authSubjectId } from '@keeco/shared/auth/subject';
import { useDeferredValue, useState } from 'react';
import { useInfiniteQuery, useMutation, useQuery } from '@tanstack/react-query';
import { Link } from 'react-router-dom';
import { Button, Modal, ProductStatus, UnifiedSearchInput } from '@keeco/components/basic';
import { apiGet, apiCommand } from '@keeco/shared/api/client';
import { ApiError } from '@keeco/shared/api';
import { queryErrorPresentation } from '@keeco/components/basic/QueryState';
import { useAuth } from '@keeco/shared/auth';
import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';

interface Source {
  id: string;
  name: string;
  source: string;
  sessionIds: string[];
  status: 'ready' | 'partial';
  reason?: string;
}
interface Sources {
  items: Source[];
  nextCursor?: string;
}
const sourceNames: Record<string, string> = {
  artifact: '会话附件',
  document: '文档',
  'project-file': '项目文件',
  external: '外部资料'
};

function SourceArtwork({ source, size }: { source: Source; size: 24 | 48 }) {
  return /\.[a-z0-9]{1,8}$/i.test(source.name) ? (
    <FileTypeIcon name={source.name} size={size} />
  ) : (
    <spectrumIcons.connection size={size} />
  );
}

function SourceSession({ id }: { id: string }) {
  const { user } = useAuth();
  const session = useQuery({
    queryKey: ['connected-data-session', authSubjectId(user), user?.tenantId, id],
    queryFn: ({ signal }) =>
      apiGet<{ session: { title: string } }>(`/api/v1/sessions/${encodeURIComponent(id)}`, {
        signal,
        query: { limit: '1', pendingOnly: 'true' }
      }),
    retry: false
  });
  return (
    <li>
      <Link className="connected-data-session" to={`/session/${encodeURIComponent(id)}`}>
        <spectrumIcons.chat size={24} />
        <span>
          {session.data?.session.title ||
            interfaceCopy(session.isPending ? '正在读取会话名称…' : '打开会话')}
        </span>
        <ChevronRight size={16} aria-hidden />
      </Link>
    </li>
  );
}

function sourceReason(reason: string) {
  return reason === '未建立语义索引；仍可读取原文和进行结构化查询。'
    ? interfaceCopy('暂不支持按语义搜索，仍可读取原文和查询数据。')
    : interfaceCopy(reason);
}

export default function ConnectedDataPage() {
  useInterfaceLanguage();
  const { user } = useAuth();
  const readOnly = useFileReadOnlyPresentation();
  const [search, setSearch] = useState('');
  const filter = useDeferredValue(search);
  const [selected, setSelected] = useState<Source>();
  const [confirming, setConfirming] = useState(false);
  const [notice, setNotice] = useState('');
  const query = useInfiniteQuery({
    queryKey: ['connected-data', authSubjectId(user), user?.tenantId, filter],
    initialPageParam: undefined as string | undefined,
    queryFn: ({ pageParam }) =>
      apiGet<Sources>('/api/v1/data/sources', {
        query: { search: filter, ...(pageParam ? { after: pageParam } : {}) }
      }),
    getNextPageParam: (page) => page.nextCursor,
    enabled: !!user,
    retry: false
  });
  const remove = useMutation({
    mutationFn: (generationId: string) =>
      apiCommand('/api/v1/data/sources/remove', { generationId }),
    onSuccess: async () => {
      setSelected(undefined);
      setConfirming(false);
      setNotice('资料已移除，原文件已保留。');
      await query.refetch();
    }
  });
  const items = query.data?.pages.flatMap((page) => page.items) ?? [];
  const unavailable = [404, 501].includes((query.error as { status?: number } | null)?.status ?? 0);
  return (
    <section className="connected-data-page" aria-label={interfaceCopy('已接入资料')}>
      {!unavailable && (
        <MaterialsHeadingTools>
          <UnifiedSearchInput
            allowClear
            aria-label={interfaceCopy('搜索已接入资料')}
            placeholder={interfaceCopy('搜索资料名称')}
            value={search}
            onChange={(e) => setSearch(e)}
          />
        </MaterialsHeadingTools>
      )}
      {notice && (
        <StatusNotice as="p" tone="info" role="status" className="materials-detail-note">
          {interfaceCopy(notice)}
        </StatusNotice>
      )}
      <MaterialPreviewLayout
        onReturn={() => setSelected(undefined)}
        preview={
          selected && (
            <>
              <MaterialDetailHeader
                title={selected.name}
                backLabel={interfaceCopy('返回资料列表')}
                onBack={() => setSelected(undefined)}
                icon={<SourceArtwork source={selected} size={48} />}
                meta={
                  <>
                    <span>{interfaceCopy(sourceNames[selected.source] ?? '外部资料')}</span>
                    <ProductStatus domain="data" value={selected.status} />
                  </>
                }
              />
              <div className="materials-detail-body">
                {selected.reason && (
                  <p className="materials-detail-note">{sourceReason(selected.reason)}</p>
                )}
                <h3>{interfaceCopy('相关会话')}</h3>
                {selected.sessionIds.length ? (
                  <ul className="connected-data-sessions">
                    {selected.sessionIds.map((id) => (
                      <SourceSession key={id} id={id} />
                    ))}
                  </ul>
                ) : (
                  <StatusNotice as="p" tone="neutral" className="connected-data-muted">
                    {interfaceCopy('暂无相关会话')}
                  </StatusNotice>
                )}
              </div>
              {!readOnly && (
                <div className="materials-detail-actions">
                  <Button
                    variant="outlined"
                    danger
                    icon={<Trash2 size={16} />}
                    onClick={() => setConfirming(true)}
                  >
                    {interfaceCopy('移除资料')}
                  </Button>
                </div>
              )}
            </>
          )
        }
      >
        <div className="connected-data-catalog">
          {query.isPending && <ProductStatus domain="load" value="loading" layout="fill" />}
          {unavailable ? (
            <MaterialsState
              warning
              icon={TriangleAlert}
              title={interfaceCopy('数据插件暂不可用')}
              description={interfaceCopy('请在插件中心检查数据插件是否启用，再重新获取。')}
              actions={
                <Button type="primary" onClick={() => void query.refetch()}>
                  {interfaceCopy('重试')}
                </Button>
              }
            />
          ) : (
            query.isError && (
              <ProductStatus
                domain="load"
                value="failed"
                layout="fill"
                description={
                  query.error instanceof ApiError
                    ? queryErrorPresentation(query.error).description
                    : interfaceCopy('资料读取失败，请重试。')
                }
                actions={
                  <Button type="primary" onClick={() => void query.refetch()}>
                    {interfaceCopy('重试')}
                  </Button>
                }
              />
            )
          )}
          <ul className="connected-data-list">
            {items.map((source) => (
              <li key={source.id}>
                <ListItemButton
                  type="button"
                  className="connected-data-row"
                  data-material-entry
                  aria-pressed={selected?.id === source.id}
                  onClick={() => {
                    setSelected(source);
                    setConfirming(false);
                    remove.reset();
                  }}
                >
                  <SourceArtwork source={source} size={24} />
                  <span className="connected-data-copy">
                    <strong>{source.name}</strong>
                    <small>{interfaceCopy(sourceNames[source.source] ?? '外部资料')}</small>
                    {source.reason && <small>{sourceReason(source.reason)}</small>}
                  </span>
                  <ProductStatus domain="data" value={source.status} />
                </ListItemButton>
              </li>
            ))}
          </ul>
          {!query.isPending && !query.isError && !items.length && (
            <ProductStatus
              domain="load"
              value="empty"
              layout="fill"
              title={interfaceCopy(filter ? '没有匹配的资料' : '没有已接入资料')}
            />
          )}
          {query.hasNextPage && (
            <Button
              type="text"
              loading={query.isFetchingNextPage}
              onClick={() => void query.fetchNextPage()}
            >
              {interfaceCopy('加载更多')}
            </Button>
          )}
        </div>
      </MaterialPreviewLayout>
      <Modal
        title={interfaceCopy('移除资料？')}
        open={confirming && !!selected}
        overlaySize="compact"
        okText={interfaceCopy('移除资料')}
        cancelText={interfaceCopy('保留资料')}
        okButtonProps={{ danger: true }}
        confirmLoading={remove.isPending}
        closable={!remove.isPending}
        mask={{ closable: !remove.isPending }}
        keyboard={!remove.isPending}
        onCancel={() => {
          if (!remove.isPending) setConfirming(false);
        }}
        onOk={() => {
          if (selected && !remove.isPending) remove.mutate(selected.id);
        }}
      >
        {selected && (
          <div className="connected-data-removal">
            <div className="connected-data-removal-file">
              <SourceArtwork source={selected} size={24} />
              <strong>{selected.name}</strong>
            </div>
            <p>
              {interfaceCopy(
                '移除后，所有会话将不再自动使用这份资料。原文件及已有结果中的引用会保留。'
              )}
            </p>
            {remove.isError && (
              <StatusNotice as="p" tone="warning" role="alert">
                {interfaceCopy('暂时无法确认是否移除，请刷新列表后查看。')}{' '}
                <Button
                  inline
                  onClick={() => {
                    setConfirming(false);
                    setSelected(undefined);
                    void query.refetch();
                  }}
                >
                  {interfaceCopy('刷新列表')}
                </Button>
              </StatusNotice>
            )}
          </div>
        )}
      </Modal>
    </section>
  );
}
