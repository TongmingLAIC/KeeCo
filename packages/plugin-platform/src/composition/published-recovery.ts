/**
 * Archive-backed recovery of published compositions.
 *
 * A publication's pins address retained bytes in the artifact plane, not the
 * current deployment's compiled-in modules. This loader verifies those bytes
 * against their pins, installs them into the digest-addressed harness package
 * store, and imports each mounted module from the INSTALLED copy through a
 * per-publication `node_modules` stage: the plugin objects a Worker mounts are
 * the pinned bytes, never the current process's copies. Replacing the local
 * source tree leaves old publications recoverable; a missing package, digest
 * drift, version drift, or an unpinned first-party dependency refuses — the
 * current version is never silently substituted for a pinned one.
 *
 * Resolution model (explicit, not ambient):
 * - `@keeco/*` edges resolve to the staged archived copy of the pinned
 *   package. An edge whose package is not pinned refuses.
 * - Everything else (Cordis peers, ambient libraries) resolves to the HOST's
 *   single installed instance via a symlink, with the archived manifest's
 *   declared version checked against the host — host peers stay
 *   single-instance by DSH host contract, and a drifted ambient version is an
 *   incompatibility, not something to paper over.
 */

import { createHash, randomUUID } from 'node:crypto';
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import {
  cp,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rename,
  rm,
  symlink,
  writeFile
} from 'node:fs/promises';
import { createRequire } from 'node:module';
import { hostname } from 'node:os';
import { dirname, join } from 'node:path';
import { ModuleResolver, PackageStore, resolvePackageEntry } from '@keeco/harness';
import { directoryLinkType, linkSetupGuidance } from '../platform-links.js';
import {
  decodeCodeArchive,
  deploymentPinPackages,
  isCodeArchive,
  packageNameOf,
  stripCodeArchivePackage
} from './trusted-code.js';
import type { CompositionArtifactPin } from './bundle.js';

/** Retained-bytes source: the artifact plane both roles already verify against. */
export interface ArchivedCodeSource {
  open(
    tenantId: string,
    artifactId: string
  ): Promise<{
    record: { digest: string | null; sizeBytes: number };
    stream: AsyncIterable<Uint8Array>;
  }>;
}

export interface PublishedCodeRecoveryOptions {
  readonly source: ArchivedCodeSource;
  readonly packageStore: PackageStore;
  readonly pins: readonly CompositionArtifactPin[];
  readonly publicationId: string;
  /** Directory the per-publication import stages live under. */
  readonly recoveryRoot: string;
  /**
   * Resolve a host-provided dependency to its installed package directory.
   * Defaults to the copy the running deployment's own `dependent` loads.
   */
  readonly resolveHostPackage?: (name: string, dependent: string) => Promise<string>;
}

/** One staged package: verified bytes, installed content, stage presence. */
interface StagedPackage {
  readonly packageName: string;
  readonly version: string;
  readonly digest: string;
  readonly contentDigest: string;
  readonly contentDir: string;
  readonly dependencies: Readonly<Record<string, string>>;
}

/**
 * Stage directory names must be URL-decode-STABLE. The import path travels
 * through loaders that may percent-decode it — vitest's module evaluator
 * decodes a `file://` specifier all the way to a bare path, so a name like
 * `sha256%3a…` becomes `sha256:…`, a directory that does not exist. A name
 * with no percent escapes decodes to itself under any number of passes, so
 * each non-filename-safe character escapes as `-z<hex>-` instead.
 */
function encodeSegment(name: string): string {
  return name.replace(/[^a-zA-Z0-9._-]/g, (ch) => `-z${ch.charCodeAt(0).toString(16)}-`);
}

const STAGE_OWNER = 'owner.json';

function processGone(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ESRCH';
  }
}

/**
 * Removes the stages of processes that have ended. A stage is imported from
 * for as long as its process lives, so only a stage whose owner ran on this
 * machine and is gone is removed; one without an owner record is left alone.
 */
