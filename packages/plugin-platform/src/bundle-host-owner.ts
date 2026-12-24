import { createHash } from 'node:crypto';
import type { Plugin } from '@keeco/cordis';
import { parsePluginPackageMetadata } from '@keeco/contracts';
import {
  PackageStore,
  loadPackageProfileLayers,
  compileNativeProfile,
  preparePackageRuntime,
  sealPortablePackage,
  type RuntimeHostPeer,
  type HarnessGeneration,
  type GenerationSpec,
  type ModuleResolver,
  type EntryOptions
} from '@keeco/harness';
import type { StandardPluginService } from './standard-service.js';
import {
  StandardPluginError,
  type StandardRevision,
  type StandardResourceContext,
  type StandardResourceOwner
} from './standard-types.js';

/** The existing process bootstrap remains the only generation/Loader owner. */
export interface BundleHost {
  readonly ownerId: string;
  mount(request: {
    role: 'api';
    ownerId: string;
    publicationId: string;
    installationId: string;
    entries: readonly EntryOptions[];
    moduleResolver: ModuleResolver;
    spec?: Pick<GenerationSpec, 'hostServices' | 'bundleContracts'>;
  }): Promise<HarnessGeneration>;
  installationGeneration(installationId: string): HarnessGeneration | undefined;
  releaseInstallation(
    installationId: string
  ): Promise<{ released: boolean; errors: readonly string[] } | null>;
  releaseGeneration(id: string): Promise<{ released: boolean; errors: readonly string[] } | null>;
  snapshot(): readonly { id: string; publicationId: string }[];
}

export class BundleHostOwner implements StandardResourceOwner {
  private readonly owned = new Map<
    string,
    {
      context: StandardResourceContext;
      publicationId: string;
      runtime: Awaited<ReturnType<typeof preparePackageRuntime>>;
      generation?: HarnessGeneration;
    }
  >();
  private readonly fenced = new Set<string>();
  private closed = false;
  constructor(
    private readonly options: {
      host: BundleHost;
      store: PackageStore;
      runtimeRoot: string;
      hostPeers: readonly RuntimeHostPeer[];
      hostRole?: string;
      service(): StandardPluginService;
      services?(
        context: StandardResourceContext,
        request: Parameters<BundleHost['mount']>[0],
        browserReads?: Uint8Array,
        files?: readonly { path: string; bytes: Uint8Array }[],
        browserKind?: 'read' | 'page'
      ): readonly Plugin[] | Promise<readonly Plugin[]>;
      read(context: StandardResourceContext, artifactId: string): Promise<Uint8Array>;
    }
  ) {}

  private async current(context: StandardResourceContext) {
    await this.options.service().admitBundle(context);
    if (this.closed || this.fenced.has(context.acquisitionKey))
      throw new StandardPluginError('cas_conflict', 'Bundle activation was superseded');
  }

