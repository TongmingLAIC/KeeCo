import { i18n } from './i18n';
import {
  ASSET_SOURCE_TEXT,
  localizedAssetField,
  localizedAsset,
  type AssetLocalization
} from '@keeco/contracts';
import { useTranslation } from 'react-i18next';
import { useCallback } from 'react';

export type AssetDisplayMetadata = Omit<
  AssetLocalization,
  'name' | 'label' | 'description' | 'summary'
> & {
  label?: string | undefined;
  name?: string | undefined;
  description?: string | undefined;
  summary?: string | undefined;
};
type DisplayAsset = {
  i18n?: import('@keeco/contracts').AssetI18n | undefined;
  label?: import('@keeco/contracts').AssetText | undefined;
  name?: import('@keeco/contracts').AssetText | undefined;
  displayName?: import('@keeco/contracts').AssetText | undefined;
  description?: import('@keeco/contracts').AssetText | undefined;
  summary?: import('@keeco/contracts').AssetText | undefined;
};

/** Query selectors return display copies. Cached API documents and editable revisions stay raw. */
export type AssetDisplayView<T> = {
  [K in keyof T]: K extends 'name' | 'label' | 'description' | 'displayName' | 'summary'
    ? string
    : T[K];
};
export function assetDisplayView<T extends DisplayAsset>(
  asset: T,
  language = i18n.language
): AssetDisplayView<T> {
  const text = localizedAsset(asset, language);
  return {
    ...asset,
    ...('label' in asset ? { label: localizedAssetField(asset, 'label', language) } : {}),
    [ASSET_SOURCE_TEXT]: (asset as { [ASSET_SOURCE_TEXT]?: unknown })[ASSET_SOURCE_TEXT] ?? asset,
    ...('name' in asset ? { name: text.name } : {}),
    ...('displayName' in asset || 'modelId' in asset ? { displayName: text.name } : {}),
    ...('description' in asset || text.description ? { description: text.description } : {}),
    ...('summary' in asset || text.summary ? { summary: text.summary || text.description } : {})
  } as AssetDisplayView<T>;
}

export function useAssetDisplay() {
  const { i18n } = useTranslation();
  const language = i18n.language;
  return useCallback(
    <T extends DisplayAsset>(asset: T) => assetDisplayView(asset, language),
    [language]
  );
}
