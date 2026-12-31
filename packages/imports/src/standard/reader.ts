import { constants } from 'node:fs';
import { lstat, open, opendir, realpath, stat } from 'node:fs/promises';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import { parseStandardManifest } from '../local-preview/standard/manifest.js';
import { parseAgentPluginInventory } from '../local-preview/standard/package.js';
import { parseAgentPluginMcp } from '../local-preview/standard/mcp.js';
import { diagnostic, packageLimits, validPackagePath } from '../local-preview/standard/types.js';
import type {
  AgentPluginBundle,
  PackageLimits,
  StandardPluginResult
} from '../local-preview/standard/types.js';

function within(root: string, path: string): boolean {
  const rel = relative(root, path);
  return rel === '' || (!isAbsolute(rel) && rel !== '..' && !rel.startsWith(`..${sep}`));
}
class ReadFailure extends Error {
  constructor(readonly code: string) {
    super(code);
  }
}

/**
 * Reads an operator-owned, quiescent staging directory. Every file is resolved,
 * opened without following a final symlink, and identity/containment rechecked.
 * This is not an OS sandbox against a process concurrently renaming ancestors;
 * callers must hold exclusive ownership of staging throughout the read.
 * No archive extraction, script execution, environment lookup or network IO.
 */
export async function readAgentPluginDirectory(
  directory: string,
  overrides: Partial<PackageLimits> = {}
): Promise<StandardPluginResult> {
  const limits = packageLimits(overrides);
  const bundle: AgentPluginBundle = {
    market: 'agent-plugins',
    files: [],
    directories: [],
    pathErrors: []
  };
  let total = 0;
  let entries = 0;
  try {
    const root = await realpath(directory);
    if (!(await stat(root)).isDirectory()) throw new ReadFailure('root_not_directory');
    const rootIdentity = await stat(root);
    const contained = async (logical: string): Promise<string> => {
      const currentRoot = await stat(root);
      if (currentRoot.dev !== rootIdentity.dev || currentRoot.ino !== rootIdentity.ino)
        throw new ReadFailure('root_changed');
      const result = await realpath(resolve(root, logical));
      if (!within(root, result)) throw new ReadFailure('path_escape');
      return result;
    };
    const read = async (path: string): Promise<void> => {
      const resolved = await contained(path);
      const identity = await lstat(resolved);
      if (!identity.isFile()) throw new ReadFailure('not_regular_file');
      if (identity.size > limits.maxFileBytes) throw new ReadFailure('file_size_limit');
      const handle = await open(
        resolved,
        constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK
      );
      try {
        const before = await handle.stat();
        if (
          !before.isFile() ||
          before.dev !== identity.dev ||
          before.ino !== identity.ino ||
          (await contained(path)) !== resolved
        )
          throw new ReadFailure('file_changed');
        const chunks: Buffer[] = [];
        let size = 0;
        for (;;) {
          const buffer = Buffer.alloc(Math.min(64 * 1024, limits.maxFileBytes - size + 1));
          const result = await handle.read(buffer, 0, buffer.length, null);
          if (result.bytesRead === 0) break;
          size += result.bytesRead;
          if (size > limits.maxFileBytes) throw new ReadFailure('file_size_limit');
          if (total + size > limits.maxTotalBytes) throw new ReadFailure('total_size_limit');
          chunks.push(buffer.subarray(0, result.bytesRead));
        }
        const after = await handle.stat();
        const current = await lstat(await contained(path));
        if (
          after.size !== before.size ||
          after.mtimeMs !== before.mtimeMs ||
          after.ctimeMs !== before.ctimeMs ||
          current.dev !== after.dev ||
          current.ino !== after.ino
        )
          throw new ReadFailure('file_changed');
        total += size;
        bundle.files.push({ path, content: Buffer.concat(chunks, size) });
      } finally {
        await handle.close();
      }
    };
    // Validate the root before any component or extension discovery.
    await read('plugin.json');
    parseStandardManifest(bundle.files[0]!.content);
    const walk = async (path: string, ancestors: Set<string>): Promise<void> => {
      const resolved = await contained(path);
      if (ancestors.has(resolved)) throw new ReadFailure('directory_cycle');
      const next = new Set(ancestors).add(resolved);
      const dir = await opendir(resolved);
      try {
        for await (const entry of dir) {
          if (path === '.' && entry.name === 'plugin.json') continue;
          const child = path === '.' ? entry.name : `${path}/${entry.name}`;
          entries += 1;
          if (entries > limits.maxFiles) throw new ReadFailure('file_count_limit');
          if (!validPackagePath(child) || child.split('/').length > limits.maxDepth)
            throw new ReadFailure('path_depth_limit');
          try {
            const physical = await contained(child);
            const info = await lstat(physical);
            if (info.isDirectory()) {
              bundle.directories!.push(child);
              await walk(child, next);
            } else await read(child);
          } catch (error) {
            if (error instanceof ReadFailure && /limit$|root_changed/.test(error.code)) throw error;
            bundle.pathErrors!.push({
              path: child,
              code: error instanceof ReadFailure ? error.code : 'path_unreadable'
            });
          }
        }
      } finally {
        await dir.close().catch(() => {});
      }
    };
    await walk('.', new Set());
    const resolvedPaths = new Map<string, string | null>();
    const mcp = bundle.files.find((file) => file.path === 'mcp.json');
    for (const server of mcp ? parseAgentPluginMcp(mcp.content).servers : []) {
      for (const item of server.paths) {
        const key = JSON.stringify([server.name, item.kind, item.declaredPath]);
        try {
          // Do not normalize '..' before the filesystem resolves symlinks.
          const target = await realpath(root + sep + item.declaredPath);
          if (!within(root, target)) throw new ReadFailure('mcp_path_denied');
          const kind = await stat(target);
          if (item.kind === 'file' ? !kind.isFile() : !kind.isDirectory())
            throw new ReadFailure('mcp_path_denied');
          resolvedPaths.set(key, relative(root, target).split(sep).join('/') || '.');
        } catch {
          resolvedPaths.set(key, null);
        }
      }
    }
    const parsed = parseAgentPluginInventory(bundle, limits, resolvedPaths);
    if (parsed.ok) {
      parsed.pkg.provenance = 'directory-read';
      parsed.pkg.containment = 'verified-at-read';
      parsed.pkg.admission.reasons = parsed.pkg.admission.reasons.filter(
        (reason) => reason !== 'filesystem_containment_unverified'
      );
      parsed.pkg.diagnostics = parsed.pkg.diagnostics.filter(
        (item) => item.code !== 'filesystem_containment_unverified'
      );
    }
    return parsed;
  } catch (error) {
    const code = error instanceof ReadFailure ? error.code : 'package_read_failed';
    return {
      ok: false,
      error: '无法在配置边界内读取包目录。',
      diagnostics: [diagnostic('resource', code, '', '目录读取失败，不允许安装或执行。')]
    };
  }
}
