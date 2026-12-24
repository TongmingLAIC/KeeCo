import { feishuLoginTokenUrl, feishuOAuthConfig } from './feishu-login-config.js';
import { loginEventWriter } from './login-events.js';
import { loginDeviceMetadata } from './login-devices.js';
import { createHash, createHmac, randomBytes } from 'node:crypto';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { Pool } from 'pg';
import { newEntityId } from '@keeco/ids';
import {
  AccountIdentityError,
  type AccountIdentityService,
  type IdentityService
} from '@keeco/identity';
import type { SecretsBox } from '@keeco/secrets';
import { readSessionToken } from './session-auth.js';

export interface FeishuOAuthOptions {
  pool: Pool;
  identity: IdentityService | null;
  accounts: AccountIdentityService | null;
  secrets: SecretsBox | null;
  cookie: { name: string; secure: boolean };
  sessionTtlMs: number;
  rememberMeTtlMs: number;
  fetchImpl?: typeof fetch;
}
const digest = (value: string) => createHash('sha256').update(value).digest('hex');
// The verifier is recoverable only with the browser nonce. The cookie itself stays with KeeCo.
const loginVerifier = (browser: string, state: string) =>
  createHmac('sha256', browser).update(state).digest('base64url');
const secretAAD = new TextEncoder().encode('platform-oauth-secret');
export async function readFeishuLoginConfig(pool: Pool, request: FastifyRequest) {
  let hostname: string;
  try {
    hostname = new URL(`http://${request.hostname}`).hostname.toLowerCase();
  } catch {
    return null;
  }
  const row = (
    await pool.query(
      `SELECT h.id AS host_id,h.hostname,h.display_name,h.password_enabled,h.feishu_enabled,
    o.enabled,o.client_id,o.client_secret_sealed,o.redirect_uri,o.scope,o.auth_url,o.token_url,o.user_info_url
    FROM platform_login_hosts h LEFT JOIN platform_oauth_settings o ON o.host_id=h.id AND o.provider='feishu'
    WHERE h.hostname=$1`,
      [hostname]
    )
  ).rows[0];
  if (!row) return null;
  const oauth = feishuOAuthConfig(hostname, row, Boolean(row.client_secret_sealed));
  return { ...row, ...oauth, ready: Boolean(row.feishu_enabled && oauth.ready) };
}

/** Browser-bound, expiring, single-use authorization state; original external
 * subject binding is authoritative. Server-verified email can resolve a unique
 * account's first binding; missing or conflicting matches require a decision. */
