import { HostGuideLink } from './capabilities/PluginGuide';
import type { CordisInventoryEntry } from '@keeco/contracts';
import { CapabilityCatalogMark } from '@keeco/shared/icons/CapabilityCatalogMark';
import { interfaceCopy as copy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { modulePurpose, packageSection, pluginPurposes, pluginSections } from './pluginDirectory';
import { Link } from 'react-router-dom';
import { PluginDetailLayout } from '@keeco/components/advanced/market/PluginDetailLayout';
import {
  catalogTagLabels,
  localText,
  pluginName,
  type PluginPackage
} from './pluginLibraryPresentation';

export function CordisCatalogRecord({
  row,
  product,
  productHref,
  fromParent,
  onBack
}: {
  row: CordisInventoryEntry;
  product?: PluginPackage | undefined;
  productHref: string;
  fromParent: boolean;
  onBack(): void;
}) {
  const language = useInterfaceLanguage();
  const tags = row.localizedTags ? catalogTagLabels(row.localizedTags, language) : [];
  return (
    <PluginDetailLayout
      name={localText(row.name, language)}
      icon={<CapabilityCatalogMark category="plugins" src={row.icon ?? product?.icon} />}
      description={localText(row.summary, language)}
      backLabel={copy(fromParent ? '返回插件详情' : '返回插件目录')}
      backInlineLabel={copy('插件')}
      onBack={onBack}
      factsHeading={copy('关于')}
      metadataLead={!row.package && row.entryId && <HostGuideLink entryId={row.entryId} />}
      facts={[
        {
          label: copy('分区'),
          value: copy(pluginSections[product ? packageSection(product) : (row.section ?? 'other')])
        },
        { label: copy('用途'), value: copy(pluginPurposes[modulePurpose(row, product)]) },
        ...(tags.length
          ? [
              {
                label: copy('标签'),
                value: tags.join(' · ')
              }
            ]
          : []),
        ...(product
          ? [
              {
                label: copy('所属插件包'),
                value: <Link to={productHref}>{pluginName(product, language)}</Link>
              }
            ]
          : [])
      ]}
    />
  );
}
