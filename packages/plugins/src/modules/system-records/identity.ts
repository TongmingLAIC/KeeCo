import type { SystemRecordDomain } from '@keeco/contracts/system-records';

export interface SystemRecordsPlugin {
  readonly packageKey: string;
  readonly domain: SystemRecordDomain;
  /** The Loader entry of the manifest. */
  readonly entry: string;
  readonly provider: string;
  /** The permission that also covers the access shown on the plugin's page. */
  readonly read: string;
  readonly projection: {
    readonly key: string;
    readonly version: string;
    readonly uiLifecycle: 'activation';
  };
}

export const systemRecordsPlugins = {
  calendar: {
    packageKey: '@keeco/plugins/calendar',
    domain: 'calendar',
    entry: 'keeco-system-calendar',
    provider: '系统日历',
    read: 'os.events.list',
    projection: { key: 'keeco.system-calendar', version: '2.0.0', uiLifecycle: 'activation' }
  },
  reminders: {
    packageKey: '@keeco/plugins/desktop-reminders',
    domain: 'reminders',
    entry: 'keeco-desktop-reminders',
    provider: '提醒事项',
    read: 'os.reminders.list',
    projection: { key: 'keeco.desktop-reminders', version: '1.0.0', uiLifecycle: 'activation' }
  },
  contacts: {
    packageKey: '@keeco/plugins/desktop-contacts',
    domain: 'contacts',
    entry: 'keeco-desktop-contacts',
    provider: '系统通讯录',
    read: 'os.contacts.list',
    projection: { key: 'keeco.desktop-contacts', version: '1.0.0', uiLifecycle: 'activation' }
  }
} as const satisfies Readonly<Record<SystemRecordDomain, SystemRecordsPlugin>>;
