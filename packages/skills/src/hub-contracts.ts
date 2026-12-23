import {
  communityI18nWire,
  hubCompatibilitySchema,
  hubTargetSchema,
  type HubCompatibility,
  type HubTarget
} from './hub-converter.js';
import { assetLocalizationShape, type AssetLocalization } from '@keeco/contracts';
import { createHash } from 'node:crypto';
import { z } from 'zod';

/**
 * Wire contracts for the community skill hub (linkee.ac.cn) plus the local
 * DTOs KeeCo persists. The wire shapes mirror the community source as it
 * exists today (backend/src/routes/skillMarket.ts / skillPublish.ts), not the
 * older api-contract.md samples: identity is a database UUID v7, slug fields
 * are display-only, and `assetIds: []` equals "no filter" remotely so an
 * empty local selection must be answered locally without a request.
 *
 * These schemas parse *inbound* remote payloads leniently (unknown fields
 * strip) and *outbound* requests strictly; nothing here trusts a remote field
 * as a local identity.
 */

export const HUB_PUBLISH_SOURCES = [
  'skillhub',
  'clawhub',
  'community',
  'linkee-kaiwu',
  'linkee-zhiyu',
  'linkee'
] as const;
export type HubPublishSource = (typeof HUB_PUBLISH_SOURCES)[number];

/** Remote asset ids are UUID v7 values minted by the hub database. */
export const hubRemoteAssetIdPattern =
  /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

/** `lastModifiedTime` arrives as Beijing wall-clock text without an offset. */
const hubBeijingTimePattern = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/;

export function parseHubBeijingTime(value: string | null | undefined): string | null {
  if (typeof value !== 'string' || !hubBeijingTimePattern.test(value)) return null;
  const parsed = new Date(`${value}+08:00`);
  return Number.isNaN(parsed.getTime()) ? null : parsed.toISOString();
}

// ---------------------------------------------------------------------------
// Outbound search request (strict; omitted fields mean "no filter").
// ---------------------------------------------------------------------------

export const hubSearchRequestSchema = z.strictObject({
  page: z.number().int().min(1).max(100_000),
  rows: z.number().int().min(1).max(1_000),
  bo: z.strictObject({
    operatingSystem: hubTargetSchema.shape.operatingSystem.optional(),
    clientType: hubTargetSchema.shape.clientType.optional(),
    excludeAssetIds: z.array(z.string().regex(hubRemoteAssetIdPattern)).max(1000).optional(),
    queryInfo: z.string().min(1).max(128).optional(),
    publishSource: z.enum(HUB_PUBLISH_SOURCES).optional(),
    assetIds: z.array(z.string().regex(hubRemoteAssetIdPattern)).min(1).max(1_000).optional(),
    assetTagIds: z.array(z.string().min(1).max(64)).min(1).max(1_000).optional()
  })
});
export type HubSearchRequest = z.infer<typeof hubSearchRequestSchema>;

/** Local query before wire mapping; `assetIds: []` means "nothing locally".
 *  Optional props carry `| undefined` honestly: they are built straight from
 *  decoded request bodies where absence and explicit-undefined agree. */
export interface HubSearchQuery {
  target?: HubTarget | undefined;
  excludeAssetIds?: string[] | undefined;
  page?: number | undefined;
  rows?: number | undefined;
  queryInfo?: string | undefined;
  publishSource?: HubPublishSource | undefined;
  /** Ids the caller already holds; empty array must short-circuit locally. */
  assetIds?: string[] | undefined;
  assetTagIds?: string[] | undefined;
}

// ---------------------------------------------------------------------------
// Inbound wire payloads (lenient).
// ---------------------------------------------------------------------------

const hubTagWire = z.object({
  label: z.string().optional(),
  i18n: communityI18nWire.optional(),
  id: z.unknown().optional(),
  tagName: z.string().optional(),
  tagEnName: z.string().optional()
});

export const hubSearchRowWire = z.object({
  ...assetLocalizationShape,
  key: z.string().optional(),
  i18n: communityI18nWire.optional(),
  compatibility: hubCompatibilitySchema.optional(),
  publishSource: z.string().optional(),
  id: z.string().optional(),
  assetId: z.string().optional(),
  name: z.string().optional(),
  assetName: z.string().optional(),
  assetNameEn: z.string().optional(),
  description: z.string().optional(),
  assetDescription: z.string().optional(),
  helpUrl: z.string().optional(),
  contactName: z.string().optional(),
  version: z.string().optional(),
  lastModifiedTime: z.string().nullable().optional(),
  subscribeTimes: z.unknown().optional(),
  tags: z.array(hubTagWire).optional()
});
export type HubSearchRowWire = z.infer<typeof hubSearchRowWire>;

