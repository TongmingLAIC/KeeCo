import { createHash, createHmac, randomBytes } from 'node:crypto';
import { z } from 'zod';
import type { Plugin } from '@keeco/cordis';
import { credentialKey, type CredentialStore } from '@keeco/credentials';
import { SafeWebTransport, WebSearchError } from '@keeco/websearch';
import { identityProof } from './identity.js';
import { communitySites, type CommunityOptions } from './sites.js';
export { defaultCommunity, communitySkillSource } from './sites.js';
export type { CommunityOptions } from './sites.js';

import type {
  LinkeeCommunityStatus as CommunityStatus,
  LinkeeCommunityAuthorization as CommunityAuthorization
} from '@keeco/contracts';

export const communityPackage = '@keeco/plugins/linkee-community';
const communityCredentialNamespace = 'linkee-community';
export type CommunityActor = { tenantId: string; subjectId: string };
const session = z.object({
  connectionId: z.uuid(),
  expiresAt: z.iso.datetime({ offset: true }),
  accessToken: z.string().regex(/^lkaccess_[0-9a-f]{64}$/),
  refreshToken: z.string().regex(/^lkrefresh_[0-9a-f]{64}$/),
  accessExpiresAt: z.iso.datetime({ offset: true }),
  user: z.object({ id: z.uuid(), username: z.string().min(1) })
});
const revocation = session
  .pick({ connectionId: true, refreshToken: true, expiresAt: true })
  .extend({ origin: z.string() });
const authorizationTicket = z.object({
  requestId: z.string().regex(/^request_[0-9a-f]{64}$/),
  expiresAt: z.iso.datetime({ offset: true })
});
const record = z.object({
  attempt: authorizationTicket
    .extend({ secret: z.string(), origin: z.string() })
    .nullable()
    .default(null),
  notice: z.enum(['denied', 'expired']).nullable().default(null),
  seed: z.string(),
  origin: z.string(),
  session: session.nullable(),
  invalid: z.boolean().default(false),
  pending: z.array(revocation).default([])
});
export const directoryQuery = z.object({
  locale: z.enum(['zh-CN', 'en']).default('zh-CN'),
  category: z.enum(['plugins', 'agents', 'skills', 'mcp']).default('plugins'),
  q: z.string().trim().max(256).default('')
});
const catalog = z
  .array(
    z.object({
      id: z.string().min(1).max(256),
      name: z.string().min(1).max(512),
      kind: z.enum(['plugin', 'platform', 'agent', 'skill']),
      protocol: z.string().optional(),
      summary: z.string().max(16000),
      latestVersion: z.string().max(256).nullish(),
      catalogMetadata: z.object({ tags: z.array(z.string().max(256)).max(128).nullish() }).nullish()
    })
  )
  .max(10000);
export const capabilitySubmission = z.strictObject({
  expectedPublisherId: z.uuid(),
  kind: z.enum(['agent', 'plugin']),
  key: z.string().regex(/^[a-z0-9][a-z0-9._-]{2,63}$/),
  name: z.string().trim().min(1).max(100),
  protocol: z.enum(['native', 'http', 'mcp', 'agent', 'genui']),
  version: z.string().regex(/^\d+\.\d+\.\d+(-[\w.]+)?$/),
  summary: z.string().trim().min(1).max(300),
  description: z.string().max(20000).default('')
});
class InvalidCommunityToken extends Error {}
export class CommunityError extends Error {
  constructor(
    readonly status: number,
    message: string
  ) {
    super(message);
  }
}
type PublishPath =
  | '/api/keeco/identity'
  | '/api/keeco/skills'
  | `/api/keeco/skills/versions?id=${string}`
  | '/api/keeco/capabilities';

