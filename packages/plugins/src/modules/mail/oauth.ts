import {
  AuthMethodError,
  EgressError,
  authResultOf,
  tokenPost,
  type ProviderDefinitionHooks
} from '@keeco/connections';
import type { ConnectionFetch } from '@keeco/kernel-api';
import { z } from 'zod';
import { loginSchema } from './inputs.js';

const subject = z
  .string()
  .min(1)
  .max(255)
  .regex(/^[^\s\p{Cc}]+$/u);
const email = loginSchema.shape.email;
const googleProfile = z.object({
  sub: subject,
  email,
  email_verified: z.union([z.literal(true), z.literal('true')])
});
const microsoftProfile = z.object({
  id: subject,
  mail: z.string().nullish(),
  userPrincipalName: z.string().nullish()
});

async function profile(
  fetch: ConnectionFetch,
  url: string,
  accessToken?: string
): Promise<unknown> {
  const response = await fetch(url, {
    headers: {
      accept: 'application/json',
      ...(accessToken && { authorization: `Bearer ${accessToken}` })
    }
  });
  if (response.status === 401 || response.status === 403)
    throw new AuthMethodError('mail_identity_denied', '请重新授权原邮箱账号。');
  if (!response.ok) throw new Error('无法读取邮箱账号，请检查授权。');
  return response.json().catch(() => null);
}

export async function googleAccount(fetch: ConnectionFetch, accessToken?: string) {
  const data = googleProfile.safeParse(
    await profile(fetch, 'https://openidconnect.googleapis.com/v1/userinfo', accessToken)
  );
  if (!data.success) throw new Error('Google 未返回已验证的邮箱账号。');
  return { subject: data.data.sub, label: data.data.email };
}

export async function microsoftAccount(fetch: ConnectionFetch, accessToken?: string) {
  const data = microsoftProfile.safeParse(
    await profile(
      fetch,
      'https://graph.microsoft.com/v1.0/me?$select=id,mail,userPrincipalName',
      accessToken
    )
  );
  const address = email.safeParse(data.data?.mail || data.data?.userPrincipalName);
  if (!data.success || !address.success) throw new Error('Microsoft 未返回有效的邮箱账号。');
  return { subject: data.data.id, label: address.data };
}

const token = z
  .string()
  .min(1)
  .regex(/^[^\s\p{Cc}]+$/u);
const storedCredential = z.object({
  accessToken: token,
  refreshToken: token,
  refreshExpiresAt: z.int().positive().optional()
});

function credentialOf(data: Record<string, unknown>, old?: z.infer<typeof storedCredential>) {
  const lifetime = data['refresh_token_expires_in'];
  if (
    (data['token_type'] !== undefined && !/^bearer$/i.test(String(data['token_type']))) ||
    (lifetime !== undefined &&
      (typeof lifetime !== 'number' || !Number.isSafeInteger(lifetime) || lifetime <= 0))
  )
    throw new Error('邮箱令牌无效。');
  const result = storedCredential.safeParse({
    accessToken: data['access_token'],
    refreshToken: data['refresh_token'] === undefined ? old?.refreshToken : data['refresh_token'],
    refreshExpiresAt: lifetime === undefined ? old?.refreshExpiresAt : Date.now() + lifetime * 1000
  });
  if (!result.success) throw new Error('缺少有效的邮箱访问或刷新令牌。');
  return result.data;
}

export function canonicalGraphScopes(scopes: readonly string[]): string[] {
  const prefix = 'https://graph.microsoft.com/';
  return scopes.map((scope) => (scope.startsWith(prefix) ? scope.slice(prefix.length) : scope));
}

export function mailOAuthHooks(id: 'google-mail' | 'microsoft-mail'): ProviderDefinitionHooks {
  const google = id === 'google-mail';
  const account = google ? googleAccount : microsoftAccount;
  const tokenUrl = google
    ? 'https://oauth2.googleapis.com/token'
    : 'https://login.microsoftonline.com/common/oauth2/v2.0/token';
  return {
    async accountInfo(fetch, { grantedScopes, requestedScopes }) {
      const compose = 'https://www.googleapis.com/auth/gmail.compose';
      const required = google
        ? [
            'https://www.googleapis.com/auth/gmail.readonly',
            ...(requestedScopes.includes(compose) ? [compose] : [])
          ]
        : ['User.Read', 'Mail.ReadWrite'];
      if (required.some((scope) => !grantedScopes.includes(scope)))
        throw new Error('邮箱授权不完整，请重新授权。');
      return account(fetch);
    },
    buildCredential(data, { expiresAt }) {
      if (!expiresAt) throw new Error('邮箱令牌缺少有效期。');
      return credentialOf(data);
    },
    async refresh({ fetch, credential, app, grantedScopes, authMethod, subjectOf }) {
      if (authMethod !== 'oauth-pkce') return { kind: 'expired' };
      const stored = storedCredential.safeParse(credential);
      if (!app || !stored.success) return { kind: 'unavailable' };
      const old = stored.data;
      if (old.refreshExpiresAt && old.refreshExpiresAt <= Date.now()) return { kind: 'expired' };
      const expected = await subjectOf?.();
      if (!expected) return { kind: 'expired' };
      const data = await tokenPost(
        fetch,
        tokenUrl,
        {
          grant_type: 'refresh_token',
          client_id: app.clientId,
          ...(app.clientSecret && { client_secret: app.clientSecret }),
          refresh_token: old.refreshToken
        },
        { tolerateErrorBody: true }
      );
      if (data['error'] === 'invalid_grant' || data['error'] === 'interaction_required')
        return { kind: 'expired' };
      if (
        data['error'] !== undefined ||
        (data['scope'] !== undefined && typeof data['scope'] !== 'string')
      )
        return { kind: 'unavailable' };
      const refreshed = authResultOf({ requestedScopes: grantedScopes }, data);
      if (!refreshed.expiresAt) return { kind: 'unavailable' };
      const next = credentialOf(data, old);
      try {
        if ((await account(fetch, next.accessToken)).subject !== expected)
          return { kind: 'expired' };
      } catch (error) {
        if (error instanceof EgressError && error.code === 'egress_audit_failed') throw error;
        return { kind: error instanceof AuthMethodError ? 'expired' : 'unavailable' };
      }
      const returnedScopes = google
        ? refreshed.grantedScopes
        : canonicalGraphScopes(refreshed.grantedScopes);
      return {
        kind: 'refreshed',
        credential: next,
        grantedScopes: grantedScopes.filter((scope) => returnedScopes.includes(scope)),
        expiresAt: refreshed.expiresAt
      };
    }
  };
}