async function removeAbandonedStages(recoveryRoot: string): Promise<void> {
  for (const name of await readdir(recoveryRoot).catch(() => [])) {
    const stage = join(recoveryRoot, name);
    try {
      const owner = JSON.parse(await readFile(join(stage, STAGE_OWNER), 'utf8')) as {
        host?: unknown;
        pid?: unknown;
      };
      if (
        owner.host === hostname() &&
        Number.isSafeInteger(owner.pid) &&
        owner.pid !== process.pid &&
        processGone(owner.pid as number)
      )
        await rm(stage, { recursive: true, force: true });
    } catch {
      // Not a stage this process may judge.
    }
  }
}

const EXACT_VERSION = /^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/;

/** npm aliases still pin one exact host package; ranges and first-party aliases are refused. */
function exactDependency(name: string, declared: string): { name: string; version: string } | null {
  if (EXACT_VERSION.test(declared)) return { name, version: declared };
  // Both published manifests identify the same reviewed host build. Never resolve a path
  // from a publication: stage only the installed alias with this exact identity.
  if (
    name === 'zod-a2ui' &&
    (declared === 'file:../../vendor/zod-3.25.76-keeco.1' ||
      declared === 'file:../../vendor/zod-3.25.76-keeco.1.tgz')
  )
    return { name: 'zod', version: '3.25.76-keeco.1' };
  const alias = /^npm:((?:@[a-z0-9._-]+\/)?[a-z0-9._-]+)@(.+)$/.exec(declared);
  if (
    !alias ||
    name.startsWith('@keeco/') ||
    alias[1]!.startsWith('@keeco/') ||
    !EXACT_VERSION.test(alias[2]!)
  )
    return null;
  return { name: alias[1]!, version: alias[2]! };
}

/**
 * Recovery loader for ONE publication. `stage()` verifies and installs every
 * loadable pin and builds the import stage; `importModule` then returns the
 * archived module namespace a role mounts plugins from.
 */
export class PublishedCodeRecovery {
  private readonly staged = new Map<string, StagedPackage>();
  private readonly pinByName = new Map<string, CompositionArtifactPin>();
  private readonly unstageable = new Set<string>();
  private readonly modules = new Map<string, Promise<Record<string, unknown>>>();
  private stageDir: string | null = null;

  constructor(private readonly options: PublishedCodeRecoveryOptions) {
    for (const pin of options.pins) this.pinByName.set(pin.name, pin);
  }

  /** Pins this loader stages (first-party packages, not deployment bundles). */
  private get loadablePins(): CompositionArtifactPin[] {
    return this.options.pins.filter((pin) => {
      const packageName = packageNameOf(pin.name);
      return packageName.startsWith('@keeco/') && !deploymentPinPackages.has(packageName);
    });
  }

  private get resolveHostPackage(): (name: string, dependent: string) => Promise<string> {
    return (
      this.options.resolveHostPackage ??
      ((name, dependent) => Promise.resolve(hostPackageDirectory(name, dependent)))
    );
  }

  /**
   * Verify, install, and stage every loadable pin. Idempotent: an existing
   * stage marker for the same publication and pin identities is reused.
   */
  async stage(): Promise<void> {
    if (this.stageDir) return;
    const stageRoot = join(
      this.options.recoveryRoot,
      `${encodeSegment(this.options.publicationId)}-${randomUUID()}`
    );
    const marker = {
      publicationId: this.options.publicationId,
      pins: [...this.pinByName.values()]
        .map((pin) => ({ name: pin.name, digest: pin.digest }))
        .sort((a, b) => a.name.localeCompare(b.name))
    };
    const markerText = JSON.stringify(marker, undefined, 2) + '\n';
    // Recovery re-verifies archived bytes and rebuilds the stage on every process start.
    // A matching marker alone cannot attest the code files next to it.
    await this.buildStage(stageRoot, markerText);
    this.stageDir = stageRoot;
    // Closure check over the STAGED set only: every first-party edge of every
    // staged package must itself be staged, or the publication was pinned
    // without its full first-party closure (R07.4: refuse, never resolve the
    // edge against the current deployment).
    for (const staged of this.staged.values()) {
      for (const [dependency] of Object.entries(staged.dependencies)) {
        if (!dependency.startsWith('@keeco/')) continue;
        const dependencyPackage = packageNameOf(dependency);
        if (deploymentPinPackages.has(dependencyPackage)) continue;
        if (!this.staged.has(dependencyPackage))
          throw new Error(
            `Publication ${this.options.publicationId} is missing pinned first-party package ${dependencyPackage} required by ${staged.packageName}; re-stage the publication with its full closure`
          );
      }
    }
  }

