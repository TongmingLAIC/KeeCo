import { canRetainQueryData, queryErrorPresentation } from '@keeco/components/basic/QueryState';
import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { useCan } from '@keeco/shared/auth';
import { ManagementRouteButton } from '@keeco/plugins/libraries/console/client/pages/ManagementRouteButton';
import { rebaseAdminHref } from '@keeco/shared/menu/consoleRoutes';
import { PlatformResourceFilters, PlatformResourceName } from './PlatformResourceControls';
import { interfaceLocale } from '@keeco/shared/interfaceLocale';
import { modelCategoryLabel } from '@keeco/shared/catalogPresentation';
import { ContentState } from '@keeco/components/basic/ContentState';
import { ApiError, type ModelSource, type ModelSpecView } from '@keeco/shared/api';
import {
  useCommunityModelHub,
  type CommunityModelAsset
} from '@keeco/shared/hooks/useCommunityModelHub';

import { ProPageContainer } from '@keeco/components/advanced';
import { ListToolbar, PageHeader, PagePanel } from '@keeco/components/advanced/PageSkeletons';
import { MetricCard, MetricGrid } from '@keeco/components/advanced/MetricCard';
import { DetailSummary, FieldGrid } from '@keeco/components/advanced/DetailLayout';
import { UnifiedSearchInput } from '@keeco/components/basic/UnifiedSearchInput';
import {
  Button,
  Drawer,
  Disclosure,
  Dropdown,
  Grid,
  IconButton,
  Table,
  Tabs,
  Tag
} from '@keeco/components/basic';
import {
  BadgeCheck,
  ChevronRight,
  Ellipsis,
  Eye,
  Layers,
  RefreshCw,
  SlidersHorizontal
} from 'lucide-react';
import { useEffect, useMemo, useRef } from 'react';
import { useLocation, useSearchParams } from 'react-router-dom';

interface ModelSpecFilters {
  keyword: string;
  status: ModelSpecView['status'] | 'all';
  modelSource: ModelSource | 'all';
}

const initialFilters: ModelSpecFilters = {
  keyword: '',
  status: 'all',
  modelSource: 'all'
};

const statusOptions = [
  { label: '稳定', value: 'stable' },
  { label: '预览', value: 'preview' },
  { label: '已弃用', value: 'deprecated' }
] as const;

const modelSourceOptions = [
  { label: '开源', value: 'open' },
  { label: '闭源', value: 'closed' },
  { label: '未知', value: 'unknown' }
] as const;

const pageSizes = [10, 20, 50, 100];
const settlementNote = '参考价格只用于比对，结算金额请查看实际调用记录。';

const modalityLabels: Record<string, string> = {
  text: '文本',
  image: '图像',
  audio: '音频',
  video: '视频',
  document: '文档'
};

const sourceKindLabels: Record<string, string> = {
  vendor_api_catalog: '官方 API 模型目录',
  vendor_release: '官方发布公告',
  huggingface_model_card: 'Hugging Face 模型卡',
  vendor_model_card: '官方模型卡',
  vendor_docs: '官方模型文档',
  official_cloud_catalog: '云平台官方模型目录',
  pricing: '官方价格页',
  price: '官方价格页',
  'official-price': '官方价格页',
  'official-pricing': '官方价格页',
  docs: '官方模型文档',
  doc: '官方模型文档',
  documentation: '官方模型文档',
  'official-docs': '官方模型文档',
  'model-doc': '官方模型文档'
};

export function filterModelSpecs<T extends ModelSpecView>(
  items: T[],
  filters: ModelSpecFilters
): T[] {
  const keyword = filters.keyword.trim().toLocaleLowerCase();
  return items.filter((item) => {
    if (filters.status !== 'all' && item.status !== filters.status) return false;
    if (filters.modelSource !== 'all' && item.modelSource !== filters.modelSource) return false;
    if (!keyword) return true;
    const searchable = [
      item.id,
      item.displayName,
      item.vendor,
      item.publisher,
      item.officialName,
      item.baseModelName,
      item.description,
      item.openDocUrl,
      ...item.modelTypes,
      ...item.modelFeatures,
      ...item.modalities
    ]
      .join(' ')
      .toLocaleLowerCase();
    return searchable.includes(keyword);
  });
}

