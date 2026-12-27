import { PluginPlatformError } from './types.js';

/**
 * Bundle archive entry validation: the path-safety predicate applied
 * before any archive content is materialized. Mirrors the legacy rules —
 * every entry must be a clean relative POSIX path; traversal, absolute
 * paths, backslashes, NULs, drive letters and case-insensitive duplicates
 * are all rejected. Symlink/hardlink entry *types* must be rejected by the
 * archive reader before names reach this function; byte limits are enforced
 * by the caller streaming into P13 artifact storage.
 */

const FORBIDDEN_SEGMENT = /^\.$|^\.\.$/;
const MAX_ENTRIES = 10_000;
const MAX_NAME_LENGTH = 512;

export function validateArchiveEntries(names: readonly string[]): void {
  if (names.length > MAX_ENTRIES) {
    throw new PluginPlatformError(
      'plugin_conflict',
      `压缩包包含 ${names.length} 个条目，超过上限 ${MAX_ENTRIES}。`
    );
  }
  const seen = new Map<string, string>(); // lowercase → original
  for (const name of names) {
    if (name.length === 0 || name.length > MAX_NAME_LENGTH) {
      throw new PluginPlatformError('plugin_conflict', '压缩包条目名称长度超出限制。');
    }
    if (
      name.startsWith('/') ||
      name.includes('\\') ||
      name.includes('\0') ||
      /^[A-Za-z]:/.test(name)
    ) {
      throw new PluginPlatformError(
        'plugin_conflict',
        `压缩包条目 ${JSON.stringify(name)} 不是规范的相对 POSIX 路径。`
      );
    }
    const segments = name.split('/');
    if (segments.some((segment) => segment.length === 0 || FORBIDDEN_SEGMENT.test(segment))) {
      throw new PluginPlatformError(
        'plugin_conflict',
        `压缩包条目 ${JSON.stringify(name)} 包含越级路径或空路径段。`
      );
    }
    const folded = name.toLowerCase();
    const prior = seen.get(folded);
    if (prior !== undefined && prior !== name) {
      throw new PluginPlatformError(
        'plugin_conflict',
        `压缩包条目 ${JSON.stringify(prior)} 与 ${JSON.stringify(name)} 仅大小写不同。`
      );
    }
    if (prior === undefined) seen.set(folded, name);
  }
}
