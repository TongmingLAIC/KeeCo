import type { Plugin } from '@keeco/cordis';

interface AuthoringProvider<T> {
  name: string;
  kind: string;
  factory: string;
  create(): T;
  plugin(contribution: T): Plugin.Object;
}

export function authoringProviders<
  T extends { pin: { plugin: string } },
  Provider extends AuthoringProvider<T>
>(entries: readonly Provider[], accepts: (entry: Provider, contribution: T) => boolean) {
  const names = new Map(entries.map((entry) => [entry.name, entry]));
  if (
    names.size !== entries.length ||
    new Set(entries.map((entry) => entry.kind)).size !== entries.length
  )
    throw new Error('authoring_provider_conflict');
  function checked(entry: Provider, contribution: T | undefined): T {
    if (!contribution || contribution.pin.plugin !== entry.name || !accepts(entry, contribution))
      throw new Error('authoring_provider_mismatch');
    return contribution;
  }
  return {
    entries,
    find: (name: string) => names.get(name),
    async retain(save: (source: T) => Promise<T>) {
      const contributions = new Map<string, T>();
      for (const entry of entries) {
        const source = checked(entry, entry.create());
        contributions.set(entry.name, checked(entry, await save(source)));
      }
      return contributions;
    },
    registrations(retained?: { contributions: ReadonlyMap<string, T> } | null) {
      return entries.map((entry) => {
        const source = retained ? retained.contributions.get(entry.name) : entry.create();
        return { name: entry.name, plugin: entry.plugin(checked(entry, source)) };
      });
    }
  };
}
