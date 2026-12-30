import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { Parser, type ReadEntry } from 'tar';
import { maxSatisfying, satisfies, valid, validRange } from 'semver';
import { z } from 'zod';
import {
  pluginPackageNameSchema,
  pluginPackagePathSchema,
  type PluginPackageRequest
} from '@keeco/contracts';
import {
  PackageStore,
  type ArchiveEntry,
  type InstalledContent,
  type PackageApproval
} from './packages.js';
import { runPackageProcess } from './package-process.js';

const manifestSchema = z
  .object({
    name: pluginPackageNameSchema,
    version: z.string().refine((version) => /^\d/.test(version) && valid(version) !== null),
    dependencies: z.record(z.string(), z.string()).optional(),
    optionalDependencies: z.record(z.string(), z.string()).optional(),
    peerDependencies: z.record(z.string(), z.string()).optional(),
    scripts: z.record(z.string(), z.string()).optional(),
    license: z.string().optional(),
    os: z.array(z.string()).optional(),
    cpu: z.array(z.string()).optional(),
    engines: z.object({ node: z.string().optional() }).passthrough().optional()
  })
  .passthrough();
type PackageManifest = z.infer<typeof manifestSchema>;

export interface PackageAcquisitionOptions {
  readonly store: PackageStore;
  readonly temporaryRoot: string;
  readonly approval: PackageApproval;
  readonly registry?: string;
  readonly hostPeers?: Readonly<Record<string, string>>;
  /** Approval is checked for every request and redirect, including tarball origins. */
  readonly authorizeUrl: (url: URL) => boolean | Promise<boolean>;
  readonly signal?: AbortSignal;
  readonly maxPackages?: number;
  readonly maxArchiveBytes?: number;
  readonly maxTotalBytes?: number;
  readonly platform?: string;
  readonly architecture?: string;
  /** Fetch a source for adaptation without resolving or running its dependencies. */
  readonly sourceOnly?: boolean;
  /** Already verified/adapted root bytes; dependencies still use the bounded registry transport. */
  readonly rootEntries?: readonly ArchiveEntry[];
  readonly request?: (input: { url: URL; maxBytes: number; signal: AbortSignal }) => Promise<{
    status: number;
    location?: string | null;
    bytes: Uint8Array;
  }>;
  /** Production hosts provide an egress-controlled Git archive transport. */
  readonly gitEntries?: (
    source: Extract<PluginPackageRequest['source'], { type: 'git' }>,
    signal?: AbortSignal
  ) => Promise<readonly ArchiveEntry[]>;
}

export interface AcquiredPluginPackage {
  readonly root: InstalledContent;
  /** Fixed dependency order; host peers are supplied by the trusted host. */
  readonly packages: readonly InstalledContent[];
  readonly buildScripts: readonly { name: string; version: string; scripts: string[] }[];
  readonly skippedOptional: readonly { name: string; version: string; reason: string }[];
}

async function authorized(url: URL, options: PackageAcquisitionOptions): Promise<void> {
  options.signal?.throwIfAborted();
  if (
    !['https:', 'http:'].includes(url.protocol) ||
    url.username ||
    url.password ||
    !(await options.authorizeUrl(url))
  )
    throw new Error('插件包来源未获授权。');
}

export async function fetchPackageBytes(
  url: URL,
  options: PackageAcquisitionOptions,
  maxBytes: number
): Promise<Buffer> {
  let target = url;
  for (let redirect = 0; redirect <= 5; redirect++) {
    await authorized(target, options);
    const signal = AbortSignal.any([
      AbortSignal.timeout(60_000),
      ...(options.signal ? [options.signal] : [])
    ]);
    if (options.request) {
      const response = await options.request({ url: target, maxBytes, signal });
      if ([301, 302, 303, 307, 308].includes(response.status)) {
        if (!response.location) throw new Error('插件包来源重定向缺少目标地址。');
        target = new URL(response.location, target);
        continue;
      }
      if (response.status < 200 || response.status >= 300)
        throw new Error(`插件包来源返回 HTTP ${response.status}。`);
      if (response.bytes.byteLength > maxBytes) throw new Error('插件包下载超出字节上限。');
      return Buffer.from(response.bytes);
    }
    const response = await fetch(target, { redirect: 'manual', signal });
    if ([301, 302, 303, 307, 308].includes(response.status)) {
      await response.body?.cancel();
      const location = response.headers.get('location');
      if (!location) throw new Error('插件包来源重定向缺少目标地址。');
      target = new URL(location, target);
      continue;
    }
    if (!response.ok || !response.body) {
      await response.body?.cancel();
      throw new Error(`插件包来源返回 HTTP ${response.status}。`);
    }
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of response.body) {
      size += chunk.byteLength;
      if (size > maxBytes) throw new Error('插件包下载超出字节上限。');
      chunks.push(Buffer.from(chunk));
    }
    return Buffer.concat(chunks);
  }
  throw new Error('插件包来源重定向次数超出上限。');
}

