import {
  connectionSetupOperation,
  enterpriseAuthoringOperation,
  workflowManagementOperation
} from '@keeco/contracts';
export { agentManagementOperation } from '@keeco/contracts';
import {
  ManagementSessionError,
  type ManagementScope,
  type ManagementSessionService,
  type ManagementPrincipal,
  type OperationProfile
} from '@keeco/identity';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { AsyncLocalStorage } from 'node:async_hooks';
import { z } from 'zod';
import { activeConsole, consoleAsset, consoleCatalog } from './management-console-catalog.js';
import { consoleReleaseKey, type ConsoleReleases } from './console-releases.js';
import { readSessionToken } from './session-auth.js';

export const managementRequestContext = new AsyncLocalStorage<{
  scope: (ManagementScope & { credentialReference?: string }) | null;
}>();
export const cloudOperationProfile = (): OperationProfile =>
  managementRequestContext.getStore()?.scope ? 'web' : 'use-only';

const skillManagementOperation = (path: string, method: string): boolean =>
  method === 'POST' &&
  ([
    '/api/v1/skill',
    '/api/v1/skill/revisions',
    '/api/v1/skill/profile',
    '/api/v1/skill/delete',
    '/api/v1/skill/revisions/revocations'
  ].includes(path) ||
    /^\/api\/v1\/skill\/revisions\/[^/]+\/plugin-publications$/.test(path));

const modelDescriptorManagementOperation = (path: string, method: string): boolean =>
  method === 'POST' &&
  /^\/api\/v1\/models\/[^/]+\/(?:descriptor-revisions|store-publications)$/.test(path);

const enterpriseManagementTarget = (path: string, method: string): boolean =>
  enterpriseAuthoringOperation(path) ||
  skillManagementOperation(path, method) ||
  modelDescriptorManagementOperation(path, method) ||
  (method === 'GET' && path === '/api/v1/model-services/connections');

/** Explicit control-plane families, including semantic reads carried by POST.
 * Personal authoring is resource-scoped and still uses its domain owner check.
 * Permission-backed operations also enforce cloudOperationProfile. */
export function managementOperation(path: string): boolean {
  if (/^\/api\/(?:center\/)?v1\/(?:auth|me)(?:\/|$)/.test(path)) return false;
  // The session page's computer-use reads (launcher apps, guidance status) are
  // keyed by request.sessionPrincipal and read-only, so they ride the use
  // credential; the enabled toggle and the ops family stay gated below.
  if (/^\/api\/v1\/interactions\/computer-use\/(?:apps|status)$/.test(path)) return false;
  return (
    path.startsWith('/api/center/v1/') ||
    path.startsWith('/prometheus/') ||
    path === '/api/v1/plugin-harness/lifecycle-status' ||
    /^\/api\/v1\/runtime-plugins\/governance(?:\/|$)/.test(path) ||
    /^\/api\/v1\/enterprise-codes(?:\/revoke)?$/.test(path.split('?')[0]!) ||
    /^\/api\/v1\/interactions\/(?:ops|enterprise-attach-endpoints|enterprise-devices|computer-use)(?:\/|$)/.test(
      path
    ) ||
    /^\/api\/v1\/(?:identity|users|teams|org|quota|billing|websearch|gateway|gateway-keys|audit|login-events|usage|ops|observability|monitor|sandboxes|settings|enterprise-resource-grants|agent-center|model-specs|model-hub|protocol-specs|a2a-peers)(?:\/|$)/.test(
      path
    )
  );
}

export function sameOrigin(request: FastifyRequest): boolean {
  const origin = request.headers.origin;
  if (!origin) return false;
  try {
    return new URL(origin).origin === new URL(`${request.protocol}://${request.host}`).origin;
  } catch {
    return false;
  }
}

// A document selector only chooses a cookie. Account binding, expiry and live
// permissions are verified by ManagementSessionService on every request.
export function managementCookieName(request: FastifyRequest, accountCookie: string): string {
  const tab = request.headers['x-keeco-management-tab'];
  return tab === undefined ? `${accountCookie}_management` : `${accountCookie}_management_${tab}`;
}

