export function optionalProvider<T>(entries: readonly T[], capability: string): T | undefined {
  if (entries.length > 1) throw new Error('Duplicate provider: ' + capability);
  return entries[0];
}
