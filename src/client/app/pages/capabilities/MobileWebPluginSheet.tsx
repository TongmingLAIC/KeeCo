import { useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { ExternalLink } from 'lucide-react';
import { ContentState, ListItemButton, StatusNotice } from '@keeco/components/basic';
import { LoadFailure } from '@keeco/components/basic/LoadFailure';
import { BottomSheet } from '@keeco/components/mobile/BottomSheet';
import { catalogAccountConnectionHref } from '../../plugins/catalog/managementContributions';
import {
  isResourceConnectionAvailable,
  type ResourceConnection
} from '@keeco/shared/api/accountResourceCatalog';
import { performMobileDeviceAction } from '@keeco/shared/api/mobileDevice';
import { loginIntentPath } from '@keeco/shared/auth/loginFlow';
import { useAccountConnection } from '@keeco/shared/hooks/useAccountConnection';
import { interfaceCopy as copy } from '@keeco/shared/interfaceCopy';
import { marketPluginsPath, marketRootPath } from '@keeco/shared/menu/marketRoutes';
import { capabilityHref } from './capabilityNavigation';

function serviceOrigin(connection: ResourceConnection) {
  if (!isResourceConnectionAvailable(connection)) return;
  const { baseUrl } = connection;
  try {
    const { protocol, origin } = new URL(baseUrl);
    if (protocol === 'https:' && (baseUrl === origin || baseUrl === origin + '/')) return origin;
  } catch {
    return;
  }
}

export function MobileWebPluginSheet({
  packageKey,
  title,
  onClose
}: {
  packageKey: string;
  title: string;
  onClose: () => void;
}) {
  const links = useAccountConnection();
  const sites = new Map<string, ResourceConnection>();
  if (links.data?.mode === 'local') {
    for (const connection of links.data.connections) {
      const origin = serviceOrigin(connection);
      if (origin) sites.set(origin, connection);
    }
  }
  const pending = useRef<AbortController | null>(null);
  useEffect(() => () => pending.current?.abort(), []);
  const [opening, setOpening] = useState('');
  const [error, setError] = useState<'changed' | 'browser'>();

  async function open(selected: ResourceConnection) {
    if (pending.current) return;
    const request = new AbortController();
    pending.current = request;
    setOpening(selected.id);
    setError(undefined);
    try {
      // The picker can outlive a revoked or replaced device connection.
      const fresh = await links.refetch();
      if (request.signal.aborted || !fresh.isSuccess) return;
      const current =
        fresh.data.mode === 'local' &&
        fresh.data.connections.find(
          (row) =>
            row.id === selected.id &&
            row.accountId === selected.accountId &&
            row.deviceId === selected.deviceId &&
            row.instanceId === selected.instanceId &&
            row.baseUrl === selected.baseUrl
        );
      const origin = current && serviceOrigin(current);
      if (!origin) {
        setError('changed');
        return;
      }
      const path = capabilityHref(new URLSearchParams(), { plugin: packageKey }, marketPluginsPath);
      const result = await performMobileDeviceAction(
        'browser.open',
        { url: origin + loginIntentPath(path) },
        request.signal
      );
      if (request.signal.aborted || result.status === 'cancelled') return;
      if (result.status === 'opened') onClose();
      else setError('browser');
    } catch {
      if (!request.signal.aborted) setError('browser');
    } finally {
      pending.current = null;
      if (!request.signal.aborted) setOpening('');
    }
  }

  return (
    <BottomSheet open className="keeco-sheet-actions" title={title} onClose={onClose}>
      <div className="mobile-web-plugin">
        {links.isPending ? (
          <ContentState busy title={copy('正在读取连接…')} />
        ) : links.isError ? (
          <LoadFailure title={copy('连接暂时无法加载')} onRetry={links.refetch} />
        ) : sites.size ? (
          <>
            <p>{copy('选择 KeeCo 站点，在浏览器中核对登录账号后管理授权。')}</p>
            {Array.from(sites, ([origin, site]) => (
              <ListItemButton
                key={origin}
                variant="detail"
                disabled={!!opening}
                onClick={() => void open(site)}
              >
                <bdi>{origin}</bdi>
                {opening === site.id ? (
                  copy('正在打开网页')
                ) : (
                  <ExternalLink size={16} aria-hidden />
                )}
              </ListItemButton>
            ))}
          </>
        ) : (
          <p>{copy('请先连接可用的 KeeCo 企业站点。')}</p>
        )}
        {error && (
          <StatusNotice tone="error">
            {error === 'changed'
              ? copy('连接已变化，请重新选择。')
              : copy('未能打开网页，请在浏览器中登录该站点，从插件市场打开此插件。')}
          </StatusNotice>
        )}
        <Link
          to={catalogAccountConnectionHref('enterprise')}
          state={{ marketReturnTo: { pathname: marketRootPath } }}
        >
          {copy('管理企业连接')}
        </Link>
      </div>
    </BottomSheet>
  );
}
