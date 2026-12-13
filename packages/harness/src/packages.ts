/**
 * Package closures, immutable content store, and real module resolution
 * (handoff C03).
 *
 * A package description existing in a catalog says nothing about code being
 * loadable. Content is acquired and verified into an immutable digest-named
 * directory; each publication pins an exact closure of such directories; the
 * resolver maps a Loader entry name to a real file URL inside that closure
 * using Node's own package.json `exports`/`main` rules — no private
 * ModuleLoader patching, no query-string cache tricks.
 */

import { createHash } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { DatabaseSync } from 'node:sqlite';
import { mkdir, mkdtemp, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import { HarnessErrorCode, HarnessOperationError, sanitizeReason } from './errors.js';
import type { BundlePackageManifest } from './profile.js';

/** How a package's content may enter the runtime. */
export type PackageSourceKind = 'builtin' | 'approved-archive' | 'local-dev';

/** The approved provenance record persisted with every non-builtin package. */
export interface PackageApproval {
  readonly kind: PackageSourceKind;
  readonly approvedBy: string;
  readonly approvedAt: string;
}

/** Verified facts about one package version. */
export interface PackageDescriptor {
  readonly name: string;
  readonly version: string;
  readonly source: PackageSourceKind;
  readonly approval?: PackageApproval;
  /** Content digest over the installed file tree (deterministic walk). */
  readonly contentDigest: string;
  /** `os-cpu` pairs the content is valid for; omitted = portable JS. */
  readonly platforms?: readonly string[];
  readonly dependencies: Readonly<Record<string, string>>;
  readonly peerDependencies?: Readonly<Record<string, string>>;
  readonly license?: string;
  /** Set when the tree contains native addons. */
  readonly nativeAddon?: { readonly os: string; readonly arch: string; readonly abi: string };
  readonly manifest?: BundlePackageManifest;
}

/** Host peer packages that must stay single-instanced across a closure. */
export interface HostPeerRequirement {
  readonly name: string;
  readonly exactVersion: string;
}

/** Default host peers of the unified harness host. */
export const harnessHostPeers: readonly HostPeerRequirement[] = [
  { name: '@keeco/cordis', exactVersion: '0.1.0' },
  { name: '@keeco/cordis-plugin-loader', exactVersion: '0.1.0' },
  { name: '@keeco/cordis-plugin-include', exactVersion: '0.1.0' }
];

/** One archive entry supplied by the platform's reader (tar, zip, or dir). */
export interface ArchiveEntry {
  /** Path inside the archive; must be relative and normalized. */
  readonly path: string;
  readonly kind: 'file' | 'directory' | 'symlink';
  readonly size: number;
  /** File bytes; absent for directories and symlinks. */
  readonly bytes?: Uint8Array;
  /** Symlink target as written; symlinks are refused by default policy. */
  readonly linkTarget?: string;
}

/** Provider-neutral archive abstraction the store consumes. */
export interface ArchiveReader {
  readonly entries: AsyncIterable<ArchiveEntry>;
}

export interface InstallLimits {
  readonly maxTotalBytes: number;
  readonly maxEntries: number;
  /** Whether symlink entries are permitted at all (default false). */
  readonly allowSymlinks: boolean;
}

export const defaultInstallLimits: InstallLimits = {
  maxTotalBytes: 512 * 1024 * 1024,
  maxEntries: 50_000,
  allowSymlinks: false
};

/** Result of installing one package's content. */
export interface InstalledContent {
  readonly descriptor: PackageDescriptor;
  readonly directory: string;
}

const MANIFEST_NAME = 'keeco-package.json';

function encodeName(name: string): string {
  if (!name || name === '.' || name === '..' || name.includes('\0')) {
    throw new HarnessOperationError({
      code: HarnessErrorCode.packageDigestMismatch,
      phase: 'validate',
      reason: `invalid package store segment: ${name}`,
      retryable: false
    });
  }
  return name.replace(/[^a-zA-Z0-9._-]/g, (ch) => '%' + ch.charCodeAt(0).toString(16));
}

function validatePathSegment(value: string, label: string): string {
  if (
    !value ||
    value === '.' ||
    value === '..' ||
    value.includes('/') ||
    value.includes('\\') ||
    value.includes('\0') ||
    /^[A-Za-z]:/.test(value)
  ) {
    throw new HarnessOperationError({
      code: HarnessErrorCode.packageDigestMismatch,
      phase: 'validate',
      reason: `invalid package store ${label}: ${value}`,
      retryable: false
    });
  }
  return value;
}

function validateArchiveEntryPath(rawPath: string): string {
  if (
    !rawPath ||
    rawPath.includes('\0') ||
    rawPath.includes('\\') ||
    isAbsolute(rawPath) ||
    /^[A-Za-z]:/.test(rawPath)
  ) {
    throw new HarnessOperationError({
      code: HarnessErrorCode.packageDigestMismatch,
      phase: 'acquire',
      reason: `archive path escapes its root: ${rawPath}`,
      retryable: false
    });
  }
  const segments = rawPath.split('/');
  if (segments.some((segment) => segment === '' || segment === '.' || segment === '..')) {
    throw new HarnessOperationError({
      code: HarnessErrorCode.packageDigestMismatch,
      phase: 'acquire',
      reason: `archive path must be normalized and relative: ${rawPath}`,
      retryable: false
    });
  }
  return rawPath;
}

/**
 * Immutable, digest-addressed content store.
 *
 * Layout: `<root>/packages/<name>/<version>/<digest-prefix>/` holds one
 * immutable content tree; `<root>/publications/<id>/closure.json` pins the
 * closure; `<root>/tmp/` holds staging directories that are either renamed
 * into place atomically or removed. A content directory is reclaimable only
 * when no publication or live usage reference remains.
 */
export class PackageStore {
  private readonly verifiedContent = new Map<string, string>();
  constructor(
    private readonly root: string,
    private readonly limits: InstallLimits = defaultInstallLimits
  ) {}

  /** Local releases pin their own bytes even if their npm coordinates match. */
  forBundleEntry(packageKey: string, packageId?: string): PackageStore {
    const identity = packageId === undefined ? packageKey : JSON.stringify([packageKey, packageId]);
    const key = createHash('sha256').update(identity).digest('hex');
    return new PackageStore(join(this.root, 'entries', key), this.limits);
  }

  private async exclusive<T>(work: () => Promise<T>): Promise<T> {
    await mkdir(this.root, { recursive: true });
    // SQLite's OS lock releases on process death. A mkdir lock can strand every
    // future install/sweep after a crash; a timed stale lock can evict a live owner.
    const lock = new DatabaseSync(join(this.root, '.maintenance.sqlite'));
    const deadline = Date.now() + 15000;
    try {
      for (;;) {
        try {
          lock.exec('BEGIN IMMEDIATE');
          break;
        } catch (error) {
          if ((error as { errcode?: number }).errcode !== 5) throw error;
          if (Date.now() >= deadline) throw new Error('package_store_busy', { cause: error });
          await delay(25);
        }
      }
      try {
        return await work();
      } finally {
        lock.exec('ROLLBACK');
      }
    } finally {
      lock.close();
    }
  }

  /** A live process pin survives publication removal; stale pins are conservative. */
  async retain(packages: readonly PackageDescriptor[]): Promise<() => Promise<void>> {
    const pin = await this.exclusive(async () => {
      for (const descriptor of packages)
        if (!(await this.hasContent(descriptor))) throw new Error('package_content_missing');
      const root = join(this.root, 'usage');
      await mkdir(root, { recursive: true });
      const path = await mkdtemp(join(root, `${process.pid}-`));
      await writeFile(
        join(path, 'pin.json'),
        JSON.stringify({
          pid: process.pid,
          directories: packages.map((item) => this.contentDir(item))
        })
      );
      return path;
    });
    return () => this.exclusive(() => rm(pin, { recursive: true, force: true }));
  }

  contentDir(descriptor: Pick<PackageDescriptor, 'name' | 'version' | 'contentDigest'>): string {
    return join(
      this.root,
      'packages',
      encodeName(descriptor.name),
      validatePathSegment(descriptor.version, 'version'),
      validatePathSegment(descriptor.contentDigest.slice(0, 16), 'contentDigest')
    );
  }

  publicationDir(publicationId: string): string {
    return join(this.root, 'publications', encodeName(publicationId));
  }

  async hasContent(
    descriptor: Pick<PackageDescriptor, 'name' | 'version' | 'contentDigest'>
  ): Promise<boolean> {
    try {
      const manifest = await this.contentManifest(descriptor);
      if (
        manifest.name !== descriptor.name ||
        manifest.version !== descriptor.version ||
        manifest.contentDigest !== descriptor.contentDigest
      )
        return false;
      const directory = this.contentDir(descriptor);
      const fingerprint = await contentFingerprint(directory);
      const key = directory + ':' + descriptor.contentDigest;
      if (this.verifiedContent.get(key) === fingerprint) return true;
      if ((await digestTree(directory)) !== descriptor.contentDigest) return false;
      if ((await contentFingerprint(directory)) !== fingerprint) return false;
      this.verifiedContent.set(key, fingerprint);
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Resolve the installed content directory for one (name, version) without
   * knowing its digest — the bridge from platform package records, whose
   * identity is (name, version, record-digest), to digest-addressed content.
   * Exactly one content digest may exist per (name, version); ambiguity is a
   * corrupt state and fails loud (never a silent pick).
   */
  async findContentDir(name: string, version: string): Promise<string | undefined> {
    const versionDir = join(
      this.root,
      'packages',
      encodeName(name),
      validatePathSegment(version, 'version')
    );
    let digests: string[];
    try {
      digests = await readdir(versionDir);
    } catch {
      return undefined;
    }
    if (digests.length === 0) return undefined;
    if (digests.length > 1)
      throw new HarnessOperationError({
        code: HarnessErrorCode.packageDigestMismatch,
        phase: 'validate',
        reason: `package ${name}@${version} has multiple content digests (${digests.join(', ')}); the store is inconsistent`,
        retryable: false
      });
    return join(versionDir, digests[0]!);
  }

  /**
   * Extract and verify one package archive into an immutable content
   * directory. Refuses path traversal, symlink escape, duplicate paths,
   * oversize trees, and interrupted staging residue never becomes visible
   * content. No install scripts run at any point.
   */
  async install(
    descriptor: Omit<PackageDescriptor, 'contentDigest' | 'nativeAddon'>,
    archive: ArchiveReader
  ): Promise<InstalledContent> {
    return this.exclusive(() => this.installLocked(descriptor, archive));
  }

  private async installLocked(
    descriptor: Omit<PackageDescriptor, 'contentDigest' | 'nativeAddon'>,
    archive: ArchiveReader
  ): Promise<InstalledContent> {
    await mkdir(join(this.root, 'tmp'), { recursive: true });
    const staging = await mkdtemp(join(this.root, 'tmp', 'stage-'));
    try {
      await this.extract(staging, archive);
      const contentDigest = await digestTree(staging);
      const nativeAddon = await detectNativeAddon(staging);
      const full: PackageDescriptor = {
        ...descriptor,
        contentDigest,
        ...(nativeAddon !== undefined ? { nativeAddon } : {})
      };
      // An atomic coordinate claim prevents concurrent installs from introducing ambiguity.
      const identities = join(this.root, 'identities', encodeName(full.name));
      await mkdir(identities, { recursive: true });
      const identityFile = join(identities, encodeName(full.version));
      const priorDirectory = await this.findContentDir(full.name, full.version);
      if (priorDirectory) {
        const prior = JSON.parse(
          await readFile(join(priorDirectory, MANIFEST_NAME), 'utf8')
        ) as PackageDescriptor;
        if (
          prior.contentDigest !== contentDigest ||
          (await digestTree(priorDirectory)) !== contentDigest
        )
          throw new Error('Package version already has different content; publish a new version');
      }
      try {
        await writeFile(identityFile, contentDigest, { flag: 'wx' });
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
        if ((await readFile(identityFile, 'utf8')) !== contentDigest)
          throw new Error('Package version already has different content', { cause: error });
      }
      const target = this.contentDir(full);
      await mkdir(dirname(target), { recursive: true });
      await writeFile(
        join(staging, MANIFEST_NAME),
        JSON.stringify(full, undefined, 2) + '\n',
        'utf8'
      );
      if (!(await this.hasContent(full))) {
        // Content dirs are digest-addressed and immutable: an existing dir
        // with the same digest is the same bytes, never overwritten.
        await rename(staging, target);
      } else {
        await rm(staging, { recursive: true, force: true });
      }
      return { descriptor: full, directory: target };
    } catch (error) {
      await rm(staging, { recursive: true, force: true }).catch(() => {});
      throw error;
    }
  }

  private async extract(target: string, archive: ArchiveReader): Promise<void> {
    await mkdir(target, { recursive: true });
    const seen = new Set<string>();
    let total = 0;
    let count = 0;
    for await (const entry of archive.entries) {
      if (++count > this.limits.maxEntries)
        throw new HarnessOperationError({
          code: HarnessErrorCode.packageDigestMismatch,
          phase: 'acquire',
          reason: `archive exceeds ${this.limits.maxEntries} entries`,
          retryable: false
        });
      const entryPath = validateArchiveEntryPath(entry.path);
      const entryKey = entryPath.toLowerCase();
      if (entryKey === MANIFEST_NAME)
        throw new Error('Archive cannot replace the content manifest');
      if (seen.has(entryKey))
        throw new HarnessOperationError({
          code: HarnessErrorCode.packageDigestMismatch,
          phase: 'acquire',
          reason: `duplicate archive path ${entry.path}`,
          retryable: false
        });
      seen.add(entryKey);
      const destination = resolve(target, entryPath);
      const inside = relative(target, destination);
      if (inside === '' || inside === '..' || inside.startsWith(`..${sep}`) || isAbsolute(inside))
        throw new HarnessOperationError({
          code: HarnessErrorCode.packageDigestMismatch,
          phase: 'acquire',
          reason: `archive path resolves outside the install directory: ${entry.path}`,
          retryable: false
        });
      if (entry.kind === 'symlink' && !this.limits.allowSymlinks)
        throw new HarnessOperationError({
          code: HarnessErrorCode.packageDigestMismatch,
          phase: 'acquire',
          reason: `archive contains a symlink, refused by policy: ${entry.path}`,
          retryable: false
        });
      if (entry.kind === 'directory') {
        await mkdir(destination, { recursive: true });
        continue;
      }
      total += entry.bytes?.byteLength ?? 0;
      if (total > this.limits.maxTotalBytes)
        throw new HarnessOperationError({
          code: HarnessErrorCode.packageDigestMismatch,
          phase: 'acquire',
          reason: `archive exceeds ${this.limits.maxTotalBytes} bytes`,
          retryable: false
        });
      await mkdir(dirname(destination), { recursive: true });
      await writeFile(destination, entry.bytes ?? new Uint8Array());
    }
  }

  /**
   * Pin a publication's closure: the exact package identities and content
   * directories every role restores from. Writing the closure
   * marker is what makes content directories referenced — and thus
   * non-reclaimable.
   */
  async pinClosure(publicationId: string, packages: readonly PackageDescriptor[]): Promise<void> {
    return this.exclusive(() => this.pinClosureLocked(publicationId, packages));
  }

  private async pinClosureLocked(
    publicationId: string,
    packages: readonly PackageDescriptor[]
  ): Promise<void> {
    const dir = this.publicationDir(publicationId);
    await mkdir(dir, { recursive: true });
    const record = {
      publicationId,
      pinnedAt: new Date().toISOString(),
      packages: packages.map((descriptor) => ({
        name: descriptor.name,
        version: descriptor.version,
        contentDigest: descriptor.contentDigest,
        directory: this.contentDir(descriptor),
        source: descriptor.source,
        nativeAddon: descriptor.nativeAddon ?? null
      }))
    };
    await writeFile(join(dir, 'closure.json'), JSON.stringify(record, undefined, 2) + '\n', 'utf8');
  }

  /** Read a pinned closure back; a missing closure is unrecoverable-by-code. */
  async readClosure(publicationId: string): Promise<readonly PackageDescriptor[]> {
    const raw = JSON.parse(
      await readFile(join(this.publicationDir(publicationId), 'closure.json'), 'utf8')
    ) as { packages: PackageDescriptor[] };
    const descriptors: PackageDescriptor[] = [];
    for (const record of raw.packages) {
      const manifest = await this.contentManifest(record);
      if (manifest.contentDigest !== record.contentDigest || !(await this.hasContent(record)))
        throw new HarnessOperationError({
          code: HarnessErrorCode.packageDigestMismatch,
          phase: 'validate',
          reason: `content digest mismatch for ${record.name}@${record.version}`,
          publicationId,
          retryable: false
        });
      descriptors.push(manifest);
    }
    return descriptors;
  }

  /**
   * The frozen descriptor of one installed content tree (its
   * `keeco-package.json`) — the authority for that tree's own declared
   * dependencies during closure resolution.
   */
  async contentManifest(
    descriptor: Pick<PackageDescriptor, 'name' | 'version' | 'contentDigest'>
  ): Promise<PackageDescriptor> {
    return JSON.parse(
      await readFile(join(this.contentDir(descriptor), MANIFEST_NAME), 'utf8')
    ) as PackageDescriptor;
  }

  /**
   * Whether one dependency edge is satisfied INSIDE a package's own tree
   * (bundled `node_modules`): such edges stay nested and never join the
   * graph-level closure.
   */
  async hasNestedDependency(
    descriptor: Pick<PackageDescriptor, 'name' | 'version' | 'contentDigest'>,
    dependencyName: string
  ): Promise<boolean> {
    if (!dependencyName || dependencyName.includes('\\') || dependencyName.includes('\0')) {
      return false;
    }
    const segments = dependencyName.split('/');
    if (segments.some((segment) => segment === '' || segment === '.' || segment === '..')) {
      return false;
    }
    const nodeModulesRoot = resolve(this.contentDir(descriptor), 'node_modules');
    const nested = resolve(nodeModulesRoot, ...segments);
    const inside = relative(nodeModulesRoot, nested);
    if (inside === '' || inside === '..' || inside.startsWith(`..${sep}`) || isAbsolute(inside)) {
      return false;
    }
    return stat(join(nested, 'package.json'))
      .then(() => true)
      .catch(() => false);
  }

  /**
   * Resolve one graph-level dependency edge to installed content by EXACT
   * (name, version). Version ranges are refused: the platform dependency
   * lock pre-resolves every edge to an exact version, and falling
   * back to environment `node_modules` here would silently complete a
   * closure with unverified code.
   */
  async findDependencyContent(
    dependencyName: string,
    version: string
  ): Promise<PackageDescriptor | undefined> {
    const found = await this.findContentDir(dependencyName, version);
    if (!found) return undefined;
    return this.contentManifest({
      name: dependencyName,
      version,
      contentDigest: basename(found)
    });
  }

  /** Release a publication's references so its content becomes sweepable. */
  async releasePublication(publicationId: string): Promise<void> {
    await this.exclusive(() =>
      rm(this.publicationDir(publicationId), { recursive: true, force: true })
    );
  }

  /**
   * Remove content directories no publication references. Sweep only ever
   * deletes under `<root>/packages`; interrupted staging under `tmp/` is
   * removed wholesale — it was never visible.
   */
  async sweep(packageName?: string): Promise<{ removed: string[]; retained: string[] }> {
    return this.exclusive(() => this.sweepLocked(packageName));
  }

  private async sweepLocked(
    packageName?: string
  ): Promise<{ removed: string[]; retained: string[] }> {
    const referenced = new Set<string>();
    const usageRoot = join(this.root, 'usage');
    await mkdir(usageRoot, { recursive: true });
    for (const entry of await readdir(usageRoot)) {
      const pin = JSON.parse(await readFile(join(usageRoot, entry, 'pin.json'), 'utf8')) as {
        pid: number;
        directories: string[];
      };
      if (!Number.isSafeInteger(pin.pid) || pin.pid <= 0 || !Array.isArray(pin.directories))
        throw new Error('package_usage_pin_invalid');
      try {
        process.kill(pin.pid, 0);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ESRCH') {
          await rm(join(usageRoot, entry), { recursive: true, force: true });
          continue;
        }
        throw error;
      }
      for (const directory of pin.directories) referenced.add(resolve(directory));
    }
    const publicationsRoot = join(this.root, 'publications');
    let publications: string[];
    try {
      publications = await readdir(publicationsRoot);
    } catch {
      publications = [];
    }
    for (const publication of publications) {
      try {
        const closure = JSON.parse(
          await readFile(join(publicationsRoot, publication, 'closure.json'), 'utf8')
        ) as { packages: { directory: string }[] };
        for (const pkg of closure.packages) referenced.add(resolve(pkg.directory));
      } catch (error) {
        // A publication whose closure cannot be read may still need any of its
        // content; sweeping blind could destroy the only recoverable copy.
        throw new HarnessOperationError(
          {
            code: HarnessErrorCode.recoveryManual,
            phase: 'release',
            reason: `publication ${publication} closure unreadable; sweep aborted: ${sanitizeReason(error)}`,
            retryable: true
          },
          error
        );
      }
    }
    if (packageName === undefined) {
      await rm(join(this.root, 'tmp'), { recursive: true, force: true }).catch(() => {});
      await mkdir(join(this.root, 'tmp'), { recursive: true }).catch(() => {});
    }
    const removed: string[] = [];
    const retained: string[] = [];
    const packagesRoot = join(this.root, 'packages');
    let names: string[];
    try {
      names = await readdir(packagesRoot);
    } catch {
      return { removed, retained };
    }
    for (const name of names) {
      if (packageName !== undefined && name !== encodeName(packageName)) continue;
      const versionsRoot = join(packagesRoot, name);
      for (const version of await readdir(versionsRoot)) {
        for (const digest of await readdir(join(versionsRoot, version))) {
          const dir = resolve(join(versionsRoot, version, digest));
          if (referenced.has(dir)) {
            retained.push(dir);
            continue;
          }
          await rm(dir, { recursive: true, force: true });
          removed.push(dir);
        }
      }
    }
    return { removed, retained };
  }
}

/** Immutable trees are rehashed only when inode/ctime/mtime/size changes. */
async function contentFingerprint(root: string): Promise<string> {
  const hash = createHash('sha256');
  const visit = async (directory: string): Promise<void> => {
    for (const entry of (await readdir(directory, { withFileTypes: true })).sort((a, b) =>
      a.name.localeCompare(b.name)
    )) {
      const path = join(directory, entry.name);
      if (entry.isSymbolicLink()) throw new Error('package_content_symlink');
      const facts = await stat(path, { bigint: true });
      hash.update(
        `${relative(root, path)}:${facts.ino}:${facts.ctimeNs}:${facts.mtimeNs}:${facts.size}\n`
      );
      if (entry.isDirectory()) await visit(path);
    }
  };
  await visit(root);
  return hash.digest('hex');
}

/** Deterministic digest of an extracted tree: sorted relative paths + bytes. */
export async function digestTree(root: string): Promise<string> {
  const hash = createHash('sha256');
  const walk = async (dir: string): Promise<string[]> => {
    const out: string[] = [];
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) out.push(...(await walk(full)));
      else if (entry.isFile()) out.push(relative(root, full));
      else throw new Error('Package content contains an unsupported filesystem entry');
    }
    return out;
  };
  for (const file of (await walk(root)).sort()) {
    if (file === MANIFEST_NAME) continue;
    const name = Buffer.from(file.split(sep).join('/'), 'utf8');
    const bytes = await readFile(join(root, file));
    const frame = Buffer.alloc(16);
    frame.writeBigUInt64BE(BigInt(name.byteLength), 0);
    frame.writeBigUInt64BE(BigInt(bytes.byteLength), 8);
    hash.update(frame).update(name).update(bytes);
  }
  return hash.digest('hex');
}

