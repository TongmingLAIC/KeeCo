import {
  assetI18nSchema,
  historicalAssetLocalization,
  type AssetLocalization
} from '@keeco/contracts';
import { authoringExecutionSchema, type AuthoringExecution } from '@keeco/contracts';

import { createHash } from 'node:crypto';
import { SkillError } from './types.js';

/**
 * Canonical skill manifest: byte-faithful port of the legacy
 * `CanonicalSkillManifest` semantics — schema v1 (inline instruction template)
 * and v2 (asset closure, Merkle-style digest over every referenced asset
 * digest). The canonical wire body is JSON with a FIXED field order; the
 * digest is sha256 over `schemaVersion + "\n" + body`, so any asset change
 * forces a new revision.
 */

export const SKILL_MANIFEST_SCHEMA_V1 = 'skill-manifest.tlaic.io/v1';
export const SKILL_MANIFEST_SCHEMA_V2 = 'skill-manifest.tlaic.io/v2';
export const SKILL_MANIFEST_SCHEMA_V3 = 'keeco.skill-manifest/v3';
export const SKILL_MANIFEST_SCHEMA_V4 = 'keeco.skill-manifest/v4';
export const SKILL_ENTRY_PATH = 'SKILL.md';

export const MAX_SKILL_ASSETS = 64;
export const MAX_SKILL_ASSET_BYTES = 512 * 1024;
export const MAX_SKILL_ENTRY_BYTES = 64 * 1024;
export const MAX_SKILL_REFERENCE_BYTES = 4 * 1024 * 1024;

export const identifierPattern = /^[a-z][a-z0-9_.-]{0,127}$/;
export const digestPattern = /^sha256:[0-9a-f]{64}$/;
export const ZERO_DIGEST = `sha256:${'0'.repeat(64)}`;
const assetPathPattern = /^[A-Za-z0-9][A-Za-z0-9._-]{0,62}(?:\/[A-Za-z0-9][A-Za-z0-9._-]{0,62})*$/;

export type SkillAssetKind = 'instruction' | 'reference' | 'code';

export interface SkillAssetEntry {
  path: string;
  kind: SkillAssetKind;
  mediaType: string;
  contentDigest: string;
  sizeBytes: number;
}

export interface SkillManifest extends AssetLocalization {
  authoringExecution?: AuthoringExecution;
  /** v1 inline entry document; empty for v2. */
  instructionTemplate?: string;
  /** v2 instruction asset path (always SKILL_ENTRY_PATH). */
  entry?: string;
  inputSchemaDigest: string;
  outputSchemaDigest: string;
  pluginKeys?: string[];
  operations: string[];
  assets?: SkillAssetEntry[];
}

const assetMediaTypes: Record<SkillAssetKind, readonly string[]> = {
  instruction: ['text/markdown'],
  reference: ['text/markdown', 'text/plain', 'application/json'],
  code: [
    'text/x-python',
    'text/x-shellscript',
    'text/javascript',
    'text/x-typescript',
    'text/x-go',
    'text/x-sql',
    'text/plain'
  ]
};

export function validSkillMediaType(mediaType: string): boolean {
  return Object.values(assetMediaTypes).some((allowed) => allowed.includes(mediaType));
}

export function validSkillAssetKind(kind: string, mediaType: string): boolean {
  const allowed = assetMediaTypes[kind as SkillAssetKind];
  return allowed !== undefined && allowed.includes(mediaType);
}

export function validDigest(value: string): boolean {
  return digestPattern.test(value) && value !== ZERO_DIGEST;
}

export function validAssetPath(value: string): boolean {
  return (
    value.length <= 128 &&
    assetPathPattern.test(value) &&
    !value.includes('//') &&
    !value.startsWith('/')
  );
}

const SECRET_MARKERS = ['bearer ', 'token=', 'api_key=', 'apikey=', 'password=', 'secret='];

export function secretLike(value: string): boolean {
  const lower = value.toLowerCase();
  return SECRET_MARKERS.some((marker) => lower.includes(marker));
}

function normalizedIdentifiers(values: string[]): string[] | null {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of values) {
    const value = raw.trim();
    if (!identifierPattern.test(value)) return null;
    if (seen.has(value)) continue;
    seen.add(value);
    out.push(value);
  }
  return out.sort();
}

