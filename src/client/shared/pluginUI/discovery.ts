export interface Contribution<T> {
  order?: number;
  value: T;
}

// Only pass build-time globs from the shipped plugin tree. Discovery grants no runtime access.
export function contributionEntries<T>(slot: string, modules: Record<string, unknown>) {
  const owners = new Set<string>();
  const entries = Object.entries(modules).map(([path, declaration]) => {
    const match = path
      .replaceAll('\\', '/')
      .match(/(?:^|\/)modules\/(.+)\/client\/contributions\/([^/]+)\.ts$/);
    const owner = match?.[1];
    if (
      !owner ||
      owner.split('/').some((part) => !part || part.startsWith('.')) ||
      match?.[2] !== slot
    )
      throw new Error(`Invalid contribution path for ${slot}: ${path}`);
    if (owners.has(owner)) throw new Error(`Duplicate contribution for ${slot}: ${owner}`);
    owners.add(owner);
    if (
      !declaration ||
      typeof declaration !== 'object' ||
      !('value' in declaration) ||
      declaration.value == null ||
      ('order' in declaration && !Number.isFinite(declaration.order))
    )
      throw new Error(`Invalid contribution for ${slot}: ${owner}`);
    const { order = 0, value } = declaration as Contribution<T>;
    return { owner, order, value };
  });
  return entries.sort(
    (a, b) => a.order - b.order || (a.owner < b.owner ? -1 : a.owner > b.owner ? 1 : 0)
  );
}

export function discoverContributions<T>(slot: string, modules: Record<string, unknown>): T[] {
  return contributionEntries<T>(slot, modules).map(({ value }) => value);
}

export function optionalContribution<T>(
  slot: string,
  modules: Record<string, unknown>
): T | undefined {
  const entries = discoverContributions<T>(slot, modules);
  if (entries.length > 1)
    throw new Error(
      `Expected at most one provider for ${slot}: ${Object.keys(modules).join(', ')}`
    );
  return entries[0];
}

// Compose once at module evaluation. Installation changes must never change hook order.
export function composeContributionHooks<Host, Value>(hooks: readonly ((host: Host) => Value)[]) {
  return hooks.reduce<(host: Host) => Value[]>(
    (usePrevious, useNext) =>
      function useContributions(host) {
        const values = usePrevious(host);
        const next = useNext(host);
        values.push(next);
        return values;
      },
    () => []
  );
}

export function uniqueEntries<T>(
  slot: string,
  entries: readonly (readonly [string, T])[]
): Map<string, T> {
  const result = new Map<string, T>();
  for (const [key, value] of entries) {
    if (!key || result.has(key)) throw new Error(`Invalid or duplicate key for ${slot}: ${key}`);
    result.set(key, value);
  }
  return result;
}
