import { documentResourceIcons, parseResourceIcon } from '@keeco/contracts';
import { sha256BytesHex } from '@keeco/contracts/sha256';

/** sha256:<64 hex> content digest, mirroring the legacy ecosystem format. */
export function contentDigest(content: Uint8Array | string): string {
  const bytes = typeof content === 'string' ? new TextEncoder().encode(content) : content;
  return `sha256:${sha256BytesHex(bytes)}`;
}

/** Immutable revision identity shared by all standard installation targets. */
export function packageInventoryDigest(
  files: readonly { path: string; digest: string }[],
  directories: Iterable<string>
) {
  return contentDigest(
    JSON.stringify({
      files: [...files]
        .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
        .map((file) => [file.path, file.digest]),
      directories: [...directories].sort()
    })
  );
}

/** Retain the declared media type when serving a package-local icon from its immutable artifact. */
export function iconMediaTypes(manifest: Record<string, unknown>) {
  const types = new Map<string, string>();
  for (const value of Object.values(documentResourceIcons(manifest) ?? {})) {
    const icon = parseResourceIcon(value);
    if (icon && 'path' in icon) types.set(icon.path, icon.mediaType);
  }
  return types;
}

export function decodeUtf8(content: Uint8Array): string | null {
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(content);
  } catch {
    return null;
  }
}