export function sha256Digest(content: Uint8Array | string): string {
  const bytes = typeof content === 'string' ? new TextEncoder().encode(content) : content;
  return `sha256:${createHash('sha256').update(bytes).digest('hex')}`;
}

/** Manifest v1 and v2 both resolve to one entry instruction asset. */
export function instructionAsset(manifest: SkillManifest): SkillAssetEntry | null {
  const template = manifest.instructionTemplate?.trim() ?? '';
  if (template !== '') {
    return {
      path: SKILL_ENTRY_PATH,
      kind: 'instruction',
      mediaType: 'text/markdown',
      contentDigest: sha256Digest(template),
      sizeBytes: new TextEncoder().encode(template).byteLength
    };
  }
  for (const asset of manifest.assets ?? []) {
    if (asset.path === manifest.entry && asset.kind === 'instruction') return asset;
  }
  return null;
}

function manifestSchemaVersion(manifest: SkillManifest): string {
  const v1 = (manifest.instructionTemplate?.trim() ?? '') !== '';
  const v2 = (manifest.entry?.trim() ?? '') !== '' || (manifest.assets?.length ?? 0) > 0;
  const nested = typeof manifest.name === 'object' || typeof manifest.description === 'object';
  if (((v1 && !v2) || (v2 && !v1)) && manifest.i18n) return SKILL_MANIFEST_SCHEMA_V4;
  if (v1 && !v2) return nested ? SKILL_MANIFEST_SCHEMA_V3 : SKILL_MANIFEST_SCHEMA_V1;
  if (v2 && !v1) return nested ? SKILL_MANIFEST_SCHEMA_V3 : SKILL_MANIFEST_SCHEMA_V2;
  throw new SkillError(
    'invalid_manifest',
    'manifest must be exactly one of schema v1 (inline template) or v2 (asset closure)'
  );
}

function validAssetClosure(manifest: SkillManifest): boolean {
  const assets = manifest.assets ?? [];
  if (
    manifest.entry !== SKILL_ENTRY_PATH ||
    assets.length === 0 ||
    assets.length > MAX_SKILL_ASSETS
  )
    return false;
  let instructions = 0;
  let referenceBytes = 0;
  for (const asset of assets) {
    if (
      !validAssetPath(asset.path) ||
      !validSkillAssetKind(asset.kind, asset.mediaType) ||
      !validDigest(asset.contentDigest) ||
      asset.sizeBytes <= 0 ||
      asset.sizeBytes > MAX_SKILL_ASSET_BYTES
    )
      return false;
    if (asset.kind === 'instruction') {
      instructions += 1;
      if (asset.path !== manifest.entry || asset.sizeBytes > MAX_SKILL_ENTRY_BYTES) return false;
    } else if (asset.kind === 'reference') {
      referenceBytes += asset.sizeBytes;
    }
  }
  return instructions === 1 && referenceBytes <= MAX_SKILL_REFERENCE_BYTES;
}

export interface CanonicalManifestResult {
  manifest: SkillManifest;
  body: string;
  digest: string;
  schemaVersion: string;
}

