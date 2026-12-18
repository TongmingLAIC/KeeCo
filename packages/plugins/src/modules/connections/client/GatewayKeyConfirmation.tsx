import { useEffect, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { Link, useInRouterContext } from 'react-router-dom';
import type { GatewayKeyTransfer } from '@keeco/contracts';
import { Button, Modal, StatusNotice } from '@keeco/components/basic';
import { apiRequest } from '@keeco/shared/api/client';
import { ApiError } from '@keeco/shared/api/errors';
import { createClientCorrelationToken } from '@keeco/shared/api/idempotency';
import { hostCapability } from '@keeco/shared/host/hostCapabilities';
import { interfaceCopy as t } from '@keeco/shared/interfaceCopy';

export function GatewayKeyConfirmation({
  open,
  transfer,
  onClose,
  onRescan
}: {
  open: boolean;
  transfer: GatewayKeyTransfer;
  onClose(): void;
  onRescan(): void;
}) {
  const client = useQueryClient();
  const inRouter = useInRouterContext();
  const mobile = hostCapability('mobileRuntime');
  const { origin, name, ticket, expiresAt } = transfer;
  const expires = Date.parse(expiresAt);
  const [expired, setExpired] = useState(() => expires <= Date.now());
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const [providerId, setProviderId] = useState('');
  useEffect(() => {
    if (expired || busy || providerId) return;
    const timer = window.setTimeout(() => setExpired(true), Math.max(0, expires - Date.now()));
    return () => window.clearTimeout(timer);
  }, [expires, expired, busy, providerId]);

  async function confirm() {
    if (busy || providerId || !hostCapability('mobileRuntime')) return;
    if (expires <= Date.now()) return setExpired(true);
    setBusy(true);
    setFailed(false);
    try {
      const { data } = await apiRequest<{ data: { id: string } }>(
        '/api/self/v1/maas/providers/import-gateway-key',
        {
          method: 'POST',
          body: {
            origin,
            ticket,
            name: 'KeeCo · ' + name,
            providerKey: 'setup-' + createClientCorrelationToken().slice('client:'.length)
          }
        }
      );
      setProviderId(data.id);
      void client.invalidateQueries({ queryKey: ['self'] });
      void client.invalidateQueries({ queryKey: ['modelSetup'] });
    } catch (error) {
      if (error instanceof ApiError && error.status === 410) setExpired(true);
      else setFailed(true);
    } finally {
      setBusy(false);
    }
  }

  return (
    <Modal
      open={open}
      title={t(providerId ? 'API Key 已添加' : '添加 API Key')}
      overlaySize="compact"
      footer={null}
      keyboard={!busy}
      closable={!busy}
      mask={{ closable: !busy }}
      onCancel={() => {
        if (!busy) onClose();
      }}
    >
      <div className="connection-scan-form connection-scan-dialog">
        <dl className="connection-scan-facts">
          <dt>{t('站点')}</dt>
          <dd dir="ltr">{origin}</dd>
          <dt>{t('名称')}</dt>
          <dd>
            <bdi>{name}</bdi>
          </dd>
        </dl>
        {providerId ? (
          <StatusNotice tone="success" role="status">
            {t('已保存到本机的「模型服务」。选择模型后即可使用。')}
          </StatusNotice>
        ) : !mobile ? (
          <StatusNotice tone="warning">
            {t('请使用 KeeCo 手机端的「扫一扫」添加 API Key。')}
          </StatusNotice>
        ) : expired || failed ? (
          <StatusNotice tone="error" role="alert">
            {t(
              expired
                ? '二维码已过期或已使用，请在网页上重新生成。'
                : '添加失败，请检查手机网络和应用版本，再重新生成二维码。'
            )}
          </StatusNotice>
        ) : (
          <p className="connection-scan-notes">
            {t('请核对站点。确认后，KeeCo 将从该站点领取 API Key 并保存到本机，不会更改默认模型。')}
          </p>
        )}
        <div className="connection-scan-actions">
          {providerId || !mobile ? (
            <>
              {providerId && inRouter && (
                <Link
                  to={
                    '/settings/models?tab=services&provider=' +
                    encodeURIComponent(providerId) +
                    '&add=model'
                  }
                  onClick={onClose}
                >
                  {t('选择模型')}
                </Link>
              )}
              <Button type="primary" onClick={onClose}>
                {t('完成')}
              </Button>
            </>
          ) : (
            <>
              <Button className="keeco-decision-cancel" disabled={busy} onClick={onClose}>
                {t('取消')}
              </Button>
              {expired || failed ? (
                <Button type="primary" onClick={onRescan}>
                  {t('重新扫描')}
                </Button>
              ) : (
                <Button type="primary" loading={busy} onClick={() => void confirm()}>
                  {t('确认添加')}
                </Button>
              )}
            </>
          )}
        </div>
      </div>
    </Modal>
  );
}