async function detectNativeAddon(
  root: string
): Promise<PackageDescriptor['nativeAddon'] | undefined> {
  let found = false;
  const walk = async (dir: string): Promise<void> => {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) await walk(full);
      else if (entry.isFile() && entry.name.endsWith('.node')) found = true;
    }
  };
  await walk(root);
  if (!found) return undefined;
  return { os: process.platform, arch: process.arch, abi: String(process.versions.modules) };
}

/** A module the resolver can hand to the controlled Loader. */
export interface ResolvedModule {
  readonly name: string;
  readonly entryUrl: string;
  readonly descriptor: PackageDescriptor;
  /** True when loading requires a process restart to be safe. */
  readonly restartRequired: boolean;
  /** Dev-sourced packages are loadable only in development mode. */
  readonly devOnly: boolean;
}

export interface ModuleResolverOptions {
  /** `release` refuses dev-sourced packages; `development` allows them. */
  readonly mode: 'release' | 'development';
  readonly packageStore?: PackageStore;
  readonly hostPeers?: readonly HostPeerRequirement[];
  readonly expectedPlatform?: string;
  /** Node module ABI the process expects for native addons. */
  readonly expectedAbi?: string;
}

/**
 * The single module authority for one generation: a fixed name → entry URL
 * table over an installed closure. Resolution happens once per
 * generation; the Loader never re-resolves names at execute time.
 */
