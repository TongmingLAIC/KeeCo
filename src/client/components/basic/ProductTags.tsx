import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import './ProductTags.css';

const historicalPluginLabels = {
  'linkee-zone': '灵玑专区',
  builtin: 'KeeCo内置',
  'app-plugin': '应用插件',
  'klein-app': 'Klein应用插件'
} as const;

const labels = {
  builtin: 'KeeCo内置',
  'klein-generated': 'Klein 生成',
  official: '官方',
  linkee: '灵玑',
  beta: 'Beta',
  experimental: '实验性'
} as const;

export type ProductTagKind = keyof typeof labels;

const reservedLabels = new Set<string>(
  [
    ...Object.keys(labels),
    ...Object.values(labels),
    ...Object.keys(historicalPluginLabels),
    ...Object.values(historicalPluginLabels)
  ].map((label) => label.toLowerCase())
);

/** Keep author-supplied keywords distinct from the product's own marks in either locale. */
export function isProductTagLabel(label: string) {
  const normalized = label.trim().toLowerCase();
  return (
    reservedLabels.has(normalized) ||
    [...Object.values(historicalPluginLabels), ...Object.values(labels)].some(
      (source) => interfaceCopy(source, {}, 'en-US').toLowerCase() === normalized
    )
  );
}

export function productTagLabel(kind: ProductTagKind) {
  return interfaceCopy(labels[kind]);
}

export function ProductTags({ tags }: { tags: readonly ProductTagKind[] }) {
  useInterfaceLanguage();
  if (!tags.length) return null;
  return (
    <span className="product-tags">
      {tags.map((kind) => (
        <span key={kind} className="product-tag" data-kind={kind}>
          {productTagLabel(kind)}
        </span>
      ))}
    </span>
  );
}
