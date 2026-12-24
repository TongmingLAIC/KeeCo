import declarations, { type PureOperation } from '@keeco/plugins/composition/bindings/native.pure';

export type { PureOperation };
export const pureOperations: readonly PureOperation[] = declarations;
for (const key of ['operation', 'entryId', 'packageKey', 'packageName'] as const)
  if (new Set(pureOperations.map((adapter) => adapter[key])).size !== pureOperations.length)
    throw new Error('ambiguous_native_operation: ' + key);
export function pureOperationFor(pkg: Parameters<PureOperation['matchesPackage']>[0]) {
  const matches = pureOperations.filter(
    (adapter) =>
      adapter.packageKey === pkg.packageKey &&
      adapter.version === pkg.version &&
      adapter.matchesPackage(pkg)
  );
  return matches.length === 1 ? matches[0] : undefined;
}
