import { createHash, randomBytes } from 'node:crypto';
import Fastify from 'fastify';
import { expect, it } from 'vitest';
import { generateMasterKey, SecretsBox } from '@keeco/secrets';
import { feishuOAuthConfig } from '../apps/api/src/feishu-login-config.js';
import {
  registerFeishuOAuthRoutes,
  type FeishuOAuthOptions
} from '../apps/api/src/feishu-oauth.js';

const host = 'login.example.test';
const config = {
  hostname: host,
  enabled: true,
  feishu_enabled: true,
  client_id: 'cli_example',
  redirect_uri: 'https://login.example.test/auth/callback/feishu'
};
const authorize = 'https://accounts.feishu.cn/open-apis/authen/v1/authorize';
const token = 'https://accounts.feishu.cn/oauth/v3/token';
const info = 'https://open.feishu.cn/open-apis/authen/v1/user_info';
const legacy = {
  auth_url: 'https://open.feishu.cn/open-apis/authen/v1/authorize',
  token_url: 'https://open.feishu.cn/open-apis/authen/v2/oauth/token'
};

it('accepts only the designated Feishu endpoint for each stage of website login', () => {
  for (const patch of [
    { auth_url: token },
    { auth_url: authorize + '?client_id=other' },
    { token_url: info },
    { token_url: 'https://open.feishu.cn/open-apis/drive/v1/files' },
    { token_url: token + '#extra' },
    { token_url: 'https://accounts.feishu.cn.example.test/oauth/v3/token' },
    { user_info_url: authorize }
  ])
    expect(feishuOAuthConfig(host, { ...config, ...patch }, true).ready).toBe(false);
});

it.each([
  {
    override: { auth_url: '', token_url: '', user_info_url: '' },
    authUrl: authorize,
    tokenUrl: token,
    form: true
  },
  { override: legacy, authUrl: legacy.auth_url, tokenUrl: legacy.token_url, form: false }
])(
  'binds the login code to the browser via S256 at $tokenUrl',
  async ({ override, authUrl, tokenUrl, form }) => {
    const secrets = new SecretsBox({ masterKey: generateMasterKey() });
    const row = {
      ...config,
      ...override,
      client_secret_sealed: secrets.encrypt(
        'secret+&=',
        new TextEncoder().encode('platform-oauth-secret')
      )
    };
    const sent: Request[] = [];
    const app = Fastify();
    try {
      registerFeishuOAuthRoutes(app, {
        pool: {
          query: async () => ({ rows: [row], rowCount: 1 })
        } as unknown as FeishuOAuthOptions['pool'],
        identity: {} as FeishuOAuthOptions['identity'],
        accounts: {} as FeishuOAuthOptions['accounts'],
        secrets,
        cookie: { name: 'sid', secure: true },
        sessionTtlMs: 60_000,
        rememberMeTtlMs: 120_000,
        async fetchImpl(url, init) {
          sent.push(new Request(url, init));
          return Response.json(
            sent.length === 1
              ? { code: 0, access_token: 'test-token', token_type: 'Bearer' }
              : { code: 1 }
          );
        }
      });
      const state = randomBytes(32).toString('base64url');
      const start = await app.inject({
        url: '/api/center/v1/auth/feishu/authorize?state=' + state,
        headers: { host }
      });
      const url = new URL(String(start.headers.location));
      const cookie = String(start.headers['set-cookie']).split(';')[0]!;
      expect(url.origin + url.pathname).toBe(authUrl);
      expect(url.searchParams.get('code_challenge_method')).toBe('S256');
      expect(url.searchParams.has('scope')).toBe(false);
      expect(url.searchParams.has('code_verifier')).toBe(false);
      const result = await app.inject({
        method: 'POST',
        url: '/api/center/v1/auth/feishu/callback',
        headers: { host, cookie, origin: 'https://' + host },
        payload: { state, authCode: 'one+use' }
      });
      expect(result.json().error.code).toBe('feishu_identity_failed');
      expect(sent.map((r) => r.url)).toEqual([tokenUrl, info]);
      expect(sent.every((r) => r.redirect === 'error')).toBe(true);
      const exchange = sent[0]!;
      expect(exchange.headers.get('content-type')).toBe(
        form ? 'application/x-www-form-urlencoded' : 'application/json'
      );
      const body = form
        ? Object.fromEntries(new URLSearchParams(await exchange.text()))
        : await exchange.json();
      expect(body).toMatchObject({
        code: 'one+use',
        client_secret: 'secret+&=',
        redirect_uri: config.redirect_uri
      });
      expect(createHash('sha256').update(body.code_verifier).digest('base64url')).toBe(
        url.searchParams.get('code_challenge')
      );
      expect(cookie).not.toContain(body.code_verifier);
      expect(sent[1]!.headers.get('authorization')).toBe('Bearer test-token');
      expect(result.body).not.toContain('test-token');
    } finally {
      await app.close();
    }
  }
);
