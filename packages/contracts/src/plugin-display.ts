import { z } from 'zod';
import type { PluginReference } from './plugin-references.js';
import {
  assetTagLists,
  documentAssetLocalization,
  localizedAssetField,
  localizedAssetTags,
  type AssetLocalization,
  type AssetText
} from './asset-localization.js';
import type { PluginCatalogSection, PluginCatalogTags } from './plugin-capability-declaration.js';

export function pluginCatalogTags(display: AssetLocalization) {
  const lists = assetTagLists(display.i18n);
  if (lists) return { localizedTags: lists };
  const labels = (lang: string) => localizedAssetTags(display, lang).map((tag) => tag.label);
  const zh = labels('zh-CN');
  return zh.length ? { localizedTags: { 'zh-CN': zh, en: labels('en') } } : {};
}

export function hostedSkillKey(entry: string, slug: string) {
  return 'builtin.' + entry.replace(/^keeco-/, '') + '.' + slug;
}

export function hostedSkillPresentation(skill: AssetLocalization & { key: string; slug?: string }) {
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
    ...pluginCatalogTags(skill)
  };
}

/** Public catalog text and labels for one installed Skill or MCP component. */
export function pluginComponentPresentation(
  name: string,
  descriptor: Record<string, unknown>,
  summaryText = (text: string) => text
) {
  const display = documentAssetLocalization(descriptor.display);
  const metadata = documentAssetLocalization(descriptor.metadata);
  const field = (key: 'name' | 'description', language: string) =>
    localizedAssetField(display, key, language) ||
    localizedAssetField(metadata, key, language, key === 'name' ? name : '');
  return {
    displayName: { 'zh-CN': field('name', 'zh-CN'), en: field('name', 'en') },
    summary: {
      'zh-CN': summaryText(field('description', 'zh-CN')),
      en: summaryText(field('description', 'en'))
    },
    ...pluginCatalogTags(display)
  };
}

const text = z.string();
const strings = z.array(text);
type Delivery = 'builtin-static' | 'remote' | 'container-managed' | 'deploy-authorized-local';
type Origin = 'first-party' | 'third-party';
type Distribution = 'bundled' | 'enterprise' | 'community';
type Protocol = 'http' | 'mcp' | 'builtin';
type ContextKind = 'public' | 'enterprise' | 'selector' | 'execution';

// v1 permits extension strings for classifications. The catalog emits the known values below.
const product = z.strictObject({
  sourceNamespace: text,
  packageKey: text,
  name: text,
  summary: text,
  publisher: text,
  publisherOrigin: text,
  distributionSource: text,
  delivery: text,
  sceneTags: strings,
  contracts: strings,
  documentation: text.optional(),
  icon: text.optional(),
  iconAlt: text.optional()
});
const release = z.strictObject({
  sourceNamespace: text,
  releaseId: text,
  releaseDigest: text,
  version: text,
  protocol: text,
  delivery: text,
  catalogOnly: z.boolean(),
  permissionSummary: strings,
  compatibility: z.strictObject({
    hostMin: text.optional(),
    sdkMin: text.optional(),
    platforms: strings.optional()
  }),
  publishedAt: text
});
const context = z.strictObject({
  kind: text,
  admission: text.optional(),
  admissionReason: z.literal('enterprise_grant_required').optional(),
  installation: text.optional(),
  configuration: text.optional(),
  health: text.optional(),
  selected: z.boolean().optional()
});
const action = z.strictObject({
  code: text,
  executable: z.boolean(),
  blockers: strings,
  targetRef: text.optional(),
  expectedRevision: text.optional(),
  requiredInputs: strings.optional()
});

export const legacyPluginDisplaySchema = z
  .strictObject({
    schemaVersion: z.literal('tlaic.plugin.display/v1'),
    product,
    release: release.nullable(),
    context,
    actions: z.array(action)
  })
  .refine(
    (doc) =>
      (doc.release !== null && !doc.release.catalogOnly) ||
      !doc.actions.some((item) => item.code === 'install' && item.executable),
    'A catalog-only entry cannot install a plugin'
  );

type LegacyDisplay = z.infer<typeof legacyPluginDisplaySchema>;
export interface PluginCatalogDisplay {
  schemaVersion:
    | LegacyDisplay['schemaVersion']
    | 'keeco.plugin.display/v2'
    | 'keeco.plugin.display/v3'
    | 'keeco.plugin.display/v4';
  product: Omit<LegacyDisplay['product'], 'name' | 'summary'> &
    Omit<AssetLocalization, 'name' | 'summary'> & {
      name: AssetText;
      summary: AssetText;
      references?: PluginReference[];
      delivery: Delivery;
      distributionSource: Distribution;
      publisherOrigin: Origin;
    };
  release:
    | (NonNullable<LegacyDisplay['release']> & {
        protocol: Protocol;
        delivery: Delivery;
      })
    | null;
  context: LegacyDisplay['context'] & { kind: ContextKind };
  actions: LegacyDisplay['actions'];
}

/** Read-only discovery facts. The key addresses a catalog row, never an installation. */
export interface CordisInventoryEntry {
  icon?: string;
  key: string;
  section?: PluginCatalogSection;
  localizedTags?: PluginCatalogTags;
  /** Former detail links to the controlled implementation resolve to this entry. */
  implementationKey?: string;
  module: string;
  entryId?: string;
  parent?: string;
  /** Top-level catalog row for a nested plugin or a related host module. */
  rootKey?: string;
  name: string | Record<string, string>;
  summary?: string | Record<string, string>;
  state: 'loaded' | 'not-loaded' | 'other-host';
  package?: { key: string; digest: string };
}

export type PluginServiceText = string | Readonly<Record<string, string>>;

/** A shipped service contributes content and status; the client renders the controls. */
export interface PluginServicePanel {
  label: PluginServiceText;
  heading: PluginServiceText;
  installHint: PluginServiceText;
  failures: Readonly<Record<string, PluginServiceText>>;
}

export interface PluginServiceView {
  title: PluginServiceText;
  detail: PluginServiceText;
  action: 'refresh' | 'start';
  pending?: boolean;
  items: { id: string; label: PluginServiceText; value: string }[];
}