export const hubSearchEnvelopeWire = z.object({
  code: z.object({ code: z.string(), msg: z.union([z.string(), z.null()]).optional() }),
  bo: z.object({
    current: z.union([z.number(), z.string(), z.null()]).optional(),
    total: z.union([z.number(), z.string(), z.null()]).optional(),
    rows: z.array(hubSearchRowWire).optional()
  })
});

/** The `bo` body of a search envelope, after transport-level unwrapping. */
export const hubSearchPageBoWire = z.object({
  current: z.union([z.number(), z.string(), z.null()]).optional(),
  total: z.union([z.number(), z.string(), z.null()]).optional(),
  rows: z.array(hubSearchRowWire).optional()
});

export const hubDetailWire = z.object({
  ...assetLocalizationShape,
  i18n: communityI18nWire.optional(),
  compatibility: hubCompatibilitySchema.optional(),
  id: z.string().optional(),
  ownerId: z.string().nullable().optional(),
  key: z.string().optional(),
  name: z.string().optional(),
  description: z.string().optional(),
  publishSource: z.string().optional(),
  latestVersion: z.string().nullable().optional(),
  author: z.string().nullable().optional(),
  installs: z.union([z.number(), z.string()]).nullable().optional(),
  sourceUrl: z.string().nullable().optional(),
  catalogMetadata: z.unknown().optional(),
  helpUrl: z.string().nullable().optional(),
  contactName: z.string().nullable().optional(),
  lastModifiedTime: z.string().nullable().optional(),
  versions: z
    .array(
      z.object({
        version: z.string().optional(),
        changelog: z.string().nullable().optional(),
        i18n: communityI18nWire.optional(),
        publishedAt: z.string().nullable().optional(),
        packageAvailable: z.boolean().optional()
      })
    )
    .optional()
});

export const hubFilesystemWire = z.object({
  compatibility: hubCompatibilitySchema.optional(),
  source: z.string().optional(),
  version: z.string().optional(),
  entryPath: z.string().optional(),
  metadata: z.unknown().optional(),
  originUrl: z.string().nullable().optional(),
  files: z
    .array(
      z.object({
        path: z.string().optional(),
        bytes: z.union([z.number(), z.string()]).nullable().optional()
      })
    )
    .nullable()
    .optional(),
  download: z
    .object({
      kind: z.string().optional(),
      url: z.string().optional(),
      digest: z.string().nullable().optional(),
      bytes: z.union([z.number(), z.string()]).nullable().optional()
    })
    .optional()
});

export const hubFilePreviewWire = z.object({
  path: z.string().optional(),
  content: z.string().nullable().optional(),
  reason: z.string().nullable().optional()
});

// ---------------------------------------------------------------------------
// Normalized local DTOs (what routes and the UI consume).
// ---------------------------------------------------------------------------

export interface HubSourceRef {
  sourceKey: string;
  remoteAssetId: string;
  publishSource?: HubPublishSource;
  remoteVersion?: string;
}

export interface HubAssetTag {
  label: string;
  i18n?: import('@keeco/contracts').AssetI18n | undefined;
}

export interface HubAssetSummaryItem extends Omit<AssetLocalization, 'name' | 'description'> {
  key?: string | undefined;
  compatibility?: HubCompatibility | undefined;
  remoteAssetId: string;
  /** Upstream field; absent when the hub did not send a recognizable value. */
  publishSource?: HubPublishSource | undefined;
  name: import('@keeco/contracts').AssetText;
  description: import('@keeco/contracts').AssetText;
  helpUrl?: string | undefined;
  contactName?: string | undefined;
  version?: string | undefined;
  /** ISO instant; parsed from Beijing wall-clock text as Asia/Shanghai. */
  lastModifiedAt: string | null;
  /** Upstream download/install intent counter — never a KeeCo install count. */
  subscribeTimes: number;
  tags: HubAssetTag[];
}

export interface HubSearchPage {
  sourceKey: string;
  page: number;
  rows: number;
  total: number;
  items: HubAssetSummaryItem[];
  fetchedAt: string;
  /** True when this page was served from an expired cache after a fetch error. */
  stale: boolean;
}

