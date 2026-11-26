import { createHash } from 'node:crypto';
import {
  documentAssetLocalization,
  localizedAssetField,
  pluginCatalogTags,
  pluginComponentPresentation,
  pluginDeclarationDisplay,
  pluginReleaseIcons,
  releasePluginReferences,
  type PluginReference
} from '@keeco/contracts';
import { parseAgentSkill } from '@keeco/imports';
import type { StandardPackageSupply, StandardRevision } from '@keeco/plugin-platform';
import { officeManagement, officeSkillDefinitions, OPERATIONS } from '@keeco/plugins/documents';
import { meetingSkillDefinitions } from '@keeco/plugins/meeting';
import { externalAgentPlugins } from '@keeco/plugins/external-agents';
import {
  archivedLinkeeMemCatalogSupply,
  previousLinkeeMemDigest
} from '@keeco/plugins/memory/host/offer';
import { z } from 'zod';
import type { HostBundle } from './builtin-bundles.js';
import { bundledPluginDocumentation } from './bundled-plugin-documentation.js';
import { bundledPluginMetadata } from './bundled-plugin-metadata.js';
import { bundledPluginEnglish } from './bundled-plugin-translations.js';
import { shippedSessionCommand } from './session-command-plugins.js';

function skillPresentation(
  skill: (typeof officeSkillDefinitions)[number] | (typeof meetingSkillDefinitions)[number]
) {
  const field = (name: string) =>
    Object.fromEntries(
      ['zh-CN', 'en'].map((lang) => [lang, localizedAssetField(skill, name, lang)])
    );
  return {
    key: skill.key,
    linkComponent: skill.key,
    slug: skill.slug,
    name: field('name'),
    summary: field('description'),
    ...pluginCatalogTags(skill),
    instruction: skill.instruction
  };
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

/** Display only public manifest fields. A package name alone never identifies a shipped plugin. */
export function standardPluginCatalogEntry(
  revision: Pick<
    StandardPackageSupply,
    'packageKey' | 'digest' | 'originalManifest' | 'components'
  > &
    Partial<Pick<StandardRevision, 'assets' | 'packageId' | 'manifestIndex'>>,
  bundles: readonly HostBundle[],
  shippedPackage?: StandardPackageSupply
): ReturnType<typeof buildStandardPluginCatalogEntry> {
  const matches = (supply: StandardPackageSupply) =>
    supply.packageKey === revision.packageKey && supply.digest === revision.digest;
  const host = bundles.find((bundle) => matches(bundle.supply));
  const shipped = !host && shippedPackage && matches(shippedPackage) ? shippedPackage : undefined;
  const rawKey = JSON.stringify([
    revision.packageKey,
    revision.digest,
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
    return structuredClone(buildStandardPluginCatalogEntry(revision, bundles, shippedPackage));
  const key = createHash('sha256').update(rawKey).digest('hex');
  const cached = catalogEntryCache.get(key);
  if (cached) return structuredClone(cached);
  const entry = buildStandardPluginCatalogEntry(revision, bundles, shippedPackage);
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
  shippedPackage?: StandardPackageSupply
) {
  const matches = (supply: StandardPackageSupply) =>
    supply.packageKey === revision.packageKey && supply.digest === revision.digest;
  const host = bundles.find((bundle) => matches(bundle.supply));
  const externalAgent =
    host && externalAgentPlugins.find(({ entry }) => entry.name === host.supply.packageKey);
  const command = shippedSessionCommand(revision.packageKey, revision.digest);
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
  const archivedMemory = archivedLinkeeMemCatalogSupply(revision);
  const rootReferences =
    references.root ?? (archivedMemory && releasePluginReferences(archivedMemory).root);
  const icon = icons.root ?? command?.icon;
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
  const localized = documentAssetLocalization(manifest);
  const catalogTags = pluginCatalogTags(
    archivedMemory ? documentAssetLocalization(archivedMemory.originalManifest) : localized
  );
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
        displayText(localizedAssetField(command ?? localized, name, lang, fallback))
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
  return {
    ...(icon ? { icon } : {}),
    ...(rootReferences ? { references: rootReferences } : {}),
    ...(tags.length ? { tags } : {}),
    ...catalogTags,
    ...(generatedBy ? { generatedBy } : {}),
    ...(contents ? { contents } : {}),
    ...(hostKey === 'feishu' ? { documentationFiles: bundledPluginDocumentation('feishu') } : {}),
    ...(hostKey === 'klein' || hostKey === 'appweave'
      ? {
          documentationFiles: host!.supply.files
            .filter(
              (file) =>
                file.path ===
                (hostKey === 'klein' ? 'skills/klein-compile/SKILL.md' : 'guides/appweave.md')
            )
            .map((file) => ({
              path: file.path,
              title: hostKey === 'klein' ? '编译和安装网站插件' : '织语使用指南',
              content: new TextDecoder().decode(file.content),
              digest: file.digest
            }))
        }
      : {}),
    ...(hostKey ? { hostKey } : {}),
    ...(externalAgent ? { externalAgentProvider: externalAgent.definition.provider } : {}),
    ...(host?.hostRequirement ? { hostRequirement: host.hostRequirement } : {}),
    ...(command ? { command: command.command } : {}),
    ...(publisher ? { publisher } : {}),
    name: host
      ? { 'zh-CN': hostTitle ?? hostKey, en: features[0]?.name.en ?? hostKey }
      : labelOnly
        ? declared
        : importedName,
    summary: bundledFeatures[0]?.summary ?? (labelOnly ? '' : field('description')),
    features,
    ...declaration,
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
