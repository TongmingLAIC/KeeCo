import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { mkdir, mkdtemp, lstat, realpath, open, chmod, rename, rm } from 'node:fs/promises';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import type { StandardResourceContext } from '@keeco/plugin-platform';
import type { InstalledMcpArtifactPort, InstalledMcpOptions } from './installed-types.js';
import { createNodeProcessHost, type ApprovedMcpExecutable } from './process-host.js';
import { digest, McpBoundaryError, type McpProcessHost } from './types.js';

type Config = {
  type: 'stdio';
  command: string;
  args?: string[];
  env?: Record<string, string>;
  cwd?: string;
};
type Prepared = {
  context: StandardResourceContext;
  config: Config;
  executable: ApprovedMcpExecutable;
  executableDigest: string;
};
function fail(code: string): never {
  throw new McpBoundaryError(code);
}
const contained = (root: string, path: string) => {
  const rel = relative(root, path);
  return !isAbsolute(rel) && rel !== '..' && !rel.startsWith(`..${sep}`);
};
function inventoryPath(path: string) {
  if (
    !path ||
    path.includes('\\') ||
    [...path].some(
      (character) => character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127
    ) ||
    path.startsWith('/') ||
    /^[A-Za-z]:/.test(path) ||
    path.split('/').some((p) => !p || p === '.' || p === '..')
  )
    fail('package_path_denied');
}
async function directory(root: string, path: string) {
  if (!contained(root, path)) fail('package_path_denied');
  let current = root;
  for (const part of relative(root, path).split(sep).filter(Boolean)) {
    current = join(current, part);
    await mkdir(current, { mode: 0o700 }).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'EEXIST') throw error;
    });
    const stat = await lstat(current);
    if (!stat.isDirectory() || stat.isSymbolicLink()) fail('package_path_denied');
  }
  return path;
}
async function fileDigest(path: string) {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    if (!(await file.stat()).isFile()) return fail('package_path_denied');
    const hash = createHash('sha256');
    for await (const chunk of file.createReadStream({ autoClose: false })) hash.update(chunk);
    return `sha256:${hash.digest('hex')}`;
  } finally {
    await file.close();
  }
}
function parse(config: Record<string, unknown>): Config {
  if (
    Object.keys(config).some((k) => !['type', 'command', 'args', 'env', 'cwd'].includes(k)) ||
    config.type !== 'stdio' ||
    typeof config.command !== 'string' ||
    !config.command ||
    /\s/.test(config.command) ||
    config.command.includes('\0')
  )
    fail('invalid_mcp_artifact');
  if (
    !config.command.startsWith('./') &&
    (/[\\/:]/.test(config.command) || ['.', '..'].includes(config.command))
  )
    fail('invalid_mcp_artifact');
  if (
    config.args !== undefined &&
    (!Array.isArray(config.args) ||
      config.args.some((v) => typeof v !== 'string' || v.includes('\0')))
  )
    fail('invalid_mcp_artifact');
  if (
    config.env !== undefined &&
    (!config.env ||
      typeof config.env !== 'object' ||
      Array.isArray(config.env) ||
      Object.entries(config.env).some(
        ([k, v]) =>
          !/^[A-Za-z_][A-Za-z0-9_]*$/.test(k) ||
          ['PLUGIN_ROOT', 'PLUGIN_DATA'].includes(k.toUpperCase()) ||
          typeof v !== 'string' ||
          v.includes('\0')
      ))
  )
    fail('invalid_mcp_artifact');
  if (config.cwd !== undefined && (typeof config.cwd !== 'string' || config.cwd.includes('\0')))
    fail('invalid_mcp_artifact');
  return structuredClone(config) as Config;
}

/** Portable package files are copied from verified artifacts. Launches remain behind
 * InstalledMcpOwner approvals, account grants and leases. This is process ownership,
 * not an assertion of OS sandboxing of arbitrary subprocess file/network access. */
