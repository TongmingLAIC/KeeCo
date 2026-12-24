import { feishuAuthorizationUrl } from '../src/authorization-url.js';
import { z } from 'zod';
import { FEISHU_CALENDAR_SCOPES, feishuAppInput, type FeishuApi, type FeishuApp } from './api.js';

export const webChallenge = z.object({
  requestedScopes: z.array(z.string()).optional(),
  stage: z.enum(['application', 'consent']),
  deviceCode: z.string().min(1).max(4096),
  authorizeUrl: z.string().max(8192),
  userCode: z.string().max(256),
  expiresAt: z.number(),
  interval: z.number().positive(),
  nextPollAt: z.number()
});
export type WebChallenge = z.infer<typeof webChallenge>;
export interface CalendarWebAuthorization {
  begin(app?: Record<string, unknown>, requestedScopes?: string[]): Promise<WebChallenge>;
  poll(
    challenge: WebChallenge,
    app?: Record<string, unknown>
  ): Promise<
    | { kind: 'pending'; slowDown: boolean }
    | { kind: 'configured'; app: Record<string, unknown> }
    | { kind: 'authorized'; credential: Record<string, unknown> }
  >;
}

export class FeishuConsentRejected extends Error {}

/** Official application registration and RFC 8628 device grant. Secrets never enter the UI. */
export function createFeishuWebAuthorization(
  api: FeishuApi,
  requiredScopes = FEISHU_CALENDAR_SCOPES
): CalendarWebAuthorization {
  const challenge = (raw: Record<string, unknown>, stage: WebChallenge['stage']) => {
    const data = z
      .object({
        device_code: z.string().min(1).max(4096),
        user_code: z.string().min(1).max(256),
        verification_uri_complete: z.string().optional(),
        verification_uri: z.string().optional(),
        expire_in: z.number().int().positive().max(3600).optional(),
        expires_in: z.number().int().positive().max(3600).optional(),
        interval: z.number().int().positive().max(300).optional()
      })
      .parse(raw);
    const lifetime = data.expire_in ?? data.expires_in;
    if (
      lifetime === undefined ||
      (data.expire_in !== undefined &&
        data.expires_in !== undefined &&
        data.expire_in !== data.expires_in)
    )
      throw new Error('飞书授权有效期无效，请重试');
    // RFC 8628 requires an authoritative lifetime; only an omitted interval
    // defaults to five seconds. A zero/invalid lifetime is never a fresh grant.
    const interval = (data.interval ?? 5) * 1000;
    const authorizeUrl =
      stage === 'application'
        ? `https://open.feishu.cn/page/cli?${new URLSearchParams({ user_code: data.user_code })}`
        : data.verification_uri_complete || data.verification_uri || '';
    return {
      stage,
      deviceCode: data.device_code,
      authorizeUrl: feishuAuthorizationUrl(authorizeUrl),
      userCode: data.user_code,
      expiresAt: api.now() + lifetime * 1000,
      interval,
      nextPollAt: api.now() + interval
    };
  };
  const pending = (raw: Record<string, unknown>) => {
    if (raw['error'] === 'authorization_pending' || raw['error'] === 'slow_down')
      return { kind: 'pending' as const, slowDown: raw['error'] === 'slow_down' };
    if (raw['error']) {
      if (raw['error'] === 'access_denied')
        throw new FeishuConsentRejected('飞书授权已拒绝，请重新连接');
      if (['expired_token', 'invalid_grant'].includes(String(raw['error'])))
        throw new FeishuConsentRejected('飞书授权已超时，请重新连接');
      throw new Error('飞书授权未完成，请检查应用权限后重试');
    }
    return undefined;
  };
  return {
    async begin(input, requestedScopes) {
      if (!input) {
        const raw = await api.accountsRequest('/oauth/v1/app/registration', {
          action: 'begin',
          archetype: 'PersonalAgent',
          auth_method: 'client_secret',
          request_user_info: 'open_id tenant_brand'
        });
        if (raw['error']) throw new Error('飞书应用连接失败，请重试');
        return challenge(raw, 'application');
      }
      const app = feishuAppInput.parse(input);
      const scopes = [...new Set([...requiredScopes, ...(requestedScopes ?? [])])];
      const raw = await api.accountsRequest(
        '/oauth/v1/device_authorization',
        {
          client_id: app.clientId,
          scope: scopes.join(' ')
        },
        app
      );
      if (raw['error']) throw new Error('飞书授权无法开始，请检查应用权限后重试');
      return { ...challenge(raw, 'consent'), requestedScopes: scopes };
    },
    async poll(attempt, input) {
      if (attempt.stage === 'application') {
        const raw = await api.accountsRequest('/oauth/v1/app/registration', {
          action: 'poll',
          device_code: attempt.deviceCode
        });
        const info = z
          .object({ tenant_brand: z.string().optional() })
          .optional()
          .parse(raw['user_info']);
        if (info?.tenant_brand && info.tenant_brand !== 'feishu')
          throw new Error('请选择飞书账号，当前连接不支持国际版 Lark');
        const waiting = pending(raw);
        if (waiting) return waiting;
        if (!raw['client_id'] || !raw['client_secret']) return { kind: 'pending', slowDown: false };
        return {
          kind: 'configured',
          app: feishuAppInput.parse({
            clientId: raw['client_id'],
            clientSecret: raw['client_secret']
          })
        };
      }
      const app: FeishuApp = feishuAppInput.parse(input);
      const startedAt = api.now();
      const raw = await api.accountsRequest('/oauth/v3/token', {
        grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
        device_code: attempt.deviceCode,
        client_id: app.clientId,
        client_secret: app.clientSecret
      });
      const waiting = pending(raw);
      if (waiting) return waiting;
      const credential = await api.credentialFromToken(app, raw, 'v3', startedAt);
      if (attempt.requestedScopes?.some((scope) => !credential.scopes.includes(scope)))
        throw Error('飞书未授予所需权限，请重新授权');
      return { kind: 'authorized', credential };
    }
  };
}