export interface HubVersionEntry {
  version: string;
  /** Upstream changelog text; null/absent both mean "not provided". */
  changelog?: string | undefined;
  i18n?: import('@keeco/contracts').AssetI18n | undefined;
  publishedAt: string | null;
  packageAvailable: boolean;
}

export interface HubAssetDetail extends Omit<AssetLocalization, 'name' | 'description'> {
  ownerId?: string | undefined;
  compatibility?: HubCompatibility | undefined;
  sourceKey: string;
  remoteAssetId: string;
  key?: string | undefined;
  name: import('@keeco/contracts').AssetText;
  description: import('@keeco/contracts').AssetText;
  publishSource?: HubPublishSource | undefined;
  /** Upstream publish pointer — not semver-max and not a local install state. */
  latestVersion?: string | undefined;
  author?: string | undefined;
  installs?: number | undefined;
  sourceUrl?: string | undefined;
  helpUrl?: string | undefined;
  contactName?: string | undefined;
  lastModifiedAt: string | null;
  versions: HubVersionEntry[];
  catalogMetadata?: unknown;
  fetchedAt: string;
  stale: boolean;
}

export interface HubFilesystemFile {
  path: string;
  bytes: number | null;
}

export interface HubFilesystemView {
  compatibility?: HubCompatibility | undefined;
  sourceKey: string;
  remoteAssetId: string;
  version: string;
  publishSource?: HubPublishSource | undefined;
  entryPath: string;
  metadata?: unknown;
  originUrl?: string | null;
  files: HubFilesystemFile[];
  download: {
    kind: 'url' | 'archive';
    url: string;
    digest: string | null;
    bytes: number | null;
  };
  fetchedAt: string;
  stale: boolean;
}

export interface HubFilePreview {
  path: string;
  content: string | null;
  reason?: string;
}

// ---------------------------------------------------------------------------
// Acquisition facts.
// ---------------------------------------------------------------------------

export type HubAcquisitionStatus =
  'previewing' | 'previewed' | 'confirming' | 'installed' | 'linked' | 'failed';

export type HubInspectionSeverity = 'info' | 'warning' | 'blocking';

export interface HubInspectionFinding {
  code: string;
  message: string;
  severity: HubInspectionSeverity;
  details?: Record<string, string | number>;
}

export interface HubAcquisitionRecord {
  id: string;
  /** Server-minted one-time confirmation token; never a remote value. */
  token: string;
  tenantId: string;
  actorUserId: string;
  sourceKey: string;
  remoteAssetId: string;
  publishSource?: HubPublishSource | undefined;
  requestedVersion: string | null;
  actualVersion: string | null;
  /** SHA-256 over the received archive bytes (never a decompressed digest). */
  archiveDigest: string | null;
  declaredDigest?: string | null;
  previewManifestDigest?: string | null;
  manifestDigest: string | null;
  entryContentDigest: string | null;
  sourceKind: 'archive' | 'url' | null;
  /** Sanitized URLs: query strings with credentials are stripped. */
  sourceUrl: string | null;
  finalUrl: string | null;
  fetchedAt: string | null;
  inspectionVersion: number;
  findings: HubInspectionFinding[];
  status: HubAcquisitionStatus;
  failure: { code: string; message: string } | null;
  installable: boolean;
  localSkillId: string | null;
  localRevisionId: string | null;
  publicationDigest: string | null;
  createdAt: string;
  updatedAt: string;
}

// ---------------------------------------------------------------------------
// Use facts (discovered / read / applied are different evidence).
// ---------------------------------------------------------------------------

export type HubSkillUseKind = 'discovered' | 'read' | 'applied';

export interface HubSkillUseFacts {
  id: string;
  tenantId: string;
  principalUserId: string;
  sessionId: string | null;
  inputId: string | null;
  runId: string | null;
  callId: string | null;
  skillId: string;
  revisionId: string | null;
  publicationDigest: string | null;
  entryContentDigest: string | null;
  referenceDigests: string[];
  useKind: HubSkillUseKind;
  /** Caller-scoped idempotency key (e.g. run/call identity for reads). */
  dedupeKey: string;
  createdAt: string;
}

// ---------------------------------------------------------------------------
// Error taxonomy. Business-code failures, protocol garbage, transport faults
// and policy refusals stay distinguishable so the UI can recover locally and
// never treats a 200-with-`1001` as success.
// ---------------------------------------------------------------------------

