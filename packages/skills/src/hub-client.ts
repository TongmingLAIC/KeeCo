import type { PublicSkillSource } from './public-skill-source.js';
import { documentAssetLocalization, mergeAssetLocalization } from '@keeco/contracts';
import { createMcpHttpClient } from '@keeco/protocol-mcp/sdk';
import { z } from 'zod';
import { type HubTarget } from './hub-converter.js';
import { isIP } from 'node:net';
import { request as httpsRequest } from 'node:https';
import { Readable } from 'node:stream';
import { lookup } from 'node:dns/promises';
import {
  HUB_MAX_REDIRECTS,
  SkillHubError,
  hubArchiveDigest,
  hubDetailWire,
  hubFilePreviewWire,
  hubFilesystemWire,
  hubSearchPageBoWire,
  parseHubBeijingTime,
  type HubAssetDetail,
  type HubAssetSummaryItem,
  type HubFilePreview,
  type HubFilesystemView,
  type HubPublishSource,
  type HubSearchPage,
  type HubSearchQuery,
  type HubSearchRowWire,
  type HubSourceConfig
} from './hub-contracts.js';

/**
 * HTTP client for the community skill hub. All remote-facing policy lives
 * here so callers never ferry remote payloads around as-is:
 *
 * - HTTP success AND business code `0000` are both required; a 200 carrying
 *   `1001` is a business error, not a result.
 * - Read endpoints retry a bounded number of times; package downloads never
 *   retry (they increment the upstream install-intent counter).
 * - Redirects are followed manually with per-hop validation so a
 *   `source=url` package can never turn the backend into an SSRF relay;
 *   X-Api-Key is only ever sent to the configured origin.
 * - Search/detail/filesystem responses carry `fetchedAt`/`stale`; when a
 *   refresh fails but a cached entry exists it is served marked stale, and a
 *   stale directory is never install evidence.
 */

export interface HubCredentialPort {
  /** Sealed API key for the source, or null for anonymous access. */
  resolveApiKey(sourceKey: string): Promise<string | null>;
}

export interface HubResolvedAddress {
  address: string;
  family: number;
}
export type HubLookup = (hostname: string) => Promise<HubResolvedAddress[]>;
/** A desktop-owned proxy may resolve only its fixed community origin. DIRECT uses pinned DNS. */
interface CommunityProxy {
  origin: string;
  request(request: Request, maxResponseBytes: number): Promise<Response | null>;
}

/** Injected transports must connect only to these validated addresses (never resolve again). */
export type HubFetch = (
  input: string,
  init: RequestInit,
  addresses: readonly HubResolvedAddress[]
) => Promise<Response>;

/** Keep the original host for TLS/Host while pinning the socket lookup to the checked IP. */
const pinnedHttpsFetch: HubFetch = async (input, init, addresses) => {
  const url = new URL(input);
  return new Promise<Response>((resolve, reject) => {
    const selected = addresses[0]!;
    const request = httpsRequest(
      url,
      {
        method: init.method,
        headers: Object.fromEntries(new Headers(init.headers)),
        agent: false,
        signal: init.signal ?? undefined,
        lookup: (_hostname, options, callback) => {
          if (options.all) callback(null, [selected]);
          else callback(null, selected.address, selected.family);
        }
      },
      (response) => {
        const headers = new Headers();
        for (const [key, value] of Object.entries(response.headers)) {
          if (value !== undefined)
            headers.set(key, Array.isArray(value) ? value.join(', ') : value);
        }
        const status = response.statusCode ?? 502;
        const noBody = status === 204 || status === 205 || status === 304;
        if (noBody) response.resume();
        resolve(
          new Response(noBody ? null : (Readable.toWeb(response) as ReadableStream<Uint8Array>), {
            status,
            headers
          })
        );
      }
    );
    request.on('error', reject);
    if (typeof init.body === 'string') request.write(init.body);
    request.end();
  });
};

export interface HubClientLimits {
  searchCacheMs?: number;
  detailCacheMs?: number;
  maxPackageBytes?: number;
  jsonMaxBytes?: number;
  readRetries?: number;
}

export interface HubRedirectGuard {
  /** Validate one redirect hop; refuse private or non-https targets. */
  assertAllowedHop(url: URL, hop: number): Promise<void>;
}

interface CacheEntry<T> {
  value: T;
  expiresAt: number;
}

const DEFAULT_SEARCH_CACHE_MS = 5 * 60_000;
const DEFAULT_DETAIL_CACHE_MS = 60_000;
const DEFAULT_MAX_PACKAGE_BYTES = 16 * 1024 * 1024;
const DEFAULT_JSON_MAX_BYTES = 8 * 1024 * 1024;
const DEFAULT_READ_RETRIES = 2;
const MAX_CACHE_ENTRIES = 128;

