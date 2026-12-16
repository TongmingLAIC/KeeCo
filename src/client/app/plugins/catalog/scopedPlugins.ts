import { useContext } from 'react';
import { AuthContext } from '@keeco/shared/auth/AuthContext';
import { hasWebConsoleEntry } from '@keeco/shared/auth/managementSurface';
import {
  useManagementScopes,
  type ScopedPluginOffer
} from '@keeco/shared/auth/useManagementScopes';
import { interfaceCopy as copy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import type { PluginDestination } from '@keeco/shared/pluginUI/scopedCatalog';
import { consoleMounts } from '../consoleMounts';

type Mount = (typeof consoleMounts)[number];
export const scopedPlugins = new Map<string, Mount>(
  consoleMounts.map((plugin) => [plugin.packageKey, plugin])
);

// Discovery is available offline. Only the authenticated Web catalog supplies releases and grants.
export function useScopedPluginCatalog(enabled: boolean) {
  const user = useContext(AuthContext)?.user;
  const web = hasWebConsoleEntry(user);
  const language = useInterfaceLanguage();
  const grants = useManagementScopes(user ?? null, enabled && web);
  const destinations = new Map<string, PluginDestination[]>();
  const offers: ScopedPluginOffer[] = [];
  const presentation = new Map<string, { source: string; status: string; update: boolean }>();
  if (enabled && user)
    for (const {
      key,
      packageKey,
      installationScope,
      name,
      summary,
      icon,
      paths: [path]
    } of consoleMounts) {
      const offer = grants.offers.find(
        (item) =>
          item.key === key &&
          item.packageKey === packageKey &&
          item.installationScope === installationScope &&
          item.digest &&
          item.version
      );
      const deployment = installationScope === 'deployment';
      const installs = grants.consoleInstallations.filter(
        (item) => (item.tenantId === '') === deployment
      );
      const unavailable = installs.some((item) => item.unavailable);
      const update = installs.some((item) => item.upgradeAvailable);
      let status = copy('需要 Web 部署');
      if (web) {
        if (grants.loading) status = copy('正在检查');
        else if (grants.error) status = copy('状态未知');
        else if (unavailable) status = copy('版本不可用');
        else if (!offer) status = copy('待发布');
        else if (offer.platformState === 'active') status = copy('已安装');
        else status = copy(installs.length ? '可安装' : '需要授权');
      }
      presentation.set(packageKey, { source: copy('Web 部署'), status, update });
      offers.push(
        offer
          ? { ...offer, icon: offer.icon || icon }
          : {
              icon,
              key,
              packageKey,
              installationScope,
              name,
              summary,
              version: '',
              digest: '',
              purpose: 'platform',
              publisher: 'KeeCo',
              section: 'apps',
              origin: 'community',
              platformState: 'not-installed'
            }
      );
      if (offer?.platformState !== 'active') continue;
      const label =
        offer.name[language] ?? offer.name[language.split('-')[0]] ?? offer.name['zh-CN'];
      const scopes = grants.scopes.filter(
        (scope) => (scope.tenantId === '') === (installationScope === 'deployment')
      );
      destinations.set(
        packageKey,
        scopes.map(({ tenantId, name }) => ({
          scopeId: tenantId || undefined,
          label: scopes.length > 1 ? label + ' · ' + name : label,
          href: tenantId ? path + '?' + new URLSearchParams({ tid: tenantId }) : path
        }))
      );
    }
  return { grants, offers, destinations, web, presentation };
}
