import { expect, it, vi } from 'vitest';
import { newEntityId } from '@keeco/ids';
import { readResourceIdentity } from '@keeco/identity';
import { WebPluginAdmission } from '../apps/api/src/web-plugin-admission.js';
import { LocalPluginAuthority } from '../apps/api/src/local-plugin-authority.js';

vi.mock(import('@keeco/identity'), async (original) => ({
  ...(await original()),
  readResourceIdentity: vi.fn()
}));

it('only joins concurrent admission of the requested package and never reuses an account grant', async () => {
  const accountId = newEntityId();
  const proof = { kind: 'account-session' as const, sessionId: newEntityId(), accountId };
  const owner = { userId: newEntityId(), tenantId: newEntityId() };
  const identity = vi
    .mocked(readResourceIdentity)
    .mockResolvedValue({ accountId } as Awaited<ReturnType<typeof readResourceIdentity>>);
  const row = {
    installation: {
      id: newEntityId(),
      scopeKind: 'user',
      scopeId: owner.userId,
      owner: { kind: 'account', id: accountId },
      desiredState: 'enabled',
      observedState: 'active'
    },
    revision: { digest: 'sessions' }
  };
  const listInstallations = vi.fn(async () => [row]);
  const service = {
    listInstallations,
    inspect: async () => row,
    restoreSystemStop: async () => null,
    componentBinding: vi.fn(async () => ({
      installationId: row.installation.id,
      resourceId: 'host'
    }))
  };
  const options = {
    pool: {},
    ownerContext: async () => owner,
    bundles: ['sessions', 'notifications'].map((digest) => ({
      supply: { packageKey: '@keeco/plugins/' + digest, files: [], digest }
    })),
    service,
    host: { available: () => true, ready: () => true }
  };
  const admission = new WebPluginAdmission(
    options as unknown as ConstructorParameters<typeof WebPluginAdmission>[0]
  );
  const use = () => admission.resolve(proof, 'sessions');
  await Promise.all([use(), use()]);
  expect(identity).toHaveBeenCalledTimes(2);
  expect(listInstallations).toHaveBeenCalledExactlyOnceWith(
    { subjectId: owner.userId, subjectKind: 'user', tenantId: owner.tenantId },
    'bundle-host',
    '@keeco/plugins/sessions'
  );
  expect(service.componentBinding).toHaveBeenCalledTimes(2);
  row.installation.desiredState = 'disabled';
  row.installation.observedState = 'installed_disabled';
  await expect(use()).rejects.toThrow('plugin_unavailable');
  expect(listInstallations).toHaveBeenCalledTimes(2);
  identity.mockResolvedValueOnce(null);
  await expect(use()).rejects.toThrow('plugin_credential_revoked');
  expect(listInstallations).toHaveBeenCalledTimes(2);
  row.installation.owner.id = newEntityId();
  await expect(use()).rejects.toThrow('plugin_owner_changed');
  expect(service.componentBinding).toHaveBeenCalledTimes(2);
});

it('only prepares a local package for new use by the verified owner', async () => {
  const owner = { ownerId: newEntityId(), userId: newEntityId(), tenantId: newEntityId() };
  const actor = { tenantId: owner.tenantId, subjectId: owner.userId, subjectKind: 'user' as const };
  const prepare = vi.fn();
  const options = {
    packageKey: '@keeco/plugins/documents',
    currentOwner: async () => owner,
    prepare,
    store: () => ({
      ownerOf: async () => ({ kind: 'local-owner', id: owner.ownerId }),
      userComponentContext: async () => new Map(),
      resolveUserComponent: async () => null
    })
  };
  const plugin = new LocalPluginAuthority(
    options as unknown as ConstructorParameters<typeof LocalPluginAuthority>[0]
  );
  expect(await plugin.context(actor)).toBeNull();
  expect(await plugin.resolve(actor, undefined, 'installed')).toBeNull();
  expect(await plugin.resolve(actor, newEntityId())).toBeNull();
  await expect(plugin.resolve({ ...actor, subjectId: newEntityId() })).rejects.toThrow(
    'Plugin owner changed'
  );
  expect(prepare).not.toHaveBeenCalled();
  expect(await plugin.resolve(actor)).toBeNull();
  expect(prepare).toHaveBeenCalledExactlyOnceWith(actor, options.packageKey);
});
