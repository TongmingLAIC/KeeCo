import type { PluginRegistration } from '../../../composition/mount.js';
import type { Plugin } from '@keeco/cordis';
import { AppStoreError, type AppStoreSourceRecord } from '@keeco/plugin-platform/resources';
import type { AppStoreOwner, AppStorePlan } from '@keeco/contracts';
import type { InstallationScope } from '../../../composition/installation-providers.js';
import {
  FeishuCalendarInstallationHost,
  type FeishuAppNativeHost
} from '../calendar-installation-host.js';
import { FeishuCalendarSource } from '../calendar-source.js';
import { feishuAppDescription } from '../calendar-releases.js';

export {
  FEISHU_APP_REVISION,
  feishuAppDescription,
  feishuInstalledDescriptions
} from '../calendar-releases.js';
export { FeishuCalendarInstallationHost, type FeishuAppNativeHost };
export { retainsFeishuConfiguration } from '../calendar-installation-host.js';

export interface CalendarInstallationServices {
  calendarSource(owner: AppStoreOwner): Promise<string | undefined>;
  readonly feishuHost: FeishuCalendarInstallationHost | undefined;
  attachFeishuHost(host: FeishuAppNativeHost): FeishuCalendarInstallationHost;
  readonly feishuSource: FeishuCalendarSource;
}

export function calendarInstallation(scope: InstallationScope) {
  const source = new FeishuCalendarSource(scope.catalog);
  const identity = feishuAppDescription().sourceIdentity;
  let current: FeishuCalendarInstallationHost | undefined;
  const services: CalendarInstallationServices = {
    feishuSource: source,
    async calendarSource(owner) {
      return (await scope.catalog.findSource(owner, identity, source.sourceKey, ''))?.item.id;
    },
    get feishuHost() {
      return current;
    },
    attachFeishuHost(host) {
      if (scope.disposed() || current) throw new AppStoreError('app_store_unavailable');
      current = new FeishuCalendarInstallationHost(scope.catalog, scope.installations, host);
      current.start();
      return current;
    }
  };
  return {
    services,
    component: [source.sourceKey, { brandKey: source.brandKey }] as const,
    get current() {
      return current;
    },
    matches(mapped: AppStoreSourceRecord) {
      return mapped.sourceIdentity === identity && mapped.sourceKey === source.sourceKey;
    },
    async validatePlan(plan: AppStorePlan) {
      if (!current) throw new AppStoreError('app_store_host_unavailable');
      await current.validatePlan(plan);
    }
  };
}

export function calendarContainersRegistration(apply: Plugin.Object['apply']): PluginRegistration {
  return {
    name: '@keeco/plugins/feishu/calendar-containers',
    plugin: {
      name: 'keeco-feishu-calendar-containers',
      inject: ['pluginResources'],
      provide: ['pluginResourceExternalContainers'],
      apply
    }
  };
}

declare module '../../../composition/slots/resource.provider.js' {
  // eslint-disable-next-line @typescript-eslint/no-empty-object-type -- Merge the plugin service contract into the optional resource surface.
  interface ResourceExtensions extends CalendarInstallationServices {}
}
