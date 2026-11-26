import {
  pluginDeclarationDisplay,
  pluginReleaseIcons,
  type CordisInventoryEntry
} from '@keeco/contracts';
import type { StandardActor } from '@keeco/plugin-platform';
import { bundledContentDisplay } from '@keeco/plugins/composition/content-display';
import { createCordisInventory } from '@keeco/plugins/composition/portable';
import { platformCatalogBundles } from '@keeco/plugins/composition';
import type { HostBundle } from './builtin-bundles.js';
import type { BundleSession } from './bundle-session.js';
import { bundledProductKey } from './bundled-plugin-catalog.js';
import { bundledPluginMetadata } from './bundled-plugin-metadata.js';
import { bundledPluginEnglish } from './bundled-plugin-translations.js';
import type { CordisPluginDocument } from './cordis-plugin-catalog.js';
import type { PlatformRuntime } from './runtime.js';

type Product = CordisInventoryEntry['package'];
type Generation = NonNullable<PlatformRuntime['harness']['activeGeneration']>;

function presentation(id: string, fallback: CordisInventoryEntry['name']) {
  const key = bundledProductKey(id);
  const meta = bundledPluginMetadata.get(key);
  if (!meta) return { name: fallback };
  const icon = fallback === '@keeco/' + key ? bundledContentDisplay.get(key)?.icon : undefined;
  const en = bundledPluginEnglish[key];
  return {
    ...(icon ? { icon } : {}),
    name: { 'zh-CN': meta.name, en: en?.[0] ?? meta.name },
    summary: { 'zh-CN': meta.summary, en: en?.[1] ?? '' }
  };
}

/** Includes declared entries and plugins registered directly or below a Loader entry.
 * Only public names and observed states leave the host. Never serialize Fiber config. */
export async function cordisInventory(options: {
  runtime: PlatformRuntime;
  actor: StandardActor;
  processVisible: boolean;
  bundles: readonly HostBundle[];
  session?: BundleSession | null | undefined;
  native?: readonly CordisPluginDocument[];
}): Promise<CordisInventoryEntry[]> {
  const { runtime, actor } = options;
  const inventory = createCordisInventory(
    [...options.bundles, ...platformCatalogBundles],
    presentation
  );
  function generation(
    scope: string,
    gen: Generation,
    product?: Product,
    metadata?: Pick<CordisInventoryEntry, 'section' | 'localizedTags' | 'icon'>
  ) {
    for (const row of gen.snapshot(false).entries)
      inventory.entry(
        scope,
        row.id,
        row.name,
        row.active ? 'loaded' : 'not-loaded',
        product,
        metadata
      );
    inventory.registry(gen.internalContext(), scope, product);
  }
  if (options.processVisible) {
    inventory.host(runtime.composition.snapshot(), runtime.context);
    const active = runtime.harness.activeGeneration;
    if (active) generation('harness', active);
  }
  // The native catalog already verifies tenant ownership of each live generation.
  const inspected = new Set<string>();
  for (const doc of options.native ?? []) {
    if (!doc.native) continue;
    const { installationId, entryId, moduleName } = doc.native;
    const loaded = doc.context.health === 'available';
    inventory.entry(
      installationId,
      entryId,
      moduleName ?? doc.product.packageKey,
      loaded ? 'loaded' : 'not-loaded'
    );
    const gen = loaded && runtime.harness.installationGeneration(installationId);
    if (gen && !inspected.has(installationId) && doc.release?.releaseId === gen.publicationId) {
      inspected.add(installationId);
      generation(installationId, gen);
    }
  }
  const session = options.session;
  if (session) {
    const visible = await session.options.service.listInstallations(actor);
    for (const { installation, revision } of visible) {
      if (
        installation.observedState === 'tombstoned' ||
        session.options.hostBundle?.(revision.digest) ||
        !revision.components.some((part) => part.kind === 'bundle-host')
      )
        continue;
      const owned = await session.owned(actor, installation.id);
      if (owned) {
        const icon = pluginReleaseIcons(revision).root;
        generation(
          installation.id,
          owned.generation,
          {
            key: revision.packageKey,
            digest: revision.digest
          },
          { ...pluginDeclarationDisplay(revision), ...(icon ? { icon } : {}) }
        );
      }
    }
  }
  return inventory.entries();
}
