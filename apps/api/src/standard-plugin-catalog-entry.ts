import { createHash } from 'node:crypto';
import {
  capabilityOrigin,
  documentAssetLocalization,
  localizedAssetField,
  localizedAssetTags,
  pluginCatalogTags,
  pluginComponentPresentation,
  pluginDeclarationDisplay,
  pluginDocumentationFiles,
  pluginReleaseIcons,
  releasePluginDocumentDeclarations,
  releasePluginReferences,
  storedBuiltinPackageName,
  type CapabilityOrigin,
  type PluginReference
} from '@keeco/contracts';
import { parseAgentSkill } from '@keeco/imports';
import type { StandardPackageSupply, StandardRevision } from '@keeco/plugin-platform';
import { shippedBundleIcon } from '@keeco/plugins/composition';
import details, { type CatalogDetails } from '@keeco/plugins/composition/bindings/catalog.details';
import { z } from 'zod';
import type { HostBundle } from './builtin-bundles.js';
import { bundledPluginDocumentation } from './bundled-plugin-documentation.js';
import { bundledPluginMetadata } from './bundled-plugin-metadata.js';
import { bundledPluginEnglish } from './bundled-plugin-translations.js';
import { isShippedSessionCommand, shippedSessionCommand } from './session-command-plugins.js';

const catalog = new Map<string, CatalogDetails>();
const sealedComponents = new Map<string, string>();
for (const value of (details as readonly CatalogDetails[][]).flat()) {
  if (catalog.has(value.packageKey)) throw new Error('Duplicate catalog entry ' + value.packageKey);
  if (value.sealedAliases)
    for (const key of value.sealedAliases.packages) {
      if (sealedComponents.has(key)) throw Error('Ambiguous historical package key ' + key);
      sealedComponents.set(key, value.sealedAliases.component);
    }
  catalog.set(value.packageKey, value);
}

export function sealedComponent(packageKey?: string) {
  return packageKey && sealedComponents.get(packageKey);
}

export function catalogDetails(packageKey: string) {
  return catalog.get(packageKey);
}

export function catalogHidden(packageKey: string) {
  return catalog.get(storedBuiltinPackageName(packageKey))?.hidden === true;
}

function bundledContents(
  files: StandardPackageSupply['files'],
  components: StandardPackageSupply['components'],
  icons: Record<string, string>,
  references: Record<string, PluginReference[]>,
  preset?: CatalogDetails['contents'],
  declaredSkills?: string[]
) {
  if (preset && !declaredSkills) return { ...preset, skills: [...preset.skills] };
  const descriptors = new Map(
    components.filter((c) => c.kind === 'agent-skill').map((c) => [c.name, c.descriptor])
  );
  const skills = files.flatMap((file) => {
    const key = /^skills\/([^/]+)\/SKILL\.md$/.exec(file.path)?.[1];
    if (!key || (declaredSkills && !declaredSkills.includes(key))) return [];
    try {
      const parsed = parseAgentSkill(file.content, key);
      const descriptor = descriptors.get(key);
      const { displayName, ...presentation } = pluginComponentPresentation(key, {
        display: descriptor?.display ?? parsed.metadata,
        metadata: parsed.metadata
      });
      return [
        {
          key: declaredSkills ? 'skill:' + key : key,
          ...(declaredSkills ? { slug: key } : {}),
          name: displayName,
          ...(icons['skill:' + key] ? { icon: icons['skill:' + key]! } : {}),
          ...(references['skill:' + key] ? { references: references['skill:' + key]! } : {}),
          ...presentation,
          instruction: parsed.body,
          linkComponent: 'skill:' + key
        }
      ];
    } catch {
      // A documentation file with the same name need not be an Agent Skill.
      return [];
    }
  });
  if (preset) return { ...preset, skills: [...preset.skills, ...skills] };
  return skills.length ? { skills, tools: [], templateLibrary: undefined } : undefined;
}

const localizedFeatureText = z.object({
  'zh-CN': z.string().min(1).max(4096),
  en: z.string().min(1).max(4096)
});
const featureDeclaration = z
  .array(
    z.object({
      key: z.string().min(1).max(2048),
      name: localizedFeatureText,
      summary: localizedFeatureText
    })
  )
  .max(256);