export function createStandardStdioHost(options: {
  root: string;
  artifacts: InstalledMcpArtifactPort;
  executables: Readonly<Record<string, ApprovedMcpExecutable>>;
}): McpProcessHost & NonNullable<InstalledMcpOptions['standardStdio']> {
  const prepared = new Map<string, Prepared>();
  const locks = new Map<string, Promise<unknown>>();
  const legacy = createNodeProcessHost({ executables: options.executables });
  async function materialize(
    context: StandardResourceContext,
    config: Config,
    signal: AbortSignal
  ): Promise<Prepared> {
    signal.throwIfAborted();
    await mkdir(options.root, { recursive: true, mode: 0o700 });
    const base = await realpath(options.root);
    const installation = await directory(
      base,
      join(base, digest([context.actor.tenantId, context.installationId]))
    );
    const root = await directory(
      base,
      join(installation, 'packages', digest(context.revisionDigest))
    );
    const data = await directory(base, join(installation, 'data'));
    const paths = new Set<string>();
    let total = 0;
    if (context.assets.length > 512) fail('package_resource_limit');
    for (const asset of context.assets) {
      signal.throwIfAborted();
      inventoryPath(asset.path);
      if (
        paths.has(asset.path) ||
        !Number.isSafeInteger(asset.sizeBytes) ||
        asset.sizeBytes > 2 * 1024 * 1024 ||
        asset.sizeBytes < 0
      )
        fail('package_resource_limit');
      paths.add(asset.path);
      total += asset.sizeBytes;
      if (total > 16 * 1024 * 1024) fail('package_resource_limit');
      const target = join(root, asset.path);
      await directory(root, resolve(target, '..'));
      const exists = await lstat(target).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== 'ENOENT') throw error;
        return null;
      });
      if (exists) {
        if (
          !exists.isFile() ||
          exists.isSymbolicLink() ||
          exists.size !== asset.sizeBytes ||
          (await fileDigest(target)) !== asset.digest
        )
          fail('package_bytes_changed');
        continue;
      }
      const { record, reader } = await options.artifacts.openReader(
        context.actor.tenantId,
        asset.artifactId,
        { signal }
      );
      let bytes: Buffer;
      try {
        if (
          record.tenantId !== context.actor.tenantId ||
          record.id !== asset.artifactId ||
          record.status !== 'available' ||
          record.digest !== asset.digest ||
          record.sizeBytes !== asset.sizeBytes
        )
          fail('artifact_bytes_changed');
        const chunks: Uint8Array[] = [];
        let size = 0;
        for (;;) {
          signal.throwIfAborted();
          const part = await reader.next();
          if (part.done) break;
          size += part.value.byteLength;
          if (size > asset.sizeBytes) fail('artifact_bytes_changed');
          chunks.push(part.value);
        }
        bytes = Buffer.concat(chunks);
        if (
          size !== asset.sizeBytes ||
          `sha256:${createHash('sha256').update(bytes).digest('hex')}` !== asset.digest
        )
          fail('artifact_bytes_changed');
      } finally {
        await reader.close();
      }
      // A crash must not leave a partial canonical file that cannot be retried.
      const staging = await mkdtemp(join(base, '.write-'));
      try {
        const staged = join(staging, 'asset');
        const file = await open(staged, 'wx', 0o400);
        try {
          await file.writeFile(bytes);
          await file.sync();
        } finally {
          await file.close();
        }
        await rename(staged, target);
      } finally {
        await rm(staging, { recursive: true, force: true });
      }
    }
    const directories = context.component.descriptor.directories;
    if (Array.isArray(directories))
      for (const path of directories) {
        if (typeof path !== 'string') fail('package_path_denied');
        inventoryPath(path);
        await directory(root, join(root, path));
      }
    // One pass: replacement strings are never scanned again.
    const expand = (value: string) =>
      value.replace(/\$\{PLUGIN_(ROOT|DATA)\}/g, (_, name: string) =>
        name === 'ROOT' ? root : data
      );
    const declaredCwd = config.cwd ?? '${PLUGIN_ROOT}';
    const cwdBase = declaredCwd.startsWith('${PLUGIN_DATA}') ? data : root;
    if (!(declaredCwd.startsWith('./') || /^\$\{PLUGIN_(ROOT|DATA)\}(?:\/|$)/.test(declaredCwd)))
      fail('package_path_denied');
    const cwd = resolve(root, expand(declaredCwd));
    if (!contained(cwdBase, cwd)) fail('package_path_denied');
    // Data subdirectories belong to this installation and survive version upgrades.
    if (cwdBase === data) await directory(data, cwd);
    const actualCwd = await realpath(cwd);
    if (!contained(cwdBase, actualCwd) || !(await lstat(actualCwd)).isDirectory())
      fail('package_path_denied');
    let entry: string;
    let prefix: readonly string[] = [];
    if (config.command.startsWith('./')) {
      entry = resolve(root, config.command);
      if (!contained(root, entry) || !paths.has(relative(root, entry).split(sep).join('/')))
        fail('package_path_denied');
      if (!contained(root, await realpath(entry))) fail('package_path_denied');
      await chmod(entry, 0o500);
    } else {
      const approved = Object.hasOwn(options.executables, config.command)
        ? options.executables[config.command]
        : undefined;
      if (!approved || typeof approved.entry !== 'string' || !isAbsolute(approved.entry))
        fail('executable_not_approved');
      entry = await realpath(approved.entry);
      prefix = approved.args ?? [];
    }
    const executableDigest = await fileDigest(entry);
    const environment = Object.fromEntries(
      Object.entries(config.env ?? {}).map(([k, v]) => [k, expand(v)])
    );
    const executable = {
      entry,
      args: [...prefix, ...(config.args ?? []).map(expand)],
      cwd: actualCwd,
      environment: { ...environment, PLUGIN_ROOT: root, PLUGIN_DATA: data }
    };
    return { context: structuredClone(context), config, executable, executableDigest };
  }
  async function prepare(
    context: StandardResourceContext,
    input: Record<string, unknown>,
    signal: AbortSignal
  ) {
    const config = parse(input);
    const key = digest([context.actor.tenantId, context.installationId]);
    const previous = locks.get(key) ?? Promise.resolve();
    const work = previous.catch(() => {}).then(() => materialize(context, config, signal));
    locks.set(key, work);
    let result: Prepared;
    try {
      result = await work;
    } finally {
      if (locks.get(key) === work) locks.delete(key);
    }
    const executableId = `package:${digest([context.actor.tenantId, context.installationId, context.revisionDigest, context.component.id, result.executable, result.executableDigest])}`;
    prepared.set(executableId, result);
    return { executableId, isolationProfile: 'approved-package-process' };
  }
  return {
    prepare,
    async open(input) {
      if (input.connection.transport.kind !== 'stdio') return fail('transport_not_stdio');
      const transport = input.connection.transport;
      if (!transport.executableId.startsWith('package:')) return legacy.open(input);
      const state = prepared.get(transport.executableId);
      if (
        !state ||
        transport.isolationProfile !== 'approved-package-process' ||
        state.context.installationId !== input.connection.installationId ||
        state.context.actor.tenantId !== input.invocation.principal.tenantId
      )
        return fail('executable_not_approved');
      const checked = await prepare(state.context, state.config, input.signal);
      if (checked.executableId !== transport.executableId) return fail('package_bytes_changed');
      if (
        Object.keys(input.environment).some((key) =>
          ['PLUGIN_ROOT', 'PLUGIN_DATA'].includes(key.toUpperCase())
        )
      )
        return fail('credential_header_forbidden');
      const host = createNodeProcessHost({
        executables: { [transport.executableId]: state.executable }
      });
      return host.open(input);
    }
  };
}