export class ModuleResolver {
  private readonly table = new Map<string, ResolvedModule>();
  private readonly packageDirectories = new Map<
    string,
    { descriptor: PackageDescriptor; directory: string }
  >();
  private readonly mode: ModuleResolverOptions['mode'];
  private readonly hostPeers: readonly HostPeerRequirement[];
  private readonly expectedPlatform: string;
  private readonly expectedAbi: string;

  constructor(private readonly options: ModuleResolverOptions) {
    this.mode = options.mode;
    this.hostPeers = options.hostPeers ?? harnessHostPeers;
    this.expectedPlatform = options.expectedPlatform ?? `${process.platform}-${process.arch}`;
    this.expectedAbi = options.expectedAbi ?? String(process.versions.modules);
  }

  async retain(): Promise<() => Promise<void>> {
    return this.options.packageStore
      ? this.options.packageStore.retain(this.list().map((module) => module.descriptor))
      : async () => {};
  }

  /**
   * Register one descriptor from the installed closure. Host peers must match
   * the exact required version — a second, incompatible Cordis inside a
   * closure is rejected, never accommodated.
   */
  async add(
    descriptor: PackageDescriptor,
    directory: string,
    subpath = '.'
  ): Promise<ResolvedModule> {
    for (const peer of this.hostPeers) {
      if (descriptor.name !== peer.name) continue;
      if (descriptor.version !== peer.exactVersion)
        throw new HarnessOperationError({
          code: HarnessErrorCode.hostIncompatible,
          phase: 'validate',
          reason: `host peer ${descriptor.name}@${descriptor.version} does not match required ${peer.exactVersion}`,
          retryable: false
        });
    }
    if (descriptor.nativeAddon) {
      const platform = `${descriptor.nativeAddon.os}-${descriptor.nativeAddon.arch}`;
      if (platform !== this.expectedPlatform)
        throw new HarnessOperationError({
          code: HarnessErrorCode.hostIncompatible,
          phase: 'validate',
          reason: `native addon ${descriptor.name} built for ${platform}, running on ${this.expectedPlatform}`,
          retryable: false
        });
      // R07.5: OS/arch match is not enough — a Node ABI break is a binary
      // break; the addon must have been built for this module version.
      if (descriptor.nativeAddon.abi !== this.expectedAbi)
        throw new HarnessOperationError({
          code: HarnessErrorCode.hostIncompatible,
          phase: 'validate',
          reason: `native addon ${descriptor.name} was built for Node ABI ${descriptor.nativeAddon.abi}, running on ABI ${this.expectedAbi}`,
          retryable: false
        });
    }
    if (descriptor.platforms && !descriptor.platforms.includes(this.expectedPlatform))
      throw new HarnessOperationError({
        code: HarnessErrorCode.hostIncompatible,
        phase: 'validate',
        reason: `package ${descriptor.name} does not support ${this.expectedPlatform}`,
        retryable: false
      });
    const devOnly = descriptor.source === 'local-dev';
    if (devOnly && this.mode === 'release')
      throw new HarnessOperationError({
        code: HarnessErrorCode.policyRejected,
        phase: 'validate',
        reason: `development-sourced package ${descriptor.name} cannot load in release mode`,
        retryable: false
      });
    const entryUrl = await resolvePackageEntry(directory, subpath);
    const name = descriptor.name + (subpath === '.' ? '' : subpath.slice(1));
    const resolved: ResolvedModule = {
      name,
      entryUrl,
      descriptor,
      restartRequired: descriptor.nativeAddon !== undefined,
      devOnly
    };
    this.table.set(name, resolved);
    this.packageDirectories.set(descriptor.name, { descriptor, directory });
    return resolved;
  }

