import { readFileSync } from 'node:fs';
import { assembleManifestPackage } from '@keeco/imports/manifest-assembly';
import { parseManifest } from '@keeco/imports/manifest';

export const keePackageKey = 'keeco.kee';

export function loadKeePackage() {
  const url = new URL(import.meta.resolve('@keeco/plugins/kee/keeco.yaml'));
  const manifest = readFileSync(url);
  const parsed = parseManifest(manifest.toString('utf8'));
  const files = [{ path: 'keeco.yaml', content: manifest }];
  for (const resource of parsed.resources.values()) {
    const path = resource.spec.path;
    if (path) files.push({ path, content: readFileSync(new URL(path, url)) });
  }
  return assembleManifestPackage(files);
}

export { keeAttentionDefaults, keeRetiredAttention } from './attention.js';
