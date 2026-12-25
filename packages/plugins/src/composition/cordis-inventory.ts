import { companionEntries } from './profiles/contributions.js';
import { FiberState, type Context, type Fiber } from '@keeco/cordis';
import { releasePluginDirectoryMetadata, type CordisInventoryEntry } from '@keeco/contracts';
import { shippedBundleIcon, type HostBundle } from './host-bundle.js';
import { hostBundles } from './host-bundles.generated.js';
import type { Composition } from './mount.js';
import { isControlledImplementation } from '@keeco/plugin-platform/composition/portable';
import {
  apiProfile,
  personalLocalProfile,
  platformProfile,
  mobileProfile,
  officeScopeProfile,
  workerProfile,
  workerCapabilityProfile
} from './profiles/index.js';

type State = CordisInventoryEntry['state'];
type Product = CordisInventoryEntry['package'];

const entryKey = (scope: string, id: string, module: string) =>
  JSON.stringify([scope, 'entry', id, module]);
const coordinate = (id: string, name: string) => JSON.stringify([id, name]);

// These independently mounted host entries belong under an application in the catalog.
// Keep their Loader identities and observed states for diagnostics and saved detail links.
const companionRoots = new Map<string, { id: string; name: string }>();
for (const { id, name, owner } of companionEntries) {
  const root =
    Object.hasOwn(hostBundles, owner) && hostBundles[owner as keyof typeof hostBundles].entries[0];
  const key = coordinate(id, name);
  if (!root || companionRoots.has(key)) throw new Error('Invalid companion entry: ' + id);
  companionRoots.set(key, root);
}

// A desktop can list a mobile-only entry without installing the mobile bundle.
const shippedEntries = new Map(
  Object.values(hostBundles).flatMap(({ entries, supply }) => {
    const icon = shippedBundleIcon(supply.packageKey);
    const metadata = { ...releasePluginDirectoryMetadata(supply), ...(icon ? { icon } : {}) };
    return entries.map(
      (row) => [coordinate(row.id, row.name), { digest: supply.digest, metadata }] as const
    );
  })
);

const shipped = [
  ...platformProfile,
  ...personalLocalProfile,
  ...apiProfile,
  ...workerProfile,
  ...workerCapabilityProfile,
  ...officeScopeProfile,
  ...mobileProfile
];

/** Inventory keys identify definitions inside a host or an authorized installation.
 * Multiple live instances at the same module path contribute one discovery row. */