  private async buildStage(stageRoot: string, markerText: string): Promise<void> {
    await mkdir(this.options.recoveryRoot, { recursive: true });
    await removeAbandonedStages(this.options.recoveryRoot);
    const building = await mkdtemp(join(this.options.recoveryRoot, '.stage-'));
    try {
      await writeFile(
        join(building, STAGE_OWNER),
        JSON.stringify({ host: hostname(), pid: process.pid })
      );
      const nodeModules = join(building, 'node_modules');
      const ambient = new Map<string, { version: string; dependent: string }>();
      for (const pin of this.loadablePins) {
        const packageName = packageNameOf(pin.name);
        if (this.staged.has(packageName)) {
          const existing = this.staged.get(packageName)!;
          if (existing.digest !== pin.digest)
            throw new Error(
              `Publication ${this.options.publicationId} pins ${packageName} at two digests (${existing.digest.slice(0, 18)}, ${pin.digest.slice(0, 18)}); the closure is inconsistent`
            );
          continue;
        }
        const bytes = await this.readVerified(pin);
        if (!isCodeArchive(bytes)) {
          // Legacy single-file pin: digest-verified but carrying no manifest,
          // so its dependency edges are invisible to closure staging — it can
          // be verified, never mounted from archive. Publications staged under
          // the full-closure discipline no longer produce these.
          this.unstageable.add(packageName);
          continue;
        }
        const stripped = stripCodeArchivePackage(decodeCodeArchive(bytes));
        const { version, dependencies } = packageManifestFacts(stripped.manifest, packageName, pin);
        const installed = await this.options.packageStore.install(
          {
            name: packageName,
            version,
            source: 'builtin',
            approval: {
              kind: 'builtin',
              approvedBy: 'composition-recovery',
              approvedAt: new Date().toISOString()
            },
            dependencies
          },
          {
            entries: (async function* () {
              for (const file of stripped.files) {
                yield {
                  path: file.path,
                  kind: 'file' as const,
                  size: file.bytes.byteLength,
                  bytes: file.bytes
                };
              }
            })()
          }
        );
        this.staged.set(packageName, {
          packageName,
          version: installed.descriptor.version,
          digest: pin.digest,
          contentDigest: installed.descriptor.contentDigest,
          contentDir: installed.directory,
          dependencies
        });
        await cp(installed.directory, join(nodeModules, ...packageName.split('/')), {
          recursive: true,
          force: true
        });
        for (const [dependency, version] of Object.entries(dependencies)) {
          if (dependency.startsWith('@keeco/')) continue;
          const previous = ambient.get(dependency)?.version;
          if (previous !== undefined && previous !== version)
            throw new Error(
              `Publication declares incompatible host dependencies ${dependency}@${previous} and ${version}`
            );
          ambient.set(dependency, { version, dependent: packageName });
        }
      }
      for (const [dependency, { version: declared, dependent }] of ambient) {
        const hostDir = await this.resolveHostPackage(dependency, dependent);
        const hostManifest = JSON.parse(await readFile(join(hostDir, 'package.json'), 'utf8')) as {
          name?: unknown;
          version?: unknown;
        };
        const expected = exactDependency(dependency, declared)!;
        if (hostManifest.name !== expected.name || hostManifest.version !== expected.version)
          throw new Error(
            `Host provides ${dependency}@${String(hostManifest.version)}; the publication pins bytes built against ${declared}. The host instance is incompatible — refuse rather than substitute.`
          );
        const link = join(nodeModules, ...dependency.split('/'));
        await mkdir(dirname(link), { recursive: true });
        try {
          // Junctions need no privilege on Windows; staging the app's own
          // recovery tree must never require one from the user.
          await symlink(hostDir, link, directoryLinkType());
        } catch (error) {
          const guidance = linkSetupGuidance(error, directoryLinkType());
          if (!guidance) throw error;
          throw new Error(`宿主依赖链接创建失败：${guidance}`, { cause: error });
        }
      }
      await writeFile(join(building, 'stage.json'), markerText, 'utf8');
      try {
        await rename(building, stageRoot);
      } catch (error) {
        // Another process staged the same publication concurrently; its
        // marker is byte-identical (same pins), so reuse it. A leftover
        // partial directory (no marker) is replaced, never trusted.
        if (!existsSync(join(stageRoot, 'stage.json'))) {
          await rm(stageRoot, { recursive: true, force: true });
          try {
            await rename(building, stageRoot);
          } catch {
            if (!existsSync(join(stageRoot, 'stage.json'))) throw error;
            await rm(building, { recursive: true, force: true });
          }
          return;
        }
        await rm(building, { recursive: true, force: true });
      }
    } catch (error) {
      await rm(building, { recursive: true, force: true }).catch(() => undefined);
      throw error;
    }
  }

