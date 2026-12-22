import { isHostOAuthCallbackUrl } from '@keeco/contracts';

const authorize = 'https://accounts.feishu.cn/open-apis/authen/v1/authorize';
export const feishuLoginTokenUrl = 'https://accounts.feishu.cn/oauth/v3/token';
const userInfo = 'https://open.feishu.cn/open-apis/authen/v1/user_info';

export function feishuOAuthConfig(
  hostname: string,
  row: Record<string, unknown>,
  hasSecret: boolean
) {
  const authUrl = String(row.auth_url || authorize);
  const tokenUrl = String(row.token_url || feishuLoginTokenUrl);
  const userInfoUrl = String(row.user_info_url || userInfo);
  const ready = Boolean(
    row.enabled &&
    String(row.client_id ?? '').trim() &&
    hasSecret &&
    isHostOAuthCallbackUrl('feishu', String(row.redirect_uri ?? ''), hostname) &&
    [authorize, 'https://open.feishu.cn/open-apis/authen/v1/authorize'].includes(authUrl) &&
    [feishuLoginTokenUrl, 'https://open.feishu.cn/open-apis/authen/v2/oauth/token'].includes(
      tokenUrl
    ) &&
    userInfoUrl === userInfo
  );
  return { authUrl, tokenUrl, userInfoUrl, ready };
}
