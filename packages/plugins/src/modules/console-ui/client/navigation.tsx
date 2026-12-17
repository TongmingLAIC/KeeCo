import {
  Activity,
  Bot,
  ChartColumn,
  Cloud,
  LayoutDashboard,
  Monitor,
  Plug,
  Settings,
  ShieldCheck,
  Users
} from 'lucide-react';
import type { AdminNavigationGroup } from '@keeco/shared/menu/consoleNavigation';
export type {
  AdminNavigationGroup,
  AdminNavigationGroupKey,
  AdminNavigationItemDefinition,
  AdminNavigationView
} from '@keeco/shared/menu/consoleNavigation';

/** Menu order: top-level entries first, then each group. A group with one visible entry shows it flat. */
export const adminNavigationGroups: AdminNavigationGroup[] = [
  { key: 'workbench', i18nKey: 'nav.groups.workbench', label: '首页', icon: LayoutDashboard },
  { key: 'ai-resources', i18nKey: 'nav.groups.aiResources', label: '模型与供应商', icon: Cloud },
  { key: 'agent-apps', i18nKey: 'nav.groups.agentApps', label: '智能体与应用', icon: Bot },
  { key: 'organization', i18nKey: 'nav.groups.organization', label: '组织与访问', icon: Users },
  { key: 'devices', i18nKey: 'nav.groups.devices', label: '设备与终端', icon: Monitor },
  { key: 'operations', i18nKey: 'nav.groups.operations', label: '运行与运维', icon: Activity },
  {
    key: 'cost-governance',
    i18nKey: 'nav.groups.costGovernance',
    label: '用量与成本',
    icon: ChartColumn
  },
  {
    key: 'security-audit',
    i18nKey: 'nav.groups.securityAudit',
    label: '安全与审计',
    icon: ShieldCheck
  },
  {
    key: 'platform-settings',
    i18nKey: 'nav.groups.platformSettings',
    label: '平台设置',
    icon: Settings
  },
  {
    key: 'tenant-settings',
    i18nKey: 'nav.groups.tenantSettings',
    label: '企业设置',
    icon: Plug
  }
];
