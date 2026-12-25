import type { Plugin } from '@keeco/cordis';
import { composeProfile, type CompositionEntry, type CompositionPatch } from './compose.js';
import type { KernelPorts } from '@keeco/harness/kernel';
import { openComposition, type PluginRegistration, type ReleaseContract } from './mount.js';

export interface CompositionRevision {
  readonly id: string;
  readonly entries: readonly CompositionEntry[];
}

/** Only JSON-like configuration belongs in a revision; live resources stay in trusted plugins. */
function freezeData(value: unknown, ancestors = new Set<object>()): void {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return;
  if (typeof value === 'number' && Number.isFinite(value)) return;
  if (
    typeof value !== 'object' ||
    (!Array.isArray(value) &&
      Object.getPrototypeOf(value) !== Object.prototype &&
      Object.getPrototypeOf(value) !== null)
  )
    throw new Error('Composition revisions require plain serializable configuration');
  if (ancestors.has(value)) throw new Error('Composition revisions cannot contain cycles');
  ancestors.add(value);
  for (const child of Object.values(value)) freezeData(child, ancestors);
  ancestors.delete(value);
  Object.freeze(value);
}

/** A value snapshot, not a runtime, publication store, or permission grant. */
export function createCompositionRevision(
  id: string,
  base: readonly CompositionEntry[],
  patches: readonly CompositionPatch[] = []
): CompositionRevision {
  if (!id.trim() || id.length > 160) throw new Error('Composition revision requires an id');
  const revision = { id, entries: composeProfile(base, patches) };
  freezeData(revision);
  return revision;
}

/**
 * An ordinary Cordis preset. The caller owns Context isolation and selects the revision.
 * To replace/roll back: mount a candidate in another service scope, await its native Fiber,
 * then let the application select it for new work; retain old scopes until their owners drain.
 */
export function createCompositionPlugin(
  revision: CompositionRevision,
  registrations: readonly PluginRegistration[],
  bundles?: readonly ReleaseContract[],
  ports?: KernelPorts
): Plugin.Object {
  const snapshot = createCompositionRevision(revision.id, revision.entries);
  const modules = new Map<string, PluginRegistration>();
  for (const registration of registrations) {
    if (registration.id !== undefined)
      throw new Error('Preset registrations describe modules, not instances');
    if (modules.has(registration.name))
      throw new Error(`Duplicate trusted module ${registration.name}`);
    modules.set(registration.name, {
      name: registration.name,
      plugin: registration.plugin,
      ...('config' in registration ? { config: structuredClone(registration.config) } : {})
    });
  }
  const selected = snapshot.entries
    .filter((entry) => !entry.disabled)
    .map((entry) => {
      const registration = modules.get(entry.name);
      if (!registration) throw new Error(`No trusted plugin registered for ${entry.name}`);
      if (registration.config !== undefined && !('config' in entry))
        throw new Error(`Preset config must be declared in the revision: ${entry.id}`);
      return { ...registration, id: entry.id };
    });
  return {
    name: `keeco-composition-${snapshot.id}`,
    async apply(ctx) {
      const composition = openComposition(ctx, snapshot.entries, bundles, ports);
      ctx.effect(() => () => composition.dispose(), 'composition-loader');
      await composition.mountAll(selected);
    }
  };
}
