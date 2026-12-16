import { SpectrumIcon } from '@keeco/shared/icons/SpectrumIcon';
import { Button, ContentState, ListItemButton } from '@keeco/components/basic';
import { Link } from 'react-router-dom';
import { useState } from 'react';
import { interfaceCopy } from '@keeco/shared/interfaceCopy';
import './MobileRemoteSession.css';

export function MobileRemoteFailure({
  revoked,
  description,
  pairingId,
  onRetry
}: {
  revoked: boolean;
  description?: string | undefined;
  pairingId: string;
  onRetry(): Promise<void>;
}) {
  const [busy, setBusy] = useState(false);
  return (
    <ContentState
      className="mobile-remote-failure"
      tone="warning"
      icon={<SpectrumIcon name={revoked ? 'shield' : 'desktop'} size={134} fitArtwork />}
      title={interfaceCopy(revoked ? '会话访问权限已失效' : '设备会话读取失败')}
      description={revoked ? interfaceCopy('请在对方设备确认连接和访问权限。') : description}
      actions={
        <>
          <Button
            mobileAction="secondary"
            loading={busy}
            onClick={async () => {
              setBusy(true);
              try {
                await onRetry();
              } finally {
                setBusy(false);
              }
            }}
          >
            {interfaceCopy('重试')}
          </Button>
          <Link to={'/profile/devices?peer=' + encodeURIComponent(pairingId)}>
            {interfaceCopy('检查设备')}
          </Link>
        </>
      }
    />
  );
}

export function MobileRemoteOrigin({
  label,
  readOnly,
  onReturn
}: {
  label: string;
  readOnly: boolean;
  onReturn(): void;
}) {
  return (
    <ListItemButton variant="cell" className="mobile-remote-return" onClick={onReturn}>
      <span className="mobile-remote-origin">
        <SpectrumIcon name="desktop" size={25} fitArtwork />
        <span>{label}</span>
        <small>{interfaceCopy(readOnly ? '只读' : '远端设备权限')}</small>
      </span>
    </ListItemButton>
  );
}

export function MobileReadOnlyFooter({ onReturn }: { onReturn(): void }) {
  return (
    <div className="mobile-remote-footer">
      <p>{interfaceCopy('此会话为只读')}</p>
      <Button mobileAction="primary" block onClick={onReturn}>
        {interfaceCopy('返回设备会话')}
      </Button>
    </div>
  );
}
