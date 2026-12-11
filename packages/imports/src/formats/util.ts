import { createHash } from 'node:crypto';
import type { ImportFinding, ParsedAsset, RawImportFile } from '../local-preview/formats/types.js';

import { contentDigest } from '../local-preview/formats/bytes.js';

export { contentDigest, decodeUtf8 } from '../local-preview/formats/bytes.js';

/** Lowercase kebab token usable as one capability-id / key segment. */
export function sanitizeSegment(value: string, maxLength = 40): string {
  let out = value
    .trim()
    .toLowerCase()
    .replace(/\s+/g, '-')
    .replace(/[^a-z0-9_.-]+/g, '-')
    .replace(/^[-._]+|[-._]+$/g, '');
  if (out === '') return '';
  if (!/^[a-z]/.test(out)) out = `x-${out}`;
  return out.slice(0, maxLength);
}

export function finding(
  code: string,
  severity: ImportFinding['severity'],
  message: string
): ImportFinding {
  return { code, severity, message };
}

export function hasBlock(findings: ImportFinding[]): boolean {
  return findings.some((item) => item.severity === 'block');
}

/** Fingerprint over market coordinates + per-file digests; bytes leave no residue. */
export function sourceFingerprint(coordinates: string[], files: RawImportFile[]): string {
  const hash = createHash('sha256');
  for (const coordinate of coordinates) {
    hash.update(coordinate);
    hash.update('\0');
  }
  for (const file of [...files].sort((a, b) => a.path.localeCompare(b.path))) {
    hash.update(file.path);
    hash.update('\0');
    hash.update(file.content);
    hash.update('\0');
  }
  return `sha256:${hash.digest('hex')}`;
}

/** Compare two semver-like `x.y.z` strings; returns negative/zero/positive. */
export function compareVersions(left: string, right: string): number {
  const parse = (value: string) => value.split(/[+-]/)[0]!.split('.').map(Number);
  const a = parse(left);
  const b = parse(right);
  for (let index = 0; index < 3; index += 1) {
    const diff = (a[index] ?? 0) - (b[index] ?? 0);
    if (diff !== 0) return diff;
  }
  return 0;
}

export function assetEntry(
  path: string,
  kind: ParsedAsset['kind'],
  mediaType: string,
  content: Uint8Array
): ParsedAsset {
  return {
    path,
    kind,
    mediaType,
    contentDigest: contentDigest(content),
    sizeBytes: content.byteLength
  };
}