  /** Configuration-only Bundles and libraries exporting only subpaths need no root JavaScript entry. */
  async addPackage(descriptor: PackageDescriptor, directory: string): Promise<void> {
    this.packageDirectories.set(descriptor.name, { descriptor, directory });
    const manifest = JSON.parse(await readFile(join(directory, 'package.json'), 'utf8')) as Record<
      string,
      unknown
    >;
    const exports = manifest['exports'];
    const rootExport =
      typeof exports === 'string' ||
      Array.isArray(exports) ||
      (exports &&
        typeof exports === 'object' &&
        (Object.hasOwn(exports, '.') || Object.keys(exports).every((key) => !key.startsWith('.'))));
    if (
      rootExport ||
      (exports === undefined &&
        (manifest['main'] ||
          manifest['module'] ||
          (await stat(join(directory, 'index.js')).then(
            (value) => value.isFile(),
            () => false
          ))))
    )
      await this.add(descriptor, directory);
  }

  async resolve(name: string): Promise<ResolvedModule> {
    const cached = this.table.get(name);
    if (cached) return cached;
    const parts = name.split('/');
    const packageName = name.startsWith('@') ? parts.slice(0, 2).join('/') : parts[0]!;
    const pkg = this.packageDirectories.get(packageName);
    if (!pkg) throw new Error(`Package ${packageName} is outside the fixed module closure`);
    const subpath = name === packageName ? '.' : `.${name.slice(packageName.length)}`;
    return this.add(pkg.descriptor, pkg.directory, subpath);
  }