export function createCordisInventory(
  bundles: readonly HostBundle[],
  describe: (
    id: string,
    fallback: CordisInventoryEntry['name']
  ) => Pick<CordisInventoryEntry, 'name' | 'summary' | 'icon'> = (_id, name) => ({ name })
) {
  const rows = new Map<string, CordisInventoryEntry>();
  const products = new Map<string, NonNullable<Product>>();
  const hostProducts = new Map<string, NonNullable<Product>>();
  for (const { entries, supply } of bundles) {
    for (const entry of entries)
      products.set(coordinate(entry.id, entry.name), {
        key: supply.packageKey,
        digest: supply.digest
      });
  }
  function entry(
    scope: string,
    id: string,
    module: string,
    state: State,
    product?: Product,
    metadata?: Pick<CordisInventoryEntry, 'section' | 'localizedTags' | 'icon'>
  ) {
    const key = entryKey(scope, id, module);
    const hostKey = scope === 'host' ? coordinate(id, module) : undefined;
    const root = hostKey && !products.has(hostKey) ? companionRoots.get(hostKey) : undefined;
    const catalogKey = root ? coordinate(root.id, root.name) : hostKey;
    const owner = product ?? (catalogKey ? products.get(catalogKey) : undefined);
    const shipped = catalogKey ? shippedEntries.get(catalogKey) : undefined;
    const display =
      metadata ??
      (shipped && (!owner || owner.digest === shipped.digest) ? shipped.metadata : undefined);
    rows.set(key, {
      key,
      entryId: id,
      ...(root ? { rootKey: entryKey('host', root.id, root.name) } : {}),
      section: display?.section ?? (scope === 'host' ? 'builtin' : 'other'),
      ...(display?.localizedTags ? { localizedTags: display.localizedTags } : {}),
      ...(display?.icon ? { icon: display.icon } : {}),
      module,
      state,
      ...(scope === 'host' ? describe(id, module) : { name: module }),
      ...(owner ? { package: owner } : {})
    });
    return owner;
  }
  function registry(ctx: Context, scope: string, product?: Product) {
    const siblings = new Map<Fiber, Map<string, Set<NonNullable<Fiber['runtime']>>>>();
    function segment(fiber: Fiber, runtime: NonNullable<Fiber['runtime']>) {
      const base = runtime.name || '[' + Object.keys(fiber.inject).sort().join(', ') + ']';
      const parent = fiber.parent.fiber;
      const labels = siblings.get(parent) ?? new Map<string, Set<typeof runtime>>();
      siblings.set(parent, labels);
      const definitions = labels.get(base) ?? new Set<typeof runtime>();
      labels.set(base, definitions);
      definitions.add(runtime);
      const index = [...definitions].indexOf(runtime);
      return index === 0 ? base : base + ' (' + (index + 1) + ')';
    }
    for (const plugin of ctx.registry.values()) {
      for (const fiber of plugin.fibers) {
        if (fiber.uid === null || fiber.state === FiberState.DISPOSED) continue;
        // Loader roots already have an entry, including disabled entries without a Fiber.
        if (fiber.entry?.fiber === fiber) continue;
        const path: string[] = [];
        let current: Fiber = fiber;
        let owner = product;
        while (current.runtime) {
          if (current.entry?.fiber === current) {
            path.unshift(current.entry.id);
            if (scope === 'host') owner = hostProducts.get(current.entry.id);
            break;
          }
          path.unshift(segment(current, current.runtime));
          current = current.parent.fiber;
        }
        const module = path.at(-1)!;
        const key = JSON.stringify([scope, 'fiber', ...path]);
        // The Loader snapshot already reports the managed implementation's state.
        if (isControlledImplementation(fiber) && current === fiber.parent.fiber && current.entry) {
          const root = rows.get(entryKey(scope, current.entry.id, current.entry.options.name));
          if (root) {
            root.implementationKey = key;
            continue;
          }
        }
        const active = fiber.state === FiberState.ACTIVE || rows.get(key)?.state === 'loaded';
        const fallback = plugin.name || { 'zh-CN': '匿名插件', en: 'Anonymous plugin' };
        const rootKey = current.entry
          ? entryKey(scope, current.entry.id, current.entry.options.name)
          : JSON.stringify([scope, 'fiber', path[0]]);
        rows.set(key, {
          key,
          module,
          section: rows.get(rootKey)?.section ?? (scope === 'host' ? 'builtin' : 'other'),
          ...(scope === 'host' ? describe(module, fallback) : { name: fallback }),
          state: active ? 'loaded' : 'not-loaded',
          ...(path.length > 1
            ? {
                parent: path.slice(0, -1).join(' / '),
                rootKey
              }
            : {}),
          ...(owner ? { package: owner } : {})
        });
      }
    }
  }
  for (const row of [...shipped, ...bundles.flatMap((bundle) => bundle.entries)])
    entry('host', row.id, row.name, 'other-host');
  function host(snapshot: ReturnType<Composition['snapshot']>, ctx?: Context) {
    for (const row of snapshot) {
      const product = entry('host', row.id, row.name, row.active ? 'loaded' : 'not-loaded');
      if (product) hostProducts.set(row.id, product);
    }
    if (ctx) registry(ctx, 'host');
  }
  return { entries: () => [...rows.values()], host, entry, registry };
}