const PRIVATE_IPV4_RANGES: Array<{ network: number; prefix: number }> = [
  { network: 0x0a000000, prefix: 8 }, // 10.0.0.0/8
  { network: 0x7f000000, prefix: 8 }, // 127.0.0.0/8
  { network: 0xac100000, prefix: 12 }, // 172.16.0.0/12
  { network: 0xc0a80000, prefix: 16 }, // 192.168.0.0/16
  { network: 0x00000000, prefix: 8 },
  { network: 0x64400000, prefix: 10 }, // carrier-grade NAT
  { network: 0xc0000000, prefix: 24 },
  { network: 0xc0000200, prefix: 24 },
  { network: 0xc0586300, prefix: 24 },
  { network: 0xc6120000, prefix: 15 }, // benchmark
  { network: 0xc6336400, prefix: 24 },
  { network: 0xcb007100, prefix: 24 },
  { network: 0xe0000000, prefix: 3 }, // multicast/reserved
  { network: 0xa83f8110, prefix: 32 }, // 168.63.129.16/32 (Azure WireServer / IMDS)
  { network: 0xa9fe0000, prefix: 16 } // 169.254.0.0/16
];

function isPrivateIpv4(ip: string): boolean {
  const parts = ip.split('.').map(Number);
  if (parts.length !== 4 || parts.some((part) => !Number.isInteger(part) || part < 0 || part > 255))
    return true;
  const value = ((parts[0]! << 24) | (parts[1]! << 16) | (parts[2]! << 8) | parts[3]!) >>> 0;
  if (value === 0) return true;
  return PRIVATE_IPV4_RANGES.some(({ network, prefix }) => {
    const mask = prefix === 0 ? 0 : (0xffffffff << (32 - prefix)) >>> 0;
    return (value & mask) >>> 0 === network;
  });
}

function isPrivateIpv6(ip: string): boolean {
  // URL canonicalization converts dotted IPv4 tails to hexadecimal words.
  const canonical = new URL(`https://[${ip.replace(/^\[|\]$/g, '')}]/`).hostname.slice(1, -1);
  const halves = canonical.split('::');
  const left = halves[0] ? halves[0].split(':') : [];
  const right = halves[1] ? halves[1].split(':') : [];
  const words = [...left, ...Array(8 - left.length - right.length).fill('0'), ...right].map(
    (word) => parseInt(word, 16)
  );
  // Only global unicast is eligible. This rejects compatible/mapped IPv4,
  // NAT64 (both prefixes), loopback, ULA, link-local and multicast forms.
  if ((words[0]! & 0xe000) !== 0x2000) return true;
  // Reject transition and special-use prefixes rather than allow tunnels to
  // turn an apparently public address into a private destination.
  if (words[0] === 0x2002) return true; // 6to4
  if (words[0] === 0x2001 && (words[1]! < 0x200 || words[1] === 0xdb8)) return true;
  if (words[0] === 0x3fff && words[1]! < 0x1000) return true;
  return false;
}

async function assertPublicHost(
  hostname: string,
  resolve: HubLookup = (host) => lookup(host, { all: true })
): Promise<HubResolvedAddress[]> {
  const bare = hostname.replace(/^\[|\]$/g, '').toLowerCase();
  const normalized = bare.replace(/\.+$/, '');
  if (
    normalized === 'localhost' ||
    normalized.endsWith('.localhost') ||
    normalized.endsWith('.internal')
  )
    throw new SkillHubError('hub_redirect_refused', 'Target is not a public host.');
  let addresses: HubResolvedAddress[];
  try {
    const family = isIP(bare);
    addresses = family ? [{ address: bare, family }] : await resolve(bare);
  } catch {
    throw new SkillHubError('hub_unreachable', 'Hub host does not resolve.');
  }
  if (addresses.length === 0)
    throw new SkillHubError('hub_unreachable', 'Hub host has no addresses.');
  for (const { address, family } of addresses) {
    if (
      isIP(address) !== family ||
      (family !== 4 && family !== 6) ||
      (family === 4 ? isPrivateIpv4(address) : isPrivateIpv6(address))
    )
      throw new SkillHubError(
        'hub_redirect_refused',
        'Target resolves to a private or reserved address.'
      );
  }
  return addresses;
}

/** Default per-hop policy: https, no embedded credentials, public addresses. */
export class DefaultHubRedirectGuard implements HubRedirectGuard {
  async assertAllowedHop(url: URL): Promise<void> {
    if (url.protocol !== 'https:')
      throw new SkillHubError('hub_redirect_refused', 'Redirect target is not https.');
    if (url.username || url.password)
      throw new SkillHubError(
        'hub_redirect_refused',
        'Redirect target carries embedded credentials.'
      );
    await assertPublicHost(url.hostname);
  }
}

export function sanitizeHubUrl(value: string | null | undefined): string | null {
  if (typeof value !== 'string' || value === '') return null;
  try {
    const url = new URL(value);
    url.username = '';
    url.password = '';
    url.search = '';
    url.hash = '';
    return url.toString();
  } catch {
    return null;
  }
}

