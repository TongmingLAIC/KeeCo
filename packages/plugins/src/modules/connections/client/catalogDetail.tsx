import type { CatalogDetailProvider } from '@keeco/shared/pluginUI/catalogDetail';
import { interfaceCopy as copy } from '@keeco/shared/interfaceCopy';
import {
  PluginConnectionMessage,
  PluginConnectionSection
} from '@keeco/components/advanced/market/PluginAccountRow';
import { LocalPeerConnections } from './LocalPeerConnections';

export const connectionCatalogDetail: CatalogDetailProvider = ({
  pkg,
  enabledId,
  installed,
  localOwner,
  hostAccountConnection
}) => {
  const key = pkg.hostKey ?? pkg.builtin;
  if (key === 'enterprise-link' || key === 'device-link') {
    const accounts =
      !installed || pkg.declaredConnections?.length ? undefined : !enabledId ? (
        <PluginConnectionSection title={copy(key === 'enterprise-link' ? '企业连接' : '其他设备')}>
          <PluginConnectionMessage>{copy('启用插件后可管理连接。')}</PluginConnectionMessage>
        </PluginConnectionSection>
      ) : key === 'enterprise-link' || !localOwner ? (
        hostAccountConnection
      ) : (
        <LocalPeerConnections />
      );
    return { accountLayout: true, accounts };
  }
  return undefined;
};
