import type { CatalogDetailProvider } from '@keeco/shared/pluginUI/catalogDetail';
import { interfaceCopy as copy } from '@keeco/shared/interfaceCopy';
import { hasMobileNativeCarrier } from '@keeco/shared/api/mobileNativeTransport';
import { isLinkeeMemRegistration } from '@keeco/plugins/memory/public';
import { MemoryCoreServer } from './MemoryCoreServer';
import { MemoryPluginOverview } from './MemoryPluginOverview';

export const memoryCatalogDetail: CatalogDetailProvider = ({
  pkg,
  serverIds,
  matchingIds,
  installed,
  management,
  busy,
  onManage
}) => {
  const representedServers = hasMobileNativeCarrier()
    ? []
    : serverIds.filter((id) => isLinkeeMemRegistration(pkg.packageKey, id));
  if (pkg.builtin === 'memory')
    return {
      accountLayout: true,
      ownsLifecycle: true,
      ...(!management && {
        description: copy(
          'KeeCo 的内置记忆引擎，为会话保存和召回记忆，也可通过 MCP 为已授权的客户端提供服务。'
        )
      }),
      body: <MemoryCoreServer installed={matchingIds.length > 0} busy={busy} />,
      representedServers,
      primarySections: ['skills', 'shared-mcp']
    };
  if (!representedServers.length) return;
  return {
    accountLayout: true,
    representedServers,
    sections: management
      ? []
      : [
          {
            key: 'memory-workspace',
            children: (
              <MemoryPluginOverview
                digest={pkg.digest}
                installationIds={matchingIds}
                installed={installed}
                onManage={onManage}
                busy={busy}
              />
            )
          }
        ],
    primarySections: ['skills', 'shared-mcp', 'memory-workspace']
  };
};
