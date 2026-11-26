import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { CatalogItem, CatalogLayout } from '@keeco/components/advanced/CatalogItem';
import { Button as ControlButton } from '@keeco/components/basic/Controls';
import { ProductTags, productTagLabel } from '@keeco/components/basic/ProductTags';
import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import type { PluginDisplayDocument } from './display';
import type {
  ProductCardProps,
  ProductDetailProps,
  ProductListProps
} from './localizedProductProps';
import './plugin-ui.css';
import { PluginAvailabilityStatus } from './PluginAvailabilityStatus';
import { displayProductTags, linkeeHostProduct } from './pluginProductTags';
import { PluginIdentityIcon } from './PluginIdentityIcon';
import { PluginProductDetail } from './PluginProductDetail';
import { usePluginProductDisplay } from './productPresentation';

export function CommunityProductDetail({ viewport = 'desktop', ...props }: ProductDetailProps) {
  useInterfaceLanguage();
  return (
    <div className="plugin-product-detail" data-viewport={viewport}>
      <PluginProductDetail {...props} />
    </div>
  );
}

const sourceLabels = {
  bundled: '',
  get enterprise() {
    return interfaceCopy('企业');
  },
  get community() {
    return interfaceCopy('社区');
  }
} as const;

export function CommunityProductCard({
  document,
  href,
  onOpen,
  variant,
  ariaLabel
}: ProductCardProps) {
  useInterfaceLanguage();
  const product = usePluginProductDisplay(document.product);
  const tags = displayProductTags(document);
  const open = onOpen ?? (href ? () => window.location.assign(href) : undefined);
  return (
    <CatalogItem
      className={variant === 'compact' ? 'is-compact' : undefined}
      interactionRole="button"
      ariaLabel={
        ariaLabel ??
        [product.name, ...tags.map(productTagLabel), sourceLabels[product.distributionSource]]
          .filter(Boolean)
          .join(' ')
      }
      item={{
        title: product.name,
        titleTags: <ProductTags tags={tags} />,
        enterpriseProvided: product.distributionSource === 'enterprise',
        description: product.summary,
        icon: <PluginIdentityIcon product={product} />,
        source: '',
        status: <PluginAvailabilityStatus document={document} />
      }}
      {...(open && { onOpen: open })}
      actions={undefined}
    />
  );
}

export function CommunityProductList({
  documents,
  loading = false,
  error,
  emptyTitle = interfaceCopy('暂无可用插件'),
  emptyDetail = interfaceCopy('企业目录还没有上架产品。'),
  onRetry,
  onOpen,
  hrefFor,
  viewport = 'desktop',
  layout = 'list',
  groupByCapability = false
}: ProductListProps & { layout?: 'list' | 'grid'; groupByCapability?: boolean }) {
  useInterfaceLanguage();
  if (loading)
    return (
      <div
        className="plugin-catalog-list"
        data-viewport={viewport}
        aria-busy="true"
        aria-label={interfaceCopy('正在加载插件目录')}
      />
    );
  if (error)
    return (
      <StatusNotice as="div" tone="error" role="alert">
        <h3>{interfaceCopy('目录加载失败')}</h3>
        <p>{error}</p>
        {onRetry && (
          <ControlButton htmlType="button" onClick={onRetry}>
            {interfaceCopy('重新加载')}
          </ControlButton>
        )}
      </StatusNotice>
    );
  const visible = documents.filter((document) => document?.product?.packageKey);
  if (!visible.length)
    return (
      <div>
        <h3>{emptyTitle}</h3>
        <p>{emptyDetail}</p>
      </div>
    );
  const renderCard = (document: PluginDisplayDocument) => (
    <CommunityProductCard
      key={`${document.product.sourceNamespace}:${document.product.packageKey}`}
      document={document}
      href={hrefFor?.(document)}
      onOpen={onOpen ? () => onOpen(document) : undefined}
    />
  );
  const renderRows = (rows: PluginDisplayDocument[]) => (
    <div className="plugin-catalog-list" data-viewport={viewport} data-layout={layout}>
      {rows.map(renderCard)}
    </div>
  );
  const hostKey = ({ product }: PluginDisplayDocument) =>
    product.sourceNamespace === 'bundled' ? product.packageKey : undefined;
  const remaining = visible.filter((item) => !linkeeHostProduct(hostKey(item)));
  const groups = groupByCapability
    ? [
        {
          label: interfaceCopy('灵玑专区'),
          rows: visible.filter((item) => linkeeHostProduct(hostKey(item)))
        },
        {
          label: interfaceCopy('KeeCo 内置'),
          rows: remaining.filter((item) => item.product.distributionSource === 'bundled')
        },
        {
          label: interfaceCopy('扩展插件'),
          rows: remaining.filter((item) => item.product.distributionSource !== 'bundled')
        }
      ]
    : [];
  return (
    <CatalogLayout layout={layout} surface="plain" density="gallery" iconTone="transparent">
      {groupByCapability ? (
        <div className="plugin-catalog-groups">
          {groups
            .filter((group) => group.rows.length)
            .map((group) => (
              <section key={group.label}>
                <h2>{group.label}</h2>
                {renderRows(group.rows)}
              </section>
            ))}
        </div>
      ) : (
        renderRows(visible)
      )}
    </CatalogLayout>
  );
}
