import { composeProfileLayers, type ProfileLayer } from '@keeco/harness';
import type { EntryOptions } from '@keeco/cordis-plugin-loader';

export type CompositionEntry = Readonly<EntryOptions>;

export type CompositionPatch = Omit<ProfileLayer['patches'][number], 'insert'> & {
  readonly insert?: readonly CompositionEntry[];
};

function validateEntry(entry: CompositionEntry): void {
  if (typeof entry.id !== 'string' || entry.id === '')
    throw new Error('Composition entry requires an id');
  if (entry.id.includes(':') || Object.hasOwn(Object.prototype, entry.id))
    throw new Error(`Composition entry ${entry.id} is not a local Loader instance id`);
  if (typeof entry.name !== 'string' || entry.name === '')
    throw new Error(`Composition entry ${entry.id} requires a package name`);
  if (entry.name.startsWith('cordis:'))
    throw new Error(`Composition entry ${entry.id} cannot use a cordis: name`);
  if (entry.disabled != null && typeof entry.disabled !== 'boolean')
    throw new Error(`Composition entry ${entry.id} requires a boolean disabled flag`);
  if (entry.isolate != null) {
    if (!entry.isolate || typeof entry.isolate !== 'object' || Array.isArray(entry.isolate))
      throw new Error(`Composition entry ${entry.id} requires an isolation map`);
    for (const [key, value] of Object.entries(entry.isolate)) {
      if (!key || !(value === true || (typeof value === 'string' && value.length > 0)))
        throw new Error(`Composition entry ${entry.id} has invalid service isolation`);
    }
  }
  for (const key of Object.keys(entry)) {
    if (
      !['id', 'name', 'config', 'disabled', 'isolate', 'group', 'inject', 'intercept'].includes(key)
    )
      throw new Error(`Unsupported composition entry field ${key}`);
  }
}

/** Data-only overlays; loading, dependency injection and effects belong to Cordis. */
export function composeProfile(
  base: readonly CompositionEntry[],
  patches: readonly CompositionPatch[]
): CompositionEntry[] {
  const compiled = composeProfileLayers([
    {
      origin: { kind: 'deployment', label: 'composition' },
      expressionsApproved: false,
      patches: [
        { insert: structuredClone([...base]) },
        ...patches.map(({ insert, ...patch }) => ({
          ...structuredClone(patch),
          ...(insert === undefined ? {} : { insert: structuredClone([...insert]) })
        }))
      ]
    }
  ]);
  if (compiled.diagnostics.length)
    throw new Error(
      `Composition patch refused: ${compiled.diagnostics.map((item) => item.message).join('; ')}`
    );
  return compiled.entries.map((entry) => {
    const result: CompositionEntry = {
      ...entry,
      ...(entry.disabled === null ? { disabled: false } : {})
    };
    validateEntry(result);
    return result;
  });
}
