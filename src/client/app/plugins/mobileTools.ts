import {
  contributionEntries,
  discoverContributions,
  uniqueEntries
} from '@keeco/shared/pluginUI/discovery';
import type { MobileTool, MobileBanner } from '@keeco/shared/pluginUI/mobileTools';

const tools = discoverContributions<readonly MobileTool[]>(
  'mobile.tools',
  import.meta.glob(
    '../../../../packages/plugins/src/modules/**/client/contributions/mobile.tools.ts',
    { eager: true, import: 'default' }
  )
).flat();
export const mobileTools = [
  ...uniqueEntries(
    'mobile.tools',
    tools.map((tool) => [tool.id, tool] as const)
  ).values()
];
export const mobileBanners = contributionEntries<MobileBanner>(
  'mobile.banner',
  import.meta.glob(
    '../../../../packages/plugins/src/modules/**/client/contributions/mobile.banner.ts',
    { eager: true, import: 'default' }
  )
);