// npm Bundles and Agent Plugins both carry their author-supplied tags in keywords.
export function pluginPackageTags(manifest: Record<string, unknown>): string[] {
  const keywords = manifest['keywords'];
  if (!Array.isArray(keywords)) return [];
  return [
    ...new Set(
      keywords.flatMap((keyword) =>
        typeof keyword === 'string' && keyword.trim() ? [keyword.trim()] : []
      )
    )
  ];
}

const catalogEntryCache = new Map<string, ReturnType<typeof buildStandardPluginCatalogEntry>>();
const catalogEntryCacheLimit = 256;

/** Display public manifest fields for the exact release, with origin from host records. */
export function standardPluginCatalogEntry(
  revision: Pick<
    StandardPackageSupply,
    'packageKey' | 'digest' | 'originalManifest' | 'components'
  > &
    Partial<Pick<StandardRevision, 'acquisition' | 'assets' | 'packageId' | 'manifestIndex'>>,
  bundles: readonly HostBundle[],
  shippedPackage?: StandardPackageSupply
): ReturnType<typeof buildStandardPluginCatalogEntry> {
  const matches = (supply: StandardPackageSupply) =>
    supply.packageKey === revision.packageKey && supply.digest === revision.digest;
  const host = bundles.find((bundle) => matches(bundle.supply));
  const shipped =
    catalogDetails(revision.packageKey)?.archive?.(revision, shippedPackage) ??
    (!host && shippedPackage && matches(shippedPackage) ? shippedPackage : undefined);
  // Earlier built-in releases predate the acquisition record. An import with a
  // recorded channel keeps its origin unless it is itself a shipped release.
  const origin = capabilityOrigin({
    acquisition: revision.acquisition,
    shipped:
      !!host ||
      !!shippedSessionCommand(revision) ||
      catalogDetails(revision.packageKey)?.shipped?.(revision.digest) === true ||
      !!shipped ||
      (!revision.acquisition &&
        (shippedPackage?.packageKey === revision.packageKey ||
          bundles.some(
            (bundle) =>
              storedBuiltinPackageName(bundle.supply.packageKey) ===
              storedBuiltinPackageName(revision.packageKey)
          ) ||
          isShippedSessionCommand(revision.packageKey)))
  });
  const rawKey = JSON.stringify([
    revision.packageKey,
    revision.digest,
    origin,
    revision.packageId ?? '',
    revision.manifestIndex ?? null,
    revision.originalManifest,
    revision.components,
    (revision.assets ?? []).map((asset) => [
      asset.path,
      asset.artifactId,
      asset.digest,
      asset.sizeBytes
    ]),
    host
      ? [
          host.supply.packageKey,
          host.supply.digest,
          host.hostRequirement ?? '',
          host.entries.map((entry) => String(entry.id)),
          host.supply.files.map((file) => [file.path, file.digest])
        ]
      : null,
    shipped
      ? [shipped.packageKey, shipped.digest, shipped.files.map((file) => [file.path, file.digest])]
      : null
  ]);
  if (rawKey.length > 512 * 1024)
    return structuredClone(buildStandardPluginCatalogEntry(revision, bundles, origin, shipped));
  const key = createHash('sha256').update(rawKey).digest('hex');
  const cached = catalogEntryCache.get(key);
  if (cached) return structuredClone(cached);
  const entry = buildStandardPluginCatalogEntry(revision, bundles, origin, shipped);
  if (catalogEntryCache.size >= catalogEntryCacheLimit) {
    const oldest = catalogEntryCache.keys().next().value;
    if (oldest !== undefined) catalogEntryCache.delete(oldest);
  }
  catalogEntryCache.set(key, entry);
  return structuredClone(entry);
}