export function registerFeishuOAuthRoutes(app: FastifyInstance, options: FeishuOAuthOptions): void {
  const writeLoginEvent = loginEventWriter(options.pool);
  const browserCookie = `${options.cookie.name}_feishu`;
  const cookieFlags = `Path=/; HttpOnly; SameSite=Lax${options.cookie.secure ? '; Secure' : ''}`;
  const configDigest = (config: NonNullable<Awaited<ReturnType<typeof readFeishuLoginConfig>>>) =>
    digest(
      JSON.stringify([
        config.host_id,
        config.client_id,
        config.client_secret_sealed,
        config.redirect_uri,
        config.scope,
        config.authUrl,
        config.tokenUrl,
        config.userInfoUrl
      ])
    );
  const getConfig = (request: FastifyRequest) => readFeishuLoginConfig(options.pool, request);
  const errors: Record<string, string> = {
    external_identity_unbound: '未能通过飞书邮箱自动关联，请验证已有账号。',
    verified_email_required: '飞书未返回有效邮箱，请先完善飞书邮箱或关联已有账号。',
    email_already_registered: '该邮箱已有账号，请关联已有账号。',
    external_identity_already_bound: '该飞书身份已关联其他账号，请勿重复绑定。',
    local_account_binding_forbidden: '本地默认账号需要通过数据认领流程连接云账号。',
    invalid_credentials: '账号或密码不正确。',
    login_locked: '尝试次数过多，请稍后再试。',
    feishu_disabled: '飞书登录暂未启用，请联系平台管理员。',
    oauth_state_invalid: '登录授权已过期或已使用，请返回登录页重新发起飞书登录。',
    oauth_origin_invalid: '登录回调来源不匹配，请从当前站点重新发起飞书登录。',
    feishu_exchange_failed: '飞书授权验证失败，请返回登录页重新授权。',
    feishu_identity_failed: '暂时无法获取飞书身份信息，请重新授权后再试。',
    feishu_registration_failed:
      '账号初始化暂时失败，请重新发起飞书登录；若仍失败，请联系平台管理员。',
    external_identity_org_mismatch:
      '飞书企业身份与已有绑定不一致，请使用原飞书身份登录或联系管理员。',
    bound_user_inactive: '该账号或其访问权限已停用，请联系管理员。',
    account_unavailable: '该账号暂不可用，请联系管理员。'
  };
  const failure = async (
    request: FastifyRequest,
    reply: import('fastify').FastifyReply,
    status: number,
    code: string
  ) => {
    await writeLoginEvent(request, { method: 'feishu', result: 'failure', reason: code });
    request.log.warn(
      { event: 'auth.feishu.failed', code, requestId: request.id },
      'Feishu sign-in failed'
    );
    return reply
      .code(status)
      .send({ error: { code, message: errors[code], requestId: request.id } });
  };
  const finish = async (
    request: FastifyRequest,
    reply: import('fastify').FastifyReply,
    result: Awaited<ReturnType<AccountIdentityService['authenticateFeishu']>>,
    rememberMe: boolean
  ) => {
    const sessionToken = result.login.token;
    const tenantId = result.tenantId;
    const accountId = result.login.principal.authentication.accountId;
    const registered = result.registered;
    await writeLoginEvent(request, {
      method: 'feishu',
      result: 'success',
      accountId
    });
    request.log.info(
      { event: 'auth.feishu.succeeded', registered, requestId: request.id },
      'Feishu sign-in completed'
    );
    const maxAge = Math.floor((rememberMe ? options.rememberMeTtlMs : options.sessionTtlMs) / 1000);
    return reply
      .header('set-cookie', [
        `${browserCookie}=; ${cookieFlags}; Max-Age=0`,
        `${options.cookie.name}=${sessionToken}; ${cookieFlags}; Max-Age=${maxAge}`
      ])
      .send({
        accountId,
        tenantId,
        activeSurface: 'app',
        requiresSelection: false,
        candidates: [
          {
            tenantId,
            tenantName: tenantId,
            role: 'member',
            surface: 'app'
          }
        ]
      });
  };
  app.get('/api/center/v1/auth/feishu/config', async (request, reply) => {
    const config = await getConfig(request);
    return reply.send({
      enabled: Boolean(config?.ready && options.secrets && options.identity && options.accounts)
    });
  });
  app.get('/api/center/v1/auth/feishu/authorize', async (request, reply) => {
    const config = await getConfig(request);
    if (!config?.ready || !options.secrets || !options.identity || !options.accounts)
      return failure(request, reply, 503, 'feishu_disabled');
    const state = (request.query as { state?: unknown }).state;
    if (typeof state !== 'string' || !/^[A-Za-z0-9_-]{32,128}$/.test(state))
      return failure(request, reply, 400, 'oauth_state_invalid');
    const browser = randomBytes(32).toString('base64url');
    await options.pool.query('DELETE FROM oauth_login_attempts WHERE expires_at<now()');
    await options.pool.query(
      `INSERT INTO oauth_login_attempts(id,host_id,provider,state_hash,browser_hash,config_digest,expires_at)
      VALUES ($1,$2,'feishu',$3,$4,$5,now()+interval '10 minutes')`,
      [newEntityId(), config.host_id, digest(state), digest(browser), configDigest(config)]
    );
    const url = new URL(config.authUrl);
    url.searchParams.set('client_id', config.client_id);
    url.searchParams.set('redirect_uri', config.redirect_uri);
    url.searchParams.set('response_type', 'code');
    url.searchParams.set('state', state);
    url.searchParams.set('code_challenge_method', 'S256');
    url.searchParams.set(
      'code_challenge',
      createHash('sha256').update(loginVerifier(browser, state)).digest('base64url')
    );
    if (config.scope) url.searchParams.set('scope', config.scope);
    return reply
      .header('cache-control', 'no-store')
      .header('set-cookie', `${browserCookie}=${browser}; ${cookieFlags}; Max-Age=600`)
      .redirect(url.toString(), 302);
  });
  app.post('/api/center/v1/auth/feishu/complete', async (request, reply) => {
    const config = await getConfig(request);
    if (!config?.ready || !options.accounts || !options.identity || !options.secrets)
      return failure(request, reply, 503, 'feishu_disabled');
    const body = request.body as {
      action?: unknown;
      flowToken?: unknown;
      email?: unknown;
      password?: unknown;
      confirm?: unknown;
    } | null;
    const browser = readSessionToken(request.headers.cookie, browserCookie);
    if (
      !body ||
      !browser ||
      typeof body.flowToken !== 'string' ||
      !/^[A-Za-z0-9_-]{43}$/.test(body.flowToken) ||
      (body.action !== 'bind' && body.action !== 'register') ||
      Object.keys(body).some(
        (k) => !['action', 'flowToken', 'email', 'password', 'confirm'].includes(k)
      ) ||
      (body.action === 'register' && body.confirm !== true)
    )
      return failure(request, reply, 400, 'oauth_state_invalid');
    if (request.headers.origin !== new URL(config.redirect_uri).origin)
      return failure(request, reply, 403, 'oauth_origin_invalid');
    const values = [digest(body.flowToken), digest(browser), configDigest(config), config.host_id];
    const valid = await options.pool.query(
      'SELECT 1 FROM identity_external_login_flows WHERE token_hash=$1 AND browser_hash=$2 AND config_digest=$3 AND host_id=$4 AND consumed_at IS NULL AND expires_at>now()',
      values
    );
    if (!valid.rowCount) return failure(request, reply, 400, 'oauth_state_invalid');
    let proof: Awaited<ReturnType<AccountIdentityService['login']>> = null;
    try {
      if (body.action === 'bind') {
        if (
          typeof body.email !== 'string' ||
          body.email.length > 254 ||
          typeof body.password !== 'string' ||
          body.password.length > 256
        )
          return failure(request, reply, 400, 'invalid_credentials');
        proof = await options.accounts.login({
          email: body.email,
          password: body.password,
          ...loginDeviceMetadata(request)
        });
        if (!proof) {
          options.accounts.recordLoginFailure(body.email, request.loginDeviceIp ?? null);
          return failure(request, reply, 401, 'invalid_credentials');
        }
      }
      const flow = (
        await options.pool.query<{
          subject: Parameters<AccountIdentityService['authenticateFeishu']>[0];
          remember_me: boolean;
        }>(
          'UPDATE identity_external_login_flows SET consumed_at=now() WHERE token_hash=$1 AND browser_hash=$2 AND config_digest=$3 AND host_id=$4 AND consumed_at IS NULL AND expires_at>now() RETURNING subject,remember_me',
          values
        )
      ).rows[0];
      if (!flow) return failure(request, reply, 400, 'oauth_state_invalid');
      const result = await options.accounts.authenticateFeishu(
        flow.subject,
        { ...loginDeviceMetadata(request), rememberMe: flow.remember_me },
        proof
          ? { kind: 'bind', authentication: proof.principal.authentication }
          : { kind: 'register' }
      );
      return await finish(request, reply, result, flow.remember_me);
    } catch (error) {
      if (error instanceof AccountIdentityError)
        return failure(request, reply, error.statusCode, error.code);
      return failure(request, reply, 503, 'feishu_registration_failed');
    } finally {
      if (proof) await options.accounts.logout(proof.token);
    }
  });
  app.post('/api/center/v1/auth/feishu/callback', async (request, reply) => {
    const config = await getConfig(request);
    if (!config?.ready || !options.secrets || !options.identity || !options.accounts)
      return failure(request, reply, 503, 'feishu_disabled');
    const body = (request.body ?? {}) as {
      authCode?: unknown;
      state?: unknown;
      rememberMe?: boolean;
    };
    const browser = readSessionToken(request.headers.cookie, browserCookie);
    if (
      !browser ||
      typeof body.authCode !== 'string' ||
      !body.authCode ||
      body.authCode.length > 4096 ||
      typeof body.state !== 'string' ||
      !/^[A-Za-z0-9_-]{32,128}$/.test(body.state)
    )
      return failure(request, reply, 400, 'oauth_state_invalid');
    if (request.headers.origin && request.headers.origin !== new URL(config.redirect_uri).origin)
      return failure(request, reply, 403, 'oauth_origin_invalid');
    const consumed = await options.pool.query(
      `UPDATE oauth_login_attempts SET consumed_at=now()
      WHERE provider='feishu' AND host_id=$1 AND state_hash=$2 AND browser_hash=$3 AND config_digest=$4
      AND consumed_at IS NULL AND expires_at>now() RETURNING id`,
      [config.host_id, digest(body.state), digest(browser), configDigest(config)]
    );
    if (consumed.rowCount !== 1) return failure(request, reply, 400, 'oauth_state_invalid');
    const call = options.fetchImpl ?? fetch;
    let openId: string;
    let externalOrg: string;
    let email: string;
    let enterpriseEmail: string;
    let displayName: string;
    let stage = 'feishu_exchange_failed';
    try {
      const clientSecret = options.secrets.decrypt(config.client_secret_sealed, secretAAD);
      const grant = {
        grant_type: 'authorization_code',
        client_id: config.client_id,
        client_secret: clientSecret,
        code: body.authCode,
        redirect_uri: config.redirect_uri,
        code_verifier: loginVerifier(browser, body.state)
      };
      const v3 = config.tokenUrl === feishuLoginTokenUrl;
      const response = await call(config.tokenUrl, {
        method: 'POST',
        headers: { 'content-type': v3 ? 'application/x-www-form-urlencoded' : 'application/json' },
        redirect: 'error',
        signal: AbortSignal.timeout(15000),
        body: v3 ? new URLSearchParams(grant).toString() : JSON.stringify(grant)
      });
      if (!response.ok) throw new Error('exchange');
      const token = (await response.json()) as {
        code?: number;
        error?: unknown;
        token_type?: unknown;
        access_token?: unknown;
      };
      const accessToken = token.access_token;
      if (
        token.code !== 0 ||
        token.error !== undefined ||
        (token.token_type !== undefined && token.token_type !== 'Bearer') ||
        typeof accessToken !== 'string' ||
        !accessToken.trim()
      )
        throw new Error('exchange');
      stage = 'feishu_identity_failed';
      const userResponse = await call(config.userInfoUrl, {
        headers: { authorization: `Bearer ${accessToken}` },
        redirect: 'error',
        signal: AbortSignal.timeout(15000)
      });
      if (!userResponse.ok) throw new Error('identity');
      const info = (await userResponse.json()) as {
        code?: number;
        data?: {
          open_id?: unknown;
          tenant_key?: unknown;
          email?: unknown;
          enterprise_email?: unknown;
          name?: unknown;
        };
      };
      if (
        info.code !== 0 ||
        typeof info.data?.open_id !== 'string' ||
        !info.data.open_id.trim() ||
        info.data.open_id.length > 256
      )
        throw new Error('identity');
      openId = info.data.open_id;
      if (
        info.data.tenant_key !== undefined &&
        (typeof info.data.tenant_key !== 'string' || info.data.tenant_key.length > 256)
      )
        throw new Error('identity');
      externalOrg = typeof info.data.tenant_key === 'string' ? info.data.tenant_key : '';
      email = typeof info.data.email === 'string' ? info.data.email : '';
      enterpriseEmail =
        typeof info.data.enterprise_email === 'string' ? info.data.enterprise_email : '';
      displayName = typeof info.data.name === 'string' ? info.data.name : '';
    } catch {
      return failure(request, reply, 502, stage);
    }
    try {
      const result = await options.accounts.authenticateFeishu(
        { clientId: config.client_id, openId, externalOrg, email, enterpriseEmail, displayName },
        { ...loginDeviceMetadata(request), rememberMe: body.rememberMe === true },
        { kind: 'login', autoLinkEmail: true }
      );
      return await finish(request, reply, result, body.rememberMe === true);
    } catch (error) {
      if (error instanceof AccountIdentityError && error.code === 'external_identity_unbound') {
        const flowToken = randomBytes(32).toString('base64url');
        await options.pool.query(
          'DELETE FROM identity_external_login_flows WHERE expires_at<now()'
        );
        await options.pool.query(
          `INSERT INTO identity_external_login_flows(id,token_hash,browser_hash,config_digest,host_id,subject,remember_me,expires_at)
           VALUES ($1,$2,$3,$4,$5,$6,$7,now()+interval '10 minutes')`,
          [
            newEntityId(),
            digest(flowToken),
            digest(browser),
            configDigest(config),
            config.host_id,
            JSON.stringify({
              clientId: config.client_id,
              openId,
              externalOrg,
              email,
              enterpriseEmail,
              displayName
            }),
            body.rememberMe === true
          ]
        );
        return reply.header('cache-control', 'no-store').send({ bindingRequired: true, flowToken });
      }
      if (error instanceof AccountIdentityError)
        return failure(
          request,
          reply,
          error.statusCode === 401 ? 403 : error.statusCode,
          error.code
        );
      if (error instanceof Error && 'code' in error && error.code === 'DEVICE_BLOCKED')
        return failure(request, reply, 403, 'bound_user_inactive');
      return failure(request, reply, 503, 'feishu_registration_failed');
    }
  });
}