export function formatOfficialTokenLimit(value: number): string {
  return value > 0 ? value.toLocaleString(interfaceLocale()) : '未公布';
}

export function pageForAsset(ids: readonly string[], id: string, pageSize: number): number | null {
  const index = ids.indexOf(id);
  if (index < 0 || pageSize < 1) return null;
  return Math.floor(index / pageSize) + 1;
}

export function formatCatalogClock(value?: string | null): string {
  if (!value) return '未公布';
  if (isDateOnly(value)) return value;
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) return '未公布';
  return `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

export function formatCheckedAt(value?: string | null): string {
  if (!value) return '未公布';
  if (isDateOnly(value)) return value;
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) return '未公布';
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

export function formatReferenceAmount(price: { currency: string; amount: string }): string {
  if (!price.currency.trim() || !price.amount.trim()) return '未公布';
  return `${price.currency} ${price.amount}`;
}

export function formatReferenceUnit(price: { unit: string; unitQuantity: number }): string {
  if (!price.unit.trim() || !Number.isFinite(price.unitQuantity) || price.unitQuantity <= 0)
    return '未公布';
  return `每 ${price.unitQuantity.toLocaleString(interfaceLocale())} ${priceUnits[price.unit] ?? price.unit}`;
}

export function referencePriceSummary(price: ReferencePrice): string {
  return [price.modelVersion, price.region, price.conditions]
    .map((part) => part.trim() || '未公布')
    .join(' · ');
}

export function referencePriceWindow(price: ReferencePrice): string {
  const start = price.effectiveFrom?.trim()
    ? `${price.effectiveFrom.trim()} 起生效`
    : '生效日期未公布';
  const end = price.effectiveTo?.trim() ? `至 ${price.effectiveTo.trim()}` : '截止日期未公布';
  const checked = price.checkedAt?.trim()
    ? `来源核验于 ${formatCatalogClock(price.checkedAt)}`
    : '来源未核验';
  return `${start} · ${end} · ${checked}`;
}

export function sourceKindLabel(kind: string): string {
  const trimmed = kind.trim();
  if (!trimmed) return '资料';
  return sourceKindLabels[trimmed.toLowerCase()] ?? trimmed;
}

export function priceSourceEntries(
  prices: readonly ReferencePrice[],
  sources: readonly CommunityModelAsset['sources'][number][]
): Array<{ label: string; url: string; checkedAt: string | null }> {
  const entries = sources.map((source) => ({
    label: sourceKindLabel(source.kind),
    url: source.url,
    checkedAt: source.checkedAt
  }));
  for (const price of prices) {
    if (!price.sourceUrl.trim() || entries.some((entry) => entry.url === price.sourceUrl)) continue;
    entries.push({ label: '官方价格页', url: price.sourceUrl, checkedAt: price.checkedAt });
  }
  return entries;
}

export default function ModelSpecsPage() {
  const hub = useCommunityModelHub();
  const compactList = Grid.useBreakpoint().lg === false;
  const catalog = canRetainQueryData(hub.error) ? hub.data : undefined;
  const [params, setParams] = useSearchParams();
  const filters = filtersFromParams(params);
  const models = catalog?.catalog.models ?? [];
  const rows = useMemo(
    () => filterModelSpecs(models, filters),
    [models, filters.keyword, filters.status, filters.modelSource]
  );
  const requestedId = params.get('asset')?.trim() || undefined;
  const view = assetView(params.get('view'));
  const pageSize = pageSizeFrom(params.get('size'));
  const requestedPage = pageFrom(params.get('page'));
  const page = Math.min(requestedPage, Math.max(1, Math.ceil(rows.length / pageSize)));
  const selected = requestedId ? models.find((model) => model.id === requestedId) : undefined;
  const locatedPage = requestedId
    ? pageForAsset(
        rows.map((row) => row.id),
        requestedId,
        pageSize
      )
    : null;
  const alignedAsset = useRef<string | null>(null);
  const restoreAssetFocus = useRef(false);

  useEffect(() => {
    if (view) {
      alignedAsset.current = null;
      return;
    }
    if (!requestedId || locatedPage == null || alignedAsset.current === requestedId) return;
    alignedAsset.current = requestedId;
    if (locatedPage === page) return;
    setParams(
      (current) => patchParams(current, { page: locatedPage > 1 ? String(locatedPage) : null }),
      { replace: true }
    );
  }, [requestedId, view, locatedPage, page, setParams]);

  useEffect(() => {
    if (!requestedId || view || locatedPage !== page) return;
    const row = document.querySelector(`[data-asset-id="${escapeCssIdent(requestedId)}"]`);
    row?.scrollIntoView?.({ block: 'nearest' });
    if (row && restoreAssetFocus.current) {
      restoreAssetFocus.current = false;
      queueMicrotask(() =>
        row
          .querySelector<HTMLButtonElement>('.platform-resource-name')
          ?.focus({ preventScroll: true })
      );
    }
  }, [requestedId, view, locatedPage, page, rows]);

  const update = (patch: Record<string, string | null>, replace = true) => {
    setParams((current) => patchParams(current, patch), { replace });
  };
  const openAsset = (id: string) => {
    const nextPage = pageForAsset(
      rows.map((row) => row.id),
      id,
      pageSize
    );
    update(
      {
        asset: id,
        view: 'spec',
        page: nextPage != null && nextPage > 1 ? String(nextPage) : null
      },
      false
    );
  };
  const closeAsset = () => {
    restoreAssetFocus.current = locatedPage !== null;
    update({ view: null });
  };

  const unavailable = hub.error instanceof ApiError && hub.error.status === 503;
  const failure = hub.error instanceof ApiError ? queryErrorPresentation(hub.error) : undefined;
  if (!catalog)
    return (
      <ProPageContainer surface="admin">
        <div className="keeco-model-page">
          <PageHeader title="模型规格" />
          <PagePanel flush>
            <ContentState
              className="platform-resource-state"
              busy={hub.isFetching}
              tone={hub.error && !hub.isFetching && !unavailable ? 'error' : 'neutral'}
              icon={unavailable || !hub.error ? <Layers size={40} aria-hidden /> : undefined}
              title={
                hub.isFetching
                  ? '正在加载模型目录'
                  : unavailable
                    ? '社区模型目录暂时不可用'
                    : hub.error
                      ? (failure?.message ?? '模型目录加载失败')
                      : '当前环境未接入模型目录'
              }
              description={
                hub.isFetching
                  ? undefined
                  : unavailable
                    ? '暂时无法连接社区模型库，且没有可用的本地缓存。请稍后重新检查。'
                    : hub.error
                      ? (failure?.description ?? '暂时无法读取社区模型库目录，请稍后重试。')
                      : '这里会列出已接入的模型规格。请先向平台管理员确认目录配置。'
              }
              actions={
                !hub.isFetching && (
                  <>
                    {(!hub.error || unavailable) && <ServiceInstancesLink />}
                    {hub.error && (
                      <Button onClick={() => void hub.refetch()}>
                        {unavailable ? '重新检查' : '重试'}
                      </Button>
                    )}
                  </>
                )
              }
            />
          </PagePanel>
        </div>
      </ProPageContainer>
    );
  const meta = catalog.meta;
  const catalogKnown = !requestedId || Boolean(selected);
  const filtered =
    filters.keyword.trim() !== '' || filters.status !== 'all' || filters.modelSource !== 'all';
  const statusCount = (status: ModelSpecView['status']) =>
    models.filter((model) => model.status === status).length;
  const statusHref = (status: ModelSpecView['status']) => {
    const next = new URLSearchParams(params);
    for (const key of ['q', 'source', 'page', 'asset', 'view']) next.delete(key);
    next.set('status', status);
    return `?${next.toString()}`;
  };
  return (
    <ProPageContainer surface="admin">
      <div className="keeco-model-page">
        <PageHeader title="模型规格" />
        <MetricGrid label="模型资产概况">
          <MetricCard
            label="标准模型资产"
            icon={Layers}
            value={models.length.toLocaleString()}
            unit="个"
            meta="目录只读"
          />
          <MetricCard
            label="稳定"
            icon={BadgeCheck}
            value={statusCount('stable').toLocaleString()}
            unit="个"
            meta="已正式发布"
            to={statusHref('stable')}
          />
          <MetricCard
            label="预览"
            icon={Eye}
            value={statusCount('preview').toLocaleString()}
            unit="个"
            meta={`另有 ${statusCount('deprecated').toLocaleString()} 个已弃用`}
            to={statusHref('preview')}
          />
        </MetricGrid>
        <PagePanel flush className="platform-model-catalog" aria-label="模型目录">
          {(meta.state === 'stale' || hub.error) && (
            <StatusNotice as="div" tone="warning" className="keeco-model-notice" role="status">
              社区模型库暂时不可用，正在显示最近一次成功读取的目录。
              <Button type="link" size="small" onClick={() => void hub.refetch()}>
                重试
              </Button>
            </StatusNotice>
          )}
          <ListToolbar
            className="platform-resource-toolbar"
            actions={
              <UnifiedSearchInput
                className="platform-resource-search"
                presentation="resource-filter"
                aria-label="搜索模型、发布方或能力"
                placeholder="搜索模型规格"
                value={filters.keyword}
                onChange={(keyword) => updateFilters(update, { ...filters, keyword })}
              />
            }
          >
            <PlatformResourceFilters<ModelSpecFilters['status']>
              label="生命周期"
              value={filters.status}
              options={[{ label: '全部生命周期', value: 'all' }, ...statusOptions]}
              onChange={(status) => updateFilters(update, { ...filters, status })}
            />
            {filtered && (
              <Button type="text" onClick={() => updateFilters(update, initialFilters)}>
                {filters.modelSource === 'all'
                  ? '清除筛选'
                  : sourceLabel(filters.modelSource) + ' · 清除筛选'}
              </Button>
            )}
          </ListToolbar>
          {requestedId && !view && !rows.some((row) => row.id === requestedId) && (
            <StatusNotice as="div" tone="neutral" className="keeco-model-locate" role="status">
              <span>
                {catalogKnown ? `当前筛选没有 ${requestedId}` : `未找到标准资产 ${requestedId}`}
              </span>
              {catalogKnown && (
                <Button
                  type="text"
                  color="primary"
                  onClick={() => updateFilters(update, initialFilters)}
                >
                  显示该资产
                </Button>
              )}
            </StatusNotice>
          )}
          <Table<CommunityModelAsset>
            rowKey="id"
            dataSource={rows}
            scroll={compactList ? undefined : { x: 710 }}
            tableLayout="fixed"
            rowClassName={(record) =>
              record.id === requestedId && !view ? 'keeco-model-row-located' : 'keeco-model-row'
            }
            onRow={(record) => ({
              'data-asset-id': record.id,
              'aria-current': record.id === requestedId ? 'true' : undefined,
              onClick: (event) => {
                const target = event.target as HTMLElement | null;
                if (target?.closest('a, button')) return;
                openAsset(record.id);
              }
            })}
            locale={{
              emptyText: (
                <ContentState
                  title={models.length ? '没有符合条件的模型' : '目录暂无模型'}
                  description={
                    models.length
                      ? '调整搜索词或筛选条件后再试。'
                      : '社区模型库目录中还没有标准模型资产。'
                  }
                  actions={
                    filtered && (
                      <Button onClick={() => updateFilters(update, initialFilters)}>
                        清除筛选
                      </Button>
                    )
                  }
                />
              )
            }}
            pagination={
              rows.length > 10 || page > 1 || params.has('size')
                ? {
                    current: page,
                    pageSize,
                    showSizeChanger: true,
                    pageSizeOptions: pageSizes,
                    showTotal: (total) => `共 ${total} 项`,
                    onChange: (next, size) =>
                      update({
                        page: next > 1 ? String(next) : null,
                        size: size === 20 ? null : String(size)
                      })
                  }
                : false
            }
            columns={[
              {
                title: '模型名称',
                width: compactList ? undefined : '32.2%',
                render: (_, model) => (
                  <div className="keeco-model-identity-cell">
                    <PlatformResourceName
                      icon={Layers}
                      name={model.displayName || model.officialName || model.id}
                      hint={!view && model.id === requestedId ? undefined : model.id}
                      onOpen={() => openAsset(model.id)}
                    />
                    {compactList && (
                      <span className="keeco-model-meta">
                        {published(model.publisher)} · {primaryCapability(model)}
                      </span>
                    )}
                    {!view && model.id === requestedId && model.displayName !== model.id && (
                      <span className="keeco-model-asset-id">{model.id}</span>
                    )}
                  </div>
                )
              },
              {
                title: '发布方',
                width: '23.4%',
                hidden: compactList,
                render: (_, model) =>
                  model.publisher.trim() ? (
                    <Tag className="platform-model-publisher" variant="filled" color="success">
                      {model.publisher.trim()}
                    </Tag>
                  ) : (
                    published('')
                  )
              },
              {
                title: '主要能力',
                width: '21.9%',
                hidden: compactList,
                render: (_, model) => primaryCapability(model)
              },
              {
                title: '生命周期',
                width: compactList ? 104 : undefined,
                dataIndex: 'status',
                render: (status: string) => <LifecycleTag status={status} />
              }
            ]}
          />
          <div className="platform-table-footer">
            <span>当前显示 {rows.slice((page - 1) * pageSize, page * pageSize).length} 条记录</span>
            <Dropdown
              trigger={['click']}
              menu={{
                items: [
                  {
                    key: 'source',
                    label: '开放方式',
                    children: [
                      { label: '全部开放方式', value: 'all' as const },
                      ...modelSourceOptions
                    ].map(({ value, label }) => ({
                      key: value,
                      label,
                      onClick: () => updateFilters(update, { ...filters, modelSource: value })
                    }))
                  },
                  {
                    key: 'refresh',
                    label: '刷新模型目录',
                    icon: <RefreshCw size={16} aria-hidden />,
                    disabled: hub.isFetching,
                    onClick: () => void hub.refetch()
                  },
                  ...(safeUrl(meta.publicUrl)
                    ? [
                        {
                          key: 'hub',
                          label: (
                            <a
                              href={safeUrl(meta.publicUrl)!.href}
                              target="_blank"
                              rel="noreferrer"
                            >
                              打开社区模型库
                            </a>
                          )
                        }
                      ]
                    : [])
                ],
                selectedKeys: [filters.modelSource]
              }}
            >
              <IconButton label="模型目录操作" icon={<Ellipsis size={16} aria-hidden />} />
            </Dropdown>
          </div>
        </PagePanel>
        {requestedId && view && (
          <Drawer
            key={requestedId}
            open
            overlaySize="standard"
            rootClassName="keeco-platform-drawer platform-record-overlay"
            title={
              <DetailSummary
                icon={<SlidersHorizontal size={21} aria-hidden />}
                title={view === 'spec' ? '模型资产详情' : '价格与来源'}
                subtitle={selected?.displayName || selected?.officialName || requestedId}
                meta={
                  selected && view === 'spec' && <LifecycleTag status={selected.status} detail />
                }
              />
            }
            onClose={closeAsset}
            footer={
              <div className="platform-record-actions">
                <Button color="primary" variant="filled" onClick={closeAsset}>
                  取消
                </Button>
                <Button type="primary" onClick={closeAsset}>
                  完成
                </Button>
              </div>
            }
          >
            {selected ? (
              <AssetDetail
                asset={selected}
                publicUrl={meta.publicUrl}
                checkedAt={meta.checkedAt}
                view={view}
                onView={(next) => update({ view: next })}
              />
            ) : (
              <div className="keeco-resource-stack" data-asset-id={requestedId}>
                <StatusNotice as="p" tone="info" className="keeco-model-muted">
                  未找到标准资产
                </StatusNotice>
                <p className="keeco-model-asset-id">{requestedId}</p>
              </div>
            )}
          </Drawer>
        )}
      </div>
    </ProPageContainer>
  );
}

function primaryCapability(model: CommunityModelAsset) {
  return published(modelCategoryLabel(model.modelFeatures[0] || model.modelTypes[0] || ''));
}

function ServiceInstancesLink() {
  const { pathname } = useLocation();
  const canViewInstances = useCan('tenant.manage');
  return canViewInstances ? (
    <ManagementRouteButton type="primary" to={rebaseAdminHref('/center/instances', pathname)}>
      查看服务实例
    </ManagementRouteButton>
  ) : null;
}

export function AssetDetail({
  asset,
  publicUrl,
  checkedAt,
  view,
  onView
}: {
  asset: CommunityModelAsset;
  publicUrl: string;
  checkedAt: string;
  view: 'spec' | 'prices';
  onView: (view: 'spec' | 'prices') => void;
}) {
  const id = asset.id;
  const pricingNote = asset.pricingNote?.trim();
  const switchView = (next: 'spec' | 'prices') => (
    <Button
      inline
      type="link"
      icon={<ChevronRight size={16} aria-hidden />}
      iconPlacement="end"
      onClick={() => onView(next)}
    >
      {next === 'spec' ? '规格与能力' : '价格与来源'}
    </Button>
  );
  return (
    <>
      <p className="platform-record-subtitle">
        {asset.publisher.trim() || '发布方未公布'} · 标准模型目录
      </p>
      <Tabs
        className="platform-model-tabs"
        classNames={{
          header: 'platform-model-tabs-header',
          item: 'platform-model-tab',
          indicator: 'platform-model-indicator'
        }}
        activeKey={view}
        onChange={(key) => onView(key === 'prices' ? 'prices' : 'spec')}
        items={[
          {
            key: 'spec',
            label: '规格与能力',
            children: (
              <div className="keeco-model-detail" data-asset-id={id} data-asset-view="spec">
                <FieldGrid
                  columns={1}
                  items={[
                    { key: 'official', label: '官方名称', value: published(asset.officialName) },
                    { key: 'publisher', label: '发布方', value: published(asset.publisher) },
                    { key: 'id', label: '资产标识', value: id, copy: true },
                    {
                      key: 'types',
                      label: '模型类型',
                      value: published(
                        asset.modelTypes.map((type) => modelCategoryLabel(type)).join('、')
                      )
                    },
                    {
                      key: 'modalities',
                      label: '模态',
                      value: published(modalityText(asset.modalities))
                    },
                    {
                      key: 'context',
                      label: '上下文',
                      value: published(tokenFact(asset.contextWindow))
                    },
                    {
                      key: 'output',
                      label: '最大输出',
                      value: published(tokenFact(asset.maxOutputTokens))
                    },
                    { key: 'reference', label: '参考资料', value: switchView('prices') },
                    {
                      key: 'description',
                      label: '描述',
                      wide: true,
                      value: published(asset.description ?? '')
                    }
                  ]}
                />
                <StatusNotice>实际可用能力与限额由接入的供应商配置决定。</StatusNotice>
                <Disclosure className="platform-record-extra">
                  <Disclosure.Summary>更多规格</Disclosure.Summary>
                  <FieldGrid
                    columns={1}
                    items={[
                      { key: 'base', label: '基础模型', value: published(asset.baseModelName) },
                      { key: 'source', label: '开放方式', value: sourceLabel(asset.modelSource) },
                      {
                        key: 'release',
                        label: '发布日期',
                        value: published(asset.releaseDate ?? '')
                      },
                      {
                        key: 'features',
                        label: '模型能力',
                        value: published(
                          asset.modelFeatures
                            .map((feature) => modelCategoryLabel(feature))
                            .join('、')
                        )
                      }
                    ]}
                  />
                </Disclosure>
              </div>
            )
          },
          {
            key: 'prices',
            label: '价格与来源',
            children: (
              <div data-asset-id={id} data-asset-view="prices">
                {asset.officialPrices?.length || asset.sources?.length ? (
                  <AssetPriceDetail
                    prices={asset.officialPrices ?? []}
                    pricingNote={pricingNote}
                    sources={asset.sources ?? []}
                  />
                ) : (
                  <FieldGrid
                    columns={1}
                    items={[
                      { key: 'prices', label: '公开参考价格', value: '暂无公开价格' },
                      pricingNote && { key: 'note', label: '计价说明', value: pricingNote },
                      { key: 'unit', label: '报价单位', value: '未公布' },
                      { key: 'source', label: '资料来源', value: '暂无已核验来源' }
                    ]}
                  />
                )}
                <FieldGrid
                  columns={1}
                  items={[{ key: 'asset', label: '模型资产', value: switchView('spec') }]}
                />
                <StatusNotice>{settlementNote}</StatusNotice>
              </div>
            )
          }
        ]}
      />
      <div className="keeco-model-footer">
        <span className="keeco-model-clock">
          社区模型库 · 检查于 {formatCatalogClock(checkedAt)}
        </span>
        <ResourceLink url={asset.openDocUrl} label="官方文档 ↗" missing="官方文档未公布" />
        <ResourceLink
          url={communityLink(publicUrl, asset.id)}
          label="社区资料 ↗"
          missing="社区资料未公布"
        />
      </div>
    </>
  );
}

type ReferencePrice = CommunityModelAsset['officialPrices'][number];

export function AssetPriceDetail({
  prices,
  pricingNote,
  sources
}: {
  prices: ReferencePrice[];
  pricingNote?: string;
  sources: CommunityModelAsset['sources'];
}) {
  const entries = priceSourceEntries(prices, sources);
  return (
    <div className="keeco-resource-stack">
      <h2 className="keeco-model-section-title">公开参考价格</h2>
      {!prices.length && (
        <>
          <p className="keeco-model-muted">暂无公开价格</p>
          {pricingNote && <p className="keeco-model-muted">{pricingNote}</p>}
        </>
      )}
      <ReferencePrices prices={prices} />
      <section className="keeco-resource-stack" aria-label="资料来源">
        <h2 className="keeco-model-section-title">资料来源</h2>
        {!entries.length && <p className="keeco-model-muted">暂无资料来源</p>}
        {entries.map((entry) => (
          <SourceEntry key={`${entry.label}:${entry.url}`} entry={entry} />
        ))}
      </section>
    </div>
  );
}

export function ReferencePrices({ prices }: { prices: ReferencePrice[] }) {
  if (!prices.length) return null;
  const groups = new Map<string, ReferencePrice[]>();
  for (const price of prices) {
    const key = JSON.stringify([
      price.modelVersion,
      price.region,
      price.conditions,
      price.effectiveFrom,
      price.effectiveTo,
      price.sourceUrl,
      price.checkedAt
    ]);
    const group = groups.get(key);
    if (group) group.push(price);
    else groups.set(key, [price]);
  }
  return Array.from(groups, ([key, rows]) => {
    const first = rows[0]!;
    return (
      <section key={key} className="keeco-resource-stack" aria-label={referencePriceSummary(first)}>
        <p className="keeco-model-muted">{referencePriceSummary(first)}</p>
        <p className="keeco-model-clock">{referencePriceWindow(first)}</p>
        <table className="keeco-model-prices" aria-label="公开参考价格">
          <thead>
            <tr>
              <th>计费项</th>
              <th>金额</th>
              <th>单位</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((price, index) => (
              <tr key={index}>
                <td>{priceDimensions[price.dimension] ?? price.dimension}</td>
                <td>{formatReferenceAmount(price)}</td>
                <td>{formatReferenceUnit(price)}</td>
              </tr>
            ))}
          </tbody>
        </table>
        <h2 className="keeco-model-section-title">适用条件</h2>
        <p className="keeco-model-muted">{first.conditions.trim() || '未公布'}</p>
        {!safeUrl(first.sourceUrl) && <p className="keeco-model-muted">价格来源未公布</p>}
      </section>
    );
  });
}

function SourceEntry({
  entry
}: {
  entry: { label: string; url: string; checkedAt: string | null };
}) {
  const href = safeUrl(entry.url)?.href ?? '';
  return (
    <div className="keeco-model-source">
      {href ? (
        <a href={href} target="_blank" rel="noreferrer">
          {entry.label} ↗
        </a>
      ) : (
        <span>{entry.label}</span>
      )}
      <p className="keeco-model-meta">{href ? sourcePath(new URL(href)) : '未公布'}</p>
      <p className="keeco-model-clock">核验于 {formatCheckedAt(entry.checkedAt)}</p>
    </div>
  );
}

function published(value: string) {
  const text = value.trim();
  return text || <span className="is-missing">未公布</span>;
}

function ResourceLink({ url, label, missing }: { url: string; label: string; missing: string }) {
  const href = safeUrl(url)?.href;
  if (!href) return <span className="is-missing">{missing}</span>;
  return (
    <Button inline type="link" href={href} target="_blank" rel="noreferrer">
      {label}
    </Button>
  );
}

const priceDimensions: Record<string, string> = {
  input: '输入',
  output: '输出',
  cache_read: '缓存读取',
  cache_write: '缓存写入',
  image: '图像',
  audio: '音频',
  request: '请求'
};
const priceUnits: Record<string, string> = {
  tokens: 'Token',
  images: '张',
  seconds: '秒',
  requests: '次'
};
function LifecycleTag({ status, detail }: { status: string; detail?: boolean }) {
  return (
    <Tag
      className={detail ? 'platform-record-status' : undefined}
      variant="filled"
      color={
        status === 'stable'
          ? detail
            ? 'processing'
            : 'success'
          : status === 'preview'
            ? 'warning'
            : 'default'
      }
    >
      {statusLabel(status)}
    </Tag>
  );
}
const sourceLabel = (value: string) =>
  modelSourceOptions.find((option) => option.value === value)?.label ?? '未知';
const statusLabel = (value: string) =>
  statusOptions.find((option) => option.value === value)?.label ?? '未知';

function tokenFact(value: number) {
  return value > 0 ? `${formatOfficialTokenLimit(value)} Token` : '发布方未公布';
}
function modalityText(values: string[]) {
  return values.map((value) => modalityLabels[value] ?? value).join('、');
}
function escapeCssIdent(value: string) {
  if (typeof CSS !== 'undefined' && typeof CSS.escape === 'function') return CSS.escape(value);
  return value.replace(/[^a-zA-Z0-9_-]/g, (char) => `\\${char}`);
}
function isDateOnly(value: string) {
  return /^\d{4}-\d{2}-\d{2}$/.test(value);
}
function pad(value: number) {
  return String(value).padStart(2, '0');
}
function filtersFromParams(params: URLSearchParams): ModelSpecFilters {
  const status = params.get('status');
  const source = params.get('source');
  return {
    keyword: params.get('q') ?? '',
    status: status === 'stable' || status === 'preview' || status === 'deprecated' ? status : 'all',
    modelSource: source === 'open' || source === 'closed' || source === 'unknown' ? source : 'all'
  };
}
function assetView(value: string | null): 'spec' | 'prices' | undefined {
  return value === 'spec' || value === 'prices' ? value : undefined;
}
function pageFrom(value: string | null) {
  const page = Number(value);
  return Number.isInteger(page) && page > 0 ? page : 1;
}
function pageSizeFrom(value: string | null) {
  const size = Number(value);
  return pageSizes.includes(size) ? size : 20;
}
function patchParams(current: URLSearchParams, patch: Record<string, string | null>) {
  const next = new URLSearchParams(current);
  for (const [key, value] of Object.entries(patch)) {
    if (value == null || value === '') next.delete(key);
    else next.set(key, value);
  }
  return next;
}
function updateFilters(
  update: (patch: Record<string, string | null>, replace?: boolean) => void,
  filters: ModelSpecFilters
) {
  update({
    q: filters.keyword.trim() ? filters.keyword : null,
    status: filters.status === 'all' ? null : filters.status,
    source: filters.modelSource === 'all' ? null : filters.modelSource,
    page: null
  });
}
function safeUrl(value: string) {
  try {
    const url = new URL(value);
    return ['http:', 'https:'].includes(url.protocol) && !url.username && !url.password
      ? url
      : null;
  } catch {
    return null;
  }
}
function sourcePath(url: URL) {
  const path = `${url.host}${url.pathname}${url.search}${url.hash}`;
  return path.endsWith('/') && url.pathname !== '/' ? path.slice(0, -1) : path;
}
function communityLink(base: string, id: string) {
  const url = safeUrl(base);
  if (!url) return '';
  url.searchParams.set('model', id);
  return url.href;
}
