import { canonicalPluginContract, releasePluginDeclaration } from '@keeco/contracts';
import type { StandardRevision } from '@keeco/plugin-platform/portable';
import type { HostBundle } from './host-bundle.js';

type NativeRevision = Pick<
  StandardRevision,
  'packageKey' | 'digest' | 'assets' | 'originalManifest' | 'components'
>;

function withoutClient(value: unknown) {
  if (!value || typeof value !== 'object') return value;
  const { client: _client, ...runtime } = value as Record<string, unknown>;
  return runtime;
}

function nativeContract(release: Pick<NativeRevision, 'originalManifest' | 'components'>) {
  const { name, type, main, exports, keeco, dependencies, peerDependencies } =
    release.originalManifest;
  const { './client': _client, ...entries } = (exports ?? {}) as Record<string, unknown>;
  const declaration = releasePluginDeclaration(release);
  const host = release.components.find((part) => part.kind === 'bundle-host');
  if (!host || declaration?.specVersion !== '1.1') return;
  const { platforms, permissions, connections, capabilities, publicActions, skills, mcps } =
    declaration;
  return canonicalPluginContract({
    name,
    type,
    main,
    entries,
    dependencies,
    peerDependencies,
    runtime: withoutClient((keeco as { runtime?: unknown })?.runtime),
    id: host.id,
    packageKey: host.name,
    metadata: withoutClient(host.descriptor.metadata),
    platforms,
    permissions,
    connections,
    capabilities,
    publicActions,
    skills,
    mcps
  });
}

// Only the compiled factory runs. Presentation and requirements are read from the
// approved revision, and a separately owned client can never replace a native file.
export function matchesNativeBinding(bundle: HostBundle, revision: NativeRevision): boolean {
  const { supply } = bundle;
  if (supply.packageKey !== revision.packageKey) return false;
  try {
    const declaration = releasePluginDeclaration(revision);
    if (
      declaration?.specVersion === '1.1' &&
      declaration.capabilities.some((c) => c.kind === 'tool')
    )
      return false;
    if (supply.digest === revision.digest) return true;
    const contract = nativeContract(supply);
    if (!contract || contract !== nativeContract(revision)) return false;
    const files = new Map(revision.assets.map(({ path, digest }) => [path, digest]));
    if (files.size !== revision.assets.length) return false;
    for (const { path, digest } of supply.files) {
      if (!files.has(path)) return false;
      if (
        path !== 'package.json' &&
        path !== 'keeco.yaml' &&
        path !== 'keeco.v1alpha1.generated.patch.json' &&
        files.get(path) !== digest
      )
        return false;
      files.delete(path);
    }
    if (!files.size) return true;
    const client = revision.components.find((part) => part.kind === 'client-module');
    const entry = client?.descriptor.entry;
    if (!client || typeof entry !== 'string' || !/\.[cm]?js$/.test(entry)) return false;
    const prefix = entry.replace(/\.[cm]?js$/, '.');
    return [...files.keys()].every(
      (path) => path.startsWith(prefix) && client.assetPaths.includes(path)
    );
  } catch {
    return false;
  }
}
