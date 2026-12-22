import { z } from 'zod';
import { ConnectorInvokeError } from '@keeco/connections/portable';
import { encodeBase64Text } from '@keeco/contracts/base64';
import { feishuCalendarTooManyInstances } from '../provider/calendar-protocol.js';
import { feishuTokenExpiryMs } from './token-lifetime.js';

export const FEISHU_CALENDAR_SCOPES = [
  'calendar:calendar:read',
  'calendar:calendar.event:read',
  'offline_access'
];
export const feishuAppInput = z
  .object({
    clientId: z.string().regex(/^cli_[A-Za-z0-9]{4,100}$/),
    clientSecret: z.string().min(8).max(512)
  })
  .strict();
export type FeishuApp = z.infer<typeof feishuAppInput>;
export const feishuCredential = z
  .object({
    clientId: z.string(),
    clientSecret: z.string(),
    accessToken: z.string().min(1),
    refreshToken: z.string().min(1),
    expiresAt: z.number(),
    refreshExpiresAt: z.number(),
    subject: z.string().min(1),
    tenant: z.string().min(1),
    label: z.string(),
    scopes: z.array(z.string()),
    tokenVersion: z.literal('v3').optional()
  })
  .strict();
export type FeishuCredential = z.infer<typeof feishuCredential>;
export class FeishuScopeDenied extends Error {}
const object = z.record(z.string(), z.unknown());

function decodeResponse(parts: Uint8Array[], size: number) {
  const data = new Uint8Array(size);
  let offset = 0;
  for (const part of parts) {
    data.set(part, offset);
    offset += part.length;
  }
  return new TextDecoder().decode(data);
}

