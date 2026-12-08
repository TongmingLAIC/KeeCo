import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { ProviderMark } from '@keeco/components/advanced/ProviderConnectionFields';
import { interfaceLocale } from '@keeco/shared/interfaceLocale';
import { ContentState } from '@keeco/components/basic/ContentState';
import { ApiError, type ModelSource, type ModelSpecView } from '@keeco/shared/api';
import {
  useCommunityModelHub,
  type CommunityModelAsset,
  type CommunityModelHubView
} from '@keeco/shared/hooks/useCommunityModelHub';

type CommunityModelHubMeta = CommunityModelHubView['meta'];
import { ProPageContainer } from '@keeco/components/advanced';
import { PageActionsSlot, PageHeader, PagePanel } from '@keeco/components/advanced/PageSkeletons';
import { MetricCard, MetricGrid } from '@keeco/components/advanced/MetricCard';
import { DetailSection, DetailSummary, FieldGrid } from '@keeco/components/advanced/DetailLayout';
import { UnifiedSearchInput } from '@keeco/components/basic/UnifiedSearchInput';
import { Button, Drawer, Select, Space, Table, Tabs, Tag } from '@keeco/components/basic';
import {
  ArrowUpRight,
  Boxes,
  CircleAlert,
  CircleCheck,
  FlaskConical,
  RefreshCw
} from 'lucide-react';
import { useEffect, useMemo, useRef, type ReactNode } from 'react';
import { useSearchParams } from 'react-router-dom';

import './PlatformResources.css';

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
];

const modelSourceOptions = [
  { label: '开源', value: 'open' },
  { label: '闭源', value: 'closed' },
  { label: '未知', value: 'unknown' }
];

const pageSizes = [10, 20, 50, 100];
const settlementNote = '公开参考价格不作为当前供应商的实际结算价格。';
const READ_ONLY_NOTE = '来自社区模型库，只读。规格与参考价格由模型库维护，不能在此编辑。';

const modalityLabels: Record<string, string> = {
  text: '文本',
  image: '图像',
  audio: '音频',
  video: '视频'
};