function verifyIntegrity(bytes: Buffer, value: unknown): void {
  if (typeof value !== 'string') throw new Error('注册表插件包缺少完整性校验值。');
  const candidates = value
    .split(/\s+/)
    .map((token) => /^(sha512|sha384|sha256)-([A-Za-z0-9+/]+=*)$/.exec(token))
    .filter((match): match is RegExpExecArray => match !== null);
  if (
    !candidates.length ||
    !candidates.some((match) => createHash(match[1]!).update(bytes).digest('base64') === match[2])
  )
    throw new Error('注册表插件包完整性校验不匹配。');
}

/** Parse without extracting: PackageStore remains the only filesystem materializer. */
export async function readPackageTar(
  bytes: Buffer,
  stripPackagePrefix: boolean,
  maxTotalBytes = 512 * 1024 * 1024
): Promise<ArchiveEntry[]> {
  return new Promise((resolve, reject) => {
    const entries: ArchiveEntry[] = [];
    let total = 0;
    const seen = new Set<string>();
    const parser = new Parser({
      strict: true,
      maxMetaEntrySize: 1024 * 1024,
      maxDecompressionRatio: 1000
    });
    parser.on('error', reject);
    parser.on('end', () => resolve(entries));
    parser.on('entry', (entry: ReadEntry) => {
      try {
        let path = entry.path.replace(/\/$/, '');
        if (stripPackagePrefix) {
          if (path === 'package' && entry.type === 'Directory') {
            entry.resume();
            return;
          }
          if (!path.startsWith('package/')) throw new Error('npm 归档条目不在 package/ 目录内。');
          path = path.slice('package/'.length);
        }
        const normalized = pluginPackagePathSchema.parse(path);
        if (normalized !== path) throw new Error('归档路径必须是规范化路径。');
        if (seen.has(path.toLowerCase())) throw new Error('归档路径重复。');
        seen.add(path.toLowerCase());
        if (seen.size > 50_000) throw new Error('插件包归档条目数超出上限。');
        if (entry.type === 'Directory') {
          entries.push({ path, kind: 'directory', size: 0 });
          entry.resume();
          return;
        }
        if (entry.type !== 'File' && entry.type !== 'OldFile')
          throw new Error('不支持插件包归档中的链接或特殊文件。');
        total += entry.size;
        if (!Number.isSafeInteger(entry.size) || entry.size < 0 || total > maxTotalBytes)
          throw new Error('插件包归档解压后超出字节上限。');
        const chunks: Buffer[] = [];
        entry.on('data', (chunk: Buffer) => chunks.push(chunk));
        entry.on('end', () => {
          const content = Buffer.concat(chunks);
          if (content.length !== entry.size) {
            parser.abort(new Error('插件包归档被截断。'));
            return;
          }
          entries.push({ path, kind: 'file', size: entry.size, bytes: content });
        });
        entry.resume();
      } catch (error) {
        parser.abort(error instanceof Error ? error : new Error('插件包归档无效。'));
      }
    });
    parser.end(bytes);
  });
}

