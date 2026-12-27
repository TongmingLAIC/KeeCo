import { compare, prerelease } from 'semver';
import { PluginPlatformError } from './types.js';
import type { PluginDependency, PluginPackageRecord } from './types.js';

/**
 * Dependency locking: DFS over the tenant catalog with a `visiting`
 * set — cycles, missing packages and same-key version conflicts are all
 * install blockers, mirroring the legacy lockDependencies semantics. The
 * result is a deterministic post-order install sequence (dependencies
 * first), so activation can rely on everything below being present.
 */

export interface DependencyLockEntry {
  readonly packageId: string;
  readonly sourceNamespace: string;
  readonly packageKey: string;
  readonly version: string;
  readonly digest: string;
  readonly installOrder: number;
}

export interface DependencyLock {
  readonly entries: DependencyLockEntry[];
}

interface CatalogView {
  findPackageVersion(
    tenantId: string,
    sourceNamespace: string,
    packageKey: string,
    version: string
  ): Promise<PluginPackageRecord | undefined>;
  /** Newest available version of a key, for version-less dependencies. */
  listPackages(tenantId: string): Promise<PluginPackageRecord[]>;
}

async function resolveDependency(
  catalog: CatalogView,
  tenantId: string,
  dependency: PluginDependency
): Promise<PluginPackageRecord | undefined> {
  if (dependency.version !== undefined) {
    return catalog.findPackageVersion(
      tenantId,
      dependency.sourceNamespace,
      dependency.packageKey,
      dependency.version
    );
  }
  const candidates = (await catalog.listPackages(tenantId)).filter(
    (pkg) =>
      pkg.sourceNamespace === dependency.sourceNamespace &&
      pkg.packageKey === dependency.packageKey &&
      pkg.status === 'available'
  );
  // An unpinned dependency should not silently start using a preview release.
  const stable = candidates.filter((pkg) => prerelease(pkg.version) === null);
  return (stable.length ? stable : candidates).sort(
    (a, b) =>
      compare(b.version, a.version) ||
      b.version.localeCompare(a.version) ||
      b.digest.localeCompare(a.digest)
  )[0];
}

export async function lockDependencies(
  catalog: CatalogView,
  tenantId: string,
  root: PluginPackageRecord
): Promise<DependencyLock> {
  const entries: DependencyLockEntry[] = [];
  const visiting = new Set<string>();
  const locked = new Map<string, string>(); // "ns/key" → version

  const visit = async (pkg: PluginPackageRecord): Promise<void> => {
    const coord = `${pkg.sourceNamespace}/${pkg.packageKey}`;
    if (visiting.has(coord)) {
      throw new PluginPlatformError(
        'plugin_dependency_cycle',
        `存在循环依赖：${coord}@${pkg.version}`
      );
    }
    const priorVersion = locked.get(coord);
    if (priorVersion !== undefined) {
      if (priorVersion !== pkg.version) {
        throw new PluginPlatformError(
          'plugin_dependency_conflict',
          `${coord} 同时被要求为 ${priorVersion} 和 ${pkg.version}`
        );
      }
      return; // already locked at the same version
    }
    visiting.add(coord);
    for (const dependency of pkg.dependencies) {
      const resolved = await resolveDependency(catalog, tenantId, dependency);
      if (!resolved || resolved.status !== 'available') {
        if (dependency.optional) continue;
        throw new PluginPlatformError(
          'plugin_dependency_missing',
          `依赖 ${dependency.sourceNamespace}/${dependency.packageKey}` +
            `${dependency.version ? `@${dependency.version}` : ''} 不可用`
        );
      }
      await visit(resolved);
    }
    visiting.delete(coord);
    locked.set(coord, pkg.version);
    entries.push({
      packageId: pkg.id,
      sourceNamespace: pkg.sourceNamespace,
      packageKey: pkg.packageKey,
      version: pkg.version,
      digest: pkg.digest,
      installOrder: entries.length
    });
  };

  await visit(root);
  return { entries };
}
