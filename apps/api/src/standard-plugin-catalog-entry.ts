import { createHash } from 'node:crypto';
import {
  capabilityOrigin,
  hostedSkillPresentation,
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
import { officeManagement, officeSkillDefinitions, OPERATIONS } from '@keeco/plugins/documents';
import { meetingSkillDefinitions } from '@keeco/plugins/meeting';
import { shippedBundleIcon } from '@keeco/plugins/composition';
import { externalAgentPlugins } from '@keeco/plugins/external-agents';
import {
  archivedLinkeeMemCatalogSupply,
  isShippedLinkeeMemDigest,
  previousLinkeeMemDigest
} from '@keeco/plugins/memory/host/offer';
import { z } from 'zod';
import type { HostBundle } from './builtin-bundles.js';
import { bundledPluginDocumentation } from './bundled-plugin-documentation.js';
import { bundledPluginMetadata } from './bundled-plugin-metadata.js';
import { bundledPluginEnglish } from './bundled-plugin-translations.js';
import { isShippedSessionCommand, shippedSessionCommand } from './session-command-plugins.js';
import { creationPackage } from './keeco-creation-materials.js';

function skillPresentation(
  skill: (typeof officeSkillDefinitions)[number] | (typeof meetingSkillDefinitions)[number]
) {
  return { ...hostedSkillPresentation(skill), instruction: skill.instruction };
}
const officeContents = {
  tools: OPERATIONS,
  skills: officeSkillDefinitions.map(skillPresentation),
  templateLibrary: officeManagement.href
};
const meetingContents = {
  tools: [],
  skills: meetingSkillDefinitions.map(skillPresentation),
  templateLibrary: undefined
};

function bundledContents(
  files: StandardPackageSupply['files'],
  components: StandardPackageSupply['components'],
  icons: Record<string, string>,
  references: Record<string, PluginReference[]>,
  hostKey?: string,
  declaredSkills?: string[]
) {
  const preset =
    hostKey === 'documents' ? officeContents : hostKey === 'meeting' ? meetingContents : undefined;
  if (preset && !declaredSkills) return preset;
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
    archivedLinkeeMemCatalogSupply(revision, shippedPackage) ??
    (!host && shippedPackage && matches(shippedPackage) ? shippedPackage : undefined);
  // Earlier built-in releases predate the acquisition record. An import with a
  // recorded channel keeps its origin unless it is itself a shipped release.
  const origin = capabilityOrigin({
    acquisition: revision.acquisition,
    shipped:
      !!host ||
      !!shippedSessionCommand(revision) ||
      isShippedLinkeeMemDigest(revision.digest) ||
      shippedPackage?.packageKey === revision.packageKey ||
      (!revision.acquisition &&
        (bundles.some(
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
  const externalAgent =
    host && externalAgentPlugins.find(({ entry }) => entry.name === host.supply.packageKey);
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
  const archivedMemory = archivedLinkeeMemCatalogSupply(revision, shippedPackage);
  const rootReferences =
    references.root ?? (archivedMemory && releasePluginReferences(archivedMemory).root);
  // The product mark follows the running host bundle. An older installed release
  // keeps its own files, while home and the catalog show the current artwork.
  const icon =
    shippedBundleIcon(storedBuiltinPackageName(revision.packageKey)) ??
    (archivedMemory ? pluginReleaseIcons(archivedMemory, archivedMemory.files).root : icons.root) ??
    command?.icon;
  // Documents travel with the exact shipped release: only paths the manifest
  // declares are read, and only from the files sealed beside it. Feishu still
  // presents the guides of the shipped documentation inventory.
  const declaredDocuments = files && releasePluginDocumentDeclarations(revision).root;
  const documentationFiles = declaredDocuments?.length
    ? files &&
      pluginDocumentationFiles(declaredDocuments, (path) => {
        const file = files.find((item) => item.path === path);
        return file && { content: file.content, digest: file.digest };
      })
    : hostKey === 'feishu'
      ? bundledPluginDocumentation('feishu')
      : undefined;
  const contents =
    files &&
    bundledContents(
      files,
      revision.components,
      icons,
      references,
      hostKey,
      declaration?.declaredSkills ??
        (revision.manifestIndex
          ? revision.components
              .filter((part) => part.kind === 'agent-skill')
              .map((part) => part.name)
          : undefined)
    );
  // An archived shipped release of LinkeeMem keeps its identity and presents the
  // copy of the current offer, as it already does for its tags.
  const localized = documentAssetLocalization(archivedMemory?.originalManifest ?? manifest);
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
  const displayText = (text: string) =>
    revision.digest === previousLinkeeMemDigest ? text.replace(/Lin[kK]eeMem/g, 'LinkeeMem') : text;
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
  const packageLabel = hostKey === 'data' ? features[0]?.name['zh-CN'] : undefined;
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
    ...(externalAgent ? { externalAgentProvider: externalAgent.definition.provider } : {}),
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

/** The host owns the workbench lifecycle and its four release destinations. */
export const keecoCreationCatalogProduct = {
  entries: [{ id: 'keeco-creation', name: '@keeco/plugins/authoring' }],
  inactiveState: 'unavailable' as const,
  product: {
    ...standardPluginCatalogEntry(creationPackage, [], creationPackage),
    key: 'keeco-creation',
    packageKey: '@keeco/plugins/authoring',
    digest: creationPackage.digest,
    version: creationPackage.originalVersion,
    publisher: 'KeeCo',
    developer: 'KeeCo',
    purpose: 'agents' as const
  }
};