const sourceKindLabels: Record<string, string> = {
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

/** Catalog, specification and price views all read this field. */
export function assetIdentifier(asset: { id: string }): string {
  return asset.id;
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
  const [params, setParams] = useSearchParams();
  const filters = filtersFromParams(params);
  const models = hub.data?.catalog.models ?? [];
  const rows = useMemo(
    () => filterModelSpecs(models, filters),
    [models, filters.keyword, filters.status, filters.modelSource]
  );
  const requestedId = params.get('asset')?.trim() || undefined;
  const view = assetView(params.get('view'));
  const pageSize = pageSizeFrom(params.get('size'));
  const page = pageFrom(params.get('page'));
  const selected = requestedId ? models.find((model) => model.id === requestedId) : undefined;
  const locatedPage = requestedId
    ? pageForAsset(
        rows.map((row) => row.id),
        requestedId,
        pageSize
      )
    : null;
  const alignedAsset = useRef<string | null>(null);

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
    if (row && typeof row.scrollIntoView === 'function') {
      row.scrollIntoView({ block: 'nearest' });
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
  const closeAsset = () => update({ view: null });

  const refreshButton = (
    <Button
      aria-label="刷新模型目录"
      title="刷新"
      icon={<RefreshCw size={16} aria-hidden />}
      loading={hub.isFetching && Boolean(hub.data)}
      onClick={() => void hub.refetch()}
    />
  );
  const header = (meta?: CommunityModelHubMeta) => (
    <PageHeader
      title="标准模型资产"
      description={READ_ONLY_NOTE}
      meta={
        <Tag variant="filled" color="default">
          只读
        </Tag>
      }
      actions={
        <>
          {meta && safeUrl(meta.publicUrl) && (
            <Button
              variant="outlined"
              icon={<ArrowUpRight size={16} aria-hidden />}
              iconPlacement="end"
              href={safeUrl(meta.publicUrl)!.href}
              target="_blank"
              rel="noreferrer"
            >
              打开社区模型库
            </Button>
          )}
          {refreshButton}
        </>
      }
    />
  );
  const unconfigured = hub.error instanceof ApiError && hub.error.status === 503;
  if (!hub.data)
    return (
      <ProPageContainer surface="admin">
        <div className="keeco-model-page">
          {header()}
          <PagePanel>
            <ContentState
              busy={hub.isFetching}
              tone={hub.error && !hub.isFetching && !unconfigured ? 'error' : 'neutral'}
              icon={unconfigured ? <Boxes size={32} aria-hidden /> : undefined}
              title={
                hub.isFetching
                  ? '正在加载模型目录'
                  : unconfigured
                    ? '未配置模型库或暂时无法连接'
                    : hub.error
                      ? '模型目录加载失败'
                      : '当前环境未提供模型目录'
              }
              description={
                hub.isFetching
                  ? undefined
                  : unconfigured
                    ? '此部署没有配置社区模型库，或模型库暂时无法连接且没有本地缓存。由部署管理员配置模型库地址或恢复连接后，点击重新检查。'
                    : hub.error
                      ? '暂时无法读取社区模型库目录，请稍后重试。'
                      : '此部署未接入社区模型库，标准模型资产不可查看。'
              }
              actions={
                hub.error &&
                !hub.isFetching && (
                  <Button onClick={() => void hub.refetch()}>
                    {unconfigured ? '重新检查' : '重试'}
                  </Button>
                )
              }
            />
          </PagePanel>
        </div>
      </ProPageContainer>
    );
  const meta = hub.data.meta;
  const catalogKnown = requestedId ? models.some((model) => model.id === requestedId) : true;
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
        {header(meta)}
        <MetricGrid label="模型资产概况">
          <MetricCard
            label="标准模型资产"
            icon={Boxes}
            value={models.length.toLocaleString()}
            unit="个"
            meta={`目录检查于 ${formatCatalogClock(meta.checkedAt)}`}
          />
          <MetricCard
            label="稳定"
            icon={CircleCheck}
            tone="success"
            value={statusCount('stable').toLocaleString()}
            unit="个"
            meta="可用于正式业务"
            to={statusHref('stable')}
          />
          <MetricCard
            label="预览"
            icon={FlaskConical}
            tone="warning"
            value={statusCount('preview').toLocaleString()}
            unit="个"
            meta="能力与价格可能调整"
            to={statusHref('preview')}
          />
          <MetricCard
            label="已弃用"
            icon={CircleAlert}
            value={statusCount('deprecated').toLocaleString()}
            unit="个"
            meta="建议迁移到替代模型"
            to={statusHref('deprecated')}
          />
        </MetricGrid>
        <PagePanel
          flush
          title="模型目录"
          description={`共 ${rows.length} 个${filtered ? '匹配的' : ''}标准模型资产 · 来自社区模型库，只读`}
        >
          {(meta.state === 'stale' || hub.error) && (
            <StatusNotice as="div" tone="warning" className="keeco-model-notice" role="status">
              社区模型库暂时不可用，正在显示最近一次成功读取的目录。
              <Button type="link" size="small" onClick={() => void hub.refetch()}>
                重试
              </Button>
            </StatusNotice>
          )}
          <div className="keeco-model-filters">
            <UnifiedSearchInput
              className="keeco-model-search"
              aria-label="搜索模型、发布方或能力"
              placeholder="搜索模型、发布方或能力"
              allowClear
              value={filters.keyword}
              onChange={(keyword) => updateFilters(update, { ...filters, keyword })}
            />
            <Select
              aria-label="生命周期"
              className="keeco-model-filter"
              value={filters.status}
              options={[{ label: '全部生命周期', value: 'all' }, ...statusOptions]}
              onChange={(status) => updateFilters(update, { ...filters, status })}
            />
            <Select
              aria-label="开放方式"
              className="keeco-model-filter"
              value={filters.modelSource}
              options={[{ label: '全部开放方式', value: 'all' }, ...modelSourceOptions]}
              onChange={(modelSource) => updateFilters(update, { ...filters, modelSource })}
            />
            {filtered && (
              <Button type="text" onClick={() => updateFilters(update, initialFilters)}>
                清除筛选
              </Button>
            )}
            <PageActionsSlot />
          </div>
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
            scroll={{ x: 900 }}
            rowClassName={(record) =>
              record.id === requestedId ? 'keeco-model-row-located' : 'keeco-model-row'
            }
            onRow={(record) => ({
              'data-asset-id': assetIdentifier(record),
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
                  title={hub.data.catalog.models.length ? '没有符合条件的模型' : '目录暂无模型'}
                  description={
                    hub.data.catalog.models.length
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
            pagination={{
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
            }}
            columns={[
              {
                title: '模型 / 资产标识',
                render: (_, model) => (
                  <span className="keeco-model-identity-cell">
                    <Button type="text" onClick={() => openAsset(model.id)}>
                      <ProviderMark name={model.publisher || model.vendor} />
                      {model.displayName || model.officialName || model.id}
                    </Button>
                    <span className="keeco-model-asset-id">{assetIdentifier(model)}</span>
                    {model.modalities.length > 0 && (
                      <span className="keeco-model-meta">{modalityText(model.modalities)}</span>
                    )}
                  </span>
                )
              },
              {
                title: '发布方',
                render: (_, model) => (
                  <span className="keeco-model-identity-cell">
                    <span className={model.publisher.trim() ? undefined : 'is-missing'}>
                      {model.publisher.trim() || '未公布'}
                    </span>
                    <span className="keeco-model-meta">{sourceLabel(model.modelSource)}</span>
                  </span>
                )
              },
              {
                title: '能力',
                render: (_, model) => (
                  <span className="keeco-model-capabilities">
                    {model.modelFeatures.slice(0, 2).map((feature) => (
                      <span className="keeco-model-capability" key={feature}>
                        {feature}
                      </span>
                    ))}
                    {model.modelFeatures.length > 2 && (
                      <Button
                        type="text"
                        aria-label={`查看 ${model.displayName || model.id} 其余 ${model.modelFeatures.length - 2} 项能力`}
                        onClick={() => openAsset(model.id)}
                      >
                        +{model.modelFeatures.length - 2}
                      </Button>
                    )}
                    {!model.modelFeatures.length && <span className="is-missing">未公布</span>}
                  </span>
                )
              },
              {
                title: <ColumnTitle name="上下文" unit="Token" />,
                dataIndex: 'contextWindow',
                render: (value: number) => (
                  <span className={value > 0 ? undefined : 'is-missing'}>
                    {formatOfficialTokenLimit(value)}
                  </span>
                )
              },
              {
                title: <ColumnTitle name="最大输出" unit="Token" />,
                dataIndex: 'maxOutputTokens',
                render: (value: number) => (
                  <span className={value > 0 ? undefined : 'is-missing'}>
                    {formatOfficialTokenLimit(value)}
                  </span>
                )
              },
              {
                title: '生命周期',
                dataIndex: 'status',
                render: (status: string) => <LifecycleTag status={status} />
              },
              {
                title: '资料',
                render: (_, model) => (
                  <SourceLink url={communityLink(meta.publicUrl, model.id)}>社区资料 ↗</SourceLink>
                )
              }
            ]}
          />
        </PagePanel>
        {requestedId && view && (
          <Drawer
            key={requestedId}
            open
            overlaySize="standard"
            title="模型资产详情"
            onClose={closeAsset}
            footer={
              selected ? (
                <div className="keeco-model-footer">
                  <span className="keeco-model-clock">
                    社区模型库 · 检查于 {formatCatalogClock(meta.checkedAt)}
                  </span>
                  <Space wrap>
                    <ResourceLink
                      url={selected.openDocUrl}
                      kind="text"
                      label="官方文档 ↗"
                      missing="官方文档未公布"
                    />
                    <ResourceLink
                      url={communityLink(meta.publicUrl, selected.id)}
                      kind="outlined"
                      label="社区资料 ↗"
                      missing="社区资料未公布"
                    />
                  </Space>
                </div>
              ) : null
            }
          >
            {selected ? (
              <AssetDetail asset={selected} view={view} onView={(next) => update({ view: next })} />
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

function AssetDetail({
  asset,
  view,
  onView
}: {
  asset: CommunityModelAsset;
  view: 'spec' | 'prices';
  onView: (view: 'spec' | 'prices') => void;
}) {
  const id = assetIdentifier(asset);
  return (
    <>
      <DetailSummary
        icon={<ProviderMark name={asset.publisher || asset.vendor} />}
        title={asset.displayName || asset.officialName || id}
        meta={<LifecycleTag status={asset.status} />}
        subtitle={`${asset.publisher.trim() || '发布方未公布'} · ${sourceLabel(asset.modelSource)}`}
      />
      <Tabs
        activeKey={view}
        onChange={(key) => onView(key === 'prices' ? 'prices' : 'spec')}
        items={[
          {
            key: 'spec',
            label: '规格与能力',
            children: (
              <div className="keeco-model-detail" data-asset-id={id} data-asset-view="spec">
                <DetailSection title="基本信息">
                  <FieldGrid
                    items={[
                      { key: 'id', label: '资产标识', value: id, copy: true, wide: true },
                      { key: 'publisher', label: '发布方', value: published(asset.publisher) },
                      {
                        key: 'official',
                        label: '官方名称',
                        value: published(asset.officialName)
                      },
                      {
                        key: 'base',
                        label: '基础模型',
                        value: published(asset.baseModelName)
                      },
                      {
                        key: 'source',
                        label: '开放方式',
                        value: sourceLabel(asset.modelSource)
                      },
                      {
                        key: 'release',
                        label: '发布日期',
                        value: published(asset.releaseDate ?? '')
                      }
                    ]}
                  />
                </DetailSection>
                <DetailSection title="规格与能力">
                  <FieldGrid
                    items={[
                      {
                        key: 'types',
                        label: '模型类型',
                        value: published(asset.modelTypes.join('、'))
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
                      {
                        key: 'features',
                        label: '模型能力',
                        value: published(asset.modelFeatures.join('、')),
                        wide: true
                      }
                    ]}
                  />
                </DetailSection>
                <div className="keeco-model-note" role="note">
                  <CircleAlert size={18} aria-hidden="true" />
                  <p>目录规格供查阅；实际可用能力和限额以已接入供应商配置为准。</p>
                </div>
              </div>
            )
          },
          {
            key: 'prices',
            label: '价格与来源',
            children: (
              <div data-asset-id={id} data-asset-view="prices">
                <AssetPriceDetail
                  prices={asset.officialPrices ?? []}
                  sources={asset.sources ?? []}
                />
              </div>
            )
          }
        ]}
      />
    </>
  );
}

type ReferencePrice = CommunityModelAsset['officialPrices'][number];

export function AssetPriceDetail({
  prices,
  sources
}: {
  prices: ReferencePrice[];
  sources: CommunityModelAsset['sources'];
}) {
  const entries = priceSourceEntries(prices, sources);
  return (
    <div className="keeco-resource-stack">
      <h2 className="keeco-model-section-title">公开参考价格</h2>
      {!prices.length && (
        <>
          <p className="keeco-model-muted">暂无公开价格</p>
          <p className="keeco-model-muted">{settlementNote}</p>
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
        <p className="keeco-model-muted">{settlementNote}</p>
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

function ColumnTitle({ name, unit }: { name: string; unit: string }) {
  return (
    <span className="keeco-model-column">
      {name}
      <small>{unit}</small>
    </span>
  );
}

function ResourceLink({
  url,
  kind,
  label,
  missing
}: {
  url: string;
  kind: 'text' | 'outlined';
  label: string;
  missing: string;
}) {
  const href = safeUrl(url)?.href;
  if (!href) return <span className="is-missing">{missing}</span>;
  return (
    <Button
      inline={kind === 'text'}
      color={kind === 'text' ? 'primary' : undefined}
      variant={kind === 'outlined' ? 'outlined' : 'text'}
      href={href}
      target="_blank"
      rel="noreferrer"
    >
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
function LifecycleTag({ status }: { status: string }) {
  return (
    <Tag
      variant="filled"
      color={status === 'stable' ? 'success' : status === 'preview' ? 'warning' : 'default'}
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
  return value > 0 ? `${formatOfficialTokenLimit(value)} Token` : '';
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
function SourceLink({ url, children }: { url: string; children: ReactNode }) {
  const href = safeUrl(url)?.href;
  return href ? (
    <a href={href} target="_blank" rel="noreferrer">
      {children}
    </a>
  ) : (
    <span className="is-missing">未公布</span>
  );
}
