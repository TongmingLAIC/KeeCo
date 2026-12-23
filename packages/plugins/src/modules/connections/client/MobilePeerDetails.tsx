import { ArrowLeft, ChevronLeft } from 'lucide-react';
import { androidPresentation } from '@keeco/shared/host/mobilePresentation';
import { Link } from 'react-router-dom';
import {
  peerErrorMessage,
  type PeerConnectionView,
  type PeerSessionDirectoryGroup
} from '@keeco/contracts';
import { Button, Modal, StatusNotice } from '@keeco/components/basic';
import { Disclosure } from '@keeco/components/basic/Disclosure';
import { SpectrumIcon } from '@keeco/shared/icons/SpectrumIcon';
import { interfaceCopy as copy } from '@keeco/shared/interfaceCopy';
import next from '@keeco/shared/assets/mobile/chevronRight.svg';
import { peerDeviceStatus, peerSessionStatus } from './peerSessionPresentation';
import './MobilePeer.css';

export function MobilePeerDetails({
  pair,
  group,
  check,
  disabled,
  onCheck,
  onNetwork,
  onDisconnect,
  onClose
}: {
  pair: PeerConnectionView;
  group?: PeerSessionDirectoryGroup | undefined;
  check?: { pending: boolean; error?: string; message?: string } | undefined;
  disabled: boolean;
  onCheck(): void;
  onNetwork?: (() => void) | undefined;
  onDisconnect(): void;
  onClose(): void;
}) {
  const android = androidPresentation();
  const Back = android ? ArrowLeft : ChevronLeft;
  const stopped = pair.networkStopped && !pair.endpoint;
  const path = pair.connection?.path;
  // A failed or in-progress connection outranks the last successful path, so the
  // detail does not keep claiming "recently reached over the local network"
  // while the connection is actually blocked or unreachable.
  // The state names the class of failure; connection.error carries the exact
  // peer code (e.g. peer_not_authorized) and is the only place that reason lives.
  const connectionReason =
    pair.connection?.error && pair.connection.state !== 'connected'
      ? peerErrorMessage(pair.connection.error)
      : undefined;
  const connectionState =
    pair.connection?.state === 'connecting'
      ? '正在连接…'
      : pair.connection?.state === 'blocked'
        ? connectionReason
          ? '连接已停止，请检查身份或访问权限（' + connectionReason + '）'
          : '连接已停止，请检查身份或访问权限'
        : pair.connection?.state === 'unavailable'
          ? connectionReason
            ? '暂时无法连接，可重试检查连接（' + connectionReason + '）'
            : '暂时无法连接，可重试检查连接'
          : undefined;
  const connectionLabel =
    connectionState ??
    (stopped
      ? '跨网已停止'
      : pair.networkNegotiating
        ? '等待对方允许跨网络连接'
        : path === 'lan'
          ? '最近通过附近网络访问'
          : path === 'webrtc-direct'
            ? '最近通过直连访问'
            : path === 'wss-relay'
              ? '最近通过连接服务访问'
              : pair.connectionMode === 'lan-only'
                ? '仅局域网可用'
                : undefined);
  const sessions =
    !stopped && group?.state === 'available'
      ? group.sessions.filter((session) => (session.pairingId ?? group.pairingId) === pair.id)
      : [];
  const grants = new Map(pair.grants.map((grant) => [grant.id, grant]));
  const status = stopped ? '请先恢复跨网络连接' : group && peerSessionStatus(group);
  return (
    <Modal
      open
      className="peer-mobile-panel"
      classNames={{
        container: 'peer-mobile-container',
        header: 'peer-mobile-header',
        title: 'peer-mobile-title',
        close: 'peer-mobile-back'
      }}
      title={<span data-android={android || undefined}>{copy('设备详情')}</span>}
      closeIcon={<Back size={23} strokeWidth={1.8} aria-hidden />}
      overlaySize="full"
      footer={null}
      onCancel={onClose}
    >
      <div className="peer-mobile peer-mobile-details">
        <div className="peer-mobile-summary">
          <SpectrumIcon name="desktop" size={34.692} fitArtwork />
          <span>
            <strong>{pair.label}</strong>
            {connectionLabel && <small>{copy(connectionLabel)}</small>}
            {group && !stopped && (
              <em data-available={group.state === 'available' || undefined}>
                {copy(peerDeviceStatus(group))}
              </em>
            )}
          </span>
        </div>
        <h3>{copy('我可访问')}</h3>
        <div className="peer-mobile-choices">
          <Link to={'/?homeDevice=' + encodeURIComponent(pair.peerDeviceId)} onClick={onClose}>
            <span className="peer-mobile-icon">
              <SpectrumIcon name="chat" size={30.462} fitArtwork />
            </span>
            <span>
              {copy('设备会话')}
              {status && <small>{copy(status)}</small>}
            </span>
            <img src={next} alt="" />
          </Link>
          {sessions.length > 0 && (
            <Disclosure>
              <Disclosure.Summary>
                <span className="peer-mobile-icon">
                  <SpectrumIcon name="shield" size={30.462} fitArtwork />
                </span>
                {copy('可用授权')}
              </Disclosure.Summary>
              {sessions.map((session) => {
                const grant = grants.get(session.grantId);
                return (
                  <div key={session.grantId + ':' + session.id} className="peer-mobile-grant">
                    {session.title || copy('新会话')}
                    <small>
                      {[
                        session.actions.includes('input.submit') ? copy('发送消息') : copy('只读'),
                        session.actions.includes('attachment.submit') && copy('发送附件'),
                        session.actions.includes('control.stop') && copy('停止运行'),
                        session.actions.includes('approval.respond') && copy('响应审批')
                      ]
                        .filter(Boolean)
                        .join(' · ')}
                    </small>
                    {grant && (
                      <small>
                        {grant.revoked ? (
                          copy('已撤销')
                        ) : Date.parse(grant.expiresAt) <= Date.now() ? (
                          copy('已到期')
                        ) : (
                          <time dateTime={grant.expiresAt}>
                            {copy('有效至 {{v0}}', {
                              v0: new Date(grant.expiresAt).toLocaleString()
                            })}
                          </time>
                        )}
                      </small>
                    )}
                  </div>
                );
              })}
            </Disclosure>
          )}
        </div>
        <h3>{copy('连接管理')}</h3>
        <div className="peer-mobile-choices">
          <div className="peer-mobile-row">
            <span className="peer-mobile-icon">
              <SpectrumIcon name="audit" size={30.462} fitArtwork />
            </span>
            <span>
              {copy('连接状态')}
              {check?.pending ? (
                <small role="status">{copy('正在检查连接…')}</small>
              ) : (
                pair.connection && (
                  <small>{new Date(pair.connection.observedAt).toLocaleString()}</small>
                )
              )}
            </span>
            <Button loading={check?.pending} disabled={disabled} onClick={onCheck}>
              {copy('检查连接')}
            </Button>
          </div>
          {check?.error && <StatusNotice tone="error">{check.error}</StatusNotice>}
          {!stopped && check?.message && (
            <StatusNotice tone="success" role="status">
              {check.message}
            </StatusNotice>
          )}
          {onNetwork && (
            <div className="peer-mobile-row">
              <span className="peer-mobile-icon">
                <SpectrumIcon name="connection" size={30.462} fitArtwork />
              </span>
              <span>
                {copy('跨网络连接')}
                {pair.connectionMode && pair.connectionMode !== 'lan-only' && (
                  <small>
                    {copy(pair.connectionMode === 'direct-preferred' ? '自动直连' : '通过连接服务')}
                  </small>
                )}
                {pair.networkStopped ? (
                  <small>{copy('已停止跨网络连接。')}</small>
                ) : pair.networkNegotiating ? (
                  <small role="status">
                    {copy('正在等待对方允许连接。双方已允许时，请保持电脑在线，手机会自动重试。')}
                  </small>
                ) : pair.networkAutoRenew ? (
                  <small>
                    {copy(
                      pair.networkMutualAutoRenew
                        ? '双方已开启自动续期'
                        : '仅本机持续允许，连接时长取决于对方许可'
                    )}
                  </small>
                ) : (
                  pair.networkExpiresAt && (
                    <small>
                      {copy('有效至 {{v0}}', {
                        v0: new Date(pair.networkExpiresAt).toLocaleString()
                      })}
                    </small>
                  )
                )}
              </span>
              <Button
                aria-label={copy('跨网络连接')}
                disabled={disabled || check?.pending}
                onClick={onNetwork}
              >
                {copy('设置')}
              </Button>
            </div>
          )}
        </div>
        <p>{copy('断开后将停止访问这台设备的共享资源。')}</p>
        <Button danger disabled={disabled || check?.pending} onClick={onDisconnect}>
          {copy('断开设备')}
        </Button>
      </div>
    </Modal>
  );
}
