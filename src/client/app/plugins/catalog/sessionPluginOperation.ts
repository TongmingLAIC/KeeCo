import { localizedAssetField, type SessionPluginProduct } from '@keeco/contracts';
import type {
  ExecutionPluginAbilityView,
  ExecutionPluginCatalogItemView
} from '@keeco/shared/api/types';
import { i18n } from '@keeco/shared/i18n';
import { interfaceCopy as copy } from '@keeco/shared/interfaceCopy';
import { capabilityName } from '@keeco/shared/pluginUI/capabilityNames';
import { bundledCatalogDisplay } from '@keeco/shared/pluginUI/catalogDisplay';
import { isOpaqueToolName } from '../../session/mcpCallPresentation';
import { catalogCommand } from './catalogCommands';

function readableOperation(operation: string) {
  if (isOpaqueToolName(operation)) return copy('插件操作');
  return (
    operation
      .replace(/([a-z])([A-Z])/g, '$1 $2')
      .replace(/[._:-]+/g, ' ')
      .trim() || copy('插件操作')
  );
}

export function pluginOperation(
  id: string,
  product?: Pick<SessionPluginProduct, 'sourceNamespace' | 'packageKey'>,
  ability?: ExecutionPluginAbilityView
) {
  const operation = id.slice(id.lastIndexOf('#') + 1);
  const bundled = product?.sourceNamespace === 'bundled';
  const labels = bundled ? bundledCatalogDisplay(product.packageKey)?.operations : undefined;
  const label = labels && Object.hasOwn(labels, operation) ? labels[operation] : undefined;
  const display = ability?.display ?? (typeof label === 'object' ? label : undefined);
  const title =
    ability?.pendingTitle?.trim() ||
    localizedAssetField(display, 'operation', i18n.language).trim();
  const name =
    (typeof label === 'string' && copy(label)) ||
    (title !== id && title !== operation && title) ||
    catalogCommand(product)?.operationLabel?.(operation) ||
    (bundled && capabilityName(id)) ||
    readableOperation(operation);
  return { name, description: localizedAssetField(display, 'summary', i18n.language).trim() };
}

export function catalogOperation(item: ExecutionPluginCatalogItemView | undefined, id: string) {
  const product =
    item?.cordisDocument?.product ??
    (item?.selection && 'cordis' in item.selection ? item.selection.cordis : undefined);
  return pluginOperation(
    id,
    product,
    item?.abilities?.find((ability) => ability.id === id)
  );
}