/** No endpoint accepts a caller's role or productSurface as authentication. */
export function registerManagementCredentials<A>(
  app: FastifyInstance,
  options: {
    resolvePrincipal: (request: FastifyRequest) => Promise<ManagementPrincipal<A> | null>;
    applyScope: (request: FastifyRequest, scope: ManagementScope) => Promise<boolean>;
    service: ManagementSessionService<A>;
    releases: ConsoleReleases;
    cookie: { name: string; secure: boolean };
  }
) {
  const { service, releases, cookie, resolvePrincipal: principal } = options;
  app.addHook('onRequest', (request, reply, done) => {
    const context: { scope: ManagementScope | null } = { scope: null };
    managementRequestContext.run(context, () => {
      void (async () => {
        const tab = request.headers['x-keeco-management-tab'];
        if (tab !== undefined && (typeof tab !== 'string' || !/^[a-f0-9]{32}$/.test(tab))) {
          await reply.code(400).send({ code: 'invalid_management_tab', error: '管理请求无效。' });
          return;
        }
        const path = request.url.split('?')[0]!;
        // A header is a credential selector, never evidence of authority.
        if (
          request.headers['x-keeco-credential-audience'] === 'management' &&
          (managementOperation(path) ||
            /^\/api\/v1\/starmap\/agent-groups(?:\/|$)/.test(path) ||
            connectionSetupOperation(path) ||
            path.startsWith('/api/v1/system/') ||
            ((/^\/api\/v1\/plugin-resources(?:\/|$)/.test(path) ||
              enterpriseManagementTarget(path, request.method)) &&
              new URL(request.url, 'http://request.local').searchParams.has('enterpriseId')) ||
            /^\/api\/v1\/(?:workflows\/authorization-mode|mcp\/(?:approvals|input-requests)|imports\/ecosystem)(?:\/|$)/.test(
              path
            ) ||
            /^\/api\/v1\/(?:tags|knowledge|model-providers|model-grants|model-routes|models|skills|skill|skill-imports|standard-plugins|plugin-packages|plugin-installations|runtime-plugins|runtime-compositions|plugin-configuration|service-accounts)(?:\/|$)/.test(
              path
            )) &&
          !/(?:\/available|\/invoke|\/call|\/execute|\/runs|\/hub)(?:\/|$)/.test(path) &&
          new URL(request.url, 'http://request.local').searchParams.get('scope') !== 'own'
        ) {
          const account = await principal(request);
          const token = readSessionToken(
            request.headers.cookie,
            managementCookieName(request, cookie.name)
          );
          const verified = account && token ? await service.resolve(token, account) : null;
          context.scope = verified;
          if (!verified || !token) {
            await reply.code(403).send({
              error: {
                code: 'management_session_required',
                message: '当前管理授权已到期，请重新进入管理。'
              }
            });
            return;
          }
          if (
            tab !== undefined &&
            request.headers['x-keeco-management-scope'] !==
              (verified.tenantId ? `tenant/${verified.tenantId}` : 'platform')
          ) {
            await reply.code(403).send({
              error: {
                code: 'management_scope_mismatch',
                message: '管理范围已变更，请重新进入。'
              }
            });
            return;
          }
          if (
            workflowManagementOperation(path) &&
            !(await service.permits(verified, 'agent.manage'))
          ) {
            await reply.code(403).send({
              error: { code: 'management_denied', message: '需要工作流管理权限。' }
            });
            return;
          }
          // These snapshots span the host, so a tenant manager is insufficient.
          const hostMonitoring =
            path.startsWith('/prometheus/') || path.startsWith('/api/v1/monitor/');
          if (
            hostMonitoring &&
            (verified.tenantId !== '' || !(await service.permits(verified, 'platform.audit.view')))
          ) {
            await reply
              .code(403)
              .send({ error: { code: 'management_denied', message: '需要平台监控授权。' } });
            return;
          }
          // Bound long HTTP/SSE responses too. Ordinary responses clear these
          // timers on finish; detached work loses the ambient management ceiling.
          const expiry = setTimeout(
            () => reply.raw.destroy(),
            Math.max(0, Date.parse(verified.expiresAt) - Date.now())
          );
          expiry.unref();
          let checking = false;
          let finished = false;
          const recheck = setInterval(() => {
            if (checking) return;
            checking = true;
            void (async () => {
              const current = await principal(request);
              const live = current ? await service.resolve(token, current) : null;
              const permitted =
                live && (!hostMonitoring || (await service.permits(live, 'platform.audit.view')));
              if (!finished && !permitted) reply.raw.destroy();
            })()
              .catch(() => {
                if (!finished) reply.raw.destroy();
              })
              .finally(() => {
                checking = false;
              });
          }, 5000);
          recheck.unref();
          const clear = () => {
            finished = true;
            clearTimeout(expiry);
            clearInterval(recheck);
            context.scope = null;
          };
          reply.raw.once('finish', clear);
          reply.raw.once('close', clear);
        }
        const explicitTarget =
          enterpriseManagementTarget(path, request.method) &&
          new URL(request.url, 'http://request.local').searchParams.has('enterpriseId');
        // The loopback host has no management console. Only its authenticated
        // owner can change their own computer grant, rechecked by the route.
        const localComputerGrant =
          request.method === 'POST' &&
          path === '/api/v1/interactions/computer-use/enabled' &&
          !!request.localActor?.ownerId &&
          sameOrigin(request);
        if (
          (managementOperation(path) || explicitTarget) &&
          !context.scope &&
          !localComputerGrant
        ) {
          // Preserve authentication-before-authorization for anonymous requests.
          const account = await principal(request);
          await reply.code(account ? 403 : 401).send({
            error: {
              code: account ? 'management_session_required' : 'E100002',
              message: '管理操作需要独立凭据。'
            }
          });
          return;
        }
        done();
      })().catch(done);
    });
  });
  app.addHook('preHandler', async (request, reply) => {
    const scope = managementRequestContext.getStore()?.scope;
    if (!scope) return;
    if (!(await options.applyScope(request, scope)))
      return reply
        .code(403)
        .send({ error: { code: 'management_denied', message: '管理授权已失效。' } });
    const query = request.query as { tenantId?: unknown; enterpriseId?: unknown };
    const enterpriseTarget = enterpriseManagementTarget(request.url.split('?')[0]!, request.method)
      ? query.enterpriseId
      : undefined;
    const target = query.tenantId;
    if (
      (scope.tenantId && target !== undefined && target !== scope.tenantId) ||
      (enterpriseTarget !== undefined && enterpriseTarget !== scope.tenantId)
    )
      return reply
        .code(403)
        .send({ error: { code: 'management_scope_mismatch', message: '管理范围不匹配。' } });
  });

  const endpoint = '/api/v1/auth/management-session';
  const installerCookie = (request: FastifyRequest) =>
    managementCookieName(request, cookie.name) + '_installer';
  const installerOptions = `Path=${endpoint}; HttpOnly; SameSite=Strict${cookie.secure ? '; Secure' : ''}`;
  app.get<{ Params: { installationId: string; generation: string } }>(
    '/api/v1/plugins/client-assets/consoles/:installationId/:generation/client.js',
    async (request, reply) => {
      reply
        .header('cache-control', 'private, no-store')
        .header('x-content-type-options', 'nosniff');
      const account = await principal(request);
      if (!account) return reply.code(401).send({ error: { code: 'authentication_required' } });
      const asset = await consoleAsset(
        async () => (await service.status(account)).scopes,
        releases,
        request.params
      );
      if (!asset) return reply.code(404).send({ error: { code: 'client_asset_unavailable' } });
      return reply
        .type('text/javascript; charset=utf-8')
        .header('content-security-policy', "default-src 'none'; sandbox")
        .send(asset);
    }
  );
  app.get(endpoint, async (request, reply) => {
    reply.header('cache-control', 'private, no-store');
    const account = await principal(request);
    if (!account)
      return reply.code(401).send({ code: 'E100002', error: 'Authentication required' });
    const token = readSessionToken(
      request.headers.cookie,
      managementCookieName(request, cookie.name)
    );
    const status = await service.status(account);
    const active = token ? await service.resolve(token, account) : null;
    return {
      ...(await consoleCatalog(status, releases)),
      active: active && (await activeConsole(active, releases))
    };
  });
  app.post(endpoint, async (request, reply) => {
    if (!sameOrigin(request))
      return reply.code(403).send({ code: 'origin_denied', error: 'Origin required' });
    const account = await principal(request);
    if (!account)
      return reply.code(401).send({ code: 'E100002', error: 'Authentication required' });
    const body = request.body as {
      tenantId?: unknown;
      password?: unknown;
      purpose?: unknown;
    } | null;
    if (
      !body ||
      typeof body.tenantId !== 'string' ||
      (body.purpose !== undefined && body.purpose !== 'console-installation') ||
      (body.password !== undefined &&
        (typeof body.password !== 'string' || body.password.length > 256))
    )
      return reply
        .code(400)
        .send({ code: 'invalid_management_request', error: '请选择有效的管理范围。' });
    try {
      const issued = await service.issue(
        account,
        body.tenantId,
        typeof body.password === 'string' ? body.password : undefined,
        body.purpose
      );
      const active = body.purpose ? issued.scope : await activeConsole(issued.scope, releases);
      if (!active) {
        await service.revoke(issued.token, account);
        throw new ManagementSessionError('management_denied');
      }
      const name = body.purpose
        ? installerCookie(request)
        : managementCookieName(request, cookie.name);
      const old = readSessionToken(request.headers.cookie, name);
      if (old) await service.revoke(old, account);
      reply.header(
        'set-cookie',
        body.purpose
          ? `${name}=${issued.token}; ${installerOptions}; Max-Age=900`
          : `${name}=${issued.token}; Path=/; HttpOnly; SameSite=Strict; Max-Age=900${cookie.secure ? '; Secure' : ''}`
      );
      return { active, expiresAt: issued.expiresAt };
    } catch (error) {
      if (error instanceof ManagementSessionError)
        return reply.code(error.statusCode).send({ code: error.code, error: '管理验证未通过。' });
      throw error;
    }
  });
  const consoleChange = z
    .strictObject({
      tenantId: z.string().max(200),
      installed: z.boolean(),
      expectedRevision: z.number().int().nonnegative(),
      digest: z
        .string()
        .regex(/^sha256:[a-f0-9]{64}$/)
        .optional()
    })
    .refine(({ installed, digest }) => installed === !!digest);
  app.post<{ Params: { key: string } }>(endpoint + '/:key', async (request, reply) => {
    if (!sameOrigin(request))
      return reply.code(403).send({ code: 'origin_denied', error: 'Origin required' });
    const key = consoleReleaseKey.safeParse(request.params.key);
    const input = consoleChange.safeParse(request.body);
    if (
      !key.success ||
      !input.success ||
      (key.data === 'platform-console') !== (input.data.tenantId === '')
    )
      return reply
        .code(400)
        .send({ code: 'invalid_console_installation', error: '请选择有效的管理范围和安装操作。' });
    const account = await principal(request);
    if (!account)
      return reply.code(401).send({ code: 'E100002', error: 'Authentication required' });
    const token = readSessionToken(request.headers.cookie, installerCookie(request));
    if (!token)
      return reply.code(403).send({ code: 'management_denied', error: '请重新验证管理权限。' });
    try {
      await service.changeConsoleInstallation(account, token, { key: key.data, ...input.data });
      reply.header('set-cookie', `${installerCookie(request)}=; ${installerOptions}; Max-Age=0`);
      return {};
    } catch (error) {
      if (error instanceof ManagementSessionError)
        return reply.code(error.statusCode).send({
          code: error.code,
          error: error.statusCode === 409 ? '安装状态已变更，请刷新后重试。' : '管理验证未通过。'
        });
      throw error;
    }
  });
  app.delete(endpoint, async (request, reply) => {
    if (!sameOrigin(request))
      return reply.code(403).send({ code: 'origin_denied', error: 'Origin required' });
    const account = await principal(request);
    const token = readSessionToken(
      request.headers.cookie,
      managementCookieName(request, cookie.name)
    );
    if (account && token) await service.revoke(token, account);
    const installer = readSessionToken(request.headers.cookie, installerCookie(request));
    if (account && installer) {
      await service.revoke(installer, account);
      reply.header('set-cookie', `${installerCookie(request)}=; ${installerOptions}; Max-Age=0`);
    }
    reply.header(
      'set-cookie',
      `${managementCookieName(request, cookie.name)}=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0${cookie.secure ? '; Secure' : ''}`
    );
    return {};
  });
}
