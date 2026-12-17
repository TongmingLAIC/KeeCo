import type { Location } from 'react-router-dom';
import { interfaceCopy } from '@keeco/shared/interfaceCopy';
import { marketplaceTabFromPath } from '../../shared/menu/marketRoutes';

export const settingsGroups = [
  {
    label: '基础设置',
    items: [
      { id: 'general', label: '常规', href: '/settings', navigationIcon: 'settings' },
      { id: 'models', label: '模型', href: '/settings/models', navigationIcon: 'models' },
      {
        id: 'notifications',
        label: '通知',
        href: '/notifications',
        navigationIcon: 'notifications'
      }
    ]
  },
  {
    label: '账号与设备',
    items: [
      { id: 'account', label: '账号', href: '/profile', navigationIcon: 'account' },
      { id: 'devices', label: '我的设备', href: '/profile/devices', navigationIcon: 'device' },
      {
        id: 'api-keys',
        label: 'API Keys',
        href: '/profile/api-keys',
        navigationIcon: 'api-keys'
      },
      { id: 'token', label: 'Token 用量', href: '/profile/token', navigationIcon: 'token-usage' },
      { id: 'billing', label: '费用账单', href: '/profile/billing', navigationIcon: 'billing' }
    ]
  },
  {
    label: '能力管理',
    items: [
      {
        id: 'capability-agents',
        label: '智能体',
        href: '/settings/capabilities/agents',
        navigationIcon: 'agents'
      },
      {
        id: 'capability-plugins',
        label: '插件',
        href: '/settings/capabilities/plugins',
        navigationIcon: 'plugins'
      },
      {
        id: 'capability-skills',
        label: '技能',
        href: '/settings/capabilities/skills',
        navigationIcon: 'skills'
      },
      {
        id: 'capability-mcp',
        label: 'MCP',
        href: '/settings/capabilities/mcp',
        navigationIcon: 'mcp'
      }
    ]
  },
  {
    label: '关于',
    items: [
      {
        id: 'about',
        label: '版本与帮助',
        href: '/settings?section=about',
        navigationIcon: 'about'
      }
    ]
  }
] as const;

/** Only the phone app holds phone data, so only its settings list this page. */
const phoneData = {
  id: 'device-data',
  label: '手机数据',
  href: '/settings/device-data',
  navigationIcon: 'device'
} as const;

export function isSettingsManagedPath(path: string): boolean {
  if (/^\/(market|memory|knowledge)(\/|$)/.test(path) || path === '/authorizations') return false;
  return /^\/(settings|notifications|profile)(\/|$)/.test(path);
}

export function settingsEntryState(location: Location) {
  return {
    settingsReturnTo: isSettingsManagedPath(location.pathname)
      ? location.state?.settingsReturnTo
      : location.pathname + location.search + location.hash
  };
}

export function settingsSectionFor(path: string, search = '', hash = ''): string {
  if (path.startsWith('/settings/capabilities/')) return `capability-${path.split('/')[3]}`;
  if (path === '/settings/models' || path === '/profile/model-access') return 'models';
  if (path === '/settings/device-data') return 'device-data';
  if (path === '/settings') {
    if (hash === '#settings-about') return 'about';
    const section = new URLSearchParams(search).get('section') || 'general';
    return section === 'about' ? 'about' : 'general';
  }
  if (path === '/profile/card') return 'account';
  if (path === '/profile/insights') return 'token';
  if (path.startsWith('/profile')) return path.split('/')[2] || 'account';
  if (path === '/market') return 'plugins';
  if (path.startsWith('/market/')) return marketplaceTabFromPath(path);
  return path.split('/')[1] || 'general';
}

export function translatedSettingsGroups(options?: { native?: boolean; local?: boolean }) {
  const local = options?.local || options?.native;
  return settingsGroups
    .map((group) => ({
      label: interfaceCopy(local && group.label === '账号与设备' ? '设备' : group.label),
      items: [...group.items, ...(options?.native && group.label === '基础设置' ? [phoneData] : [])]
        // Personal hosts use their own device page; account credentials and billing need a cloud account.
        .filter((item) => !(local && ['account', 'api-keys', 'token', 'billing'].includes(item.id)))
        .filter(
          (item) =>
            !options?.native ||
            ['general', 'models', 'about', 'device-data'].includes(item.id) ||
            item.id.startsWith('capability-')
        )
        .map((item) => ({ ...item, label: interfaceCopy(item.label) }))
    }))
    .filter((group) => group.items.length > 0);
}

/** The compact shell and settings content share one route-derived title. */
export function settingsPageTitle(path: string, search = '', hash = ''): string {
  const id = settingsSectionFor(path, search, hash);
  const detail = new URLSearchParams(search).get('section');
  const details: Record<string, string> = {
    appearance: '语言与字体',
    preferences: '会话偏好',
    voice: '语音输入',
    performance: '性能与存储'
  };
  if (path === '/settings' && detail && details[detail]) return interfaceCopy(details[detail]);
  if (path === '/settings' && !search && !hash) return interfaceCopy('设置');
  return interfaceCopy(
    [...settingsGroups.flatMap((group) => [...group.items]), phoneData].find(
      (item) => item.id === id
    )?.label ?? '设置'
  );
}
