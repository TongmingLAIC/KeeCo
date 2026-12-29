export function optionalProvider<T>(entries: readonly T[], capability: string): T | undefined {
  if (entries.length > 1) throw new Error('重复的提供者：' + capability);
  return entries[0];
}
