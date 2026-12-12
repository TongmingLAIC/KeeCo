import { useCallback, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { useQueryClient } from '@tanstack/react-query';
import { Building2, ChevronDown, Link2, Plus, QrCode, Radio, ScanLine } from 'lucide-react';
import { desktopConnectionLink, type PeerConnectionsStatus } from '@keeco/contracts';
import { Button, Dropdown, type MenuProps } from '@keeco/components/basic';
import { AccountConnectionCode } from '@keeco/plugins/connections/client/AccountConnectionCode';
import { PeerConnectDialog } from '@keeco/plugins/connections/client/PeerConnectDialog';
import {
  AccountConnectionDialog,
  SystemScanDialog
} from '@keeco/plugins/connections/client/SystemScanDialog';
import { accountConnectionQueryKey } from '@keeco/shared/hooks/useAccountConnection';
import { useMobileForm } from '@keeco/shared/hooks/useMobileForm';
import { interfaceCopy as copy } from '@keeco/shared/interfaceCopy';
import { nativeCodeScanner } from '@keeco/shared/scan/codeScanner';

type ConnectionAction = 'scan' | 'code' | 'nearby' | 'invite' | 'enterprise';
const connectorHref = (name: string) =>
  '/settings/capabilities/plugins?plugin=' + encodeURIComponent('@keeco/plugins/' + name);

export function StarmapConnectionActions({
  local,
  peer,
  peerUnavailable,
  enterpriseUnavailable,
  webAvailable
}: {
  local: boolean;
  peer: PeerConnectionsStatus | undefined;
  peerUnavailable: boolean;
  enterpriseUnavailable: boolean;
  webAvailable: boolean;
}) {
  const client = useQueryClient();
  const navigate = useNavigate();
  const compact = useMobileForm();
  const [action, setAction] = useState<ConnectionAction | null>(null);
  const close = () => setAction(null);
  const refreshAccount = useCallback(() => {
    void client.invalidateQueries({ queryKey: accountConnectionQueryKey });
  }, [client]);
  const refreshPeer = useCallback(() => {
    void client.invalidateQueries({ queryKey: ['local-peer-connections'] });
  }, [client]);

  if (!local)
    return webAvailable ? (
      <>
        {!compact && window.location.protocol === 'https:' && (
          <Button href={desktopConnectionLink(window.location.origin)} variant="outlined">
            {copy('连接本机桌面应用')}
          </Button>
        )}
        <AccountConnectionCode label={copy('出示邀请')} onConnected={refreshAccount} />
      </>
    ) : null;

  const canInvite = peer?.available && !peer.clientOnly;
  const items: MenuProps['items'] = [
    compact && canInvite
      ? {
          key: 'invite',
          label: copy('出示邀请'),
          icon: <QrCode size={16} />,
          onClick: () => setAction('invite')
        }
      : null,
    nativeCodeScanner()
      ? {
          key: 'scan',
          label: copy('扫一扫'),
          icon: <ScanLine size={16} />,
          onClick: () => setAction('scan')
        }
      : null,
    {
      key: 'code',
      label: copy('使用连接码'),
      icon: <Link2 size={16} />,
      onClick: () => setAction('code')
    },
    peer?.available
      ? {
          key: 'nearby',
          label: copy('查找附近设备'),
          icon: <Radio size={16} />,
          onClick: () => setAction('nearby')
        }
      : peerUnavailable
        ? {
            key: 'device-link',
            label: copy('管理设备连接'),
            onClick: () => navigate(connectorHref('device-link'))
          }
        : null,
    {
      key: 'enterprise',
      label: copy(enterpriseUnavailable ? '管理企业连接' : '连接企业'),
      icon: <Building2 size={16} />,
      onClick: () => {
        if (enterpriseUnavailable) navigate(connectorHref('enterprise-link'));
        else setAction('enterprise');
      }
    }
  ];
  return (
    <>
      {canInvite && !compact && (
        <Button variant="outlined" icon={<QrCode size={16} />} onClick={() => setAction('invite')}>
          {copy('出示邀请')}
        </Button>
      )}
      <Dropdown trigger={['click']} placement="bottomRight" menu={{ items }}>
        <Button type="primary" icon={<Plus size={16} />} aria-haspopup="menu">
          {copy('添加连接')} <ChevronDown size={14} aria-hidden />
        </Button>
      </Dropdown>
      {(action === 'scan' || action === 'code') && (
        <SystemScanDialog
          open
          title={copy(action === 'scan' ? '扫一扫' : '使用连接码')}
          startCamera={action === 'scan'}
          onClose={close}
        />
      )}
      {peer?.available && (action === 'nearby' || (action === 'invite' && canInvite)) && (
        <PeerConnectDialog
          name={peer.device?.label ?? peer.defaultDeviceLabel ?? copy('本机设备')}
          clientOnly={peer.clientOnly}
          remoteAvailable={Boolean(peer.remoteAvailable)}
          initialTab={action}
          onClose={close}
          onChanged={refreshPeer}
        />
      )}
      {action === 'enterprise' && (
        <AccountConnectionDialog
          open
          title={copy('连接企业')}
          onClose={close}
          onAccountConnected={() => {
            close();
            refreshAccount();
          }}
        />
      )}
    </>
  );
}
