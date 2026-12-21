import { useEffect } from 'react';
import { Smartphone } from 'lucide-react';
import { Button, QRCode } from '@keeco/components/basic';
import { useMobileForm } from '@keeco/shared/hooks/useMobileForm';
import { interfaceCopy as copy } from '@keeco/shared/interfaceCopy';
import { feishuAuthorizationUrl } from '../authorization-url';
import './connection.css';

export function phoneAuthorizationUrl(value: string, mobile: boolean) {
  let url: URL;
  try {
    url = new URL(feishuAuthorizationUrl(value));
  } catch {
    return null;
  }
  const query = url.searchParams;
  if (url.pathname === '/open-apis/authen/v1/authorize') {
    // Keep state and PKCE in the initiating flow. Never show OAuth callbacks as a QR code.
    if (
      !mobile ||
      window.location.protocol !== 'https:' ||
      query.get('redirect_uri') !== window.location.origin + '/api/v1/connections/oauth/callback' ||
      query.get('code_challenge_method') !== 'S256' ||
      !query.get('code_challenge') ||
      !query.get('state') ||
      query.get('response_type') !== 'code' ||
      [...query.keys()].some(
        (key) =>
          ![
            'client_id',
            'scope',
            'state',
            'redirect_uri',
            'response_type',
            'code_challenge',
            'code_challenge_method'
          ].includes(key) || query.getAll(key).length !== 1
      )
    )
      return null;
  } else if (
    [...query.keys()].some((key) => key !== 'user_code') ||
    query.getAll('user_code').length > 1 ||
    (query.has('user_code') && !/^[A-Za-z0-9_-]{1,128}$/.test(query.get('user_code')!)) ||
    (url.pathname === '/page/cli' && !query.has('user_code'))
  )
    return null;
  if (!mobile) return url.href;
  const link = new URL('https://applink.feishu.cn/client/web_url/open');
  link.searchParams.set('mode', 'window');
  link.searchParams.set('url', url.href);
  return link.href;
}

export function FeishuPhoneAuthorization({
  url,
  onCheck
}: {
  url: string;
  onCheck?: (() => void) | undefined;
}) {
  const mobile = useMobileForm();
  const target = phoneAuthorizationUrl(url, mobile);
  useEffect(() => {
    if (!mobile || !target || !onCheck) return;
    const resume = () => {
      if (document.visibilityState === 'visible') onCheck();
    };
    document.addEventListener('visibilitychange', resume);
    return () => document.removeEventListener('visibilitychange', resume);
  }, [mobile, target, onCheck]);
  if (!target) return null;
  return (
    <div className="feishu-phone-authorization">
      {mobile ? (
        <Button
          type="primary"
          href={target}
          target="_blank"
          rel="noopener noreferrer"
          icon={<Smartphone size={16} aria-hidden />}
        >
          {copy('打开飞书 App')}
        </Button>
      ) : (
        <>
          <QRCode value={target} size={184} />
          <strong>{copy('用手机飞书扫码')}</strong>
        </>
      )}
      <span>{copy('核对飞书账号和权限，确认后返回 KeeCo。')}</span>
    </div>
  );
}