export function canonicalSkillManifest(input: SkillManifest): CanonicalManifestResult {
  if (!input.i18n && (typeof input.name === 'string' || typeof input.description === 'string'))
    input = { ...input, i18n: { defaultLocale: 'zh-CN', translations: {} } };
  if (input.i18n) {
    const i18n = assetI18nSchema.parse(input.i18n);
    input = {
      ...input,
      i18n: {
        defaultLocale: i18n.defaultLocale,
        translations: Object.fromEntries(
          Object.entries(i18n.translations)
            .sort(([a], [b]) => a.localeCompare(b))
            .map(([locale, messages]) => [
              locale,
              Object.fromEntries(Object.entries(messages).sort(([a], [b]) => a.localeCompare(b)))
            ])
        )
      }
    };
  }
  const execution =
    input.authoringExecution === undefined
      ? undefined
      : authoringExecutionSchema.parse(input.authoringExecution);
  const inputSchemaDigest = input.inputSchemaDigest.trim();
  const outputSchemaDigest = input.outputSchemaDigest.trim();
  const pluginKeys = normalizedIdentifiers(input.pluginKeys ?? []);
  const operations = normalizedIdentifiers(input.operations);
  if (pluginKeys === null || operations === null)
    throw new SkillError('invalid_manifest', 'pluginKeys/operations must be valid identifiers');
  if (!validDigest(inputSchemaDigest) || !validDigest(outputSchemaDigest))
    throw new SkillError('invalid_manifest', 'schema digests must be non-zero sha256:<hex>');
  if (pluginKeys.length > 256 || operations.length === 0 || operations.length > 256)
    throw new SkillError('invalid_manifest', 'operations/pluginKeys count out of bounds');

  const assets = [...(input.assets ?? [])]
    .map((asset) => ({
      path: asset.path.trim(),
      kind: asset.kind,
      mediaType: asset.mediaType.trim(),
      contentDigest: asset.contentDigest.trim(),
      sizeBytes: asset.sizeBytes
    }))
    .sort((a, b) => a.path.localeCompare(b.path));
  for (let index = 1; index < assets.length; index += 1) {
    if (assets[index]!.path === assets[index - 1]!.path)
      throw new SkillError('invalid_manifest', 'duplicate asset path');
  }

  const manifest: SkillManifest = {
    ...historicalAssetLocalization(input),
    ...(execution ? { authoringExecution: execution } : {}),
    ...(input.instructionTemplate !== undefined
      ? { instructionTemplate: input.instructionTemplate.trim() }
      : {}),
    ...(input.entry !== undefined ? { entry: input.entry.trim() } : {}),
    inputSchemaDigest,
    outputSchemaDigest,
    pluginKeys,
    operations,
    ...(input.assets !== undefined ? { assets } : {})
  };

  const schemaVersion = manifestSchemaVersion(manifest);
  if (manifest.instructionTemplate !== undefined) {
    const template = manifest.instructionTemplate ?? '';
    if (
      new TextEncoder().encode(template).byteLength > MAX_SKILL_ENTRY_BYTES ||
      secretLike(template)
    )
      throw new SkillError(
        'invalid_manifest',
        'instruction template exceeds 64KiB or looks secret-bearing'
      );
  } else if (!validAssetClosure(manifest)) {
    throw new SkillError('invalid_manifest', 'asset closure is invalid');
  }

  // Canonical wire: fixed field order, schema-versioned shape.
  const wire: Record<string, unknown> = { schemaVersion };
  if (manifest.entry !== undefined) {
    wire['entry'] = manifest.entry;
  } else {
    wire['instructionTemplate'] = manifest.instructionTemplate;
  }
  wire['inputSchemaDigest'] = inputSchemaDigest;
  wire['outputSchemaDigest'] = outputSchemaDigest;
  wire['pluginKeys'] = pluginKeys;
  wire['operations'] = operations;
  if (manifest.entry !== undefined) {
    wire['assets'] = assets.map((asset) => ({
      path: asset.path,
      kind: asset.kind,
      mediaType: asset.mediaType,
      contentDigest: asset.contentDigest,
      sizeBytes: asset.sizeBytes
    }));
  }
  Object.assign(wire, historicalAssetLocalization(manifest));
  if (execution) wire['authoringExecution'] = execution;
  const body = JSON.stringify(wire);
  return { manifest, body, digest: sha256Digest(`${schemaVersion}\n${body}`), schemaVersion };
}

/**
 * Byte digest of a revision's entry instruction document, recomputed from a
 * STORED manifest (E01 execution binding): v1 → sha256 of the inline
 * instructionTemplate; v2 → the entry asset's contentDigest from the verified
 * closure. Returns null when the stored value is not a valid canonical
 * manifest — the caller refuses rather than executing unverified bytes.
 */
export function instructionEntryDigest(manifest: unknown): string | null {
  if (manifest === null || typeof manifest !== 'object') return null;
  let canonical: CanonicalManifestResult;
  try {
    canonical = canonicalSkillManifest(manifest as SkillManifest);
  } catch {
    return null;
  }
  return instructionAsset(canonical.manifest)?.contentDigest ?? null;
}