  async acquire(context: StandardResourceContext) {
    await this.current(context);
    const existing = this.owned.get(context.acquisitionKey);
    if (existing?.generation)
      return { resourceId: existing.generation.id, acquisitionKey: context.acquisitionKey };
    if (existing) throw new Error('Native cleanup must finish before reactivation');
    if (context.component.kind !== 'bundle-host')
      throw new Error('Expected a Bundle host contribution');
    const files: { path: string; bytes: Uint8Array }[] = [];
    for (const asset of context.assets) {
      const bytes = await this.options.read(context, asset.artifactId);
      if (
        bytes.byteLength !== asset.sizeBytes ||
        `sha256:${createHash('sha256').update(bytes).digest('hex')}` !== asset.digest
      )
        throw new Error('Native artifact bytes changed');
      files.push({ path: asset.path, bytes });
    }
    const manifestBytes = files.find((file) => file.path === 'package.json')?.bytes;
    if (!manifestBytes) throw new Error('Bundle package.json is missing');
    const manifest = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(manifestBytes));
    const metadata = parsePluginPackageMetadata(manifest);
    if (metadata.format !== 'keeco' || !metadata.name || !metadata.version)
      throw new Error('An adapted KeeCo Bundle is required');
    const store = this.options.store.forBundleEntry(metadata.packageKey!, context.packageId);
    const installed = await sealPortablePackage({
      store,
      files: files.map((file) => ({ path: file.path, content: file.bytes })),
      approval: {
        kind: 'approved-archive',
        approvedBy: context.actor.subjectId,
        approvedAt: new Date().toISOString()
      },
      hostPeers: this.options.hostPeers
    });
    const runtime = await preparePackageRuntime({
      store,
      roots: [installed.descriptor],
      runtimeRoot: this.options.runtimeRoot,
      hostPeers: this.options.hostPeers
    });
    const publicationId = `sha256:${createHash('sha256')
      .update(JSON.stringify([context.acquisitionKey, context.revisionDigest]))
      .digest('hex')}`;
    const owned: {
      context: StandardResourceContext;
      publicationId: string;
      runtime: typeof runtime;
      generation?: HarnessGeneration;
    } = { context, runtime, publicationId };
    this.owned.set(context.acquisitionKey, owned);
    try {
      const layers = await loadPackageProfileLayers(
        installed,
        runtime.packages.map((descriptor) => ({
          descriptor,
          directory: store.contentDir(descriptor)
        })),
        this.options.hostRole ? { hostRole: this.options.hostRole } : {}
      );
      const compiled = await compileNativeProfile(layers, {
        resolveModule: (entry) => runtime.resolver.canResolve(entry.name)
      });
      if (compiled.diagnostics.some((finding) => finding.severity === 'error'))
        throw new Error('Bundle Profile failed validation');
      if (runtime.resolver.restartRequiredModules().length)
        throw new Error('Native addons require a separate host restart plan');
      await this.current(context);
      const request: Parameters<BundleHost['mount']>[0] = {
        role: 'api',
        ownerId: this.options.host.ownerId,
        installationId: context.installationId,
        publicationId,
        entries: compiled.entries,
        moduleResolver: runtime.resolver
      };
      const catalog =
        metadata.runtime?.bundle?.browserReads ?? metadata.runtime?.bundle?.browserPages;
      const browserReads = catalog ? files.find((file) => file.path === catalog)?.bytes : undefined;
      if (catalog && !browserReads) throw Error('Declared browser catalog is missing');
      const browserKind = metadata.runtime?.bundle?.browserPages ? 'page' : 'read';
      owned.generation = await this.options.host.mount({
        ...request,
        spec: {
          ...(compiled.bundleContracts ? { bundleContracts: compiled.bundleContracts } : {}),
          ...(this.options.services
            ? {
                hostServices: await this.options.services(
                  context,
                  request,
                  browserReads,
                  files,
                  browserKind
                )
              }
            : {})
        }
      });
      await this.current(context);
      return { resourceId: owned.generation.id, acquisitionKey: context.acquisitionKey };
    } catch (error) {
      await this.release(context);
      throw error;
    }
  }

  async release(context: StandardResourceContext) {
    this.fenced.add(context.acquisitionKey);
    const owned = this.owned.get(context.acquisitionKey);
    if (!owned) return;
    const released = owned.generation
      ? await this.options.host.releaseGeneration(owned.generation.id)
      : null;
    if (released && !released.released)
      throw new Error('Native generation has unfinished resources');
    for (const residue of this.options.host
      .snapshot()
      .filter((entry) => entry.publicationId === owned.publicationId)) {
      const result = await this.options.host.releaseGeneration(residue.id);
      if (result && !result.released) throw new Error('Native preparation cleanup is unfinished');
    }
    await owned.runtime.dispose();
    this.owned.delete(context.acquisitionKey);
  }

  async deleteLocalPackageFiles(revisions: readonly StandardRevision[]) {
    for (const release of revisions) {
      if (!release.components.some((part) => part.kind === 'bundle-host')) continue;
      const metadata = parsePluginPackageMetadata(release.originalManifest);
      const key = metadata.packageKey ?? release.packageKey;
      const removed = await this.options.store.forBundleEntry(key, release.packageId).sweep();
      if (removed.retained.length) throw new Error('Local package remains in use');
      if (metadata.runtime?.bundle?.entry) await this.options.store.forBundleEntry(key).sweep();
      else if (metadata.name) await this.options.store.sweep(metadata.name);
    }
  }

  capabilityReady(installationId: string, resourceId: string): boolean {
    return (
      this.options.host.installationGeneration(installationId)?.id === resourceId &&
      this.isReady(installationId)
    );
  }

  isReady(installationId: string): boolean {
    const generation = this.options.host.installationGeneration(installationId);
    return (
      !this.closed &&
      !!generation &&
      generation.state === 'active' &&
      !generation.healthIssues().length &&
      [...this.owned.values()].some(
        (entry) =>
          entry.context.installationId === installationId &&
          entry.generation === generation &&
          !this.fenced.has(entry.context.acquisitionKey)
      )
    );
  }

  async close() {
    this.closed = true;
    const results = await Promise.allSettled(
      [...this.owned.values()].map((entry) => this.release(entry.context))
    );
    const failed = results.filter((result) => result.status === 'rejected');
    if (failed.length)
      throw new AggregateError(
        failed.map((result) => result.reason),
        'Native Bundle shutdown failed'
      );
  }
}