  /** Read one pin's retained bytes, verifying the digest over the stream. */
  private async readVerified(pin: CompositionArtifactPin): Promise<Buffer> {
    const { record, stream } = await this.options.source.open(pin.tenantId, pin.artifactId);
    const hash = createHash('sha256');
    const chunks: Buffer[] = [];
    for await (const chunk of stream) {
      hash.update(chunk);
      chunks.push(Buffer.from(chunk));
    }
    const bytes = Buffer.concat(chunks);
    if (record.digest !== null && record.digest !== pin.digest)
      throw new Error(`Executable artifact ${pin.name} drifted`);
    if (`sha256:${hash.digest('hex')}` !== pin.digest || bytes.byteLength !== record.sizeBytes)
      throw new Error(`Executable artifact ${pin.name} bytes changed`);
    return bytes;
  }

  /**
   * Import one staged package's entry module — the archived bytes, through
   * Node's real loader, from the publication's own stage. Cached per loader:
   * one publication imports one identity of every package.
   */
  importModule(name: string): Promise<Record<string, unknown>> {
    const cached = this.modules.get(name);
    if (cached) return cached;
    const packageName = packageNameOf(name);
    const staged = this.staged.get(packageName);
    if (!staged) {
      const reason = this.unstageable.has(packageName)
        ? `${name} is a legacy raw-file pin without a package manifest; re-stage the publication under the full-closure discipline`
        : `${name} is not a staged first-party package of this publication`;
      return Promise.reject(new Error(`Cannot load ${name} from the published archive: ${reason}`));
    }
    if (!this.stageDir) throw new Error('Published code recovery has not been staged');
    const promise = (async () => {
      const entryUrl = await resolvePackageEntry(
        join(this.stageDir!, 'node_modules', ...packageName.split('/')),
        name === packageName ? '.' : `.${name.slice(packageName.length)}`
      );
      // The specifier is computed at runtime from the digest-named stage
      // directory; bundler/evaluator transforms must leave it alone. The
      // directory name is decode-stable (encodeSegment), so loaders that
      // decode the URL still resolve the same on-disk path.
      return (await import(/* @vite-ignore */ entryUrl)) as Record<string, unknown>;
    })();
    this.modules.set(name, promise);
    return promise;
  }

  /** Whether a pin name has verified, installed, staged bytes. */
  isStaged(name: string): boolean {
    return this.staged.has(packageNameOf(name));
  }

