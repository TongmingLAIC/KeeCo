import { isHostOAuthCallbackUrl } from '@keeco/contracts';

const official = (value: string) => {
  try {
    const url = new URL(value);
    return (
      url.protocol === 'https:' &&
      url.hostname === 'open.feishu.cn' &&
      !url.username &&
      !url.password &&
      !url.port
    );
  } catch {
    return false;
  }
};

export function feishuOAuthConfig(
  hostname: string,
  row: Record<string, unknown>,
  hasSecret: boolean
) {
  const authUrl = String(row.auth_url || 'https://open.feishu.cn/open-apis/authen/v1/authorize');
  const tokenUrl = String(
    row.token_url || 'https://open.feishu.cn/open-apis/authen/v2/oauth/token'
  );
  const userInfoUrl = String(
    row.user_info_url || 'https://open.feishu.cn/open-apis/authen/v1/user_info'
  );
  const ready = Boolean(
    row.enabled &&
    String(row.client_id ?? '').trim() &&
    hasSecret &&
    isHostOAuthCallbackUrl('feishu', String(row.redirect_uri ?? ''), hostname) &&
    [authUrl, tokenUrl, userInfoUrl].every(official)
  );
  return { authUrl, tokenUrl, userInfoUrl, ready };
}
