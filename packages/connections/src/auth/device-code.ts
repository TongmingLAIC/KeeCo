import type { AuthStep, AuthStepInput, HostFacts, ProviderAppView } from '@keeco/contracts';
import type {
  AttemptHandle,
  AuthMethodDefinition,
  AuthResult,
  ProviderDefinition
} from '../registry.js';
import { AuthMethodError, authResultOf, requireInputKind, tokenPost } from './common.js';

async function clientSecret(attempt: AttemptHandle): Promise<string | null> {
  if (attempt.app?.clientType !== 'confidential') return null;
  const secret = await attempt.getSecret('client_secret');
  if (typeof secret !== 'string' || !secret)
    throw new AuthMethodError('client_secret_missing', '应用秘密缺失，请重新登记应用');
  return secret;
}

/**
 * RFC 8628 设备码流（§4.4）。`begin` 展示 user_code；轮询由引擎按
 * `poll` 驱动（服务端轮询，凭租约防多进程重复）。终端错误
 * （access_denied / expired_token）折算为方式内失败。
 */
export function createDeviceCodeAuthMethod(): AuthMethodDefinition {
  return {
    id: 'device-code',
    available(
      provider: ProviderDefinition,
      app: ProviderAppView | null,
      _host: HostFacts
    ): boolean {
      return Boolean(provider.endpoints.deviceCode && provider.endpoints.token && app?.clientId);
    },
    async begin(attempt: AttemptHandle): Promise<AuthStep> {
      if (!attempt.app) throw new AuthMethodError('app_missing', '认证方式需要已登记的应用');
      const deviceCodeUrl = attempt.provider.endpoints.deviceCode;
      const tokenUrl = attempt.provider.endpoints.token;
      if (!deviceCodeUrl || !tokenUrl)
        throw new AuthMethodError('endpoints_missing', '提供方缺少设备码端点');
      const params: Record<string, string> = { client_id: attempt.app.clientId };
      if (attempt.requestedScopes.length) params['scope'] = attempt.requestedScopes.join(' ');
      const secret = await clientSecret(attempt);
      const headers: Record<string, string> = {};
      if (secret) {
        if (attempt.provider.deviceAuthorizationClientAuth === 'basic')
          headers['authorization'] =
            `Basic ${Buffer.from(`${attempt.app.clientId}:${secret}`).toString('base64')}`;
        else params['client_secret'] = secret;
      }
      const data = await tokenPost(attempt.fetch, deviceCodeUrl, params, { headers });
      const deviceCode = data['device_code'];
      const userCode = data['user_code'];
      const verificationUri =
        data['verification_uri_complete'] ?? data['verification_uri'] ?? data['verification_url'];
      const expiresIn = data['expires_in'];
      const interval = data['interval'] ?? 5;
      if (
        data['error'] !== undefined ||
        typeof deviceCode !== 'string' ||
        !deviceCode ||
        typeof userCode !== 'string' ||
        !userCode ||
        typeof verificationUri !== 'string' ||
        typeof expiresIn !== 'number' ||
        !Number.isSafeInteger(expiresIn) ||
        expiresIn <= 0 ||
        !Number.isFinite(new Date(Date.now() + expiresIn * 1000).getTime()) ||
        typeof interval !== 'number' ||
        !Number.isSafeInteger(interval) ||
        interval <= 0 ||
        interval > 3600
      ) {
        throw new AuthMethodError('device_authorization_invalid', '设备码端点返回不完整');
      }
      let url: URL;
      try {
        url = new URL(verificationUri);
      } catch {
        throw new AuthMethodError('device_authorization_invalid', '设备码验证地址无效');
      }
      if (
        url.protocol !== 'https:' ||
        url.username ||
        url.password ||
        !attempt.provider.endpoints.origins.includes(url.origin)
      )
        throw new AuthMethodError('device_authorization_invalid', '设备码验证地址不属于提供方');
      await attempt.putSecret('device_code', deviceCode);
      return {
        kind: 'show-code',
        userCode,
        verificationUri,
        intervalSec: interval,
        expiresAt: new Date(Date.now() + expiresIn * 1000).toISOString()
      };
    },
    async poll(attempt: AttemptHandle): Promise<AuthStep | AuthResult> {
      if (!attempt.app) throw new AuthMethodError('app_missing', '认证方式需要已登记的应用');
      const tokenUrl = attempt.provider.endpoints.token;
      if (!tokenUrl) throw new AuthMethodError('endpoints_missing', '提供方缺少令牌端点');
      const step = attempt.step;
      if (!step || step.kind !== 'show-code')
        throw new AuthMethodError('device_challenge_missing', '设备码授权步骤缺失，请重新授权');
      if (!Number.isFinite(Date.parse(step.expiresAt)) || Date.parse(step.expiresAt) <= Date.now())
        throw new AuthMethodError('device_expired_token', '设备码授权已过期，请重新授权');
      const deviceCode = await attempt.getSecret('device_code');
      if (typeof deviceCode !== 'string')
        throw new AuthMethodError('device_code_missing', '尝试缺少设备码');
      const secret = await clientSecret(attempt);
      const data = await tokenPost(
        attempt.fetch,
        tokenUrl,
        {
          grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
          device_code: deviceCode,
          client_id: attempt.app.clientId,
          ...(secret ? { client_secret: secret } : {})
        },
        { tolerateErrorBody: true }
      );
      if (typeof data['error'] === 'string') {
        const code = data['error'];
        if (code === 'authorization_pending') return { kind: 'waiting' };
        if (code === 'slow_down') return { ...step, intervalSec: step.intervalSec + 5 };
        throw new AuthMethodError(`device_${code}`, `设备码流被拒绝：${code}`);
      }
      return authResultOf(attempt, data);
    },
    async continue(attempt: AttemptHandle, input: AuthStepInput): Promise<AuthStep | AuthResult> {
      if (!attempt.app) throw new AuthMethodError('app_missing', '认证方式需要已登记的应用');
      if (input.kind === 'callback' && typeof input.query['error'] === 'string') {
        throw new AuthMethodError(`device_${input.query['error']}`, '设备码流被拒绝');
      }
      requireInputKind(input, 'confirm');
      // 用户确认只是提示；完成由轮询判定。
      return { kind: 'waiting' };
    }
  };
}
