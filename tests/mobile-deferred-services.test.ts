import { expect, it, vi } from 'vitest';
import { registerTrustedMeetings } from '../packages/plugins/src/modules/meeting/mobile-entries.js';
import { openTrustedPluginRegistry } from '../apps/mobile/host/trusted-plugin-registry.js';
import { openTrustedSpeech } from '../apps/mobile/host/trusted-speech-entries.js';

const calls = vi.hoisted(() => ({
  meetingSchema: vi.fn(),
  interrupt: vi.fn(),
  dispose: vi.fn(),
  speechStore: vi.fn(),
  install: vi.fn().mockResolvedValue({ id: 'approved' }),
  authorize: vi.fn(),
  restore: vi.fn().mockResolvedValue(undefined),
  rows: vi.fn().mockResolvedValue([])
}));
vi.mock('@keeco/local-schema', async (load) => ({
  ...(await load<typeof import('@keeco/local-schema')>()),
  applyMeetingSchema: calls.meetingSchema
}));
vi.mock('../packages/plugins/src/modules/meeting/portable.js', () => ({
  meetingProjection: {},
  interruptLocalMeetings: calls.interrupt,
  createMeetingStore: vi.fn(),
  createMeetingTaskPort: vi.fn(),
  createMeetingService: () => ({ catalog: async () => [], dispose: calls.dispose })
}));
vi.mock('../apps/mobile/host/trusted-account-connection-entries.js', () => ({
  MobileSecretsOutboundSealer: class {}
}));
vi.mock('@keeco/asr/portable', async (load) => ({
  ...(await load<typeof import('@keeco/asr/portable')>()),
  openSqliteAsrStore: calls.speechStore,
  AsrService: class {
    async getPreferenceView() {
      return { configured: false };
    }
  }
}));
vi.mock('@keeco/plugins/composition/portable', async (load) => ({
  ...(await load<typeof import('@keeco/plugins/composition/portable')>()),
  initializeHostBundle: calls.install
}));
vi.mock('@keeco/plugin-platform/portable', async (load) => ({
  ...(await load<typeof import('@keeco/plugin-platform/portable')>()),
  openSqliteStandardPluginStore: async () => ({}),
  StandardPluginService: class {
    listRevisions = async () => [];
    installationContext = calls.rows;
    listInstallations = calls.rows;
    assertAction = calls.authorize;
    reconcileTransitions = async () => ({ failed: [] });
    restoreProcessResources = calls.restore;
    inspect = async () => ({ installation: { id: 'approved' } });
  }
}));
vi.mock('@keeco/execution-plane/harness-portable', () => ({
  coreFilesPermissionScope: vi.fn(() => ({ current: vi.fn(), predicates: vi.fn() })),
  SqliteApplicationPermissionDeclarations: {
    open: async () => ({ bindInstallationPredicates: vi.fn() })
  }
}));

const resolve = async () =>
  ({ ownerId: 'owner', scope: { tenantId: 'tenant', userId: 'user' } }) as never;

it('shares the first meeting open, defers personal speech storage and refuses use after disposal', async () => {
  const meeting = await registerTrustedMeetings({
    composition: {
      mount: async ({
        plugin
      }: import('@keeco/plugins/composition/portable').PluginRegistration) => {
        await (plugin as { apply(ctx: unknown): Promise<void> }).apply({
          effect: vi.fn(),
          provide: vi.fn()
        });
        return {} as never;
      }
    },
    driver: {},
    resolve
  } as never);
  const speech = await openTrustedSpeech({
    driver: {} as never,
    resolveCurrent: resolve,
    secrets: {} as never,
    nativeDial: vi.fn()
  });
  expect(meeting.service.available).toBe(true);
  expect(calls.meetingSchema).not.toHaveBeenCalled();
  expect(calls.interrupt).not.toHaveBeenCalled();
  expect(await speech.entries.get('speech.models')!({})).toEqual({ models: [] });
  expect(calls.speechStore).not.toHaveBeenCalled();
  const list = () => meeting.entries.get('meeting.list')!({});
  const preferences = () => speech.entries.get('speech.preference.get')!({});
  expect(await Promise.all([list(), list()])).toEqual([[], []]);
  expect(calls.meetingSchema).toHaveBeenCalledOnce();
  expect(calls.interrupt).toHaveBeenCalledOnce();
  calls.speechStore.mockRejectedValueOnce(new Error('closed'));
  expect(await preferences()).toMatchObject({ ok: false, status: 503 });
  expect(await Promise.all([preferences(), preferences()])).toMatchObject([
    { configured: false },
    { configured: false }
  ]);
  expect(calls.speechStore).toHaveBeenCalledTimes(2);
  await meeting.service.dispose();
  await speech.dispose();
  expect(calls.dispose).toHaveBeenCalledOnce();
  expect(meeting.service.available).toBe(false);
  expect(await preferences()).toMatchObject({ ok: false, status: 503 });
  expect(calls.speechStore).toHaveBeenCalledTimes(2);
});

it('reads the shipped catalog without probing or activating and refuses stale or revoked offers', async () => {
  const registry = await openTrustedPluginRegistry({
    driver: {} as never,
    artifacts: {} as never,
    runs: {} as never,
    permissions: { attachApplications: vi.fn() },
    composition: { mountAll: vi.fn() } as never,
    platform: 'android',
    resolve
  });
  const probe = vi.fn();
  await registry.register('meeting', {
    mounted: true,
    destination: 'meeting',
    active: () => true,
    probe
  });
  expect((await registry.uiAvailability())('meeting')).toBe(true);
  const { packages } = (await registry.entries.get('plugin.packages.list')!(null)) as {
    packages: { builtin?: string; digest: string }[];
  };
  expect(await registry.entries.get('plugin.installations.list')!(null)).toEqual([]);
  const offer = packages.find((pkg) => pkg.builtin === 'meeting')!;
  const control = registry.entries.get('plugin.installations.control')!;
  const request = { action: 'install', builtin: 'meeting', digest: offer.digest };
  expect(await control({ ...request, digest: 'sha256:' + 'a'.repeat(64) })).toMatchObject({
    ok: false,
    status: 409
  });
  expect(await control({ ...request, builtin: 'unlisted' })).toMatchObject({
    ok: false,
    status: 409
  });
  expect(probe).not.toHaveBeenCalled();
  expect(calls.restore).not.toHaveBeenCalled();
  expect(calls.install).not.toHaveBeenCalled();
  expect(await control(request)).toMatchObject({ id: 'approved' });
  expect(calls.authorize).toHaveBeenCalledWith(
    expect.objectContaining({ subjectId: 'user' }),
    'install',
    { scopeKind: 'user', scopeId: 'user' }
  );
  expect(calls.install).toHaveBeenCalledOnce();
  expect(calls.install.mock.calls[0]![2].supply.packageKey).toBe('@keeco/plugins/meeting');
  calls.rows.mockResolvedValue([
    {
      revision: { packageKey: '@keeco/plugins/meeting' },
      installation: {
        scopeKind: 'user',
        scopeId: 'user',
        desiredState: 'enabled',
        observedState: 'active',
        revokedAt: 1
      },
      control: { phase: 'idle' },
      codeApproved: true
    }
  ]);
  expect((await registry.uiAvailability())('meeting')).toBe(false);
  expect(await control(request)).toMatchObject({ ok: false, status: 409 });
  expect(calls.install).toHaveBeenCalledOnce();
});
