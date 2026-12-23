import { QueryClient } from '@tanstack/react-query';
import { afterEach, expect, it, vi } from 'vitest';
import { apiCommand, apiGet } from '@keeco/shared/api/client';
import { applyPluginLifecycle, readPluginLifecycle } from './pluginLifecycle';

vi.mock('@keeco/shared/auth', () => ({ useAuth: vi.fn() }));
vi.mock('@keeco/shared/api/client', () => ({ apiGet: vi.fn(), apiCommand: vi.fn() }));

afterEach(() => vi.resetAllMocks());
const get = vi.mocked(apiGet);
const command = vi.mocked(apiCommand);
const target = { providerId: 'source' };
const digest = 'sha256:' + 'a'.repeat(64);
const other = 'sha256:' + 'b'.repeat(64);
const offer = {
  name: 'Source tools',
  key: 'tools',
  packageKey: '@keeco/plugins/tools',
  digest,
  version: '1.0.0',
  components: [{ kind: 'bundle-host' }],
  origin: 'builtin',
  features: [{ key: 'connectors-source' }],
  declaredConnections: [{ id: 'source' }]
};
function installed(state = 'installed_disabled', release = digest, controlVersion = 2) {
  const packageId = release === digest ? 'new' : 'old';
  return {
    installation: {
      id: 'installation',
      packageId,
      scopeKind: 'user',
      observedState: state,
      controlVersion
    },
    revision: {
      packageId,
      packageKey: offer.packageKey,
      digest: release,
      originalVersion: offer.version,
      components: offer.components
    },
    control: { phase: 'idle' },
    codeApproved: state === 'active'
  };
}
const catalog = (...installations: ReturnType<typeof installed>[]) => ({
  builtins: [offer],
  installations,
  packages: []
});

it('uses exactly one shipped provider owner or catalog entry, never a reference or display label', async () => {
  const ref = {
    ...offer,
    declaredConnections: [{ id: 'source', providerRef: 'tools#source@1.0.0' }]
  };
  get.mockResolvedValue({ ...catalog(), builtins: [ref, offer] });
  expect(await readPluginLifecycle(target)).toMatchObject({ kind: 'install', title: offer.name });
  expect(await readPluginLifecycle({ catalogId: 'connectors-source' })).toBeNull();
  get.mockResolvedValue(catalog());
  expect(await readPluginLifecycle({ catalogId: 'connectors-source' })).toMatchObject({
    kind: 'install'
  });
  expect(await readPluginLifecycle({ catalogId: offer.name })).toBeNull();
  get.mockResolvedValue({ ...catalog(), builtins: [ref, { ...offer, origin: 'user' }] });
  expect(await readPluginLifecycle(target)).toBeNull();
});

it('enables only the disabled installation returned for the reviewed built-in release', async () => {
  get.mockResolvedValue(catalog());
  const reviewed = await readPluginLifecycle(target);
  const disabled = installed();
  get
    .mockResolvedValueOnce(catalog())
    .mockResolvedValueOnce(catalog(disabled))
    .mockResolvedValueOnce(catalog(installed('active', digest, 3)));
  command.mockResolvedValueOnce(disabled.installation);
  const client = new QueryClient();
  const refresh = vi.spyOn(client, 'invalidateQueries');
  expect(await applyPluginLifecycle(client, reviewed!)).toMatchObject({ kind: 'ready' });
  expect(command.mock.calls).toEqual([
    [
      '/api/v1/standard-plugins/builtins/tools/install',
      { idempotencyKey: expect.stringMatching(/^plugin-install:/), targetDigest: digest }
    ],
    [
      '/api/v1/standard-plugins/installations/installation/enable',
      { expectedControlVersion: 2, approvedDigest: digest }
    ]
  ]);
  expect(refresh).toHaveBeenCalledWith({ queryKey: ['plugin-installations'] });
});

