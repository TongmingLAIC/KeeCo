import { bundledPluginMetadata } from './bundled-plugin-metadata.js';
import { readFileSync, existsSync } from 'node:fs';
import { createHash } from 'node:crypto';
import type { PluginDocumentationFile } from '@keeco/contracts';
const documentationKeys = JSON.parse(
  readFileSync(
    new URL('../../../packages/plugins/documentation/index.json', import.meta.url),
    'utf8'
  )
) as string[];

/** Explicit public documentation inventory, never an arbitrary filesystem browser.
 * Files are shipped with the package; current deployment docs are not historical
 * task evidence. Unknown package keys do not cause any filesystem access. */
const packages: Readonly<Record<string, string>> = {
  'agent-creator': 'agent-creator',
  'skill-creator': 'skill-creator',
  'agent-optimizer': 'agent-optimizer',
  'skill-optimizer': 'skill-optimizer'
};
const builtinSkills: Readonly<Record<string, readonly string[]>> = {
  automation: ['automation-tasks'],
  meeting: ['meeting-review', 'meeting-requirements', 'meeting-issues', 'meeting-actions'],
  coding: ['coding-requirements', 'coding-development', 'coding-git', 'coding-review']
};
const documentationCache = new Map<string, PluginDocumentationFile[]>();

export function bundledPluginDocumentation(packageKey: string): PluginDocumentationFile[] {
  if (packageKey === 'automation-skills' || packageKey === 'automation-creator')
    return bundledPluginDocumentation('automation');
  const key = /^harness\.core\.host-adapter:\d+$/.test(packageKey)
    ? 'harness.host-adapter'
    : packageKey;
  const cached = documentationCache.get(key);
  if (cached) return structuredClone(cached);
  const files = buildBundledPluginDocumentation(key);
  if (files.length > 0) documentationCache.set(key, files);
  return structuredClone(files);
}

/** Shipped documentation is static for the life of the process, so reads and digests run once. */
function buildBundledPluginDocumentation(key: string): PluginDocumentationFile[] {
  const name = Object.hasOwn(packages, key) ? packages[key] : undefined;
  const skills = Object.hasOwn(builtinSkills, key) ? builtinSkills[key] : undefined;
  const sharedGuide = !name && !skills && !documentationKeys.includes(key);
  const metadata = bundledPluginMetadata.get(key);
  if (sharedGuide && !metadata) return [];
  const base =
    key === 'automation'
      ? '../../../packages/automation/'
      : name
        ? `../../../packages/plugins/src/modules/authoring/${name}/`
        : skills
          ? `../../../packages/plugins/src/modules/${key}/`
          : `../../../packages/plugins/documentation/${sharedGuide ? 'bundled' : key}/`;
  const files = skills
    ? [
        { path: 'README.md', title: '插件说明' },
        { path: 'configuration.md', title: '配置逻辑与表单' },
        ...(key === 'meeting' ? [{ path: 'skills/README.md', title: '技能指令' }] : []),
        ...skills.map((skill) => ({ path: `skills/${skill}/SKILL.md`, title: '技能指令' }))
      ]
    : name
      ? [
          { path: 'README.md', title: '插件说明' },
          { path: `skills/${name}/SKILL.md`, title: '技能指令' },
          { path: `skills/${name}/references/workflow.md`, title: '工作流程与结果解读' },
          { path: `skills/${name}/references/limits.md`, title: '权限、预算与限制' },
          { path: 'keeco.yaml', title: '插件清单' },
          { path: 'plugin.json', title: 'Agent Plugins' },
          { path: 'configuration.md', title: '配置逻辑与表单' }
        ]
      : [
          { path: 'README.md', title: '插件说明' },
          { path: 'configuration.md', title: '配置逻辑与表单' }
        ];
  const englishBase =
    key === 'automation' ? '../../../packages/plugins/documentation/automation/' : base;
  const entries = files.flatMap((file) => {
    const englishPath = 'en/' + file.path;
    const englishUrl = new URL(englishBase + englishPath, import.meta.url);
    return [
      { ...file, documentPath: file.path, language: 'zh' as const },
      ...(existsSync(englishUrl)
        ? [{ ...file, path: englishPath, documentPath: file.path, language: 'en' as const }]
        : [])
    ];
  });
  return entries.map(({ path, title, language, documentPath }) => {
    const source = readFileSync(
      new URL((language === 'en' ? englishBase : base) + path, import.meta.url)
    );
    const bytes =
      sharedGuide && metadata
        ? Buffer.from(
            source
              .toString('utf8')
              .replace('{{name}}', metadata.name)
              .replace('{{summary}}', metadata.summary)
              .replace('{{key}}', key)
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