  /**
   * A harness module resolver over the STAGED closure: the same
   * installed, digest-addressed content a role imports modules from, exposed
   * through the resolver a mounted generation resolves entry names with. The
   * table holds only this publication's pinned first-party packages; ambient
   * host peers stay single-instance on the host by construction, so no staged
   * descriptor can collide with a host-peer version check.
   */
  async moduleResolver(options?: { mode?: 'release' | 'development' }): Promise<ModuleResolver> {
    if (!this.stageDir) throw new Error('Published code recovery has not been staged');
    const resolver = new ModuleResolver({ mode: options?.mode ?? 'release' });
    for (const staged of this.staged.values()) {
      await resolver.add(
        {
          name: staged.packageName,
          version: staged.version,
          source: 'builtin',
          contentDigest: staged.contentDigest,
          dependencies: staged.dependencies
        },
        staged.contentDir
      );
    }
    return resolver;
  }

  /** The pin record behind a name (digest/version facts for verification). */
  pinOf(name: string): CompositionArtifactPin | undefined {
    return this.pinByName.get(name);
  }

  /** Re-stream a pin's retained artifact bytes (verification input). */
  async *readCode(name: string): AsyncGenerator<Uint8Array> {
    const pin = this.pinByName.get(name);
    if (!pin) throw new Error(`No pinned artifact for ${name} in this publication`);
    const { stream } = await this.options.source.open(pin.tenantId, pin.artifactId);
    for await (const chunk of stream) yield chunk;
  }
}

/** Validate an archived package.json's identity and dependency facts. */
function packageManifestFacts(
  manifest: { name?: unknown; version?: unknown; dependencies?: unknown },
  packageName: string,
  pin: CompositionArtifactPin
): {
  version: string;
  dependencies: Readonly<Record<string, string>>;
} {
  if (manifest.name !== packageName)
    throw new Error(
      `Pinned artifact ${pin.name} holds package ${String(manifest.name)}, not ${packageName}`
    );
  if (typeof manifest.version !== 'string' || manifest.version !== pin.version)
    throw new Error(
      `Pinned artifact ${pin.name} declares version ${String(manifest.version)}; the pin says ${pin.version}`
    );
  const dependencies: Record<string, string> = {};
  if (manifest.dependencies !== undefined && manifest.dependencies !== null) {
    if (typeof manifest.dependencies !== 'object' || Array.isArray(manifest.dependencies))
      throw new Error(`Pinned package ${packageName} has an invalid dependency map`);
    for (const [dependency, version] of Object.entries(
      manifest.dependencies as Record<string, unknown>
    )) {
      if (typeof version !== 'string' || !exactDependency(dependency, version))
        throw new Error(
          `Pinned package ${packageName} declares ${dependency}@${String(version)}; a recovery closure requires exact versions`
        );
      dependencies[dependency] = version;
    }
  }
  return { version: manifest.version, dependencies };
}

/** Locate the copy of a host dependency that the deployment's `dependent` itself loads. */
function hostPackageDirectory(name: string, dependent: string): string {
  const host = createRequire(import.meta.url);
  // Found by directory: an export map need not list package.json.
  const installed = host.resolve
    .paths(dependent)
    ?.map((directory) => join(directory, dependent, 'package.json'))
    .find((manifest) => existsSync(manifest));
  const require = installed ? createRequire(realpathSync(installed)) : host;
  let entry: string;
  try {
    entry = require.resolve(`${name}/package.json`);
  } catch {
    entry = require.resolve(name);
  }
  let dir = dirname(entry);
  for (;;) {
    const manifest = join(dir, 'package.json');
    // CommonJS/ESM format markers inside a package may contain only "type".
    if (existsSync(manifest) && JSON.parse(readFileSync(manifest, 'utf8')).name) return dir;
    const parent = dirname(dir);
    if (parent === dir)
      throw new Error(`Host dependency ${name} has no package directory; it cannot be staged`);
    dir = parent;
  }
}