  async canResolve(name: string): Promise<boolean> {
    try {
      await this.resolve(name);
      return true;
    } catch {
      return false;
    }
  }

  has(name: string): boolean {
    return this.table.has(name);
  }

  /**
   * Names whose loading requires a process restart to be safe (native
   * addons, C03.9). R07.5: change classification consumes these facts —
   * a restart requirement is never fabricated without them.
   */
  restartRequiredModules(): readonly string[] {
    return [...this.table.values()]
      .filter((module) => module.restartRequired)
      .map((module) => module.name);
  }

  get(name: string): ResolvedModule | undefined {
    return this.table.get(name);
  }

  list(): readonly ResolvedModule[] {
    return [...this.table.values()];
  }

  private readonly imports = new Map<string, Promise<unknown>>();

  /**
   * Import a package's entry through Node's real loader. Cached per resolver
   * instance — one generation imports one identity of every package.
   */
  async import(name: string): Promise<unknown> {
    const cached = this.imports.get(name);
    if (cached) return cached;
    const resolved = await this.resolve(name);
    if (!resolved)
      return Promise.reject(
        new HarnessOperationError({
          code: HarnessErrorCode.entryUnresolvable,
          phase: 'resolve',
          reason: `package ${name} is not part of this generation's closure`,
          retryable: false
        })
      );
    const promise = import(resolved.entryUrl).catch((error: unknown) => {
      this.imports.delete(name);
      throw new HarnessOperationError(
        {
          code: HarnessErrorCode.entryUnresolvable,
          phase: 'resolve',
          reason: `failed to import ${name} from ${resolved.entryUrl}: ${sanitizeReason(error)}`,
          retryable: true
        },
        error
      );
    });
    this.imports.set(name, promise);
    return promise;
  }
}

