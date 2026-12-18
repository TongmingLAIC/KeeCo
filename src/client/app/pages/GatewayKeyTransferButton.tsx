import { useCallback, useEffect, useRef, useState } from 'react';
import { QrCode } from 'lucide-react';
import { gatewayKeyTransferCode, gatewayKeyTransferSchema } from '@keeco/contracts';
import { Button, IconButton, Modal, QRCode, StatusNotice } from '@keeco/components/basic';
import { gatewayAPIKeysApi, type GatewayAPIKeyView } from '@keeco/shared/api';
import { interfaceCopy as t } from '@keeco/shared/interfaceCopy';

type Display = { code: string; expires: number } | 'loading' | 'expired' | 'failed' | 'unreachable';

export function GatewayKeyTransferButton({
  entry: { id, name },
  compact
}: {
  entry: GatewayAPIKeyView;
  compact: boolean;
}) {
  const [display, setDisplay] = useState<Display>();
  const [now, setNow] = useState(Date.now);
  const pending = useRef<ReturnType<typeof gatewayAPIKeysApi.transfer> | null>(null);
  const open = display !== undefined;
  const hide = useCallback(() => {
    // Closing during issuance must also cancel the ticket once the response arrives.
    void pending.current
      ?.then(({ ticket }) => gatewayAPIKeysApi.cancelTransfer(id, ticket))
      .catch(() => {});
    pending.current = null;
    setDisplay(undefined);
  }, [id]);
  useEffect(() => {
    if (!open) return;
    window.addEventListener('pagehide', hide);
    return () => {
      window.removeEventListener('pagehide', hide);
      hide();
    };
  }, [hide, open]);
  useEffect(() => {
    if (typeof display !== 'object') return;
    const timer = window.setInterval(() => {
      const time = Date.now();
      if (time >= display.expires) {
        pending.current = null;
        setDisplay('expired');
      } else setNow(time);
    }, 1000);
    return () => window.clearInterval(timer);
  }, [display]);

  async function generate() {
    if (pending.current) return;
    const { origin } = window.location;
    if (!gatewayKeyTransferSchema.shape.origin.safeParse(origin).success)
      return setDisplay('unreachable');
    setDisplay('loading');
    const request = gatewayAPIKeysApi.transfer(id);
    pending.current = request;
    try {
      const { ticket, expiresAt } = await request;
      if (pending.current !== request) return;
      const code = gatewayKeyTransferCode({ version: 1, origin, name, ticket, expiresAt });
      const expires = Date.parse(expiresAt);
      const time = Date.now();
      if (expires <= time) {
        hide();
        setDisplay('expired');
        return;
      }
      setNow(time);
      setDisplay({ code, expires });
    } catch {
      if (pending.current !== request) return;
      hide();
      setDisplay('failed');
    }
  }

  const title = t('手机扫码添加');
  return (
    <>
      {compact ? (
        <IconButton
          label={title + ' ' + name}
          title={title}
          hoverStyle="highlight"
          icon={<QrCode size={15} aria-hidden />}
          onClick={() => void generate()}
        />
      ) : (
        <Button icon={<QrCode size={16} aria-hidden />} onClick={() => void generate()}>
          {title}
        </Button>
      )}
      {display && (
        <Modal open overlaySize="compact" title={title} onCancel={hide} footer={null}>
          <div className="gateway-key-transfer">
            <strong>{name}</strong>
            {typeof display === 'object' ? (
              <>
                <span>{t('用 KeeCo 手机端「扫一扫」添加 API Key')}</span>
                <QRCode value={display.code} size={256} />
                <small>
                  {t('仅可使用一次，{{seconds}} 秒后过期。请勿截图或转发。', {
                    seconds: Math.ceil((display.expires - now) / 1000)
                  })}
                </small>
              </>
            ) : display === 'unreachable' ? (
              <StatusNotice tone="warning">
                {t('请通过手机可访问的 HTTPS 地址打开 KeeCo 网页，再生成导入二维码。')}
              </StatusNotice>
            ) : display === 'loading' ? (
              <StatusNotice role="status" tone="loading">
                {t('正在生成二维码…')}
              </StatusNotice>
            ) : (
              <>
                {display === 'expired' ? (
                  <StatusNotice role="status" tone="neutral">
                    {t('二维码已过期')}
                  </StatusNotice>
                ) : (
                  <StatusNotice role="alert" tone="error">
                    {t('无法生成二维码，请检查密钥状态和网络后重试。')}
                  </StatusNotice>
                )}
                <Button onClick={() => void generate()}>{t('重新生成')}</Button>
              </>
            )}
          </div>
        </Modal>
      )}
    </>
  );
}
