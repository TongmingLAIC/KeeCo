import { useCallback, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { Building2, ChevronDown, Globe2, Link2, Plus, QrCode, Radio, ScanLine } from 'lucide-react';
import { desktopConnectionLink, type PeerConnectionsStatus } from '@keeco/contracts';
import { Button, Dropdown } from '@keeco/components/basic';
import { ConnectionActionButton } from '@keeco/components/advanced/market/PluginAccountRow';
import { AccountConnectionCode } from '@keeco/plugins/connections/client/AccountConnectionCode';
import { PeerConnectDialog } from '@keeco/plugins/connections/client/PeerConnectDialog';
import {
  ConnectionManagement,
  useConnectionManagement
} from '@keeco/plugins/connections/client/catalogDetail';
import {
  AccountConnectionDialog,
  SystemScanDialog
} from '@keeco/plugins/connections/client/SystemScanDialog';
import { accountConnectionQueryKey } from '@keeco/shared/hooks/useAccountConnection';
import { useMobileForm } from '@keeco/shared/hooks/useMobileForm';
import { hostCapability } from '@keeco/shared/host/hostCapabilities';
import { interfaceCopy as copy } from '@keeco/shared/interfaceCopy';
import { StarmapAddDialog } from './StarmapAddDialog';
import { nativeCodeScanner } from '@keeco/shared/scan/codeScanner';

type ConnectionAction = 'scan' | 'code' | 'nearby' | 'remote' | 'invite' | 'enterprise';

export function StarmapConnectionActions({
  local,
  standalone,
  peer,
  peerUnavailable,
  enterpriseUnavailable,
  webAvailable
}: {
  local: boolean;
  standalone?: boolean;
  peer: PeerConnectionsStatus | undefined;
  peerUnavailable: boolean;
  enterpriseUnavailable: boolean;
  webAvailable: boolean;
}) {
  const client = useQueryClient();
  const management = useConnectionManagement();
  const compact = useMobileForm();
  const [action, setAction] = useState<ConnectionAction | 'choose' | null>(null);
  const close = () => setAction(null);
  const refreshAccount = useCallback(() => {
    void client.invalidateQueries({ queryKey: accountConnectionQueryKey });
  }, [client]);
  const refreshPeer = useCallback(() => {
    void client.invalidateQueries({ queryKey: ['local-peer-connections'] });
  }, [client]);

  const controls = <ConnectionManagement local={local} {...management} />;
  const settings = standalone ? <div hidden>{controls}</div> : controls;
  if (!local)
    return (
      <>
        {settings}
        {webAvailable && !compact && window.location.protocol === 'https:' && (
          <Button href={desktopConnectionLink(window.location.origin)} variant="outlined">
            {copy('连接本机桌面应用')}
          </Button>
        )}
        {webAvailable && (
          <AccountConnectionCode label={copy('出示邀请')} onConnected={refreshAccount} />
        )}
      </>
    );

  const canInvite = peer?.available && !peer.clientOnly && hostCapability('peerHosting');
  const canJoinRemote = peer?.available && peer.clientOnly && peer.remoteAvailable;
  const items = [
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
    canJoinRemote
      ? {
          key: 'remote',
          label: copy('不同网络连接'),
          icon: <Globe2 size={16} />,
          onClick: () => setAction('remote')
        }
      : null,
    peer?.available
      ? {
          key: 'nearby',
          label: copy('查找附近设备'),
          icon: <Radio size={16} />,
          onClick: () => setAction('nearby')
        }
      : peerUnavailable
        ? {
            key: 'devices',
            icon: <Radio size={16} />,
            label: copy('管理设备连接'),
            onClick: () => management.manage('devices')
          }
        : null,
    {
      key: 'enterprise',
      label: copy(enterpriseUnavailable ? '管理企业连接' : '连接企业'),
      icon: <Building2 size={16} />,
      onClick: () => {
        if (enterpriseUnavailable) management.manage('enterprise');
        else setAction('enterprise');
      }
    }
  ];
  return (
    <>
      {settings}
      {canInvite && !compact && (
        <Button variant="outlined" icon={<QrCode size={16} />} onClick={() => setAction('invite')}>
          {copy('出示邀请')}
        </Button>
      )}
      {standalone ? (
        <>
          <Button
            type="primary"
            aria-haspopup="dialog"
            icon={<Plus size={16} />}
            onClick={() => setAction('choose')}
          >
            {copy('添加连接')}
          </Button>
          {action === 'choose' && (
            <SystemScanDialog
              open
              startCamera={false}
              onClose={close}
              renderManualEntry={(preview, error) => (
                <StarmapAddDialog
                  close={close}
                  preview={preview}
                  error={error}
                  options={items.filter((item) => !!item && item.key !== 'code')}
                />
              )}
            />
          )}
        </>
      ) : (
        <Dropdown
          rootClassName={compact ? 'keeco-sheet-actions' : undefined}
          trigger={['click']}
          placement="bottomRight"
          menu={{ items }}
        >
          <ConnectionActionButton
            type="primary"
            mobileAction={compact ? 'primary' : undefined}
            icon={<Plus size={16} />}
            aria-label={copy('添加连接')}
            aria-haspopup="menu"
          >
            {copy('添加连接')} <ChevronDown size={14} aria-hidden />
          </ConnectionActionButton>
        </Dropdown>
      )}
      {(action === 'scan' || action === 'code') && (
        <SystemScanDialog
          open
          title={copy(action === 'scan' ? '扫一扫' : '使用连接码')}
          startCamera={action === 'scan'}
          onClose={close}
        />
      )}
      {peer?.available &&
        (action === 'nearby' ||
          (action === 'invite' && canInvite) ||
          (action === 'remote' && canJoinRemote)) && (
          <PeerConnectDialog
            name={peer.device?.label ?? peer.defaultDeviceLabel ?? copy('本机设备')}
            clientOnly={peer.clientOnly}
            remoteAvailable={Boolean(peer.remoteAvailable)}
            initialTab={action === 'remote' ? 'join' : action}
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