function asPublishSource(value: string | undefined): HubPublishSource | undefined {
  return value === 'skillhub' ||
    value === 'clawhub' ||
    value === 'community' ||
    value === 'linkee-kaiwu' ||
    value === 'linkee-zhiyu' ||
    value === 'linkee'
    ? value
    : undefined;
}

function toNumber(value: unknown): number | null {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value === 'string') {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

export interface HubPackageDownload {
  bytes: Uint8Array;
  digest: string;
  version: string | null;
  etag: string | null;
  sourceKind: 'archive' | 'url';
  finalUrl: string;
  /** Whether the digest was verified against an upstream declaration. */
  integrity: 'declared' | 'snapshot';
  redirectHops: number;
}

export class SkillHubClient {
  private readonly sources: Map<string, HubSourceConfig>;
  private readonly credentials: HubCredentialPort;
  private readonly fetchLike: HubFetch;
  private readonly resolveHost: HubLookup;
  private readonly now: () => Date;
  private readonly redirectGuard: HubRedirectGuard;
  private readonly searchCache = new Map<string, CacheEntry<HubSearchPage>>();
  private readonly detailCache = new Map<string, CacheEntry<HubAssetDetail>>();
  private readonly filesystemCache = new Map<string, CacheEntry<HubFilesystemView>>();
  private readonly limits: Required<HubClientLimits>;

  private readonly publicSource: PublicSkillSource | undefined;
  private readonly communityProxy: CommunityProxy | undefined;

  constructor(options: {
    publicSkills?: PublicSkillSource | undefined;
    communityProxy?: CommunityProxy | undefined;
    sources: HubSourceConfig[];
    credentials: HubCredentialPort;
    fetch?: HubFetch;
    resolveHost?: HubLookup;
    limits?: HubClientLimits;
    redirectGuard?: HubRedirectGuard;
    now?: () => Date;
  }) {
    this.publicSource = options.publicSkills;
    this.communityProxy = options.communityProxy;
    this.sources = new Map(options.sources.map((source) => [source.key, source]));
    this.credentials = options.credentials;
    this.fetchLike = options.fetch ?? pinnedHttpsFetch;
    this.resolveHost = options.resolveHost ?? ((host) => lookup(host, { all: true }));
    this.now = options.now ?? (() => new Date());
    this.redirectGuard = options.redirectGuard ?? new DefaultHubRedirectGuard();
    this.limits = {
      searchCacheMs: options.limits?.searchCacheMs ?? DEFAULT_SEARCH_CACHE_MS,
      detailCacheMs: options.limits?.detailCacheMs ?? DEFAULT_DETAIL_CACHE_MS,
      maxPackageBytes: options.limits?.maxPackageBytes ?? DEFAULT_MAX_PACKAGE_BYTES,
      jsonMaxBytes: options.limits?.jsonMaxBytes ?? DEFAULT_JSON_MAX_BYTES,
      readRetries: options.limits?.readRetries ?? DEFAULT_READ_RETRIES
    };
  }

  get publicSkills(): PublicSkillSource {
    if (!this.publicSource)
      throw new SkillHubError(
        'hub_source_not_configured',
        'Public skill downloads are unavailable.'
      );
    return this.publicSource;
  }

  listSources(): HubSourceConfig[] {
    return [...this.sources.values()];
  }

  /** Personal publishing calls are one-shot, uncached, and never follow redirects. */
  async publishRequest(
    sourceKey: string,
    token: string,
    path:
      '/api/skills/token/identity' | '/api/skills/publish' | `/api/skills/packages?id=${string}`,
    body?: unknown
  ): Promise<unknown> {
    const source = this.source(sourceKey);
    if (!source.publishOrigin)
      throw new SkillHubError(
        'hub_source_not_configured',
        'The publishing platform is not configured.'
      );
    if (!token || /[\r\n]/.test(token) || token.length > 4096)
      throw new SkillHubError('hub_invalid_request', 'Invalid community token.');
    const response = await this.rawFetch(new URL(path, source.publishOrigin).toString(), {
      method: body === undefined ? 'GET' : 'POST',
      redirect: 'error',
      signal: this.timeoutSignal(source),
      headers: {
        Authorization: `Bearer ${token}`,
        accept: 'application/json',
        'content-type': 'application/json'
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) })
    });
    if (response.status === 401 || response.status === 403) {
      await response.body?.cancel();
      throw new SkillHubError(
        response.status === 401 ? 'hub_unauthorized' : 'hub_forbidden',
        'The community token is invalid or cannot publish.'
      );
    }
    if (response.status === 409) {
      await response.body?.cancel();
      throw new SkillHubError(
        'hub_source_conflict',
        'This version or publication key already exists.'
      );
    }
    if (!response.ok) {
      await response.body?.cancel();
      throw new SkillHubError(
        'hub_http_error',
        `Community publication failed (${response.status}).`,
        { status: response.status }
      );
    }
    try {
      return JSON.parse(
        new TextDecoder().decode(
          await this.readBody(response, this.limits.jsonMaxBytes, 'hub_payload_too_large')
        )
      );
    } catch (error) {
      if (error instanceof SkillHubError) throw error;
      throw new SkillHubError('hub_protocol_error', 'Invalid community publication response.');
    }
  }

  source(sourceKey: string): HubSourceConfig {
    const source = this.sources.get(sourceKey);
    if (!source)
      throw new SkillHubError(
        'hub_source_not_configured',
        `Hub source ${sourceKey} is not configured.`
      );
    return source;
  }

  // -------------------------------------------------------------------------
  // Search
  // -------------------------------------------------------------------------

  async searchMcp(
    sourceKey: string,
    query: HubSearchQuery & { target: HubTarget },
    signal?: AbortSignal
  ): Promise<HubSearchPage> {
    const source = this.source(sourceKey);
    const endpoint = new URL('/api/skills/mcp', source.origin);
    const client = createMcpHttpClient({
      identity: { name: 'keeco-skill-hub', version: '1.0.0' },
      endpoint,
      fetch: async (url, init) => {
        if (String(url) !== endpoint.toString())
          throw new SkillHubError('hub_redirect_refused', 'MCP endpoint changed.');
        const response = await this.rawFetch(
          endpoint.toString(),
          {
            ...init,
            redirect: 'error',
            signal: AbortSignal.any([this.timeoutSignal(source), ...(signal ? [signal] : [])])
          },
          source
        );
        if (response.ok && response.headers.get('content-type')?.includes('json')) {
          const bytes = await this.readBody(
            response,
            this.limits.jsonMaxBytes,
            'hub_payload_too_large'
          );
          return new Response(new Uint8Array(bytes), {
            status: response.status,
            headers: response.headers
          });
        }
        // This source contract uses bounded JSON responses, never an unbounded event stream.
        if (response.ok && response.status !== 202 && response.status !== 204) {
          await response.body?.cancel();
          throw new SkillHubError('hub_protocol_error', 'Skill Hub MCP requires JSON responses.');
        }
        return response;
      }
    });
    try {
      await client.connect();
      const inventory = await client.listTools();
      const tool = inventory.tools.find((item) => item.name === 'search_skills');
      if (
        !tool?.inputSchema.properties?.['operatingSystem'] ||
        !tool.inputSchema.properties['clientType']
      )
        throw new SkillHubError(
          'hub_protocol_error',
          'Skill Hub search does not declare platform parameters.'
        );
      const result = await client.callTool(
        {
          name: 'search_skills',
          arguments: {
            query: query.queryInfo ?? '',
            page: query.page ?? 1,
            rows: query.rows ?? 12,
            ...query.target,
            excludeAssetIds: query.excludeAssetIds ?? []
          }
        },
        { ...(signal ? { signal } : {}), timeout: source.timeoutMs ?? 15000 }
      );
      if (result.isError)
        throw new SkillHubError('hub_business_error', 'Skill Hub MCP search failed.');
      const blocks = z
        .array(z.object({ type: z.string(), text: z.string().optional() }))
        .parse(result.content ?? []);
      const payload =
        result.structuredContent ??
        JSON.parse(blocks.find((block) => block.type === 'text')?.text ?? 'null');
      const parsed = hubSearchPageBoWire.parse(this.unwrapBo(payload));
      if (!parsed.rows)
        throw new SkillHubError(
          'hub_protocol_error',
          'Skill Hub MCP search returned no result page.'
        );
      return {
        sourceKey,
        page: query.page ?? 1,
        rows: query.rows ?? 12,
        total: toNumber(parsed.total) ?? 0,
        items: parsed.rows.map((row) => this.toSummaryItem(row)),
        stale: false,
        fetchedAt: this.now().toISOString()
      };
    } finally {
      await client.close();
    }
  }

  async search(sourceKey: string, query: HubSearchQuery): Promise<HubSearchPage> {
    const source = this.source(sourceKey);
    const rows = Math.min(query.rows ?? source.searchRows ?? 24, 1000);
    const page = query.page ?? 1;
    // assetIds: [] equals "no filter" remotely — an empty local selection
    // must be answered locally so "my skills" never degrades to the full hub.
    if (query.assetIds && query.assetIds.length === 0) {
      return {
        sourceKey,
        page,
        rows,
        total: 0,
        items: [],
        fetchedAt: this.now().toISOString(),
        stale: false
      };
    }
    const body = {
      page,
      rows,
      bo: {
        ...query.target,
        ...(query.excludeAssetIds?.length ? { excludeAssetIds: query.excludeAssetIds } : {}),
        ...(query.queryInfo ? { queryInfo: query.queryInfo.slice(0, 128) } : {}),
        ...(query.publishSource ? { publishSource: query.publishSource } : {}),
        ...(query.assetIds?.length ? { assetIds: query.assetIds } : {}),
        ...(query.assetTagIds?.length ? { assetTagIds: query.assetTagIds } : {})
      }
    };
    const cacheKey = `${sourceKey}:search:${JSON.stringify(body)}`;
    const cached = this.searchCache.get(cacheKey);
    try {
      const bo = await this.requestJson(
        source,
        'POST',
        '/api/linkee/hub/asset/browsing/getAssetListByCategoryCode',
        body
      );
      const parsed = hubSearchPageBoWire.parse(bo);
      const items = (parsed.rows ?? []).map((row) => this.toSummaryItem(row));
      const result: HubSearchPage = {
        sourceKey,
        page: toNumber(parsed.current) ?? page,
        rows,
        total: toNumber(parsed.total) ?? items.length,
        items,
        fetchedAt: this.now().toISOString(),
        stale: false
      };
      this.store(this.searchCache, cacheKey, result, this.limits.searchCacheMs);
      return result;
    } catch (error) {
      const fallback = cached?.value;
      if (fallback && error instanceof SkillHubError) return { ...fallback, stale: true };
      throw error;
    }
  }

  private toSummaryItem(row: HubSearchRowWire): HubAssetSummaryItem {
    const remoteAssetId = row.assetId ?? row.id ?? '';
    const display = mergeAssetLocalization(
      {
        name: row.assetName ?? row.name ?? remoteAssetId,
        description: row.assetDescription ?? row.description ?? '',
        i18n: row.i18n ?? {
          defaultLocale: 'zh-CN',
          translations: {
            'zh-CN': {
              name: row.assetName ?? row.name ?? remoteAssetId,
              description: row.assetDescription ?? row.description ?? ''
            }
          }
        }
      },
      row
    );
    return {
      remoteAssetId,
      compatibility: row.compatibility,
      key: row.key,
      publishSource: asPublishSource(row.publishSource),
      ...display,
      name: display.name ?? remoteAssetId,
      description: display.description ?? '',
      helpUrl: row.helpUrl,
      contactName: row.contactName,
      version: row.version,
      lastModifiedAt: parseHubBeijingTime(row.lastModifiedTime),
      subscribeTimes: toNumber(row.subscribeTimes) ?? 0,
      tags: (row.tags ?? [])
        .filter(
          (tag) =>
            typeof tag.label === 'string' ||
            typeof tag.tagName === 'string' ||
            typeof tag.tagEnName === 'string'
        )
        .map(
          (tag) =>
            mergeAssetLocalization(
              {
                label: tag.tagName ?? tag.tagEnName ?? '',
                i18n: tag.i18n ?? {
                  defaultLocale: 'zh-CN',
                  translations: {
                    ...(tag.tagName ? { 'zh-CN': { label: tag.tagName } } : {}),
                    ...(tag.tagEnName ? { en: { label: tag.tagEnName } } : {})
                  }
                }
              },
              tag
            ) as HubAssetSummaryItem['tags'][number]
        )
    };
  }

  // -------------------------------------------------------------------------
  // Detail / filesystem / file preview
  // -------------------------------------------------------------------------

  async detail(sourceKey: string, remoteAssetId: string): Promise<HubAssetDetail> {
    const source = this.source(sourceKey);
    const cacheKey = `${sourceKey}:detail:${remoteAssetId}`;
    const cached = this.detailCache.get(cacheKey);
    try {
      const payload = await this.requestJson(
        source,
        'GET',
        `/api/capabilities/detail?id=${encodeURIComponent(remoteAssetId)}`
      );
      const parsed = hubDetailWire.parse(payload);
      const display = mergeAssetLocalization(
        documentAssetLocalization(parsed.catalogMetadata),
        parsed
      );
      const result: HubAssetDetail = {
        sourceKey,
        remoteAssetId,
        ...display,
        key: parsed.key,
        ownerId: parsed.ownerId ?? undefined,
        compatibility: parsed.compatibility,
        name: display.name ?? remoteAssetId,
        description: display.description ?? '',
        publishSource: asPublishSource(parsed.publishSource),
        latestVersion: parsed.latestVersion ?? undefined,
        author: parsed.author ?? undefined,
        installs: toNumber(parsed.installs) ?? undefined,
        sourceUrl: sanitizeHubUrl(parsed.sourceUrl) ?? undefined,
        helpUrl: parsed.helpUrl ?? undefined,
        contactName: parsed.contactName ?? undefined,
        lastModifiedAt: parseHubBeijingTime(parsed.lastModifiedTime),
        versions: (parsed.versions ?? [])
          .filter((version) => typeof version.version === 'string' && version.version !== '')
          .map((version) => ({
            version: version.version!,
            changelog: version.changelog ?? undefined,
            ...(version.i18n ? { i18n: version.i18n } : {}),
            publishedAt: parseHubBeijingTime(version.publishedAt),
            packageAvailable: version.packageAvailable !== false
          })),
        catalogMetadata: parsed.catalogMetadata,
        fetchedAt: this.now().toISOString(),
        stale: false
      };
      this.store(this.detailCache, cacheKey, result, this.limits.detailCacheMs);
      return result;
    } catch (error) {
      const fallback = cached?.value;
      if (fallback && error instanceof SkillHubError) return { ...fallback, stale: true };
      throw error;
    }
  }

  async filesystem(
    sourceKey: string,
    remoteAssetId: string,
    version: string
  ): Promise<HubFilesystemView> {
    const source = this.source(sourceKey);
    const cacheKey = `${sourceKey}:fs:${remoteAssetId}:${version}`;
    const cached = this.filesystemCache.get(cacheKey);
    try {
      const payload = await this.requestJson(
        source,
        'GET',
        `/api/skills/filesystem?id=${encodeURIComponent(remoteAssetId)}&version=${encodeURIComponent(version)}`
      );
      const parsed = hubFilesystemWire.parse(payload);
      const kind = parsed.download?.kind === 'url' ? 'url' : 'archive';
      const result: HubFilesystemView = {
        sourceKey,
        remoteAssetId,
        version: parsed.version ?? version,
        publishSource: asPublishSource(parsed.source),
        entryPath: parsed.entryPath ?? 'SKILL.md',
        metadata: parsed.metadata,
        compatibility: parsed.compatibility,
        originUrl: sanitizeHubUrl(parsed.originUrl),
        files: (parsed.files ?? []).map((file) => ({
          path: file.path ?? '',
          bytes: toNumber(file.bytes)
        })),
        download: {
          kind,
          url: parsed.download?.url ?? '',
          digest: parsed.download?.digest ?? null,
          bytes: toNumber(parsed.download?.bytes)
        },
        fetchedAt: this.now().toISOString(),
        stale: false
      };
      this.store(this.filesystemCache, cacheKey, result, this.limits.detailCacheMs);
      return result;
    } catch (error) {
      const fallback = cached?.value;
      if (fallback && error instanceof SkillHubError) return { ...fallback, stale: true };
      throw error;
    }
  }

  async filePreview(
    sourceKey: string,
    remoteAssetId: string,
    version: string,
    path: string
  ): Promise<HubFilePreview> {
    const source = this.source(sourceKey);
    const payload = await this.requestJson(
      source,
      'GET',
      `/api/skills/file?id=${encodeURIComponent(remoteAssetId)}&version=${encodeURIComponent(version)}&path=${encodeURIComponent(path)}`
    );
    const parsed = hubFilePreviewWire.parse(payload);
    // Remote content is plain text for preview only; the API layer renders it
    // as markdown/text and never executes remote HTML/JS.
    return {
      path,
      content: parsed.content ?? null,
      ...(parsed.reason ? { reason: parsed.reason } : {})
    };
  }

  // -------------------------------------------------------------------------
  // Package download (version-pinned; no retry — install intent counter)
  // -------------------------------------------------------------------------

  async packageArchive(
    sourceKey: string,
    remoteAssetId: string,
    version: string
  ): Promise<HubPackageDownload> {
    const source = this.source(sourceKey);
    const url = `/api/skills/package?id=${encodeURIComponent(remoteAssetId)}&version=${encodeURIComponent(version)}`;
    let response: Response;
    try {
      response = await this.fetchOnce(source, 'GET', url, { download: true });
    } catch (cause) {
      if (cause instanceof SkillHubError && cause.code === 'hub_not_found')
        throw new SkillHubError(
          'hub_version_not_found',
          `Version ${version} of ${remoteAssetId} is not available.`,
          { status: 404 }
        );
      throw cause;
    }
    let hops = 0;
    let current = response;
    let finalUrl = new URL(url, source.origin).toString();
    while (current.status >= 300 && current.status < 400) {
      const location = current.headers.get('location');
      if (!location)
        throw new SkillHubError('hub_protocol_error', 'Redirect without a Location header.');
      hops += 1;
      if (hops > HUB_MAX_REDIRECTS)
        throw new SkillHubError('hub_redirect_refused', 'Too many package redirect hops.');
      const target = new URL(location, finalUrl);
      if (!(this.redirectGuard instanceof DefaultHubRedirectGuard))
        await this.redirectGuard.assertAllowedHop(target, hops);
      // Cross-origin hops never receive the source API key.
      const sameOrigin = target.origin === new URL(source.origin).origin;
      current = await this.rawFetch(
        target.toString(),
        {
          method: 'GET',
          redirect: 'manual',
          headers: sameOrigin ? await this.authHeaders(source) : {},
          signal: this.timeoutSignal(source)
        },
        source,
        true
      );
      finalUrl = target.toString();
    }
    if (!current.ok)
      throw this.httpError(current.status, `Package download failed with HTTP ${current.status}.`);
    const bytes = await this.readBody(
      current,
      this.limits.maxPackageBytes,
      'hub_package_too_large'
    );
    const digest = hubArchiveDigest(bytes);
    const etag = current.headers.get('etag');
    const headerVersion = current.headers.get('x-skill-version');
    return {
      bytes,
      digest,
      version: headerVersion,
      etag,
      sourceKind: 'archive',
      // The redirect loop only ever sets parsed absolute URLs, so the
      // fallback is unreachable in practice — it just keeps the honest type.
      finalUrl: sanitizeHubUrl(finalUrl)!,
      // Declared integrity is confirmed by the caller against the filesystem
      // digest; a url-source package has no upstream digest and stays a
      // snapshot of exactly these bytes.
      integrity: 'snapshot',
      redirectHops: hops
    };
  }

  /** Verify a download against the filesystem's declared digest (ETag is never integrity evidence). */
  verifyDeclared(download: HubPackageDownload, filesystem: HubFilesystemView): void {
    const declared = filesystem.download.digest;
    const matchesDigest = declared !== null && declared === download.digest;
    if (declared !== null && !matchesDigest)
      throw new SkillHubError(
        'hub_digest_mismatch',
        'Package bytes do not match the digest declared by the hub.'
      );
    if (filesystem.download.bytes !== null && filesystem.download.bytes !== download.bytes.length)
      throw new SkillHubError(
        'hub_digest_mismatch',
        'Package size does not match the manifest declared by the hub.'
      );
    if (download.version !== null && download.version !== filesystem.version)
      throw new SkillHubError(
        'hub_digest_mismatch',
        'Delivered package version does not match the requested version.'
      );
  }

  // -------------------------------------------------------------------------
  // Transport
  // -------------------------------------------------------------------------

  private async authHeaders(source: HubSourceConfig): Promise<Record<string, string>> {
    let apiKey: string | null;
    try {
      apiKey = await this.credentials.resolveApiKey(source.key);
    } catch (cause) {
      throw new SkillHubError(
        'hub_credential_unavailable',
        `API key for hub source ${source.key} could not be resolved.`,
        { cause }
      );
    }
    // An invalid key returning 401 must surface as an auth error — never a
    // silent anonymous retry that would launder a configuration mistake.
    return apiKey ? { 'x-api-key': apiKey } : {};
  }

  private timeoutSignal(source: HubSourceConfig): AbortSignal {
    return AbortSignal.timeout(source.timeoutMs ?? 15_000);
  }

  private async rawFetch(
    url: string,
    init: RequestInit,
    source?: HubSourceConfig,
    download = false
  ): Promise<Response> {
    const target = new URL(url);
    if (target.protocol !== 'https:' || target.username || target.password)
      throw new SkillHubError(
        'hub_redirect_refused',
        'Hub target must be https without embedded credentials.'
      );
    try {
      if (
        source?.key === 'community' &&
        this.communityProxy?.origin === target.origin &&
        new URL(source.origin).origin === target.origin
      ) {
        const response = await this.communityProxy.request(
          new Request(url, init),
          download ? this.limits.maxPackageBytes : this.limits.jsonMaxBytes
        );
        if (response) return response;
      }
      const addresses = await assertPublicHost(target.hostname, this.resolveHost);
      return await this.fetchLike(url, init, addresses);
    } catch (cause) {
      if (cause instanceof SkillHubError) throw cause;
      if (cause instanceof Error && cause.message === 'https_response_too_large')
        throw new SkillHubError(
          download ? 'hub_package_too_large' : 'hub_payload_too_large',
          'Hub response exceeded its byte limit.'
        );
      const aborted =
        init.signal?.aborted ||
        (cause instanceof Error && (cause.name === 'TimeoutError' || cause.name === 'AbortError'));
      throw aborted
        ? new SkillHubError('hub_timeout', 'Hub request timed out.')
        : new SkillHubError('hub_unreachable', 'Hub request failed.');
    }
  }

  private async fetchOnce(
    source: HubSourceConfig,
    method: 'GET' | 'POST',
    path: string,
    options: { download?: boolean; body?: unknown } = {}
  ): Promise<Response> {
    const url = new URL(path, source.origin).toString();
    return this.rawFetch(
      url,
      {
        method,
        redirect: 'manual',
        headers: {
          ...(method === 'POST' ? { 'content-type': 'application/json' } : {}),
          ...(options.download !== true ? { accept: 'application/json' } : {}),
          ...(await this.authHeaders(source))
        },
        ...(options.body !== undefined ? { body: JSON.stringify(options.body) } : {}),
        signal: this.timeoutSignal(source)
      },
      source,
      options.download
    );
  }

  private async requestJson(
    source: HubSourceConfig,
    method: 'GET' | 'POST',
    path: string,
    body?: unknown
  ): Promise<unknown> {
    let lastError: unknown;
    for (let attempt = 0; attempt <= this.limits.readRetries; attempt += 1) {
      try {
        let response = await this.fetchOnce(source, method, path, { body });
        // Follow same-origin redirects for read endpoints only, bounded.
        let hops = 0;
        while (response.status >= 300 && response.status < 400) {
          const location = response.headers.get('location');
          if (!location)
            throw new SkillHubError('hub_protocol_error', 'Redirect without a Location header.');
          hops += 1;
          if (hops > HUB_MAX_REDIRECTS)
            throw new SkillHubError('hub_redirect_refused', 'Too many redirect hops.');
          const target = new URL(location, source.origin);
          if (target.origin !== new URL(source.origin).origin)
            throw new SkillHubError(
              'hub_redirect_refused',
              'Read endpoints may not redirect cross-origin.'
            );
          response = await this.rawFetch(
            target.toString(),
            {
              method: 'GET',
              redirect: 'manual',
              headers: await this.authHeaders(source),
              signal: this.timeoutSignal(source)
            },
            source
          );
        }
        if (response.status === 401)
          throw new SkillHubError('hub_unauthorized', 'Hub rejected the configured API key.', {
            status: 401
          });
        if (response.status === 403)
          throw new SkillHubError('hub_forbidden', 'Hub refused the request.', { status: 403 });
        if (response.status === 404)
          throw new SkillHubError('hub_not_found', 'Hub resource not found.', { status: 404 });
        if (response.status === 413)
          throw new SkillHubError('hub_payload_too_large', 'Hub rejected the request size.', {
            status: 413
          });
        if (response.status === 429)
          throw new SkillHubError('hub_rate_limited', 'Hub rate limited the request.', {
            status: 429
          });
        if (!response.ok)
          throw this.httpError(response.status, `Hub request failed with HTTP ${response.status}.`);
        const contentType = response.headers.get('content-type') ?? '';
        if (!contentType.includes('json'))
          throw new SkillHubError(
            'hub_protocol_error',
            `Hub returned non-JSON content-type ${contentType}.`
          );
        const text = new TextDecoder().decode(
          await this.readBody(response, this.limits.jsonMaxBytes, 'hub_payload_too_large')
        );
        let payload: unknown;
        try {
          payload = JSON.parse(text);
        } catch (cause) {
          throw new SkillHubError('hub_protocol_error', 'Hub returned invalid JSON.', { cause });
        }
        const business = this.readBusinessCode(payload);
        if (business !== null && business !== '0000')
          throw new SkillHubError(
            'hub_business_error',
            `Hub business code ${business}: ${this.businessMessage(payload)}`,
            { businessCode: business }
          );
        return this.unwrapBo(payload);
      } catch (error) {
        lastError = error;
        const retriable =
          error instanceof SkillHubError &&
          (error.code === 'hub_timeout' ||
            error.code === 'hub_unreachable' ||
            error.code === 'hub_rate_limited' ||
            (error.code === 'hub_http_error' && (error.status ?? 0) >= 500));
        if (!retriable || attempt === this.limits.readRetries) throw error;
        await new Promise((resolve) => setTimeout(resolve, 250 * (attempt + 1)));
      }
    }
    throw lastError;
  }

  private readBusinessCode(payload: unknown): string | null {
    if (payload === null || typeof payload !== 'object') return null;
    const code = (payload as { code?: unknown }).code;
    if (code !== null && typeof code === 'object') {
      const value = (code as { code?: unknown }).code;
      return typeof value === 'string' ? value : null;
    }
    return typeof code === 'string' ? code : null;
  }

  private businessMessage(payload: unknown): string {
    if (payload === null || typeof payload !== 'object') return '';
    const code = (payload as { code?: unknown }).code;
    if (code !== null && typeof code === 'object') {
      const msg = (code as { msg?: unknown }).msg;
      if (typeof msg === 'string') return msg;
    }
    return '';
  }

  private unwrapBo(payload: unknown): unknown {
    if (payload === null || typeof payload !== 'object') return payload;
    const bo = (payload as { bo?: unknown }).bo;
    return bo === undefined ? payload : bo;
  }

  private httpError(status: number, message: string): SkillHubError {
    return new SkillHubError('hub_http_error', message, { status });
  }

  private async readBody(
    response: Response,
    cap: number,
    overflowCode: 'hub_package_too_large' | 'hub_payload_too_large'
  ): Promise<Uint8Array> {
    if (!response.body) return new Uint8Array(await response.arrayBuffer());
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let size = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > cap) {
        await reader.cancel().catch(() => undefined);
        throw new SkillHubError(overflowCode, `Hub response exceeded the ${cap}-byte cap.`);
      }
      chunks.push(value);
    }
    const bytes = new Uint8Array(size);
    let offset = 0;
    for (const chunk of chunks) {
      bytes.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return bytes;
  }

  private store<T>(cache: Map<string, CacheEntry<T>>, key: string, value: T, ttlMs: number): void {
    if (cache.size >= MAX_CACHE_ENTRIES) {
      const oldest = cache.keys().next().value;
      if (oldest !== undefined) cache.delete(oldest);
    }
    cache.set(key, { value, expiresAt: this.now().getTime() + ttlMs });
  }
}
