import type { PluginCatalogSection } from '@keeco/contracts';
import type { ExecutionPluginAbilityView } from '../api/types';
import { discoverContributions, uniqueEntries } from './discovery';

type Localized = string | Record<string, string>;
type ConnectionTarget = {
  provider: string;
  fields?: Record<
    string,
    {
      fixedValue?: string;
      label?: Localized;
      placeholder?: Localized;
      help?: Localized;
      link?: { label: Localized; url: string };
      stripSpaces?: boolean;
    }
  >;
};
export type ConnectionPicker = {
  action: Localized;
  note?: Localized;
  options: (ConnectionTarget & {
    heading?: Localized;
    icon?: string;
    title: Localized;
    description: Localized;
    registration?: {
      url: string;
      label: string;
      help: Localized;
      unavailable: Localized;
      guidance: Localized;
      alternative?: ConnectionTarget & { action: Localized };
    };
  })[];
};

export type CatalogDisplay = {
  operations?: Record<string, string | NonNullable<ExecutionPluginAbilityView['display']>>;
  connectionPicker?: ConnectionPicker;
  shelf?: 'linkee' | 'keeco' | 'apps' | 'community' | 'other';
  order?: number;
  sectionOverride?: PluginCatalogSection;
  displayName?: string;
  usePackageName?: boolean;
  aliases?: string[];
  packageKeys?: string[];
  collaborationOrder?: number;
  generator?: { name: string; order: number; section?: PluginCatalogSection };
  packageRedirects?: Record<string, string>;
  detailParams?: Record<string, string>;
  searchAliases?: string[];
  examples?: (string | { title: string; prompt: string })[];
  preview?: {
    title: string;
    summary: string;
    feature: string;
    openLabel: string;
    createLabel?: string;
    steps: { caption: string; title: string; body: string; footer: string; fill: string }[];
  };
  exchange?: { outbound: string; inbound: string };
  featuredName?: string;
  fallbackName?: string;
  section?: PluginCatalogSection;
};
const contributions = import.meta.glob<Record<string, CatalogDisplay>>(
  '../../../../packages/plugins/src/modules/**/catalog-display.json',
  { eager: true, import: 'default' }
);
const connectionIcons = import.meta.glob<string>(
  '../../../../packages/plugins/src/modules/*/client/assets/connections/*.{png,svg}',
  { eager: true, import: 'default', query: '?url' }
);
export function connectionIcon(asset?: string) {
  if (!asset) return;
  const [owner, file] = asset.split('/');
  return connectionIcons[
    `../../../../packages/plugins/src/modules/${owner}/client/assets/connections/${file}`
  ];
}
const displays = uniqueEntries(
  'catalog.display',
  Object.values(contributions).flatMap((item) => Object.entries(item))
);

const defaults = discoverContributions<Record<string, CatalogDisplay>>(
  'catalog.displayDefaults',
  import.meta.glob(
    '../../../../packages/plugins/src/modules/**/client/contributions/catalog.displayDefaults.ts',
    { eager: true, import: 'default' }
  )
);
for (const [key, base] of uniqueEntries(
  'catalog.displayDefaults',
  defaults.flatMap((provider) => Object.entries(provider))
))
  displays.set(key, { ...base, ...displays.get(key) });

const entries = [...displays];
const aliases = uniqueEntries(
  'catalog.alias',
  entries.flatMap(([key, display]) => (display.aliases ?? []).map((alias) => [alias, key] as const))
);
const packageNames = uniqueEntries(
  'catalog.packageName',
  entries.flatMap(([, display]) =>
    (display.packageKeys ?? []).map((key) => [key, display.displayName] as const)
  )
);
const redirects = uniqueEntries(
  'catalog.redirect',
  entries.flatMap(([, display]) => Object.entries(display.packageRedirects ?? {}))
);
const generators = uniqueEntries(
  'catalog.generator',
  entries.flatMap(([, { generator }]) => (generator ? [[generator.name, generator] as const] : []))
);

export const bundledCatalogDisplay = (key: string | undefined) =>
  key ? displays.get(key) : undefined;
export const catalogKey = (key: string) => aliases.get(key) ?? key;
export const catalogGenerator = (name: string | undefined) =>
  name ? generators.get(name) : undefined;
export const catalogPackageName = (key: string) => packageNames.get(key);
export const catalogRedirect = (key: string) => redirects.get(key);

type LegacyPurpose = 'integrations' | 'content' | 'tasks' | 'agents' | 'platform';
const purposes = discoverContributions<(key: string) => LegacyPurpose | undefined>(
  'catalog.legacyPurpose',
  import.meta.glob(
    '../../../../packages/plugins/src/modules/**/client/contributions/catalog.legacyPurpose.ts',
    { eager: true, import: 'default' }
  )
);
export function legacyCatalogPurpose(key: string) {
  for (const lookup of purposes) {
    const purpose = lookup(key);
    if (purpose) return purpose;
  }
}
