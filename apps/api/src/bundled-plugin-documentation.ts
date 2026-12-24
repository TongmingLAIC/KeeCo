import { bundledPluginMetadata } from './bundled-plugin-metadata.js';
import { readFileSync, realpathSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import type { PluginDocumentationFile } from '@keeco/contracts';
import contributions, {
  type DocumentationEntry,
  type DocumentationGuide,
  type DocumentationRoot
} from '@keeco/plugins/composition/bindings/catalog.documentation';

const packagesRoot = realpathSync(new URL('../../../packages/', import.meta.url));
const catalogRoot = join(packagesRoot, 'plugins', 'documentation');
const catalogKeys = new Set<string>(
  JSON.parse(readFileSync(join(catalogRoot, 'index.json'), 'utf8'))
);
const catalogGuide: DocumentationGuide = {
  root: 'catalog',
  files: [
    { path: 'README.md', title: '插件说明' },
    { path: 'configuration.md', title: '配置逻辑与表单' }
  ]
};

function segment(value: string) {
  if (
    typeof value !== 'string' ||
    !/^[a-zA-Z][a-zA-Z0-9-]*(?:\.[a-zA-Z][a-zA-Z0-9-]*)*$/.test(value)
  )
    throw new Error('invalid_documentation_directory');
  return value;
}

function directory(root: DocumentationRoot, key: string) {
  segment(key);
  if (root === 'catalog') return join(catalogRoot, key);
  if (root === 'workspace') return join(packagesRoot, key);
  const modules = join(packagesRoot, 'plugins', 'src', 'modules');
  return root === 'module' ? join(modules, key) : join(modules, segment(root.module), key);
}

const entries = new Map<string, DocumentationEntry>();
const numbered = new Map<string, DocumentationEntry>();
const groups: readonly (readonly DocumentationEntry[])[] = contributions;
for (const entry of groups.flat()) {
  for (const key of [entry.key, ...(entry.aliases ?? [])]) {
    if (entries.has(segment(key))) throw new Error('duplicate_documentation_key: ' + key);
    entries.set(key, entry);
  }
  for (const prefix of entry.numberedAliases ?? []) {
    if (numbered.has(segment(prefix))) throw new Error('duplicate_documentation_prefix: ' + prefix);
    numbered.set(prefix, entry);
  }
}

function resolveEntry(key: string) {
  const instance = /^([^:]+):[0-9]+$/.exec(key);
  return instance ? numbered.get(instance[1]!) : entries.get(key);
}

const documentationCache = new Map<string, PluginDocumentationFile[]>();
const usageCache = new Map<string, PluginDocumentationFile[]>();

export function bundledPluginDocumentation(packageKey: string): PluginDocumentationFile[] {
  const entry = resolveEntry(packageKey);
  const key = entry?.key ?? packageKey;
  const cached = documentationCache.get(key);
  if (cached) return structuredClone(cached);
  const guide = entry?.guide ?? (catalogKeys.has(key) ? catalogGuide : undefined);
  const metadata = bundledPluginMetadata.get(key);
  if (!guide && !metadata) return [];
  const files = guide
    ? readDocumentation(key, guide)
    : readDocumentation('bundled', catalogGuide, { ...metadata!, key });
  if (files.length) documentationCache.set(key, files);
  return structuredClone(files);
}

/** Only guides written for the plugin user belong in session details. */
export function bundledPluginUsageDocumentation(packageKey: string): PluginDocumentationFile[] {
  const entry = resolveEntry(packageKey);
  if (!entry?.usage) return [];
  const cached = usageCache.get(entry.key);
  if (cached) return structuredClone(cached);
  const files = readDocumentation(entry.key, entry.usage);
  if (files.length) usageCache.set(entry.key, files);
  return structuredClone(files);
}

// Only declared public guides may be served. A symlink must never redirect a read outside its package.
function publicFile(base: string, path: string, english: boolean) {
  if (
    !/^(?:README\.md|configuration\.md|usage\.md|keeco\.yaml|plugin\.json|docs\/[a-z0-9-]+\.md|skills\/(?:README\.md|[a-z0-9-]+\/(?:SKILL\.md|references\/[a-z0-9-]+\.md)))$/.test(
      path
    )
  )
    throw new Error('invalid_documentation_file');
  const file = join(base, english ? 'en' : '', path);
  const stat = statSync(file, { throwIfNoEntry: false });
  if (english && !stat) return;
  if (!stat?.isFile() || realpathSync(file) !== file) throw new Error('invalid_documentation_file');
  if (stat.size > 128 * 1024) throw new Error('bundled_plugin_documentation_too_large');
  return file;
}

function readDocumentation(
  key: string,
  guide: DocumentationGuide,
  template?: { key: string; name: string; summary: string }
): PluginDocumentationFile[] {
  const base = directory(guide.root, key);
  const englishBase = directory(guide.englishRoot ?? guide.root, key);
  const files = guide.files.flatMap(({ path, title }) => {
    const original = publicFile(base, path, false)!;
    const english = publicFile(englishBase, path, true);
    return [
      { path, title, documentPath: path, language: 'zh' as const, file: original },
      ...(english
        ? [
            {
              path: 'en/' + path,
              title,
              documentPath: path,
              language: 'en' as const,
              file: english
            }
          ]
        : [])
    ];
  });
  return files.map(({ path, title, language, documentPath, file }) => {
    const source = readFileSync(file);
    const bytes = template
      ? Buffer.from(
          source
            .toString('utf8')
            .replace('{{name}}', template.name)
            .replace('{{summary}}', template.summary)
            .replace('{{key}}', template.key)
        )
      : source;
    if (bytes.byteLength > 128 * 1024) throw new Error('bundled_plugin_documentation_too_large');
    return {
      path,
      language,
      documentPath,
      title,
      i18n: {
        defaultLocale: 'zh-CN',
        translations: {
          'zh-CN': { title },
          en: {
            title:
              (
                {
                  插件说明: 'Overview',
                  使用说明: 'User guide',
                  任务设置: 'Task settings',
                  技能指令: 'Skill instructions',
                  工作流程与结果解读: 'Workflow and results',
                  '权限、预算与限制': 'Permissions, budgets and limits',
                  插件清单: 'Plugin manifest',
                  配置逻辑与表单: 'Configuration'
                } as Record<string, string>
              )[title] ?? title
          }
        }
      },
      content: bytes.toString('utf8'),
      digest: `sha256:${createHash('sha256').update(bytes).digest('hex')}`
    };
  });
}
