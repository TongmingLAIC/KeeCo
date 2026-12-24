import { readFileSync } from 'node:fs';
import {
  localizedAsset,
  localizedAssetTags,
  parseResourceIcon,
  pluginDeclarationDisplay,
  tagListForLanguage,
  type PluginCatalogTags
} from '@keeco/contracts';
import { parseManifest, type ManifestResource } from '@keeco/imports/manifest';
import { manifestResourceDisplay } from '@keeco/imports/manifest-assembly';
import { hostBundles } from './host-bundles.generated.js';

/** Catalog copy of one Cordis entry, as its owning keeco.yaml declares it. */
export interface CatalogCopy {
  name: string;
  summary: string;
  tags: string[];
  icon?: string;
  at: boolean;
  /** English name and summary, when the manifest declares them. */
  english?: readonly [string, string];
  /** English tag labels in the same order as `tags`, when the manifest declares them. */
  englishTags?: readonly string[];
}

type Translations = Record<string, Record<string, string | undefined>> | undefined;
function englishCopy(name = '', summary = ''): Pick<CatalogCopy, 'english'> | undefined {
  return name && summary ? { english: [name, summary] } : undefined;
}
function tagLabels(tags: PluginCatalogTags | undefined, language: string): string[] {
  if (!tags) return [];
  return Array.isArray(tags)
    ? tags.map((tag) => tag[language as 'zh-CN' | 'en'])
    : tagListForLanguage(tags, language);
}
function englishTags(labels: string[]): Pick<CatalogCopy, 'englishTags'> | undefined {
  return labels.length && labels.every(Boolean) ? { englishTags: labels } : undefined;
}

/** Shipped Bundles keep their copy in the sealed release, so the catalog never
 * reads a source manifest that could differ from what a host installed. */
export const bundleEntryCatalog = new Map<string, CatalogCopy>();
/** The package that ships each Bundle entry. */
export const bundleEntryPackages = new Map<string, string>();
for (const { supply, entries } of Object.values(hostBundles)) {
  for (const entry of entries) bundleEntryPackages.set(String(entry.id), supply.packageKey);
  const display = pluginDeclarationDisplay(supply);
  if (!display) continue;
  const english = (display.i18n?.translations as Translations)?.en;
  const copy: CatalogCopy = {
    name: display.name,
    summary: display.summary,
    at: supply.manifestIndex?.at === true,
    tags: tagLabels(display.localizedTags, 'zh-CN'),
    ...(englishTags(tagLabels(display.localizedTags, 'en')) ?? {}),
    ...(englishCopy(english?.name, english?.summary) ?? {})
  };
  for (const entry of entries) bundleEntryCatalog.set(String(entry.id), copy);
}

/** Modules the platform profile mounts without a Bundle. A Plugin document is named
 * after the catalog key of the entry it describes and owns its further documents
 * through spec.contains. Skill and MCP documents in the same file are members, not entries. */
const modules = [
  'authoring',
  'automation',
  'browser',
  'coding',
  'computer',
  'connections',
  'connectors',
  'conversion',
  'credentials',
  'external-agents',
  'files',
  'interactions',
  'knowledge',
  'model-routing',
  'skills',
  'speech',
  'websearch',
  'workflows'
] as const;
const packageRoot = new URL('./', import.meta.resolve('@keeco/plugins/package.json'));
const manifests = [
  ...modules.map((module) => new URL(`src/modules/${module}/keeco.yaml`, packageRoot)),
  // Services of the host and of the execution core that no module of their own declares.
  new URL('src/composition/profiles/keeco.yaml', packageRoot)
];
/** Catalog keys of entries whose copy is the root document of a manifest named otherwise. */
const aliases = [
  // The KeeCoMem entry presents LinkeeMem's own manifest.
  ['memory', 'src/modules/memory/keeco.yaml']
] as const;

function copyOf({ metadata, spec }: ManifestResource, url: URL): CatalogCopy {
  const display = manifestResourceDisplay(metadata);
  const english = localizedAsset(display, 'en');
  const ref = parseResourceIcon(display.icon);
  const icon =
    ref &&
    ('src' in ref
      ? ref.src
      : `data:${ref.mediaType};base64,${readFileSync(new URL(ref.path, url)).toString('base64')}`);
  return {
    name: display.name,
    summary: display.description,
    at: spec.at === true,
    tags: localizedAssetTags(display, 'zh-CN').map((tag) => tag.label),
    ...(icon ? { icon } : {}),
    ...(englishTags(localizedAssetTags(display, 'en').map((tag) => tag.label)) ?? {}),
    ...(englishCopy(english.name, english.description) ?? {})
  };
}

export const moduleCatalog = new Map<string, CatalogCopy>();
for (const url of manifests) {
  const { resources } = parseManifest(readFileSync(url, 'utf8'));
  for (const resource of resources.values())
    if (resource.kind === 'Plugin')
      moduleCatalog.set(resource.metadata.name, copyOf(resource, url));
}
for (const [key, path] of aliases) {
  const url = new URL(path, packageRoot);
  const manifest = parseManifest(readFileSync(url, 'utf8'));
  moduleCatalog.set(key, copyOf(manifest.resources.get(manifest.root)!, url));
}
