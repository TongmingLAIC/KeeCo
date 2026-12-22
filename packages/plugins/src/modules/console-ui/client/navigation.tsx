import {
  consoleGlyphs,
  type AdminNavigationGroup,
  type AdminNavigationGroupKey,
  type AdminNavigationItemDefinition
} from '@keeco/shared/menu/consoleNavigation';
import { consoleIconNames } from './iconNames';

export type {
  AdminNavigationGroup,
  AdminNavigationGroupKey,
  AdminNavigationItemDefinition,
  AdminNavigationView
} from '@keeco/shared/menu/consoleNavigation';

/** Menu order: top-level entries first, then each group. A group with one visible entry shows it flat. */
const groups: Omit<AdminNavigationGroup, 'icon'>[] = [
  { key: 'workbench', i18nKey: 'nav.groups.workbench', label: '首页' },
  { key: 'ai-resources', i18nKey: 'nav.groups.aiResources', label: '模型与供应商' },
  { key: 'agent-apps', i18nKey: 'nav.groups.agentApps', label: '智能体与应用' },
  { key: 'monitoring', i18nKey: 'nav.groups.monitoring', label: '监控与排障' },
  {
    key: 'organization',
    i18nKey: 'nav.groups.organization',
    label: '组织与访问'
  },
  { key: 'devices', i18nKey: 'nav.groups.devices', label: '设备与终端' },
  { key: 'operations', i18nKey: 'nav.groups.operations', label: '运行与运维' },
  {
    key: 'cost-governance',
    i18nKey: 'nav.groups.costGovernance',
    label: '用量与成本'
  },
  {
    key: 'security-audit',
    i18nKey: 'nav.groups.securityAudit',
    label: '安全与审计'
  },
  {
    key: 'platform-settings',
    i18nKey: 'nav.groups.platformSettings',
    label: '平台设置'
  },
  {
    key: 'tenant-settings',
    i18nKey: 'nav.groups.tenantSettings',
    label: '企业设置'
  }
];

export const adminNavigationGroups: AdminNavigationGroup[] = groups.map((group) => ({
  ...group,
  icon: consoleGlyphs[consoleIconNames.group[group.key]]
}));

export function searchAdminPages(
  items: AdminNavigationItemDefinition[],
  labels: ReadonlyMap<string, string>,
  groups: ReadonlyMap<AdminNavigationGroupKey, string>,
  term: string
) {
  if (!term) return items;
  const words = items[0]?.view === 'tenant' ? term.split(/\s+/) : [term];
  return items.filter((item) => {
    const fields = [
      labels.get(item.key),
      item.fallbackLabel,
      groups.get(item.group),
      item.to.split('?')[0],
      ...(item.searchAliases ?? [])
    ];
    return words.every((word) => fields.some((value) => value?.toLowerCase().includes(word)));
  });
}