async function gitArchive(
  request: PluginPackageRequest,
  options: PackageAcquisitionOptions
): Promise<Buffer> {
  if (request.source.type !== 'git') throw new Error('需要 Git 来源。');
  const source = request.source;
  const url = new URL(source.url);
  await authorized(url, options);
  if (url.protocol !== 'https:' || url.search || url.hash || !/^[0-9a-f]{40}$/.test(source.commit))
    throw new Error('Git 插件包来源必须使用 HTTPS 并指定精确提交。');
  if (source.path !== undefined) {
    if (pluginPackagePathSchema.parse(source.path) !== source.path)
      throw new Error('Git 插件包路径必须是规范化路径。');
  }
  await mkdir(options.temporaryRoot, { recursive: true });
  const directory = await mkdtemp(join(options.temporaryRoot, 'git-source-'));
  const command = async (args: string[], binary = false) =>
    runPackageProcess(
      'git',
      [
        '-c',
        'core.hooksPath=/dev/null',
        '-c',
        'protocol.file.allow=never',
        '-c',
        'http.followRedirects=false',
        ...args
      ],
      {
        cwd: directory,
        ...(options.signal ? { signal: options.signal } : {}),
        timeoutMs: 60_000,
        maxBytes: binary ? (options.maxArchiveBytes ?? 64 * 1024 * 1024) : 1024 * 1024,
        env: {
          GIT_TERMINAL_PROMPT: '0',
          GIT_CONFIG_NOSYSTEM: '1',
          GIT_CONFIG_GLOBAL: '/dev/null'
        }
      }
    );
  try {
    await command(['init', '--bare', '.']);
    await command(['fetch', '--depth=1', '--no-tags', source.url, source.commit]);
    const commit = (await command(['rev-parse', 'FETCH_HEAD'])).toString().trim();
    if (commit !== source.commit) throw new Error('拉取的 Git 提交与来源锁定不一致。');
    return await command(
      ['archive', '--format=tar', `${commit}${source.path ? `:${source.path}` : ''}`],
      true
    );
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

/** Fetch, verify and seal packages. No package lifecycle or prepare script is executed. */
export async function acquirePluginPackage(
  request: PluginPackageRequest,
  options: PackageAcquisitionOptions
): Promise<AcquiredPluginPackage> {
  pluginPackageNameSchema.parse(request.name);
  if (!/^\d/.test(request.version) || valid(request.version) === null)
    throw new Error('插件包获取需要精确版本。');
  options.signal?.throwIfAborted();
  const registry =
    request.source.type === 'npm'
      ? (request.source.registry ?? options.registry ?? 'https://registry.npmjs.org/')
      : (options.registry ?? 'https://registry.npmjs.org/');
  const registryUrl = new URL(registry.endsWith('/') ? registry : `${registry}/`);
  const packages: InstalledContent[] = [];
  const buildScripts: { name: string; version: string; scripts: string[] }[] = [];
  const skippedOptional: { name: string; version: string; reason: string }[] = [];
  const supported = (values: string[] | undefined, current: string) =>
    !values?.length ||
    (!values.includes(`!${current}`) &&
      (values.includes('any') ||
        !values.some((v) => !v.startsWith('!')) ||
        values.includes(current)));
  const platformSupported = (manifest: PackageManifest) =>
    supported(manifest.os, options.platform ?? process.platform) &&
    supported(manifest.cpu, options.architecture ?? process.arch);
  const selected = new Map<string, string>();
  const visiting = new Set<string>();
  const loaded = new Map<string, InstalledContent>();
  const packuments = new Map<string, Record<string, unknown>>();
  let bytesRead = 0;
  const maximum = options.maxTotalBytes ?? 512 * 1024 * 1024;
  const packument = async (name: string): Promise<Record<string, unknown>> => {
    pluginPackageNameSchema.parse(name);
    const cached = packuments.get(name);
    if (cached) return cached;
    const bytes = await fetchPackageBytes(
      new URL(encodeURIComponent(name), registryUrl),
      options,
      16 * 1024 * 1024
    );
    const parsed = z
      .object({ versions: z.record(z.string(), z.unknown()) })
      .parse(JSON.parse(bytes.toString('utf8')));
    packuments.set(name, parsed.versions);
    return parsed.versions;
  };
  const visit = async (name: string, version: string, root = false): Promise<InstalledContent> => {
    options.signal?.throwIfAborted();
    if (name === '@deepseek-ai/cordis')
      throw new Error('DSH 内核不能进入 KeeCo 包依赖闭包；请先构建 KeeCo 目标。');
    if (visiting.has(name)) throw new Error(`插件包依赖存在循环：${name}。`);
    if (selected.has(name) && selected.get(name) !== version)
      throw new Error(`插件包依赖版本冲突：${name}。`);
    const found = loaded.get(name);
    if (found) return found;
    selected.set(name, version);
    visiting.add(name);
    if (selected.size > (options.maxPackages ?? 128)) throw new Error('插件包依赖数量超出上限。');
    const isGit = root && request.source.type === 'git';
    let entries: readonly ArchiveEntry[];
    let registryManifest: PackageManifest | undefined;
    if (root && options.rootEntries) entries = options.rootEntries;
    else if (isGit && options.gitEntries && request.source.type === 'git') {
      await authorized(new URL(request.source.url), options);
      entries = await options.gitEntries(request.source, options.signal);
    } else if (isGit)
      entries = await readPackageTar(
        await gitArchive(request, options),
        false,
        maximum - bytesRead
      );
    else {
      const value = (await packument(name))[version];
      registryManifest = manifestSchema.parse(value);
      const dist = z
        .object({ tarball: z.string().url(), integrity: z.string() })
        .parse(registryManifest.dist);
      const archive = await fetchPackageBytes(
        new URL(dist.tarball),
        options,
        options.maxArchiveBytes ?? 64 * 1024 * 1024
      );
      verifyIntegrity(archive, dist.integrity);
      entries = await readPackageTar(archive, true, maximum - bytesRead);
    }
    bytesRead += entries.reduce((sum, entry) => sum + entry.size, 0);
    if (bytesRead > maximum) throw new Error('插件包闭包解压后超出字节上限。');
    const manifestEntry = entries.find(
      (entry) => entry.path === 'package.json' && entry.kind === 'file'
    );
    if (!manifestEntry?.bytes) throw new Error('插件包归档缺少 package.json。');
    const manifest = manifestSchema.parse(
      JSON.parse(Buffer.from(manifestEntry.bytes).toString('utf8'))
    );
    if (
      manifest.name !== name ||
      manifest.version !== version ||
      (registryManifest && (registryManifest.name !== name || registryManifest.version !== version))
    )
      throw new Error('插件包身份与所选版本不一致。');
    if (!platformSupported(manifest)) throw new Error(`插件包 ${name} 不支持当前平台。`);
    if (
      manifest.engines?.node &&
      (!validRange(manifest.engines.node) || !satisfies(process.version, manifest.engines.node))
    )
      throw new Error(`插件包 ${name} 不支持当前 Node.js 版本。`);
    const dependencies: Record<string, string> = {};
    for (const [dependency, range] of Object.entries({
      ...(options.sourceOnly ? {} : manifest.dependencies),
      ...(options.sourceOnly ? {} : manifest.optionalDependencies)
    }).sort(([a], [b]) => a.localeCompare(b))) {
      pluginPackageNameSchema.parse(dependency);
      if (dependency === '@deepseek-ai/cordis') throw new Error('上游内核必须先适配才能获取。');
      if (!validRange(range)) throw new Error(`依赖 ${dependency} 需要注册表版本范围。`);
      const hostVersion = options.hostPeers?.[dependency];
      if (hostVersion !== undefined) {
        if (!satisfies(hostVersion, range))
          throw new Error(`宿主对等依赖版本冲突：${dependency}。`);
        continue;
      }
      const versions = await packument(dependency);
      const chosen = maxSatisfying(
        Object.keys(versions).filter((value) => valid(value) !== null),
        range
      );
      if (!chosen) throw new Error(`没有依赖版本满足 ${dependency}@${range}。`);
      if (
        Object.hasOwn(manifest.optionalDependencies ?? {}, dependency) &&
        !platformSupported(manifestSchema.parse(versions[chosen]))
      ) {
        skippedOptional.push({ name: dependency, version: chosen, reason: 'platform-mismatch' });
        continue;
      }
      await visit(dependency, chosen);
      dependencies[dependency] = chosen;
    }
    for (const [peer, range] of Object.entries(manifest.peerDependencies ?? {})) {
      const hostVersion = options.hostPeers?.[peer];
      if (peer === '@deepseek-ai/cordis' && hostVersion !== undefined)
        throw new Error('上游内核不能作为 KeeCo 宿主对等依赖。');
      if (hostVersion !== undefined && !satisfies(hostVersion, range))
        throw new Error(`宿主对等依赖版本冲突：${peer}。`);
    }
    const scripts = Object.keys(manifest.scripts ?? {}).filter((key) =>
      ['preinstall', 'install', 'postinstall', 'prepare', 'prepack'].includes(key)
    );
    if (scripts.length) buildScripts.push({ name, version, scripts });
    const installed = await options.store.install(
      {
        name,
        version,
        source: 'approved-archive',
        approval: options.approval,
        dependencies,
        ...(manifest.peerDependencies ? { peerDependencies: manifest.peerDependencies } : {}),
        ...(manifest.license ? { license: manifest.license } : {})
      },
      {
        entries: (async function* () {
          yield* entries;
        })()
      }
    );
    visiting.delete(name);
    loaded.set(name, installed);
    packages.push(installed);
    return installed;
  };
  const root = await visit(request.name, request.version, true);
  return { root, packages, buildScripts, skippedOptional };
}
