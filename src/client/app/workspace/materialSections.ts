import { Folder, Monitor, Star } from 'lucide-react';
import { contributionEntries, uniqueEntries } from '@keeco/shared/pluginUI/discovery';
import { filePanels } from '@keeco/shared/pluginUI/filePanels';
import type { FilePanel, ResourceSection } from '@keeco/shared/pluginUI/resourceNavigation';

export const localFilesHref = '/files?section=local';

const directories = [
  { key: 'self', label: '产物', href: '/files?section=self', icon: Folder },
  { key: 'local', label: '此电脑', href: localFilesHref, icon: Monitor }
];
const panelsByKey = uniqueEntries<FilePanel | undefined>('route.filePanel', [
  ...directories.map(({ key }) => [key, undefined] as const),
  ['all', undefined],
  ...filePanels.map(({ panel }) => [panel.key, panel] as const)
]);
export const filePanel = (key: string) => panelsByKey.get(key);

function panelSections(directoryTab: boolean) {
  return filePanels
    .filter(({ panel }) => Boolean(panel.directoryTab) === directoryTab)
    .map(({ order, href, panel: { key, label, icon, mobileLabel } }) => ({
      order,
      value: [{ key, label, icon, mobileLabel, href }]
    }));
}

export const fileSections = [
  ...directories,
  ...panelSections(true).flatMap((section) => section.value)
];

const resources: ResourceSection[] = [
  ...contributionEntries<ResourceSection[]>(
    'route.resourceSection',
    import.meta.glob(
      '../../../../packages/plugins/src/modules/**/client/contributions/route.resourceSection.ts',
      { eager: true, import: 'default' }
    )
  ),
  {
    order: 30,
    value: [
      {
        key: 'highlights',
        label: '收藏夹',
        href: '/highlights',
        areaPrefix: '/highlights',
        icon: Star
      }
    ]
  },
  ...panelSections(false)
]
  .sort((a, b) => a.order - b.order)
  .flatMap<ResourceSection>((entry) => entry.value);

const byKey = uniqueEntries(
  'route.resourceSection',
  resources.map((entry) => [entry.key, entry] as const)
);
const byPath = uniqueEntries(
  'route.resourceSection',
  resources.map((entry) => [entry.href, entry] as const)
);
export const knowledgeSections = resources.filter((entry) => entry.listed !== false);
export const resourceSection = (key: string) => byKey.get(key);

export type MaterialArea = 'files' | 'knowledge';
export type FileSection = (typeof fileSections)[number]['key'];

export function materialSection(pathname: string, search: string) {
  pathname = pathname.replace(/\/+$/, '');
  if (pathname === '/files') {
    const params = new URLSearchParams(search);
    const section = params.get('section');
    if (section && (section === 'local' || filePanel(section))) return section;
    if (
      !section &&
      !params.has('folderId') &&
      !params.has('fileId') &&
      !params.has('type') &&
      ['recent', 'favorites', 'mine', 'shared'].includes(params.get('view') ?? '')
    )
      return 'all';
    return 'self';
  }
  return byPath.get(pathname)?.key ?? 'all';
}

export function materialArea(pathname: string, search: string): MaterialArea | undefined {
  const path = pathname.replace(/\/+$/, '');
  if (
    byPath.has(path) ||
    resources.some(
      ({ areaPrefix }) => areaPrefix && (path === areaPrefix || path.startsWith(areaPrefix + '/'))
    ) ||
    (path === '/files' && byKey.has(materialSection(path, search)))
  )
    return 'knowledge';
  if (/^\/files(\/|$)/.test(path)) return 'files';
}
