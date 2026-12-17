import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import type { PeerConnectionView } from '@keeco/contracts';
import { Button, Checkbox, FormActions, ProductStatus } from '@keeco/components/basic';
import { useMobileForm } from '@keeco/shared/hooks/useMobileForm';
import { interfaceCopy } from '@keeco/shared/interfaceCopy';
import { ConnectionVerification } from './ConnectionVerification';
import { useState } from 'react';
import { ChevronRight, Monitor, MonitorSmartphone } from 'lucide-react';

export function PeerConnectionStatus({
  pair
}: {
  pair: Pick<
    PeerConnectionView,
    'state' | 'revocationPending' | 'acknowledged' | 'direction' | 'awaitingReceipt'
  >;
}) {
  const value = pair.revocationPending
    ? 'revoking'
    : pair.state === 'pending' || (pair.state === 'paired' && !pair.acknowledged)
      ? 'confirmation'
      : pair.state === 'expired'
        ? 'request_expired'
        : pair.state;
  const detail =
    value === 'confirmation'
      ? interfaceCopy(
          pair.awaitingReceipt
            ? '连接码已过期，正在向电脑确认配对结果…'
            : pair.direction === 'incoming' && pair.state === 'pending'
              ? '请核对两台设备上的数字'
              : '等待另一台设备确认'
        )
      : value === 'revoking'
        ? interfaceCopy('本机访问已撤销，对方尚未确认收到')
        : undefined;
  return <ProductStatus domain="device" value={value} description={detail} />;
}

/** Pairing is not a resource grant or proof that a device is currently reachable. */
export function PeerPairingStatus({
  pair,
  localDeviceLabel,
  busy,
  clientOnly,
  restored = false,
  ownerSessionAccessAvailable,
  onDecide
}: {
  pair: PeerConnectionView;
  localDeviceLabel: string;
  busy: boolean;
  clientOnly?: boolean | undefined;
  restored?: boolean;
  ownerSessionAccessAvailable?: boolean | undefined;
  onDecide(approve: boolean, useOwnerSessions?: true): void;
}) {
  const mobile = useMobileForm();
  const [useOwnerSessions, setUseOwnerSessions] = useState(() => !mobile);
  const grantOwnerSessions = ownerSessionAccessAvailable && useOwnerSessions;
  const complete = pair.state === 'paired' && pair.acknowledged && !pair.revocationPending;
  const reject = (
    <Button variant="outlined" disabled={busy} onClick={() => onDecide(false)}>
      {interfaceCopy('拒绝')}
    </Button>
  );
  if (pair.state === 'pending' && pair.direction === 'incoming') {
    return (
      <div className="local-peer-verification peer-pairing-confirmation">
        <div className="peer-pairing-devices">
          <div className="peer-pairing-device">
            <span className="peer-pairing-icon" aria-hidden>
              <MonitorSmartphone size={24} />
            </span>
            <strong>{pair.label}</strong>
            <span>{interfaceCopy('请求连接的设备')}</span>
          </div>
          <div className="peer-pairing-path" aria-hidden>
            <ChevronRight size={14} />
          </div>
          <div className="peer-pairing-device">
            <span className="peer-pairing-icon" aria-hidden>
              <Monitor size={24} />
            </span>
            <strong>{localDeviceLabel}</strong>
            <span>{interfaceCopy('本机')}</span>
          </div>
        </div>
        <ConnectionVerification code={pair.verificationCode} comparison />
        <div className="peer-pairing-permissions">
          {ownerSessionAccessAvailable && (
            <Checkbox
              checked={useOwnerSessions}
              disabled={busy}
              onChange={(event) => setUseOwnerSessions(event.target.checked)}
            >
              {interfaceCopy('这是我的设备，可用我的账号访问会话')}
            </Checkbox>
          )}
          <p>
            {interfaceCopy(
              '点击「一致，允许连接」，即表示你同意在两台设备间同步已授权的数据和记忆。'
            )}
          </p>
        </div>
        <FormActions align={mobile ? 'start' : 'end'} className="peer-pairing-actions">
          {!mobile && reject}
          <Button
            type="primary"
            loading={busy}
            disabled={!pair.verificationCode}
            onClick={() => onDecide(true, grantOwnerSessions || undefined)}
          >
            {interfaceCopy('一致，允许连接')}
          </Button>
          {mobile && reject}
        </FormActions>
      </div>
    );
  }
  return (
    <div className="local-peer-verification">
      <strong>{pair.label}</strong>
      <StatusNotice
        as="p"
        tone={
          pair.awaitingReceipt
            ? 'loading'
            : complete || pair.state === 'pending' || pair.state === 'rejected'
              ? 'info'
              : pair.state === 'paired'
                ? 'loading'
                : 'warning'
        }
        role="status"
      >
        {interfaceCopy(
          complete
            ? restored
              ? '跨网络连接已恢复'
              : '配对完成'
            : pair.state === 'paired'
              ? '等待另一台设备确认完成…'
              : pair.awaitingReceipt
                ? '连接码已过期，正在向电脑确认配对结果…'
                : pair.state === 'pending'
                  ? '请在另一台设备上核对并允许连接'
                  : pair.state === 'rejected'
                    ? pair.direction === 'incoming'
                      ? '已拒绝连接'
                      : '对方已拒绝连接'
                    : pair.state === 'expired'
                      ? '连接请求已过期'
                      : '连接已撤销'
        )}
      </StatusNotice>
      {pair.state === 'pending' && !pair.awaitingReceipt && (
        <ConnectionVerification code={pair.verificationCode} />
      )}
      {complete && !clientOnly && (
        <StatusNotice
          as="p"
          tone={
            pair.useOwnerSessions ||
            pair.grants.some((grant) => !grant.revoked && Date.parse(grant.expiresAt) > Date.now())
              ? 'warning'
              : 'neutral'
          }
        >
          {interfaceCopy(
            pair.useOwnerSessions
              ? '此设备可用你的账号访问会话。'
              : pair.grants.some(
                    (grant) => !grant.revoked && Date.parse(grant.expiresAt) > Date.now()
                  )
                ? '已保留现有访问权限。'
                : '尚未允许访问本机内容。'
          )}
        </StatusNotice>
      )}
    </div>
  );
}