/** Resolve a public package entry from its retained manifest, including subpaths. */
export async function resolvePackageEntry(directory: string, subpath = '.'): Promise<string> {
  const manifest = JSON.parse(await readFile(join(directory, 'package.json'), 'utf8')) as {
    exports?: unknown;
    module?: string;
    main?: string;
  };
  const fail = (reason: string): never => {
    throw new HarnessOperationError({
      code: HarnessErrorCode.entryUnresolvable,
      phase: 'resolve',
      reason,
      retryable: false
    });
  };
  if (subpath !== '.' && !/^\.\/(?:[a-zA-Z0-9_-]+\/)*[a-zA-Z0-9_.-]+$/.test(subpath))
    fail(`invalid package subpath ${subpath}`);
  if (
    subpath
      .split('/')
      .slice(1)
      .some((part) => part === '.' || part === '..' || part === 'node_modules')
  )
    fail(`invalid package subpath ${subpath}`);
  const condition = (value: unknown): string | undefined => {
    if (typeof value === 'string') return value;
    if (value && typeof value === 'object' && !Array.isArray(value)) {
      for (const [key, child] of Object.entries(value)) {
        if (['node', 'import', 'default'].includes(key)) {
          const result = condition(child);
          if (result !== undefined) return result;
        }
      }
    }
    return undefined;
  };
  let target: unknown;
  let replacement: string | undefined;
  const exports = manifest.exports;
  if (
    exports &&
    typeof exports === 'object' &&
    !Array.isArray(exports) &&
    Object.keys(exports).some((key) => key.startsWith('.'))
  ) {
    const entries = exports as Record<string, unknown>;
    if (Object.hasOwn(entries, subpath)) target = entries[subpath];
    else {
      const patterns = Object.keys(entries)
        .filter((key) => key.includes('*'))
        .sort((a, b) => {
          return b.indexOf('*') - a.indexOf('*') || b.length - a.length;
        });
      for (const pattern of patterns) {
        const [prefix, suffix = ''] = pattern.split('*');
        if (
          subpath.startsWith(prefix!) &&
          subpath.endsWith(suffix) &&
          subpath.length >= prefix!.length + suffix.length
        ) {
          replacement = subpath.slice(prefix!.length, subpath.length - suffix.length);
          target = entries[pattern];
          break;
        }
      }
    }
  } else if (subpath === '.') target = exports;
  let candidate = condition(target);
  if (replacement !== undefined && candidate !== undefined)
    candidate = candidate.replaceAll('*', replacement);
  if (candidate === undefined) {
    if (subpath !== '.' || exports !== undefined)
      fail(`package ${basename(directory)} does not export ${subpath}`);
    candidate = manifest.module ?? manifest.main ?? 'index.js';
  } else if (!candidate.startsWith('./')) fail(`invalid package export target ${candidate}`);
  const file = resolve(directory, candidate);
  const inside = relative(resolve(directory), file);
  if (
    isAbsolute(inside) ||
    inside === '..' ||
    inside.startsWith(`..${sep}`) ||
    inside.split(sep).includes('node_modules')
  )
    fail(`package entry escapes its package: ${candidate}`);
  const info = await stat(file).catch(() => undefined);
  if (!info?.isFile()) fail(`package entry ${basename(directory)}/${candidate} does not exist`);
  return pathToFileURL(file).href;
}

