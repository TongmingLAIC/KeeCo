import { ASSET_I18N_NAMESPACE, assetI18nSchema } from '@keeco/contracts';
import { decodeUtf8 } from '../formats/bytes.js';
import { PLUGIN_SCHEMA, diagnostic, isObject } from './types.js';
import type { StandardDiagnostic } from './types.js';

export function parseStandardManifest(bytes: Uint8Array): {
  raw: Record<string, unknown>;
  manifest: Record<string, unknown>;
  diagnostics: StandardDiagnostic[];
  schemaConformant: boolean | null;
} {
  const text = decodeUtf8(bytes);
  if (text === null) throw new Error('plugin.json 必须使用 UTF-8 JSON');
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new Error('plugin.json 不是有效的 JSON');
  }
  if (!isObject(raw)) throw new Error('plugin.json 必须是对象');
  if (raw['$schema'] !== PLUGIN_SCHEMA) throw new Error('缺少或不支持 Agent Plugins schema');
  const name = raw['name'];
  if (
    typeof name !== 'string' ||
    name.length > 64 ||
    !/^(?!.*(?:--|\.\.))[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/.test(name)
  ) {
    throw new Error('Agent Plugins 名称无效');
  }
  for (const key of ['version', 'description', 'homepage', 'repository', 'license']) {
    if (key in raw && typeof raw[key] !== 'string') throw new Error(`清单字段 ${key} 类型无效`);
  }
  if (
    'keywords' in raw &&
    (!Array.isArray(raw['keywords']) || !raw['keywords'].every((v) => typeof v === 'string'))
  ) {
    throw new Error('清单 keywords 无效');
  }
  if (
    'author' in raw &&
    (!isObject(raw['author']) ||
      Object.entries(raw['author']).some(
        ([k, v]) => !['name', 'email', 'url'].includes(k) || typeof v !== 'string'
      ))
  ) {
    throw new Error('清单 author 无效');
  }
  const known = new Set([
    '$schema',
    'name',
    'version',
    'description',
    'author',
    'homepage',
    'repository',
    'license',
    'keywords',
    'extensions'
  ]);
  const diagnostics: StandardDiagnostic[] = [];
  const manifest: Record<string, unknown> = {};
  let schemaConformant: boolean | null = true;
  for (const [key, value] of Object.entries(raw)) {
    if (!known.has(key)) {
      schemaConformant = false;
      diagnostics.push(
        diagnostic('format', 'unknown_manifest_field', `plugin.json/${key}`, '未知顶层字段，已忽略')
      );
    } else if (key === 'extensions' && !isObject(value)) {
      schemaConformant = false;
      diagnostics.push(
        diagnostic(
          'format',
          'invalid_extensions',
          'plugin.json/extensions',
          'extensions 不是对象，已忽略'
        )
      );
    } else {
      Object.defineProperty(manifest, key, {
        value,
        enumerable: true,
        writable: true,
        configurable: true
      });
      if (key === 'extensions' && isObject(value)) {
        // Unknown namespaces remain opaque. Validate only the display contract we implement.
        const extension = value[ASSET_I18N_NAMESPACE];
        if (
          isObject(extension) &&
          extension.i18n !== undefined &&
          !assetI18nSchema.safeParse(extension.i18n).success
        ) {
          schemaConformant = false;
          diagnostics.push(
            diagnostic(
              'format',
              'invalid_asset_i18n',
              `plugin.json/extensions/${ASSET_I18N_NAMESPACE}/i18n`,
              '展示翻译无效，仍保留标准字段'
            )
          );
        }
        if (Object.keys(value).some((namespace) => namespace !== ASSET_I18N_NAMESPACE)) {
          if (schemaConformant !== false) schemaConformant = null;
          diagnostics.push(
            diagnostic(
              'admission',
              'extensions_not_implemented',
              'plugin.json/extensions',
              '扩展命名空间已保留，但不授予执行权限'
            )
          );
        }
      }
    }
  }
  return { raw, manifest, diagnostics, schemaConformant };
}