/** Fixed official origin, no redirects, bounded responses, no upstream text in errors. */
export function createFeishuApi(
  fetchImpl: typeof fetch = fetch,
  now = () => Date.now(),
  requiredScopes = FEISHU_CALENDAR_SCOPES
) {
  async function request(path: string, token?: string, body?: object, signal?: AbortSignal) {
    let response: Response;
    try {
      response = await fetchImpl(`https://open.feishu.cn/open-apis/${path}`, {
        method: body ? 'POST' : 'GET',
        redirect: 'error',
        headers: {
          accept: 'application/json',
          ...(body ? { 'content-type': 'application/json' } : {}),
          ...(token ? { authorization: `Bearer ${token}` } : {})
        },
        ...(body ? { body: JSON.stringify(body) } : {}),
        signal: AbortSignal.any([AbortSignal.timeout(15_000), ...(signal ? [signal] : [])])
      });
      if (response.status === 401)
        throw new ConnectorInvokeError('feishu_token_expired', '飞书授权已过期', true, true);
      if (!response.ok || !response.body) throw new Error('upstream unavailable');
      const reader = response.body.getReader();
      let size = 0;
      const parts: Uint8Array[] = [];
      try {
        while (true) {
          const item = await reader.read();
          if (item.done) break;
          size += item.value.byteLength;
          if (size > 2 * 1024 * 1024) throw new Error('response too large');
          parts.push(item.value);
        }
      } finally {
        await reader.cancel().catch(() => {});
      }
      const data = object.parse(JSON.parse(decodeResponse(parts, size)));
      if (data['code'] !== undefined && data['code'] !== 0) {
        if ([99991663, 99991668].includes(Number(data['code'])))
          throw new ConnectorInvokeError('feishu_token_expired', '飞书授权已过期', true, true);
        // instance_view over 1000 instances must stay recognizable so the
        // shared calendar protocol can bisect the window.
        if (Number(data['code']) === 193104) throw feishuCalendarTooManyInstances();
        throw new Error('provider refused');
      }
      return data;
    } catch (cause) {
      if (cause instanceof ConnectorInvokeError) throw cause;
      throw new ConnectorInvokeError('feishu_request_failed', '飞书请求失败，请检查授权或稍后重试');
    }
  }
  async function identity(accessToken: string, signal?: AbortSignal) {
    const response = await request('authen/v1/user_info', accessToken, undefined, signal);
    const value = z
      .object({
        open_id: z.string().min(1),
        tenant_key: z.string().min(1),
        name: z.string().max(500)
      })
      .parse(response['data']);
    return { subject: value.open_id, tenant: value.tenant_key, label: value.name };
  }
  async function accountsRequest(
    path: '/oauth/v1/app/registration' | '/oauth/v1/device_authorization' | '/oauth/v3/token',
    body: Record<string, string>,
    app?: FeishuApp
  ) {
    try {
      const response = await fetchImpl('https://accounts.feishu.cn' + path, {
        method: 'POST',
        redirect: 'error',
        signal: AbortSignal.timeout(15_000),
        headers: {
          'content-type': 'application/x-www-form-urlencoded',
          ...(app
            ? {
                authorization:
                  'Basic ' +
                  encodeBase64Text(new TextEncoder().encode(app.clientId + ':' + app.clientSecret))
              }
            : {})
        },
        body: new URLSearchParams(body).toString()
      });
      if (!response.body) throw new Error('empty response');
      const reader = response.body.getReader();
      const chunks: Uint8Array[] = [];
      let size = 0;
      try {
        while (true) {
          const item = await reader.read();
          if (item.done) break;
          size += item.value.byteLength;
          if (size > 64 * 1024) throw new Error('response too large');
          chunks.push(item.value);
        }
      } finally {
        await reader.cancel().catch(() => {});
      }
      const raw = object.parse(JSON.parse(decodeResponse(chunks, size)));
      if (!raw['error'] && (!response.ok || (raw['code'] !== undefined && raw['code'] !== 0)))
        throw new Error('provider refused');
      return raw;
    } catch {
      throw new Error('无法连接飞书授权服务，请重试');
    }
  }
  async function credentialFromToken(
    app: FeishuApp,
    raw: Record<string, unknown>,
    tokenVersion?: 'v3',
    startedAt = now()
  ): Promise<FeishuCredential> {
    if (raw['token_type'] !== undefined && String(raw['token_type']).toLowerCase() !== 'bearer')
      throw new Error('飞书返回了不支持的令牌类型，请重新授权');
    const result = z
      .object({
        access_token: z.string().min(1),
        refresh_token: z.string().min(1),
        expires_in: z.number().positive().max(86400),
        refresh_token_expires_in: z.number().positive(),
        scope: z.string()
      })
      .parse(raw);
    const scopes = result.scope.split(/\s+/).filter(Boolean);
    if (requiredScopes.some((scope) => !scopes.includes(scope)))
      throw new FeishuScopeDenied(
        requiredScopes === FEISHU_CALENDAR_SCOPES
          ? '未获得飞书日历读取和离线访问权限，请重新授权'
          : '未获得所选权限，请重新授权'
      );
    const expiresAt = feishuTokenExpiryMs(result.expires_in, startedAt);
    const refreshExpiresAt = feishuTokenExpiryMs(result.refresh_token_expires_in, startedAt);
    const verified = await identity(result.access_token);
    if (Math.min(expiresAt, refreshExpiresAt) <= now())
      throw new Error('飞书授权已失效，请重新授权');
    return {
      clientId: app.clientId,
      clientSecret: app.clientSecret,
      ...(tokenVersion ? { tokenVersion } : {}),
      ...verified,
      scopes,
      accessToken: result.access_token,
      refreshToken: result.refresh_token,
      expiresAt,
      refreshExpiresAt
    };
  }
  async function token(
    app: FeishuApp & { tokenVersion?: 'v3' | undefined },
    grant: Record<string, string>
  ): Promise<FeishuCredential> {
    const body = { client_id: app.clientId, client_secret: app.clientSecret, ...grant };
    const startedAt = now();
    const raw =
      app.tokenVersion === 'v3'
        ? await accountsRequest('/oauth/v3/token', body)
        : await request('authen/v2/oauth/token', undefined, body);
    if (raw['error']) throw new Error('飞书授权已失效，请重新授权');
    return credentialFromToken(app, raw, app.tokenVersion, startedAt);
  }
  return { request, identity, token, credentialFromToken, accountsRequest, now };
}
export type FeishuApi = ReturnType<typeof createFeishuApi>;