/**
 * Build the FULL dependency closure over descriptors using the store's
 * installed content: roots and every graph-level transitive
 * dependency must resolve to installed content by exact identity. A
 * dependency edge satisfied inside a package's own bundled `node_modules`
 * stays nested (never joins the graph — Node isolates those trees); an edge
 * with no nested copy and no installed package refuses BEFORE the candidate
 * is visible, never silently completed from environment `node_modules`.
 * Graph-level name collisions at differing identities refuse; host peers
 * must stay single-version across the whole graph.
 */
export async function buildClosure(
  store: PackageStore,
  roots: readonly PackageDescriptor[]
): Promise<PackageDescriptor[]> {
  const out: PackageDescriptor[] = [];
  const seen = new Map<string, PackageDescriptor>();
  const queue: PackageDescriptor[] = [...roots];
  while (queue.length > 0) {
    const descriptor = queue.shift()!;
    if (!(await store.hasContent(descriptor)))
      throw new HarnessOperationError({
        code: HarnessErrorCode.dependencyMissing,
        phase: 'validate',
        reason: `package ${descriptor.name}@${descriptor.version} content is not installed`,
        retryable: false
      });
    const existing = seen.get(descriptor.name);
    if (existing) {
      if (
        existing.version !== descriptor.version ||
        existing.contentDigest !== descriptor.contentDigest
      )
        throw new HarnessOperationError({
          code: HarnessErrorCode.dependencyConflict,
          phase: 'validate',
          reason: `package ${descriptor.name} is required at two identities in one closure: ${existing.version}(${existing.contentDigest.slice(0, 12)}) and ${descriptor.version}(${descriptor.contentDigest.slice(0, 12)})`,
          retryable: false
        });
      continue;
    }
    seen.set(descriptor.name, descriptor);
    out.push(descriptor);
    // Traverse the CONTENT manifest's frozen dependency map — not the
    // caller's summary — so transitive edges cannot hide.
    const manifest = await store.contentManifest(descriptor);
    const inspect = async (directory: string): Promise<void> => {
      for (const entry of await readdir(directory, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        const child = join(directory, entry.name);
        if (entry.name === 'node_modules')
          for (const peer of harnessHostPeers)
            if (
              await stat(join(child, ...peer.name.split('/'), 'package.json')).then(
                () => true,
                () => false
              )
            )
              throw new Error(`package ${descriptor.name} bundles host peer ${peer.name}`);
        await inspect(child);
      }
    };
    await inspect(store.contentDir(descriptor));
    for (const [name, version] of Object.entries(manifest.dependencies ?? {})) {
      if (await store.hasNestedDependency(descriptor, name)) {
        if (harnessHostPeers.some((peer) => peer.name === name))
          throw new HarnessOperationError({
            code: HarnessErrorCode.dependencyConflict,
            phase: 'validate',
            reason: `package ${descriptor.name} bundles host peer ${name}`,
            retryable: false
          });
        continue;
      }
      if (!/^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/.test(version))
        throw new HarnessOperationError({
          code: HarnessErrorCode.dependencyMissing,
          phase: 'validate',
          reason: `dependency ${name}@${version} of ${descriptor.name} carries a version range; the platform dependency lock must pre-resolve it to an exact installed version`,
          retryable: false
        });
      const resolved = await store.findDependencyContent(name, version);
      if (!resolved)
        throw new HarnessOperationError({
          code: HarnessErrorCode.dependencyMissing,
          phase: 'validate',
          reason: `transitive dependency ${name}@${version} of ${descriptor.name} is neither bundled in its tree nor installed in the package store`,
          retryable: false
        });
      queue.push(resolved);
    }
  }
  const hostPeerNames = new Set(harnessHostPeers.map((peer) => peer.name));
  const versions = new Map<string, Set<string>>();
  for (const descriptor of out) {
    if (!hostPeerNames.has(descriptor.name)) continue;
    const set = versions.get(descriptor.name) ?? new Set<string>();
    set.add(descriptor.version);
    versions.set(descriptor.name, set);
  }
  for (const [name, set] of versions) {
    if (set.size > 1)
      throw new HarnessOperationError({
        code: HarnessErrorCode.dependencyConflict,
        phase: 'validate',
        reason: `host peer ${name} appears at multiple versions in one closure: ${[...set].join(', ')}`,
        retryable: false
      });
  }
  return out;
}
