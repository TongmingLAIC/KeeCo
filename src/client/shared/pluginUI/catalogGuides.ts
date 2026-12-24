import type { LucideIcon } from 'lucide-react';
import { discoverContributions, uniqueEntries } from './discovery';
export interface GuideItem {
  title: string;
  description: string;
  operations?: string;
  preview?: string;
}

export interface PluginGuide {
  key: string;
  section: string;
  name: string;
  summary: string;
  about: string;
  category: string;
  platform: string;
  publisher?: string;
  parent?: string;
  features: GuideItem[];
  count?: number;
  functions?: GuideItem[];
  skills?: GuideItem[];
  mcp?: GuideItem[];
  scope: string;
  permission: string;
  access: string;
  example: GuideItem;
  steps?: string[];
}

export interface CatalogGuideContribution {
  sections?: { key: string; label: string; description: string }[];
  marks?: Record<string, string>;
  features?: Record<string, LucideIcon[]>;
  load?: () => Promise<PluginGuide[]>;
}
const sources = discoverContributions<CatalogGuideContribution>(
  'catalog.guide',
  import.meta.glob(
    '../../../../packages/plugins/src/modules/**/client/contributions/catalog.guide.ts',
    { eager: true, import: 'default' }
  )
);
export const guideSections = [
  ...uniqueEntries(
    'catalog.guide.sections',
    sources.flatMap((source) =>
      (source.sections ?? []).map((section) => [section.key, section] as const)
    )
  ).values()
];
export const guideMarks = uniqueEntries(
  'catalog.guide.marks',
  sources.flatMap((source) => Object.entries(source.marks ?? {}))
);
export const guideFeatureIcons = uniqueEntries(
  'catalog.guide.features',
  sources.flatMap((source) => Object.entries(source.features ?? {}))
);
export async function loadPluginGuides() {
  const groups = await Promise.all(sources.map((source) => source.load?.() ?? []));
  return [
    ...uniqueEntries(
      'catalog.guide',
      groups.flat().map((guide) => [guide.key, guide] as const)
    ).values()
  ];
}