const verifiedIdentity = z.object({
  user: session.shape.user,
  token: z.object({ scopes: z.array(z.string()).max(128) }),
  canPublish: z.boolean()
});
export class LinkeeCommunity {
  private readonly sites: ReturnType<typeof communitySites>;
  private readonly transport: SafeWebTransport;
  constructor(
    private readonly source: CommunityOptions,
    private readonly vault: CredentialStore | null,
    private readonly signal: AbortSignal
  ) {
    this.sites = communitySites(source);
    const url = new URL(this.sites[0].publishOrigin);
    if (
      url.protocol !== 'https:' &&
      !(url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname))
    )
      throw new Error('Community publishing requires HTTPS or loopback');
    this.transport = new SafeWebTransport({
      exceptions: { allow: async ({ origin }) => this.sites.some((site) => origin === site.origin) }
    });
  }
  private closed = false;
  private readonly retryTimers = new Map<string, NodeJS.Timeout>();
  close() {
    this.closed = true;
    for (const timer of this.retryTimers.values()) clearTimeout(timer);
    this.retryTimers.clear();
    return this.transport.close();
  }
  private async catalogRequest(actor: CommunityActor, path: string, query: URLSearchParams) {
    for (const site of this.sites) {
      const url = new URL(path, site.origin);
      url.search = query.toString();
      try {
        const data = await this.readCatalog(actor, url);
        return { data, site };
      } catch (error) {
        this.signal.throwIfAborted();
        const transient =
          error instanceof WebSearchError &&
          [
            'upstream_error',
            'connection_failed',
            'dns_unavailable',
            'cancelled',
            'deadline_exceeded'
          ].includes(error.reason);
        if (!transient || site === this.sites.at(-1)) throw error;
      }
    }
    throw new CommunityError(502, '灵玑社区目录暂时无法读取，请重试。');
  }
  private async readCatalog(actor: CommunityActor, url: URL): Promise<unknown> {
    const response = await this.transport.request({
      tenantId: actor.tenantId,
      url: url.href,
      purpose: 'fetch',
      redirects: false,
      policy: async () => ({ internetBlacklist: [], internalWhitelist: [url.hostname] }),
      signal: AbortSignal.any([this.signal, AbortSignal.timeout(8000)]),
      limit: 4 * 1024 * 1024,
      allowTruncation: false
    });
    await response.revalidate();
    if (response.statusCode >= 500) throw new WebSearchError('upstream_error');
    if (response.statusCode !== 200) throw new CommunityError(502, '社区未返回目录数据。');
    return JSON.parse(response.body.toString('utf8'));
  }
  async skillSource(actor: CommunityActor, id: string) {
    try {
      const { data } = await this.catalogRequest(
        actor,
        '/api/capabilities/detail',
        new URLSearchParams({ id })
      );
      const result = z
        .object({
          id: z.string(),
          kind: z.literal('skill'),
          key: z.string(),
          ownerId: z.uuid().nullish()
        })
        .parse(data);
      if (result.id !== id) throw new Error();
      return { ...result, remoteAssetId: id, stale: false };
    } catch {
      throw new CommunityError(502, '无法核对来源技能的社区归属，请重试。');
    }
  }
  async search(actor: CommunityActor, { category, locale, q }: z.infer<typeof directoryQuery>) {
    const query = new URLSearchParams({
      hub: category === 'agents' || category === 'skills' ? category : 'capabilities',
      ...(category === 'mcp' ? { kind: 'plugin', protocol: 'mcp' } : {}),
      ...(q ? { q } : {}),
      locale,
      sort: 'name'
    });
    try {
      const { data, site } = await this.catalogRequest(actor, '/api/capabilities', query);
      return catalog
        .parse(data)
        .filter((item) =>
          category === 'agents'
            ? item.kind === 'agent'
            : category === 'skills'
              ? item.kind === 'skill'
              : category === 'mcp'
                ? item.kind === 'plugin' && item.protocol === 'mcp'
                : ['plugin', 'platform'].includes(item.kind)
        )
        .map((item) => {
          const url = new URL(
            `/hub/${category === 'mcp' ? 'mcps' : category}/detail`,
            site.publicOrigin
          );
          url.searchParams.set('id', item.id);
          return {
            id: item.id,
            name: item.name,
            summary: item.summary,
            tags: item.catalogMetadata?.tags ?? [],
            version: item.latestVersion ?? null,
            detailUrl: url.href
          };
        });
    } catch {
      throw new CommunityError(502, '灵玑社区目录暂时无法读取，请重试。');
    }
  }
  private async request(
    publishOrigin: string,
    path: PublishPath | '/api/keeco/authorization' | '/api/keeco/token' | '/api/keeco/revoke',
    body?: unknown,
    token?: string
  ) {
    let response: Response;
    try {
      response = await fetch(new URL(path, publishOrigin), {
        method: body === undefined ? 'GET' : 'POST',
        headers: {
          'content-type': 'application/json',
          ...(token ? { authorization: 'Bearer ' + token } : {})
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        redirect: 'error',
        signal: AbortSignal.any([this.signal, AbortSignal.timeout(15000)])
      });
    } catch {
      throw new CommunityError(502, '无法连接灵玑发布平台，请重试。');
    }
    if (!response.ok) {
      await response.body?.cancel();
      if (response.status === 401) throw new InvalidCommunityToken();
      const messages: Record<number, string> = {
        400: '社区未接受此投稿或授权请求，请检查内容。',
        403: '当前社区账号无权投稿，请检查实名认证与授权。',
        404: '社区发布平台尚未提供此接口。',
        409: '社区已有此标识或版本，请检查后重新提交。',
        410: '社区授权请求已过期，请重新发起。'
      };
      throw new CommunityError(
        messages[response.status] ? response.status : 502,
        messages[response.status] ?? '灵玑发布平台暂时无法处理请求。'
      );
    }
    const reader = response.body?.getReader();
    if (!reader) throw new CommunityError(502, '社区响应缺少内容。');
    const parts: Uint8Array[] = [];
    let size = 0;
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      size += value.length;
      if (size > 256 * 1024) {
        await reader.cancel();
        throw new CommunityError(502, '社区响应超出限制。');
      }
      parts.push(value);
    }
    try {
      return JSON.parse(Buffer.concat(parts).toString('utf8')) as unknown;
    } catch {
      throw new CommunityError(502, '社区响应格式无效，请重试。');
    }
  }
  private storage(actor: CommunityActor) {
    if (!this.vault) throw new CommunityError(503, '凭据库尚未就绪。');
    return { vault: this.vault, key: credentialKey(communityCredentialNamespace, actor.subjectId) };
  }
  private draining = new Map<string, Promise<void>>();
  private drain(actor: CommunityActor, items: z.infer<typeof revocation>[]) {
    if (!items.length || this.signal.aborted || this.closed) return;
    const id = actor.tenantId + '/' + actor.subjectId;
    if (this.draining.has(id)) return;
    const timer = this.retryTimers.get(id);
    if (timer) clearTimeout(timer);
    this.retryTimers.delete(id);
    const work = this.drainRevocations(actor, items)
      .catch(() => true)
      .then(async (retry) => {
        this.draining.delete(id);
        if (this.closed || this.signal.aborted) return;
        if (!retry) {
          const saved = await this.readConnection(actor);
          if (saved) this.drain(actor, saved.pending);
          return;
        }
        this.retryTimers.set(
          id,
          setTimeout(() => {
            this.retryTimers.delete(id);
            void this.status(actor, false).catch(() => {});
          }, 60_000).unref()
        );
      })
      .catch(() => {});
    this.draining.set(id, work);
  }
  private async drainRevocations(actor: CommunityActor, items: z.infer<typeof revocation>[]) {
    const done = new Set<string>();
    for (const item of items) {
      if (Date.parse(item.expiresAt) <= Date.now()) {
        done.add(item.refreshToken);
        continue;
      }
      if (!this.sites.some((site) => site.publishOrigin === item.origin)) continue;
      try {
        await this.request(item.origin, '/api/keeco/revoke', { token: item.refreshToken });
        done.add(item.refreshToken);
      } catch {
        /* Keep the original issuer and token for the next attempt. */
      }
    }
    if (!done.size) return true;
    const { vault, key } = this.storage(actor);
    await vault.modifyRecord(actor.tenantId, key, (raw) => {
      if (!raw) return undefined;
      const saved = record.parse(raw);
      return { ...saved, pending: saved.pending.filter((item) => !done.has(item.refreshToken)) };
    });
    return done.size < items.length;
  }
  private async readConnection(actor: CommunityActor) {
    const raw = await this.vault?.readRecord(
      actor.tenantId,
      credentialKey(communityCredentialNamespace, actor.subjectId)
    );
    return raw ? record.parse(raw) : null;
  }

  async status(actor: CommunityActor, verify = true): Promise<CommunityStatus> {
    let saved = await this.readConnection(actor);
    if (verify && saved?.attempt) {
      try {
        await this.exchangeToken(actor, { authorize: true });
      } catch (error) {
        if (!(error instanceof CommunityError) || error.status !== 502) throw error;
      }
      saved = await this.readConnection(actor);
    }
    const previousOrigin = saved?.origin;
    let authorization: CommunityAuthorization = { state: 'unchecked' };
    if (saved) this.drain(actor, saved.pending);
    if (
      verify &&
      saved?.session &&
      !saved.invalid &&
      this.sites.some((site) => site.publishOrigin === previousOrigin)
    ) {
      const grant = saved.session;
      authorization = { state: 'unavailable' };
      try {
        const identity = verifiedIdentity.safeParse(
          await this.publish(actor, '/api/keeco/identity', undefined, grant.user.id)
        );
        if (identity.success && identity.data.user.id === grant.user.id) {
          authorization = {
            state: 'verified',
            canPublish: identity.data.canPublish,
            scopes: identity.data.token.scopes
          };
        }
      } catch (error) {
        if (!(error instanceof CommunityError)) throw error;
      }
      saved = await this.readConnection(actor);
      if (
        saved?.invalid ||
        saved?.origin !== previousOrigin ||
        saved?.session?.connectionId !== grant.connectionId ||
        saved.session.user.id !== grant.user.id
      )
        authorization = { state: 'unchecked' };
    }
    const bound = this.sites.find((site) => site.publishOrigin === saved?.origin);
    const site = bound ?? this.sites[0];
    const settings = (origin: string) => new URL('/admin/publish/tokens', origin).href;
    return {
      enabled: true,
      authorization,
      settingsUrl: settings(site.publishOrigin),
      authorizationRequest:
        saved?.attempt && this.sites.some((item) => item.publishOrigin === saved.attempt?.origin)
          ? {
              url: this.consentUrl(saved.attempt.origin, saved.attempt.requestId),
              expiresAt: saved.attempt.expiresAt
            }
          : null,
      authorizationNotice: saved?.notice ?? null,
      reconnectRequired: !!saved?.session && (!bound || saved.invalid),
      account: bound && !saved?.invalid ? (saved?.session?.user ?? null) : null,
      expiresAt: bound && !saved?.invalid ? (saved?.session?.expiresAt ?? null) : null,
      credentialStorage: !!this.vault,
      attribution: `KeeCo用户<${actor.subjectId}>`
    };
  }
  private consentUrl(origin: string, id: string) {
    const url = new URL('/admin/publish/tokens', origin);
    url.searchParams.set('keeco', id);
    return url.href;
  }

  async beginAuthorization(actor: CommunityActor) {
    const { vault, key } = this.storage(actor);
    // Persist the signing seed before the first network call, even if opening the site fails.
    await vault.modifyRecord(actor.tenantId, key, (raw) =>
      raw === undefined
        ? {
            origin: this.sites[0].publishOrigin,
            seed: randomBytes(32).toString('hex'),
            session: null
          }
        : undefined
    );
    const raw = await vault.modifyRecord(actor.tenantId, key, async (current) => {
      const saved = record.parse(current);
      if (
        saved.attempt &&
        Date.parse(saved.attempt.expiresAt) > Date.now() &&
        this.sites.some((site) => site.publishOrigin === saved.attempt?.origin)
      )
        return undefined;
      const sites = [...this.sites].sort(
        (a, b) =>
          Number(!!saved.session && b.publishOrigin === saved.origin) -
          Number(!!saved.session && a.publishOrigin === saved.origin)
      );
      for (const site of sites) {
        const origin = site.publishOrigin;
        // A primary site can accept a request even when its response is lost.
        const token = 'lkdevice_' + randomBytes(32).toString('hex');
        const exchange = {
          grantType: 'authorization_request',
          token,
          keecoUserId: actor.subjectId,
          ...(saved.session ? { expectedUserId: saved.session.user.id } : {}),
          nonce: createHmac('sha256', saved.seed).update(token).digest('hex')
        };
        const proof = await this.sign(saved.seed, origin, exchange);
        try {
          const ticket = authorizationTicket.parse(
            await this.request(origin, '/api/keeco/authorization', { ...exchange, ...proof })
          );
          return { ...saved, notice: null, attempt: { ...ticket, secret: token, origin } };
        } catch (error) {
          if (error instanceof CommunityError && error.status === 403)
            throw new CommunityError(
              403,
              '社区尚未信任当前 KeeCo 身份，请联系运营方核验主机配置。'
            );
          if (
            site === sites.at(-1) ||
            !(error instanceof CommunityError) ||
            ![502, 404].includes(error.status)
          )
            throw error;
        }
      }
      throw new CommunityError(502, '无法连接灵玑运营站。');
    });
    const attempt = record.parse(raw).attempt!;
    return {
      url: this.consentUrl(attempt.origin, attempt.requestId),
      expiresAt: attempt.expiresAt
    };
  }

  private sign(seed: string, origin: string, exchange: Parameters<typeof identityProof>[3]) {
    return identityProof(this.source.identityKeyFile, seed, origin, exchange).catch(() => {
      throw new CommunityError(503, '无法读取 KeeCo 身份签名密钥，请检查主机配置。');
    });
  }

  private async exchangeToken(
    actor: CommunityActor,
    options: {
      authorize?: boolean;
      force?: boolean;
      expectedUserId?: string | undefined;
      rejectedAccess?: string;
    } = {}
  ) {
    const { authorize, force, expectedUserId, rejectedAccess } = options;
    const { vault, key } = this.storage(actor);
    let rejection: CommunityError | undefined;
    let access: { token: string; origin: string; userId: string } | undefined;
    await vault.modifyRecord(actor.tenantId, key, async (raw) => {
      if (!raw) throw new CommunityError(409, '请先关联灵玑社区账号。');
      const saved = record.parse(raw);
      const bound = this.sites.find((site) => site.publishOrigin === saved.origin);
      const attempt = authorize ? saved.attempt : null;
      if (
        authorize &&
        (!attempt ||
          Date.parse(attempt.expiresAt) <= Date.now() ||
          !this.sites.some((s) => s.publishOrigin === attempt.origin))
      ) {
        return attempt ? { ...saved, attempt: null, notice: 'expired' } : undefined;
      }
      if (!bound && !attempt) throw new CommunityError(409, '发布平台已变更，请重新授权。');
      const origin = attempt?.origin ?? bound!.publishOrigin;
      const current = saved.session;
      if (!attempt && saved.invalid) throw new CommunityError(409, '社区授权已失效，请重新授权。');
      if (expectedUserId && current?.user.id !== expectedUserId)
        throw new CommunityError(409, '关联的社区账号已变更，请重新预览后投稿。');
      if (
        !attempt &&
        (!force || (rejectedAccess && current?.accessToken !== rejectedAccess)) &&
        current &&
        Date.parse(current.expiresAt) > Date.now() &&
        Date.parse(current.accessExpiresAt) > Date.now() + 60_000
      ) {
        access = { token: current.accessToken, origin, userId: current.user.id };
        return undefined;
      }
      const token = attempt?.secret ?? current?.refreshToken;
      if (!token) throw new CommunityError(409, '请先关联灵玑社区账号。');
      const exchange = {
        token,
        grantType: attempt ? 'device_authorization' : 'refresh_token',
        keecoUserId: actor.subjectId,
        ...(current ? { expectedUserId: current.user.id } : {}),
        nonce: createHmac('sha256', saved.seed).update(token).digest('hex')
      };
      const proof = await this.sign(saved.seed, origin, exchange);
      let next: z.infer<typeof session>;
      try {
        const response = await this.request(origin, '/api/keeco/token', { ...exchange, ...proof });
        if (attempt && z.object({ pending: z.literal(true) }).safeParse(response).success)
          return undefined;
        next = session.parse(response);
      } catch (error) {
        if (
          attempt &&
          (error instanceof InvalidCommunityToken ||
            (error instanceof CommunityError && [403, 410].includes(error.status)))
        ) {
          return {
            ...saved,
            attempt: null,
            notice: error instanceof CommunityError && error.status === 403 ? 'denied' : 'expired'
          };
        }
        if (
          error instanceof InvalidCommunityToken ||
          (error instanceof CommunityError && error.status === 403)
        ) {
          if (current && Date.parse(current.expiresAt) <= Date.now()) {
            rejection = new CommunityError(409, '社区授权已到期，请在社区续期或重新授权。');
            return undefined;
          }
          rejection = new CommunityError(409, '社区授权已失效，请重新授权。');
          return { ...saved, invalid: true };
        }
        throw error;
      }
      if (current && next.user.id !== current.user.id)
        throw new CommunityError(502, '社区账号与当前授权不一致。');
      const pending = saved.pending.filter((item) => item.connectionId !== next.connectionId);
      if (attempt && current && next.connectionId !== current.connectionId)
        pending.push({
          origin: saved.origin,
          connectionId: current.connectionId,
          refreshToken: current.refreshToken,
          expiresAt: current.expiresAt
        });
      access = { token: next.accessToken, origin, userId: next.user.id };
      return {
        ...saved,
        origin,
        session: next,
        invalid: false,
        pending,
        ...(attempt ? { attempt: null, notice: null } : {})
      };
    });
    if (rejection) throw rejection;
    return access;
  }
  private async token(
    actor: CommunityActor,
    options: { force?: boolean; expectedUserId?: string | undefined; rejectedAccess?: string } = {}
  ) {
    const access = await this.exchangeToken(actor, options);
    if (!access) throw new CommunityError(409, '请先在灵玑社区确认授权。');
    return access;
  }
  async rotate(actor: CommunityActor) {
    await this.token(actor, { force: true });
    return this.status(actor, false);
  }
  async disconnect(actor: CommunityActor) {
    const { vault, key } = this.storage(actor);
    await vault.modifyRecord(actor.tenantId, key, (raw) => {
      if (!raw) return undefined;
      const saved = record.parse(raw);
      if (saved.session) {
        const { connectionId, refreshToken, expiresAt } = saved.session;
        saved.pending.push({ origin: saved.origin, connectionId, refreshToken, expiresAt });
      }
      return { ...saved, session: null, invalid: false, attempt: null, notice: null };
    });
    return this.status(actor, false);
  }
  async submitCapability(
    actor: CommunityActor,
    { expectedPublisherId, ...input }: z.infer<typeof capabilitySubmission>
  ) {
    const { vault } = this.storage(actor);
    const access = await this.token(actor, { expectedUserId: expectedPublisherId });
    const receiptKey = credentialKey(
      communityCredentialNamespace,
      'submission-' +
        createHash('sha256')
          .update(
            JSON.stringify([actor.subjectId, access.origin, access.userId, input.kind, input.key])
          )
          .digest('hex')
    );
    const prior = await vault.readRecord(actor.tenantId, receiptKey);
    const receipt = z.object({ id: z.uuid(), reviewStatus: z.string() });
    const result = receipt.parse(
      await this.sendAuthorized(
        actor,
        access,
        '/api/keeco/capabilities',
        {
          ...input,
          publishSource: 'community',
          ...(prior ? { capabilityId: receipt.parse(prior).id } : {})
        },
        access.userId
      )
    );
    await vault.modifyRecord(actor.tenantId, receiptKey, () => result);
    return result;
  }
  async publish(actor: CommunityActor, path: PublishPath, body?: unknown, expectedUserId?: string) {
    const access = await this.token(actor, { expectedUserId });
    return this.sendAuthorized(actor, access, path, body, expectedUserId);
  }
  private async sendAuthorized(
    actor: CommunityActor,
    access: { token: string; origin: string },
    path: PublishPath,
    body?: unknown,
    expectedUserId?: string
  ) {
    try {
      return await this.request(access.origin, path, body, access.token);
    } catch (error) {
      if (!(error instanceof InvalidCommunityToken)) throw error;
      const refreshed = await this.token(actor, {
        force: true,
        expectedUserId,
        rejectedAccess: access.token
      });
      if (body !== undefined) throw new CommunityError(409, '访问凭据已更新，请重新确认投稿。');
      try {
        return await this.request(refreshed.origin, path, undefined, refreshed.token);
      } catch (retryError) {
        if (retryError instanceof InvalidCommunityToken)
          throw new CommunityError(409, '授权验证失败，请重新连接。');
        throw retryError;
      }
    }
  }
}
declare module '@keeco/cordis' {
  interface Context {
    linkeeCommunity: LinkeeCommunity;
  }
}
export function createLinkeeCommunityPlugin(
  source: CommunityOptions,
  vault: CredentialStore | null
): Plugin.Object {
  return {
    name: 'keeco-linkee-community',
    provide: ['linkeeCommunity'],
    apply(ctx) {
      const controller = new AbortController();
      const community = new LinkeeCommunity(source, vault, controller.signal);
      ctx.provide('linkeeCommunity', community);
      ctx.effect(() => () => {
        controller.abort();
        return community.close();
      });
    }
  };
}
