import { storedBuiltinPackageName } from '@keeco/contracts';

export function hostBundleInstallKey(packageKey: string, scopeKind: 'tenant' | 'user') {
  return `host:${packageKey}${scopeKind === 'tenant' ? ':tenant' : ''}`;
}

export function isHostBundleInstallation(
  key: string,
  packageKey: string,
  scope: 'tenant' | 'user'
) {
  if (key === hostBundleInstallKey(packageKey, scope)) return true;
  const stored = /^host:([^:]+)(:tenant)?(?::reinstall:[^:]+)?$/.exec(key);
  return (
    !!stored &&
    Boolean(stored[2]) === (scope === 'tenant') &&
    storedBuiltinPackageName(stored[1]!) === packageKey
  );
}
