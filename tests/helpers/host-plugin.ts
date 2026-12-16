import { expect } from 'vitest';
import { applicationDomains, applicationPolicyCapability } from '@keeco/execution-plane';
import { pluginPermissionScope } from '../../apps/api/src/plugin-permission-scope.js';
import { LocalPluginAuthority } from '../../apps/api/src/local-plugin-authority.js';
import type { startPersonalLocal } from '../../apps/api/src/local-entry.js';

/** Uses the actual installed host Bundle, shared SQLite owner and existing Loader. */
export function hostPluginAuthority(
  host: Awaited<ReturnType<typeof startPersonalLocal>>,
  key: string
) {
  const platform = host.pluginPlatform!;
  return new LocalPluginAuthority({
    packageKey: `@keeco/plugins/${key}`,
    prepare: (actor, packageKey) =>
      platform.prepareLocalBundle?.(actor, packageKey) ?? Promise.resolve(),
    service: () => platform.service,
    store: () => platform.store,
    host: () => platform.hostBundles!,
    database: host.runtime.context.sqliteDatabase,
    currentOwner: () => host.owners.current(),
    lifetime: () => platform.hostBundles!.lifetime(`@keeco/plugins/${key}`)
  });
}

export async function hostPluginBinding(
  host: Awaited<ReturnType<typeof startPersonalLocal>>,
  key: string
) {
  const owner = (await host.owners.current())!;
  const binding = await hostPluginAuthority(host, key).resolve({
    tenantId: owner.tenantId,
    subjectId: owner.userId,
    subjectKind: 'user'
  });
  if (!binding) throw new Error(`Plugin ${key} is not active`);
  return binding;
}

export function hostPluginScope(
  host: Awaited<ReturnType<typeof startPersonalLocal>>,
  key: keyof typeof applicationDomains,
  destination: string | ((capability: string) => string)
) {
  const authority = hostPluginAuthority(host, key);
  return pluginPermissionScope({
    owner: () => host.owners.current(),
    authority: () => authority,
    destination,
    capabilities: applicationDomains[key],
    permission: (capability) =>
      key === 'documents' && capability === 'office.use'
        ? 'documents.read'
        : applicationPolicyCapability(capability)
  });
}

export async function restartHostPlugin(
  host: Awaited<ReturnType<typeof startPersonalLocal>>,
  key: string
) {
  const binding = await hostPluginBinding(host, key);
  const owner = (await host.owners.current())!;
  const actor = { tenantId: owner.tenantId, subjectId: owner.userId, subjectKind: 'user' as const };
  const stopped = await host.pluginPlatform!.service.disable(
    actor,
    binding.installationId,
    binding.controlVersion
  );
  await host.pluginPlatform!.service.enable(actor, binding.installationId, stopped.controlVersion);
  return hostPluginBinding(host, key);
}
export async function stopHostPlugin(
  host: Awaited<ReturnType<typeof startPersonalLocal>>,
  key: string
) {
  const binding = await hostPluginBinding(host, key);
  const owner = (await host.owners.current())!;
  return host.pluginPlatform!.service.disable(
    { tenantId: owner.tenantId, subjectId: owner.userId, subjectKind: 'user' },
    binding.installationId,
    binding.controlVersion
  );
}

/** Change the installed package through the same owner and revision as the management switch. */
export async function setHostPluginEnabled(
  host: Awaited<ReturnType<typeof startPersonalLocal>>,
  id: string,
  enabled: boolean
) {
  const owner = (await host.owners.current())!;
  const actor = { tenantId: owner.tenantId, subjectId: owner.userId, subjectKind: 'user' as const };
  const service = host.pluginPlatform!.service;
  const { installation } = await service.inspect(actor, id);
  if ((installation.desiredState === 'enabled') === enabled) return installation;
  return enabled
    ? service.enable(actor, id, installation.controlVersion)
    : service.disable(actor, id, installation.controlVersion);
}

/** Let an in-flight operation finish only after stop has invalidated its installation.
 * Waiting for the entire stop first would deadlock on the operation being tested. */
export async function stopHostPluginDuring(
  host: Awaited<ReturnType<typeof startPersonalLocal>>,
  id: string,
  finishOperation: () => void
) {
  const owner = (await host.owners.current())!;
  const actor = { tenantId: owner.tenantId, subjectId: owner.userId, subjectKind: 'user' as const };
  const service = host.pluginPlatform!.service;
  const { installation } = await service.inspect(actor, id);
  const stopping = service.disable(actor, id, installation.controlVersion);
  try {
    await expect
      .poll(async () => (await service.inspect(actor, id)).installation.desiredState)
      .toBe('disabled');
  } finally {
    finishOperation();
    await stopping;
  }
}