/** Revisions are immutable per digest, so a published entry can be shared between reads. */
function buildStandardPluginCatalogEntry(
  revision: Pick<
    StandardPackageSupply,
    'packageKey' | 'digest' | 'originalManifest' | 'components'
  > &
    Partial<Pick<StandardRevision, 'assets' | 'packageId' | 'manifestIndex'>>,
  bundles: readonly HostBundle[],
  origin: CapabilityOrigin,
  shippedPackage?: StandardPackageSupply
) {
  const matches = (supply: StandardPackageSupply) =>
    supply.packageKey === revision.packageKey && supply.digest === revision.digest;
  const host = bundles.find((bundle) => matches(bundle.supply));
  const projection = catalogDetails(revision.packageKey);
  const hostDetails = host && projection;
  const command = shippedSessionCommand(revision);
  const hostKey = host?.supply.packageKey.replace(/^@keeco\/plugins\//, '');
  const files =
    host?.supply.files ??
    (shippedPackage && matches(shippedPackage) ? shippedPackage.files : undefined);
  const manifest = revision.originalManifest;
  const declaration = revision.components.some((part) => part.kind === 'bundle-host')
    ? pluginDeclarationDisplay(revision)
    : undefined;
  const icons = pluginReleaseIcons(revision, files);
  const references = releasePluginReferences(revision);
  const archivedSupply = catalogDetails(revision.packageKey)?.archive?.(revision, shippedPackage);
  const rootReferences =
    references.root ?? (archivedSupply && releasePluginReferences(archivedSupply).root);
  // The product mark follows the running host bundle. An older installed release
  // keeps its own files, while home and the catalog show the current artwork.
  const icon =
    (origin === 'builtin'
      ? shippedBundleIcon(storedBuiltinPackageName(revision.packageKey))
      : undefined) ??
    (archivedSupply ? pluginReleaseIcons(archivedSupply, archivedSupply.files).root : icons.root) ??
    command?.icon;
  const declaredDocuments = files && releasePluginDocumentDeclarations(revision).root;
  const documentationFiles = declaredDocuments?.length
    ? files &&
      pluginDocumentationFiles(declaredDocuments, (path) => {
        const file = files.find((item) => item.path === path);
        return file && { content: file.content, digest: file.digest };
      })
    : hostDetails?.bundledDocumentation && hostKey
      ? bundledPluginDocumentation(hostKey)
      : undefined;
  const contents =
    files &&
    bundledContents(
      files,
      revision.components,
      icons,
      references,
      hostDetails?.contents,
      declaration?.declaredSkills ??
        (revision.manifestIndex
          ? revision.components
              .filter((part) => part.kind === 'agent-skill')
              .map((part) => part.name)
          : undefined)
    );
  const localized = documentAssetLocalization(archivedSupply?.originalManifest ?? manifest);
  // A session command declares its tags in its keeco.yaml, beside its catalog copy.
  const catalogTags = command
    ? {
        localizedTags: {
          'zh-CN': localizedAssetTags(command, 'zh-CN').map((tag) => tag.label),
          en: localizedAssetTags(command, 'en').map((tag) => tag.label)
        }
      }
    : pluginCatalogTags(localized);
  // Keep pinned package contents and component identifiers intact when presenting older receipts.
  const displayText = (text: string) => projection?.displayText?.(revision.digest, text) ?? text;
  const tags = pluginPackageTags(manifest).map(displayText);
  const metadata = manifest['keeco'];
  const generatedBy =
    metadata &&
    typeof metadata === 'object' &&
    'generatedBy' in metadata &&
    typeof metadata.generatedBy === 'string'
      ? metadata.generatedBy
      : undefined;
  const author = manifest['author'];
  const publisher =
    host || command
      ? 'KeeCo'
      : typeof author === 'string'
        ? author
        : author &&
            typeof author === 'object' &&
            'name' in author &&
            typeof author.name === 'string'
          ? author.name
          : undefined;
  const bundledFeatures = (host?.entries ?? []).flatMap((entry) => {
    const key = String(entry.id).replace(/^keeco-/, '');
    const meta = bundledPluginMetadata.get(key);
    if (!meta) return [];
    const english = bundledPluginEnglish[key];
    return [
      {
        key,
        name: { 'zh-CN': meta.name, en: english?.[0] ?? meta.name },
        summary: { 'zh-CN': meta.summary, en: english?.[1] ?? meta.summary }
      }
    ];
  });
  const declaredFeatures =
    !host &&
    generatedBy === 'Klein' &&
    metadata &&
    typeof metadata === 'object' &&
    'features' in metadata
      ? featureDeclaration.safeParse(metadata.features)
      : undefined;
  const features = declaredFeatures?.success ? declaredFeatures.data : bundledFeatures;
  const field = (name: string, fallback = '') =>
    Object.fromEntries(
      ['zh-CN', 'en'].map((lang) => [
        lang,
        localizedAssetField(command ?? localized, name, lang, fallback)
      ])
    );
  const packageLabel = hostDetails?.featuredTitle ? features[0]?.name['zh-CN'] : undefined;
  const declared = manifest['description'];
  const hostTitle =
    packageLabel ?? (typeof declared === 'string' ? declared : features[0]?.name['zh-CN']);
  const importedName = field('name', revision.packageKey);
  // Quick-added MCPs store the owner's label in description and use an opaque package key.
  const customConnector =
    /^custom-mcp-[a-f0-9]{40}$/.test(revision.packageKey) &&
    revision.components.length === 1 &&
    revision.components[0]?.kind === 'mcp-server';
  const labelOnly =
    !host &&
    importedName['zh-CN'] === revision.packageKey &&
    typeof declared === 'string' &&
    declared.trim().length > 0 &&
    (customConnector ||
      (declared.length <= 12 && revision.components.some((c) => c.kind === 'bundle-host')));
  const catalogName = host
    ? { 'zh-CN': hostTitle ?? hostKey, en: features[0]?.name.en ?? hostKey }
    : labelOnly
      ? declared
      : importedName;
  const catalogSummary = bundledFeatures[0]?.summary ?? (labelOnly ? '' : field('description'));
  // A declaration carries scalar text beside its translations. Clients choose a
  // language from one localized value, so the translated text must not stay behind.
  const translatedDeclaration = (
    name: 'name' | 'summary'
  ): typeof catalogName | { 'zh-CN': string; en: string } =>
    !declaration
      ? name === 'name'
        ? catalogName
        : catalogSummary
      : declaration.i18n
        ? {
            'zh-CN': localizedAssetField(declaration, name, 'zh-CN'),
            en: localizedAssetField(declaration, name, 'en')
          }
        : declaration[name];
  return {
    ...(icon ? { icon } : {}),
    ...(rootReferences ? { references: rootReferences } : {}),
    ...(tags.length ? { tags } : {}),
    ...catalogTags,
    ...(generatedBy ? { generatedBy } : {}),
    ...(contents ? { contents } : {}),
    ...(documentationFiles?.length ? { documentationFiles } : {}),
    ...(hostKey ? { hostKey } : {}),
    ...(hostDetails?.externalAgentProvider
      ? { externalAgentProvider: hostDetails.externalAgentProvider }
      : {}),
    ...(host?.hostRequirement ? { hostRequirement: host.hostRequirement } : {}),
    ...(command ? { command: command.command } : {}),
    ...(publisher ? { publisher } : {}),
    origin,
    features,
    ...declaration,
    name: translatedDeclaration('name'),
    summary: translatedDeclaration('summary'),
    ...(!(declaration && 'developer' in declaration && declaration.developer) && publisher
      ? { developer: publisher }
      : {}),
    components: revision.components.map(({ id, name, kind, descriptor, assetPaths }) => {
      if (kind === 'manifest-member' && typeof descriptor.resourceKind === 'string')
        return {
          id,
          name,
          kind: descriptor.resourceKind.toLowerCase(),
          ...pluginComponentPresentation(name, descriptor, displayText)
        };
      if (kind !== 'agent-skill' && kind !== 'mcp-server') return { id, name, kind };
      const path = `skills/${name}/SKILL.md`;
      const asset =
        kind === 'agent-skill' &&
        assetPaths.includes(path) &&
        revision.assets?.find((file) => file.path === path);
      return {
        id,
        kind,
        name,
        ...pluginComponentPresentation(name, descriptor, displayText),
        ...(icons[id] ? { icon: icons[id] } : {}),
        ...(references[id] ? { references: references[id] } : {}),
        ...(asset ? { documentArtifactId: asset.artifactId } : {})
      };
    })
  };
}
