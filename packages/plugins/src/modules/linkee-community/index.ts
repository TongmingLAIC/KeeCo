import { publicEditions, readPublicEdition } from './briefings.js';
import { createHash, createHmac, randomBytes } from 'node:crypto';
import { z } from 'zod';
import type { Plugin } from '@keeco/cordis';
import { credentialKey, type CredentialStore } from '@keeco/credentials';
import { SafeWebTransport, WebSearchError } from '@keeco/websearch';
import { identityProof } from './identity.js';
import { communitySites, type CommunityOptions } from './sites.js';
export { defaultCommunity, communitySkillSource } from './sites.js';
export type { CommunityOptions } from './sites.js';

import {
  canAccessCommunityMarkets,
  linkeePublicationStatementVersion,
  type LinkeeCommunityStatus as CommunityStatus,
  type LinkeeCommunityAuthorization as CommunityAuthorization
} from '@keeco/contracts';

export const communityPackage = '@keeco/plugins/linkee-community';
const communityCredentialNamespace = 'linkee-community';
export type CommunityActor = { tenantId: string; subjectId: string };
const communityTeam = z.object({ id: z.uuid(), name: z.string().min(1) });
const session = z.object({
  connectionId: z.uuid(),
  expiresAt: z.iso.datetime({ offset: true }),
  permanent: z.boolean().optional(),
  accessToken: z.string().regex(/^lkaccess_[0-9a-f]{64}$/),
  refreshToken: z.string().regex(/^lkrefresh_[0-9a-f]{64}$/),
  accessExpiresAt: z.iso.datetime({ offset: true }),
  team: communityTeam.optional(),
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
const multiValue = (value: unknown) =>
  Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : [];
export const directoryQuery = z.object({
  locale: z.enum(['zh-CN', 'en']).default('zh-CN'),
  category: z.enum(['plugins', 'agents', 'skills', 'mcp']).default('plugins'),
  q: z.string().trim().max(256).default(''),
  // The remote falls back to installs when sort is missing, so an invalid sort
  // lands on `default` (the layered order) rather than omitting the parameter.
  sort: z
    .enum(['recent', 'updated', 'installs', 'name', 'default', 'heat'])
    .catch('default')
    .optional(),
  tag: z.preprocess(
    (value) => (value === undefined || Array.isArray(value) ? value : [value]),
    z.array(z.string().trim().min(1).max(128)).max(24).optional()
  ),
  publisher: z.preprocess(
    (value) => (value === undefined || Array.isArray(value) ? value : [value]),
    z.array(z.string().trim().min(1).max(128)).max(24).optional()
  ),
  system: z.enum(['linux', 'windows', 'macos', 'android', 'ios']).optional(),
  clientType: z.enum(['desktop', 'web', 'mobile']).optional(),
  contributor: z.enum(['team', 'individual']).optional(),
  industry: z.string().trim().min(1).max(128).optional(),
  // The market loads incrementally: pure hubs page at the source, mixed hubs
  // slice the read page here.
  limit: z.preprocess(
    (value) => (value === undefined || value === '' ? undefined : Number(value)),
    z.number().int().min(1).max(200).default(200)
  ),
  offset: z.preprocess(
    (value) => (value === undefined || value === '' ? undefined : Number(value)),
    z.number().int().min(0).max(100_000).default(0)
  )
});
export const facetsQuery = directoryQuery.omit({ limit: true, offset: true, sort: true });
export type CommunityDirectoryPublisher = {
  label: string;
  logoUrl?: string | null;
  kind: 'official' | 'team' | 'individual' | 'catalog';
};
export type CommunityDirectoryRow = {
  id: string;
  name: string;
  summary: string;
  tags: string[];
  version: string | null;
  detailUrl: string;
  iconUrl?: string | null;
  heat?: number | null;
  latestVersion?: string;
  publisher: CommunityDirectoryPublisher | null;
  sourceOrgName?: string;
  sourceOrgKind?: string;
};
const remoteTeam = z.object({
  id: z.string().min(1).max(256),
  name: z.string().min(1).max(512),
  logoUrl: z.string().max(4096).nullish(),
  website: z.string().max(4096).nullish(),
  verified: z.boolean().nullish()
});
const remoteSourceOrg = z.object({
  name: z.string().max(512).nullish(),
  url: z.string().max(4096).nullish(),
  orgKind: z.string().max(128).nullish(),
  country: z.string().max(128).nullish()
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
      iconUrl: z.string().max(4096).nullish(),
      heat: z.number().nullish(),
      catalogMetadata: z
        .object({ tags: z.array(z.string().max(256)).max(128).nullish() })
        .nullish(),
      team: remoteTeam.nullish(),
      publishSource: z.string().max(128).nullish(),
      // A value outside the known set must not fail the whole page; the row
      // publisher derivation only matches the two values below.
      contributorType: z.string().max(64).nullish(),
      sourceOrg: remoteSourceOrg.nullish()
    })
  )
  .max(10_000);
const facetEntry = z.object({
  value: z.string().max(256),
  count: z.number().int().nonnegative(),
  label: z.string().max(512).optional(),
  image: z.string().max(4096).nullish(),
  heat: z.number().nullish()
});
const facetsResponse = z.object({
  platforms: z.array(facetEntry).max(200).nullish(),
  publishers: z.array(facetEntry).max(2000).nullish(),
  tags: z.array(facetEntry).max(2000).nullish()
});
export type CommunityDirectoryFacets = z.infer<typeof facetsResponse>;
// Mirrors the Linkee hub card badge: team logo, Linkee official, personal
// publish, then cataloged external work.
function directoryPublisher(
  item: z.infer<typeof catalog>[number]
): CommunityDirectoryPublisher | null {
  if (item.team) return { label: item.team.name, logoUrl: item.team.logoUrl ?? null, kind: 'team' };
  if (item.publishSource?.startsWith('linkee')) return { label: '灵玑', kind: 'official' };
  if (item.contributorType === 'individual') return { label: '个人发布', kind: 'individual' };
  if (item.contributorType === 'catalog' || item.sourceOrg)
    return { label: item.sourceOrg?.name ?? '外部收录', kind: 'catalog' };
  return null;
}
const catalogResponse = z.union([
  catalog,
  z
    .object({ items: catalog, total: z.number().int().nonnegative() })
    .transform(({ items }) => items)
]);
export const capabilitySubmission = z.strictObject({
  expectedPublisherId: z.uuid(),
  expectedTeamId: z.uuid().optional(),
  kind: z.enum(['agent', 'plugin']),
  sourceId: z.string().min(1).max(256).optional(),
  authorization: z
    .strictObject({
      agreed: z.literal(true),
      statementVersion: z.literal(linkeePublicationStatementVersion)
    })
    .optional(),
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
export class CommunityIdentityUntrusted extends CommunityError {
  constructor(readonly settingsUrl: string) {
    super(403, '社区尚未信任当前 KeeCo 身份，请联系运营方核验主机配置。');
  }
}
type PublishPath =
  | '/api/keeco/identity'
  | '/api/keeco/skills'
  | `/api/keeco/skills/versions?id=${string}`
  | `/api/keeco/submissions?id=${string}&version=${string}`
  | '/api/keeco/capabilities';

const contributionReceipt = z.object({
  id: z.uuid(),
  reviewStatus: z.string(),
  isListed: z.boolean().optional(),
  key: z.string().optional(),
  version: z.string().optional()
});
const remoteSubmission = z.object({
  id: z.uuid(),
  key: z.string(),
  kind: z.enum(['agent', 'plugin', 'skill']),
  version: z.string(),
  reviewStatus: z.enum(['draft', 'pending', 'approved', 'rejected', 'unavailable']),
  reviewNote: z.string(),
  isListed: z.boolean(),
  publishedVersion: z.string().nullable()
});

const verifiedIdentity = z.object({
  user: session.shape.user,
  team: communityTeam.optional(),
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
  async latestBriefing(actor: CommunityActor) {
    const { data, site } = await this.catalogRequest(
      actor,
      '/api/briefings/published',
      new URLSearchParams({ page: '1' })
    );
    const first = publicEditions.parse(data).items[0];
    if (!first) return null;
    // Never combine an index from one publisher with a different site's detail.
    const url = new URL('/api/briefings/published/detail', site.origin);
    url.searchParams.set('id', first.id);
    return readPublicEdition(await this.readCatalog(actor, url), first.id);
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
  private appendDirectoryFilters(
    query: URLSearchParams,
    filters: {
      q?: string | undefined;
      tag?: unknown;
      publisher?: unknown;
      system?: string | undefined;
      clientType?: string | undefined;
      contributor?: string | undefined;
      industry?: string | undefined;
    }
  ) {
    if (filters.q) query.set('q', filters.q);
    for (const tag of multiValue(filters.tag)) query.append('tag', tag);
    for (const publisher of multiValue(filters.publisher)) query.append('publisher', publisher);
    if (filters.system) query.set('system', filters.system);
    if (filters.clientType) query.set('clientType', filters.clientType);
    if (filters.contributor) query.set('contributor', filters.contributor);
    if (filters.industry) query.set('industry', filters.industry);
  }
  async search(
    actor: CommunityActor,
    {
      category,
      locale = 'zh-CN',
      q,
      limit,
      offset,
      sort,
      tag,
      publisher,
      system,
      clientType,
      contributor,
      industry
    }: z.input<typeof directoryQuery>
  ): Promise<{ items: CommunityDirectoryRow[]; total: number }> {
    await this.requireMarketAuthorization(actor);
    const hub = category === 'agents' || category === 'skills' ? category : 'capabilities';
    // Pure hubs page, filter and count at the source. The capabilities hub
    // mixes kinds, so its page is read whole and sliced locally to keep the
    // reported total exact.
    const pagedRemotely = hub !== 'capabilities' && limit !== undefined;
    const query = new URLSearchParams({
      hub,
      ...(category === 'mcp' ? { kind: 'plugin', protocol: 'mcp' } : {}),
      locale,
      // The remote sorts by installs when sort is missing; the market keeps
      // its layered default order by sending the parameter explicitly.
      sort: sort ?? 'default',
      ...(pagedRemotely
        ? { limit: String(limit), ...(offset ? { offset: String(offset) } : {}) }
        : {})
    });
    this.appendDirectoryFilters(query, {
      q,
      tag,
      publisher,
      system,
      clientType,
      contributor,
      industry
    });
    try {
      const { data, site } = await this.catalogRequest(actor, '/api/capabilities', query);
      const rows = catalogResponse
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
        .map((item): CommunityDirectoryRow => {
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
            ...(item.latestVersion ? { latestVersion: item.latestVersion } : {}),
            iconUrl: item.iconUrl ?? null,
            heat: item.heat ?? null,
            publisher: directoryPublisher(item),
            ...(item.sourceOrg?.name ? { sourceOrgName: item.sourceOrg.name } : {}),
            ...(item.sourceOrg?.orgKind ? { sourceOrgKind: item.sourceOrg.orgKind } : {}),
            detailUrl: url.href
          };
        });
      if (!pagedRemotely) {
        const start = typeof offset === 'number' ? offset : 0;
        const page = typeof limit === 'number' ? rows.slice(start, start + limit) : rows;
        return { items: page, total: rows.length };
      }
      const declared =
        data && typeof data === 'object' && !Array.isArray(data)
          ? (data as { total?: unknown }).total
          : undefined;
      return { items: rows, total: typeof declared === 'number' ? declared : rows.length };
    } catch {
      throw new CommunityError(502, '灵玑社区目录暂时无法读取，请重试。');
    }
  }
  async facets(
    actor: CommunityActor,
    {
      category,
      locale = 'zh-CN',
      q,
      tag,
      publisher,
      system,
      clientType,
      contributor,
      industry
    }: z.input<typeof facetsQuery>
  ): Promise<CommunityDirectoryFacets> {
    await this.requireMarketAuthorization(actor);
    const hub = category === 'agents' || category === 'skills' ? category : 'capabilities';
    const query = new URLSearchParams({
      hub,
      ...(category === 'mcp' ? { kind: 'plugin', protocol: 'mcp' } : {}),
      locale
    });
    this.appendDirectoryFilters(query, {
      q,
      tag,
      publisher,
      system,
      clientType,
      contributor,
      industry
    });
    try {
      const { data } = await this.catalogRequest(actor, '/api/capabilities/facets', query);
      return facetsResponse.parse(data);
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

  async requireMarketAuthorization(actor: CommunityActor) {
    if (!canAccessCommunityMarkets(await this.status(actor)))
      throw new CommunityError(403, '请先关联社区账号再访问市场。');
  }

  async status(actor: CommunityActor, verify = true): Promise<CommunityStatus> {
    let saved = await this.readConnection(actor);
    let unreachable = false;
    if (verify && saved?.attempt) {
      try {
        await this.exchangeToken(actor, { authorize: true });
      } catch (error) {
        if (!(error instanceof CommunityError) || error.status !== 502) throw error;
        // The pending attempt could not be checked against the community right
        // now; surface that instead of reporting a silent still-waiting request.
        unreachable = true;
      }
      saved = await this.readConnection(actor);
    }
    const previousOrigin = saved?.origin;
    let authorization: CommunityAuthorization = { state: 'unchecked' };
    let verifiedAccount: CommunityStatus['account'] = null;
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
        if (
          identity.success &&
          identity.data.user.id === grant.user.id &&
          identity.data.team?.id === grant.team?.id
        ) {
          verifiedAccount = identity.data.user;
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
      ) {
        authorization = { state: 'unchecked' };
        verifiedAccount = null;
      }
    }
    const bound = this.sites.find((site) => site.publishOrigin === saved?.origin);
    const site = bound ?? this.sites[0];
    return {
      enabled: true,
      authorization,
      settingsUrl: this.authorizationUrl(site.publishOrigin),
      ...(bound && verifiedAccount
        ? {
            submissionsUrl: new URL(
              saved?.session?.team
                ? '/admin/publish/mine?face=enterprise:' + encodeURIComponent(saved.session.team.id)
                : '/admin/publish/mine?face=personal',
              bound.publishOrigin
            ).href
          }
        : {}),
      authorizationRequest:
        saved?.attempt && this.sites.some((item) => item.publishOrigin === saved.attempt?.origin)
          ? {
              url: this.authorizationUrl(saved.attempt.origin, saved.attempt.requestId),
              expiresAt: saved.attempt.expiresAt
            }
          : null,
      authorizationNotice: saved?.notice ?? (unreachable ? 'unreachable' : null),
      reconnectRequired: !!saved?.session && (!bound || saved.invalid),
      account: bound && !saved?.invalid ? (verifiedAccount ?? saved?.session?.user ?? null) : null,
      ...(bound && saved?.session?.team ? { team: saved.session.team } : {}),
      expiresAt: bound && !saved?.invalid ? (saved?.session?.expiresAt ?? null) : null,
      ...(bound && !saved?.invalid && saved?.session?.permanent ? { permanent: true } : {}),
      credentialStorage: !!this.vault,
      attribution: saved?.session?.team?.name ?? `KeeCo用户<${actor.subjectId}>`
    };
  }
  private authorizationUrl(origin: string, requestId?: string) {
    const url = new URL('/admin/publish/tokens', origin);
    if (requestId) url.searchParams.set('keeco', requestId);
    return url.href;
  }

  async beginAuthorization(
    actor: CommunityActor,
    enterprise = false,
    allowAttach = true,
    { returnTo }: { returnTo?: string | undefined } = {}
  ): Promise<{ attached: true } | { url: string; expiresAt: string }> {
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
    let attach: { token: string; origin: string } | undefined;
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
          grantType: enterprise ? 'enterprise_authorization_request' : 'authorization_request',
          token,
          keecoUserId: actor.subjectId,
          ...(saved.session ? { expectedUserId: saved.session.user.id } : {}),
          ...(returnTo ? { returnTo } : {}),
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
            throw new CommunityIdentityUntrusted(this.authorizationUrl(origin));
          if (error instanceof CommunityError && error.status === 409) {
            // The server keeps an approved unconsumed grant for this device instead of
            // resetting it, so the client exchanges it directly rather than reopening.
            if (!enterprise && allowAttach) {
              attach = { token, origin };
              return saved;
            }
            throw new CommunityError(409, '该设备已有待使用的授权，可直接换取凭据。');
          }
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
    if (attach) {
      const access = await this.exchangeToken(actor, { authorize: true, attach });
      if (access) return { attached: true as const };
      // The approved grant was consumed concurrently; open a fresh request instead.
      return this.beginAuthorization(actor, enterprise, false, { returnTo });
    }
    const attempt = record.parse(raw).attempt!;
    return {
      url: this.authorizationUrl(attempt.origin, attempt.requestId),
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
      attach?: { token: string; origin: string };
    } = {}
  ) {
    const { authorize, force, expectedUserId, rejectedAccess, attach } = options;
    const { vault, key } = this.storage(actor);
    let rejection: CommunityError | undefined;
    let access: { token: string; origin: string; userId: string; teamId?: string } | undefined;
    await vault.modifyRecord(actor.tenantId, key, async (raw) => {
      if (!raw) throw new CommunityError(409, '请先关联灵玑社区账号。');
      const saved = record.parse(raw);
      const bound = this.sites.find((site) => site.publishOrigin === saved.origin);
      const attempt = authorize && !attach ? saved.attempt : null;
      if (authorize && !attach) {
        if (!attempt) return undefined;
        // A ticket can lapse locally while the community has already approved
        // its grant, so a known origin still asks the community once; only its
        // explicit rejection below ends the attempt as denied or expired.
        if (!this.sites.some((s) => s.publishOrigin === attempt.origin))
          return { ...saved, attempt: null, notice: 'expired' };
      }
      if (!bound && !attempt && !attach)
        throw new CommunityError(409, '发布平台已变更，请重新授权。');
      const origin = attach?.origin ?? attempt?.origin ?? bound!.publishOrigin;
      const current = saved.session;
      if (!attach && !attempt && saved.invalid)
        throw new CommunityError(409, '社区授权已失效，请重新授权。');
      if (expectedUserId && current?.user.id !== expectedUserId)
        throw new CommunityError(409, '关联的社区账号已变更，请重新预览后投稿。');
      if (
        !attach &&
        !attempt &&
        (!force || (rejectedAccess && current?.accessToken !== rejectedAccess)) &&
        current &&
        Date.parse(current.expiresAt) > Date.now() &&
        Date.parse(current.accessExpiresAt) > Date.now() + 60_000
      ) {
        access = {
          token: current.accessToken,
          origin,
          userId: current.user.id,
          ...(current.team ? { teamId: current.team.id } : {})
        };
        return undefined;
      }
      const token = attach?.token ?? attempt?.secret ?? current?.refreshToken;
      if (!token) throw new CommunityError(409, '请先关联灵玑社区账号。');
      const exchange = {
        token,
        grantType: attempt || attach ? 'device_authorization' : 'refresh_token',
        keecoUserId: actor.subjectId,
        ...(current ? { expectedUserId: current.user.id } : {}),
        nonce: createHmac('sha256', saved.seed).update(token).digest('hex')
      };
      const proof = await this.sign(saved.seed, origin, exchange);
      let next: z.infer<typeof session>;
      try {
        const response = await this.request(origin, '/api/keeco/token', { ...exchange, ...proof });
        if (
          (attempt || attach) &&
          z.object({ pending: z.literal(true) }).safeParse(response).success
        )
          return undefined;
        next = session.parse(response);
      } catch (error) {
        if (
          (attempt || attach) &&
          (error instanceof InvalidCommunityToken ||
            (error instanceof CommunityError && [403, 410].includes(error.status)))
        ) {
          const denied = error instanceof CommunityError && error.status === 403;
          if (attach)
            rejection = new CommunityError(
              denied ? 403 : 410,
              denied ? '你已拒绝本次授权。' : '社区授权请求已过期，请重新发起。'
            );
          return {
            ...saved,
            attempt: null,
            notice: denied ? 'denied' : 'expired'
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
      if (!attach && !attempt && current && next.team?.id !== current.team?.id)
        throw new CommunityError(502, '社区团队与当前授权不一致。');
      const pending = saved.pending.filter((item) => item.connectionId !== next.connectionId);
      if ((attempt || attach) && current && next.connectionId !== current.connectionId)
        pending.push({
          origin: saved.origin,
          connectionId: current.connectionId,
          refreshToken: current.refreshToken,
          expiresAt: current.expiresAt
        });
      access = {
        token: next.accessToken,
        origin,
        userId: next.user.id,
        ...(next.team ? { teamId: next.team.id } : {})
      };
      return {
        ...saved,
        origin,
        session: next,
        invalid: false,
        pending,
        ...(attempt || attach ? { attempt: null, notice: null } : {})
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
    {
      expectedPublisherId,
      expectedTeamId,
      sourceId,
      ...input
    }: z.infer<typeof capabilitySubmission>
  ) {
    const { vault } = this.storage(actor);
    const access = await this.token(actor, { expectedUserId: expectedPublisherId });
    if (access.teamId !== expectedTeamId)
      throw new CommunityError(409, '社区发布身份已变更，请重新确认。');
    const sourceKey = sourceId && this.submissionKey(actor, access, input.kind, 'work:' + sourceId);
    const receiptKey = this.submissionKey(actor, access, input.kind, input.key);
    const previousWork = sourceKey && (await vault.readRecord(actor.tenantId, sourceKey));
    if (previousWork && contributionReceipt.parse(previousWork).key !== input.key)
      throw new CommunityError(409, '已关联的社区投稿标识不能更改。');
    const prior = await vault.readRecord(actor.tenantId, receiptKey);
    const result = contributionReceipt.parse(
      await this.sendAuthorized(
        actor,
        access,
        '/api/keeco/capabilities',
        {
          ...input,
          publishSource: 'community',
          ...(prior ? { capabilityId: contributionReceipt.parse(prior).id } : {})
        },
        access.userId
      )
    );
    const saved = { ...result, key: input.key, version: input.version };
    await vault.modifyRecord(actor.tenantId, receiptKey, () => saved);
    if (sourceKey) await vault.modifyRecord(actor.tenantId, sourceKey, () => saved);
    return result;
  }
  private submissionKey(
    actor: CommunityActor,
    access: { origin: string; userId: string; teamId?: string },
    kind: 'agent' | 'plugin' | 'skill',
    key: string
  ) {
    return credentialKey(
      communityCredentialNamespace,
      'submission-' +
        createHash('sha256')
          .update(
            JSON.stringify([
              actor.subjectId,
              access.origin,
              access.userId,
              kind,
              key,
              ...(access.teamId ? [access.teamId] : [])
            ])
          )
          .digest('hex')
    );
  }

  async capabilityReview(
    actor: CommunityActor,
    kind: 'agent' | 'plugin' | 'skill',
    sourceId: string,
    key?: string
  ) {
    const { vault } = this.storage(actor);
    const access = await this.token(actor);
    const record =
      (await vault.readRecord(
        actor.tenantId,
        this.submissionKey(actor, access, kind, 'work:' + sourceId)
      )) ??
      (key
        ? await vault.readRecord(actor.tenantId, this.submissionKey(actor, access, kind, key))
        : null);
    if (!record) return null;
    const saved = contributionReceipt.parse(record);
    return this.readSubmission(actor, saved.id, saved.version, access.userId);
  }

  async submitEnterpriseSkill(
    actor: CommunityActor,
    sourceId: string,
    payload: {
      slug: string;
      version: string;
      name: string;
      summary: string;
      description: string;
      files: unknown;
      compatibility: unknown;
      catalogMetadata: { tags: string[] };
      authorization: unknown;
    },
    expectedPublisherId: string,
    expectedTeamId: string
  ) {
    const { vault } = this.storage(actor);
    const access = await this.token(actor, { expectedUserId: expectedPublisherId });
    if (access.teamId !== expectedTeamId) throw new CommunityError(403, '请先关联企业团队。');
    const key = this.submissionKey(actor, access, 'skill', 'work:' + sourceId);
    const raw = await vault.readRecord(actor.tenantId, key);
    const prior = raw ? contributionReceipt.parse(raw) : null;
    if (prior?.key && prior.key !== payload.slug)
      throw new CommunityError(409, '已关联的社区技能标识不能更改。');
    const body = { ...payload, source: 'upload', publishSource: 'community' };
    const idempotencyKey = createHash('sha256')
      .update(JSON.stringify([access.userId, access.teamId, sourceId, body]))
      .digest('hex');
    const path = prior
      ? (`/api/keeco/skills/versions?id=${encodeURIComponent(prior.id)}` as const)
      : '/api/keeco/skills';
    const result = contributionReceipt.parse(
      await this.sendAuthorized(actor, access, path, { ...body, idempotencyKey }, access.userId)
    );
    await vault.modifyRecord(actor.tenantId, key, () => ({
      ...result,
      key: body.slug,
      version: payload.version
    }));
    return result;
  }

  async readSubmission(
    actor: CommunityActor,
    id: string,
    version: string | undefined,
    expectedUserId: string
  ) {
    const query = { id, ...(version ? { version } : {}) };
    const path =
      `/api/keeco/submissions?id=${encodeURIComponent(query.id)}&version=${encodeURIComponent(query.version ?? '')}` as const;
    return remoteSubmission.parse(await this.publish(actor, path, undefined, expectedUserId));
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