export type HubErrorCode =
  | 'hub_source_not_configured'
  | 'hub_invalid_request'
  | 'hub_incompatible_platform'
  | 'hub_credential_unavailable'
  | 'hub_artifact_unavailable'
  | 'hub_unreachable'
  | 'hub_timeout'
  | 'hub_rate_limited'
  | 'hub_unauthorized'
  | 'hub_forbidden'
  | 'hub_not_found'
  | 'hub_version_not_found'
  | 'hub_payload_too_large'
  | 'hub_http_error'
  | 'hub_business_error'
  | 'hub_protocol_error'
  | 'hub_redirect_refused'
  | 'hub_package_too_large'
  | 'hub_digest_mismatch'
  | 'hub_archive_unsafe'
  | 'hub_source_conflict'
  | 'hub_entry_invalid'
  | 'hub_asset_bounds_exceeded'
  | 'hub_import_failed';

const RETRIABLE_HUB_ERRORS = new Set<HubErrorCode>([
  'hub_unreachable',
  'hub_timeout',
  'hub_rate_limited',
  'hub_http_error'
]);

export class SkillHubError extends Error {
  readonly code: HubErrorCode;
  readonly status?: number;
  readonly businessCode?: string;
  readonly platform?: { target: HubTarget; compatibility: HubCompatibility };
  readonly retriable: boolean;

  constructor(
    code: HubErrorCode,
    message: string,
    options: {
      status?: number;
      businessCode?: string;
      platform?: SkillHubError['platform'];
      cause?: unknown;
    } = {}
  ) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause });
    this.name = 'SkillHubError';
    this.code = code;
    if (options.status !== undefined) this.status = options.status;
    if (options.businessCode !== undefined) this.businessCode = options.businessCode;
    if (options.platform) this.platform = options.platform;
    this.retriable = RETRIABLE_HUB_ERRORS.has(code);
  }
}

// ---------------------------------------------------------------------------
// Source configuration (YAML-shaped; credentials resolve through a port).
// ---------------------------------------------------------------------------

export const hubSourceKeyPattern = /^[a-z][a-z0-9-]{0,23}$/;

export interface HubSourceConfig {
  /** Stable local key used in routes and skill key namespacing. */
  key: string;
  /** Base origin, e.g. https://linkee.ac.cn — paths below already include /api. */
  origin: string;
  /** Separately trusted publishing origin; credentials are never sent to the public reader. */
  publishOrigin?: string;
  /** Per-request timeout in milliseconds. */
  timeoutMs?: number;
  /** Page size for search (default 24, hard-capped at the wire bound). */
  searchRows?: number;
  /** Cache TTLs in milliseconds. */
  searchCacheMs?: number;
  detailCacheMs?: number;
  /** Download caps in bytes (community defaults: 16 MiB package). */
  maxPackageBytes?: number;
  /** Whether the source requires an API key (credential port decides). */
  requiresApiKey?: boolean;
}

// ---------------------------------------------------------------------------
// Package inspection (community caps enforced here; KeeCo may be stricter but
// must say so — never silently truncates).
// ---------------------------------------------------------------------------

export const HUB_COMMUNITY_PACKAGE_MAX_BYTES = 16 * 1024 * 1024;
export const HUB_COMMUNITY_FILE_MAX_BYTES = 8 * 1024 * 1024;
export const HUB_COMMUNITY_MAX_ENTRIES = 2_000;
export const HUB_COMMUNITY_ENTRY_MAX_BYTES = 256 * 1024;
export const HUB_COMMUNITY_FRONTMATTER_MAX_BYTES = 64 * 1024;
export const HUB_MAX_REDIRECTS = 3;

export interface HubPackageFile {
  path: string;
  kind: 'instruction' | 'reference' | 'code';
  mediaType: string;
  bytes: Uint8Array;
  digest: string;
}

export interface HubPackageInspection {
  files: HubPackageFile[];
  entry: HubPackageFile;
  /**
   * The RESOLVED archive entry path ('<dir>/SKILL.md'). The hub may declare
   * the entry as its slug DIRECTORY ('community.event-kit'); inspection
   * resolves that to the real file so installers never re-interpret the
   * remote declaration.
   */
  entryPath: string;
  findings: HubInspectionFinding[];
  installable: boolean;
  inspectionVersion: number;
}

export const hubArchiveDigest = (bytes: Uint8Array): string => {
  const hash = createHash('sha256');
  hash.update(bytes);
  return `sha256:${hash.digest('hex')}`;
};
