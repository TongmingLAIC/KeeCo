import {
  installedSkillId,
  localizedAssetField,
  type InstalledSkillEntry,
  type SessionCatalogItem
} from '@keeco/contracts';
import type { SessionSkillCatalog } from '@keeco/plugins/composition/libraries/catalog/skill-providers';
import type { SessionStandardProduct } from './session-product-catalog.js';

type Row = SessionCatalogItem & { keywords?: readonly string[] };

/** A listed skill shows one language. The other one and its command name are matched as well. */
export function skillSearchKeywords(entry: InstalledSkillEntry) {
  return [
    entry.invocationName ?? '',
    localizedAssetField(entry, 'name', 'en'),
    localizedAssetField(entry, 'description', 'en')
  ].filter(Boolean);
}

export function skillSearchItem(entry: InstalledSkillEntry, denied = false): Row {
  const { source } = entry;
  const active = ['active', 'partially_active', 'installed', 'ready'].includes(entry.state);
  const pins = entry.versions[0]?.selections;
  let status: SessionCatalogItem['status'] = 'unavailable';
  if (entry.state === 'disabled' || entry.state === 'installed_disabled') status = 'disabled';
  else if (
    active &&
    entry.invocation?.model !== false &&
    pins?.length &&
    pins.every((pin) => pin.skillId && pin.revisionId)
  )
    status = denied ? 'unauthorized' : 'ready';
  const plugin =
    source.kind === 'standard' || source.kind === 'builtin'
      ? source.packageKey
      : source.kind === 'published'
        ? 'resource:' + source.itemId
        : 'skill:' + entry.skillId;
  const params = new URLSearchParams({ plugin });
  if (source.kind === 'builtin') params.set('panel', 'skill');
  if ('memberKey' in source) params.set('member', source.memberKey);
  return {
    kind: 'skill',
    id:
      status === 'ready'
        ? installedSkillId(entry)
        : 'memberKey' in source
          ? plugin + '/' + source.memberKey
          : plugin,
    name: localizedAssetField(entry, 'name'),
    description: localizedAssetField(entry, 'description'),
    keywords: skillSearchKeywords(entry),
    status,
    ...(status === 'ready' ? { revision: pins![0]!.revisionId } : {}),
    ...(status === 'unauthorized' ? { admissionReason: 'enterprise_grant_required' as const } : {}),
    url: (source.kind === 'builtin' ? '/market/plugins?' : '/market/skills?') + params
  };
}

export function sessionSkillItems(catalog: SessionSkillCatalog): Row[] {
  return [
    ...catalog.data.map((entry) => skillSearchItem(entry)),
    ...(catalog.unavailableItems ?? [])
  ];
}

export function uninstalledSkillItems(
  products: readonly SessionStandardProduct[],
  catalog?: SessionSkillCatalog
): Row[] {
  const installed = new Set(products.filter((p) => p.installation).map((p) => p.packageKey));
  const members = new Set(catalog?.unavailableItems?.map((item) => item.id));
  for (const { source } of catalog?.data ?? [])
    if ('memberKey' in source) members.add(source.packageKey + '/' + source.memberKey);
  const items = new Map<string, Row>();
  for (const { packageKey, entry } of products) {
    if (installed.has(packageKey)) continue;
    const add = (member: string, name: Record<string, string>, summary: Record<string, string>) => {
      const id = packageKey + '/' + member;
      if (members.has(id) || items.has(id)) return;
      items.set(id, {
        kind: 'skill',
        id,
        name: name['zh-CN'] || name.en || member,
        description: summary['zh-CN'] || summary.en || '',
        keywords: [name.en, summary.en].filter((text): text is string => !!text),
        status: 'not-installed',
        url: '/market/skills?' + new URLSearchParams({ plugin: packageKey, member })
      });
    };
    const declared = entry.contents?.skills ?? [];
    for (const member of declared) add(member.key, member.name, member.summary);
    for (const part of entry.components) {
      if (
        part.kind !== 'agent-skill' ||
        !('displayName' in part) ||
        declared.some(
          (d) => d.linkComponent === part.id || d.key === part.id || d.key === part.name
        )
      )
        continue;
      add(part.id, part.displayName, part.summary);
    }
  }
  return [...items.values()];
}
