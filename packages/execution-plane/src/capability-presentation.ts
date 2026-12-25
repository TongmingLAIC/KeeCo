import { builtinToolMetadata } from '@keeco/plugins/catalog/portable';
import { localizedAssetField } from '@keeco/contracts';
import { builtinCapabilityProvider } from './capability-plugins.js';
import {
  migrateToolDisplay,
  mergeAssetLocalization,
  type AssetLocalization
} from '@keeco/contracts';

/** Persist both languages with the call; never re-resolve a historical call against today's catalog. */
export function capabilityLocalization(
  id: string,
  display?: Omit<AssetLocalization, 'summary'> & {
    provider: import('@keeco/contracts').AssetText;
    operation: import('@keeco/contracts').AssetText;
    summary?: import('@keeco/contracts').AssetText | undefined;
  },
  _modelInstructions?: string
): AssetLocalization {
  const { zh, en } = builtinToolMetadata(id) ?? {};
  const zhDescription = zh?.[1] ?? localizedAssetField(display, 'summary', 'zh-CN');
  const enDescription = en?.[1] ?? localizedAssetField(display, 'summary', 'en');
  const registeredName = (language: string) =>
    localizedAssetField(
      display,
      'name',
      language,
      localizedAssetField(display, 'operation', language, id)
    );
  return mergeAssetLocalization(
    {
      name: registeredName('zh-CN'),
      description:
        enDescription ||
        zhDescription ||
        localizedAssetField(capabilityPresentation(id, display), 'description'),
      i18n: {
        defaultLocale: 'zh-CN',
        translations: {
          'zh-CN': {
            name: zh?.[0] ?? registeredName('zh-CN'),
            ...(zhDescription ? { description: zhDescription } : {})
          },
          en: {
            name: en?.[0] ?? registeredName('en'),
            ...(enDescription ? { description: enDescription } : {})
          }
        }
      }
    },
    display
  );
}

/** Shown to people when an operation declares no copy of its own. It names no
 * purpose, so it is kept out of model-facing descriptions and discovery text. */
export const UNDECLARED_CAPABILITY_DESCRIPTION =
  '使用已安装工具提供的能力；调用时仍需满足资源权限和当前会话规则。';

export function capabilityPresentation(
  id: string,
  display?: Omit<AssetLocalization, 'summary'> & {
    provider: import('@keeco/contracts').AssetText;
    operation: import('@keeco/contracts').AssetText;
    summary?: import('@keeco/contracts').AssetText | undefined;
  }
) {
  const meta = builtinToolMetadata(id);
  if (meta?.zh) return { title: meta.zh[0], description: meta.zh[1] };
  if (display?.summary && meta?.operationTitle)
    return { title: localizedAssetField(display, 'operation'), description: display.summary };
  // Browser and future owners can supply product copy without duplicating it.
  if (display?.summary)
    return {
      title: `${localizedAssetField(display, 'provider')} · ${localizedAssetField(display, 'operation')}`,
      description: display.summary
    };
  return {
    title: display
      ? `${localizedAssetField(display, 'provider')} · ${localizedAssetField(display, 'operation')}`
      : '扩展工具',
    description: UNDECLARED_CAPABILITY_DESCRIPTION
  };
}

/** Fill only owned tools with declared catalog copy; unknown external tools retain their own identity. */
export function capabilityDisplay(
  id: string,
  display?: Omit<AssetLocalization, 'summary'> & {
    provider: import('@keeco/contracts').AssetText;
    operation: import('@keeco/contracts').AssetText;
  },
  description?: string
) {
  const provider = builtinCapabilityProvider({ name: id, ...(display ? { display } : {}) });
  const { zh, en, providerNames } = builtinToolMetadata(id) ?? {};
  const base =
    display ??
    (zh && provider ? { provider: provider.name, operation: en?.[0] ?? zh[0] } : undefined);
  const translated = base && providerNames?.[localizedAssetField(base, 'provider')];
  return base
    ? migrateToolDisplay({
        ...base,
        ...(translated
          ? {
              provider: {
                zh: localizedAssetField(base, 'provider'),
                en: translated
              }
            }
          : {}),
        ...(zh && en ? { operation: { zh: zh[0], en: en[0] } } : {}),
        ...capabilityLocalization(id, display, description)
      })
    : undefined;
}
