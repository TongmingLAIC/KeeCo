import type { AuthStep, AuthStepInput, HostFacts, ProviderAppView } from '@keeco/contracts';
import type {
  AttemptHandle,
  AuthMethodDefinition,
  AuthResult,
  ProviderDefinition
} from '../registry.js';
import {
  AuthMethodError,
  authResultOf,
  pkcePair,
  randomToken,
  requireInputKind,
  tokenPost
} from './common.js';

/**
 * OAuth 2.0 授权码 + PKCE（§4.4）。公开客户端一律 S256；state 与
 * verifier 存在尝试秘密里，统一回调按 state 定位（引擎已落散列）。
 * 提供方的参数名差异经 options 适配。
 */
export function createOAuthPkceAuthMethod(
  options: { clientIdParam?: string; usePkce?: boolean } = {}
): AuthMethodDefinition {
  const clientIdParam = options.clientIdParam ?? 'client_id';
  const usePkce = options.usePkce ?? true;
  return {
    id: 'oauth-pkce',
    available(
      provider: ProviderDefinition,
      app: ProviderAppView | null,
      _host: HostFacts
    ): boolean {
      return Boolean(
        provider.endpoints.authorize &&
        provider.endpoints.token &&
        app?.clientId &&
        app.redirectUris.length > 0
      );
    },
    async begin(attempt: AttemptHandle): Promise<AuthStep> {
      if (!attempt.app) throw new AuthMethodError('app_missing', '认证方式需要已登记的应用');
      const authorizeUrl = attempt.provider.endpoints.authorize;
      const tokenUrl = attempt.provider.endpoints.token;
      if (!authorizeUrl || !tokenUrl)
        throw new AuthMethodError('endpoints_missing', '提供方缺少授权端点');
      const redirectUri = attempt.app.redirectUris[0]!;
      attempt.provider.hooks.validateOAuthRequest?.(redirectUri, attempt.requestedScopes);
      const state = randomToken(16);
      await attempt.putSecret('state', state);
      await attempt.putSecret('redirect_uri', redirectUri);
      let challenge: string | null = null;
      if (usePkce) {
        const pair = pkcePair();
        await attempt.putSecret('verifier', pair.verifier);
        challenge = pair.challenge;
      }
      const url = new URL(authorizeUrl);
      url.searchParams.set('response_type', 'code');
      url.searchParams.set(clientIdParam, attempt.app.clientId);
      url.searchParams.set('redirect_uri', redirectUri);
      if (attempt.requestedScopes.length)
        url.searchParams.set('scope', attempt.requestedScopes.join(' '));
      url.searchParams.set('state', state);
      if (challenge) {
        url.searchParams.set('code_challenge', challenge);
        url.searchParams.set('code_challenge_method', 'S256');
      }
      return { kind: 'open-url', url: url.toString() };
    },
    async continue(attempt: AttemptHandle, input: AuthStepInput): Promise<AuthStep | AuthResult> {
      if (!attempt.app) throw new AuthMethodError('app_missing', '认证方式需要已登记的应用');
      const callback = requireInputKind(input, 'callback');
      if (typeof callback.query['error'] === 'string') {
        throw new AuthMethodError(`oauth_${callback.query['error']}`, '提供方拒绝了授权');
      }
      const code = callback.query['code'];
      const returnedState = callback.query['state'];
      if (typeof code !== 'string' || !code)
        throw new AuthMethodError('code_missing', '回调缺少授权码');
      const expectedState = await attempt.getSecret('state');
      if (typeof expectedState !== 'string' || returnedState !== expectedState) {
        throw new AuthMethodError('state_mismatch', '回调 state 不匹配');
      }
      const verifier = await attempt.getSecret('verifier');
      const redirectUri = await attempt.getSecret('redirect_uri');
      if (typeof redirectUri !== 'string') {
        throw new AuthMethodError('verifier_missing', '尝试缺少回调材料');
      }
      if (attempt.app.appType === 'product' && redirectUri !== attempt.app.redirectUris[0]) {
        throw new AuthMethodError('redirect_uri_changed', '回调地址已更新，请重新授权。');
      }
      if (usePkce && typeof verifier !== 'string') {
        throw new AuthMethodError('verifier_missing', '尝试缺少 PKCE 材料');
      }
      const tokenUrl = attempt.provider.endpoints.token!;
      const params: Record<string, string> = {
        grant_type: 'authorization_code',
        code,
        redirect_uri: redirectUri,
        [clientIdParam]: attempt.app.clientId
      };
      if (usePkce && typeof verifier === 'string') params['code_verifier'] = verifier;
      const clientSecret = await attempt.getSecret('client_secret');
      if (typeof clientSecret === 'string' && clientSecret) params['client_secret'] = clientSecret;
      const data = await tokenPost(attempt.fetch, tokenUrl, params);
      const result = authResultOf(attempt, data);
      const canonicalize = attempt.provider.hooks.canonicalOAuthScopes;
      return canonicalize
        ? { ...result, grantedScopes: canonicalize(result.grantedScopes) }
        : result;
    }
  };
}
