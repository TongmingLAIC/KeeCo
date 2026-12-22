import { credentialKey, type CredentialStore, type CredentialReader } from '@keeco/credentials';

function modulePolicy(record: unknown): { disabledModules: string[]; enabledModules: string[] } {
  if (record === undefined) return { disabledModules: [], enabledModules: [] };
  const list = (value: unknown): value is string[] =>
    Array.isArray(value) && value.every((id) => typeof id === 'string');
  if (
    typeof record !== 'object' ||
    !record ||
    !('disabledModules' in record) ||
    !list(record.disabledModules)
  )
    throw new Error('Invalid connection module policy');
  const enabledModules = 'enabledModules' in record ? record.enabledModules : [];
  if (!list(enabledModules)) throw new Error('Invalid connection module policy');
  return { disabledModules: record.disabledModules, enabledModules };
}

/** Kept separately from rotating credentials so reconnecting cannot lift a local denial. */
export async function readDisabledConnectionModules(
  store: Pick<CredentialStore, 'readRecord'>,
  tenantId: string,
  connectionId: string,
  reader?: CredentialReader,
  defaultDisabled: readonly string[] = [],
  defaultModuleParent?: (module: string, disabledModules: readonly string[]) => string | undefined
) {
  const policy = modulePolicy(
    await store.readRecord(
      tenantId,
      credentialKey('connection-module-access', connectionId),
      reader
    )
  );
  const disabled = new Set(policy.disabledModules);
  const enabled = new Set(policy.enabledModules.filter((id) => !disabled.has(id)));
  for (const id of defaultDisabled) {
    if (disabled.has(id) || enabled.has(id)) continue;
    const parent = defaultModuleParent?.(id, policy.disabledModules);
    if (!parent || !enabled.has(parent)) disabled.add(id);
  }
  return [...disabled].sort();
}

export async function setConnectionModuleAccess(
  store: CredentialStore,
  tenantId: string,
  connectionId: string,
  module: string,
  enabled: boolean
) {
  await store.modifyRecord(
    tenantId,
    credentialKey('connection-module-access', connectionId),
    (record) => {
      const policy = modulePolicy(record);
      const disabled = new Set(policy.disabledModules);
      const allowed = new Set(policy.enabledModules);
      if (enabled) {
        disabled.delete(module);
        allowed.add(module);
      } else {
        disabled.add(module);
        allowed.delete(module);
      }
      return { disabledModules: [...disabled].sort(), enabledModules: [...allowed].sort() };
    }
  );
}