it('replaces an older release with the same version only after an explicit upgrade', async () => {
  const old = installed('active', other, 1);
  get.mockResolvedValue(catalog(old));
  const reviewed = await readPluginLifecycle({ catalogId: old.installation.id });
  expect(reviewed?.kind).toBe('upgrade');
  const disabled = installed();
  get
    .mockResolvedValueOnce(catalog(old))
    .mockResolvedValueOnce(catalog(disabled))
    .mockResolvedValueOnce(catalog(installed('active', digest, 3)));
  command.mockResolvedValueOnce(disabled.installation);
  expect(await applyPluginLifecycle(new QueryClient(), reviewed!)).toMatchObject({ kind: 'ready' });
  expect(command).toHaveBeenNthCalledWith(1, '/api/v1/standard-plugins/builtins/tools/install', {
    upgrade: {
      installationId: 'installation',
      expectedControlVersion: 1,
      targetDigest: digest,
      replaceActive: true
    }
  });
  expect(command).toHaveBeenCalledTimes(2);
});

it('respects a previously approved release that stayed active on upgrade', async () => {
  const old = installed('active', other, 1);
  const updated = installed('active');
  get
    .mockResolvedValueOnce(catalog(old))
    .mockResolvedValueOnce(catalog(old))
    .mockResolvedValueOnce(catalog(updated));
  const reviewed = await readPluginLifecycle(target);
  command.mockResolvedValueOnce(updated.installation);
  expect(await applyPluginLifecycle(new QueryClient(), reviewed!)).toMatchObject({ kind: 'ready' });
  expect(command).toHaveBeenCalledTimes(1);
});

it('stops before enabling if the installation changed since review', async () => {
  get
    .mockResolvedValueOnce(catalog(installed()))
    .mockResolvedValueOnce(catalog(installed('installed_disabled', digest, 3)));
  const reviewed = await readPluginLifecycle(target);
  expect(reviewed?.kind).toBe('enable');
  await expect(applyPluginLifecycle(new QueryClient(), reviewed!)).rejects.toMatchObject({
    status: 409
  });
  expect(command).not.toHaveBeenCalled();
});

it('rejects stale review and blocks a change to another receipt after install', async () => {
  get.mockResolvedValue(catalog());
  const reviewed = await readPluginLifecycle({ catalogId: offer.packageKey });
  get.mockResolvedValueOnce({ ...catalog(), builtins: [{ ...offer, digest: other }] });
  await expect(applyPluginLifecycle(new QueryClient(), reviewed!)).rejects.toMatchObject({
    status: 409
  });
  expect(command).not.toHaveBeenCalled();
  command.mockResolvedValueOnce(installed().installation);
  get
    .mockResolvedValueOnce(catalog())
    .mockResolvedValueOnce(catalog(installed('installed_disabled', other)));
  await expect(applyPluginLifecycle(new QueryClient(), reviewed!)).rejects.toMatchObject({
    status: 409
  });
  expect(command).toHaveBeenCalledTimes(1);
});

it('never auto-enables on a cancelled install', async () => {
  get.mockResolvedValue(catalog());
  const reviewed = await readPluginLifecycle(target);
  const controller = new AbortController();
  command.mockImplementationOnce(async () => {
    controller.abort();
    return installed().installation;
  });
  await expect(
    applyPluginLifecycle(new QueryClient(), reviewed!, controller.signal)
  ).rejects.toMatchObject({ name: 'AbortError' });
  expect(command).toHaveBeenCalledTimes(1);
});

it('does not offer setup while the host is unavailable, the installation is shared, or recovery is pending', async () => {
  const scoped = installed();
  scoped.installation.scopeKind = 'tenant';
  const busy = installed();
  busy.control.phase = 'activation_failed';
  const offline = { ...offer, hostRequirement: 'desktop-host' };
  for (const state of [
    { ...catalog(), builtins: [offline] },
    { ...catalog(installed()), builtins: [], packages: [offline] },
    catalog(scoped),
    catalog(busy)
  ]) {
    get.mockResolvedValueOnce(state);
    expect((await readPluginLifecycle(target))?.kind).toBe('unavailable');
  }
  expect(command).not.toHaveBeenCalled();
});
