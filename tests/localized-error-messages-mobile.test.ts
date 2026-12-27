import { expect, it, vi } from 'vitest';
import { registerTrustedMeetings } from '../packages/plugins/src/modules/meeting/mobile-entries.js';
import { openTrustedPluginRegistry } from '../apps/mobile/host/trusted-plugin-registry.js';

const CHINESE = /[\u3400-\u9fff]/u;

const calls = vi.hoisted(() => ({
  meetingSchema: vi.fn(),
  interrupt: vi.fn(),
  dispose: vi.fn(),
  behavior: { catalog: 'ok' as 'ok' | 'validate', audio: false },
  meetingOptions: undefined as
    | {
        validateActor: (expected: Record<string, string>) => Promise<void>;
        verifyAudio: (actor: Record<string, string>, id: string) => Promise<unknown>;
      }
    | undefined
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
  createMeetingService: (options: NonNullable<typeof calls.meetingOptions>) => {
    calls.meetingOptions = options;
    const actor = { ownerId: 'owner', tenantId: 'tenant', userId: 'user' };
    return {
      catalog: async () => {
        if (calls.behavior.catalog === 'validate')
          await options.validateActor({ ownerId: 'other', tenantId: 'tenant', userId: 'user' });
        return [];
      },
      get: async () => ({ meeting: null }),
      command: async () => {
        if (calls.behavior.audio) await options.verifyAudio(actor, 'm-1');
        return { meeting: null };
      },
      dispose: calls.dispose
    };
  }
}));
vi.mock('../apps/mobile/host/trusted-account-connection-entries.js', () => ({
  MobileSecretsOutboundSealer: class {}
}));
vi.mock('@keeco/asr/portable', async (load) => ({
  ...(await load<typeof import('@keeco/asr/portable')>())
}));
vi.mock('@keeco/plugins/composition/portable', async (load) => ({
  ...(await load<typeof import('@keeco/plugins/composition/portable')>()),
  initializeHostBundle: vi.fn().mockResolvedValue({ id: 'approved' })
}));
vi.mock('@keeco/plugin-platform/portable', async (load) => ({
  ...(await load<typeof import('@keeco/plugin-platform/portable')>()),
  openSqliteStandardPluginStore: async () => ({}),
  StandardPluginService: class {
    listRevisions = async () => [];
    installationContext = async () => [];
    listInstallations = async () => [];
    assertAction = vi.fn();
    reconcileTransitions = async () => ({ failed: [] });
    restoreProcessResources = vi.fn().mockResolvedValue(undefined);
    inspect = async () => ({ installation: { id: 'approved' } });
  }
}));
vi.mock('@keeco/execution-plane/harness-portable', () => ({
  coreFilesPermissionScope: vi.fn(() => ({ current: vi.fn(), predicates: vi.fn() })),
  SqliteApplicationPermissionDeclarations: {
    open: async () => ({ bindInstallationPredicates: vi.fn() })
  }
}));

const owner = {
  ownerId: 'owner',
  deviceId: 'device',
  scope: { tenantId: 'tenant', userId: 'user' }
};

async function openMeetings(resolved: unknown = owner) {
  return registerTrustedMeetings({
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
    resolve: async () => resolved as never,
    sessions: {},
    projects: { sessionProjects: async () => [] },
    service: {},
    admission: {},
    runs: {},
    ledger: {}
  } as never);
}

it('localizes meeting entry invalid, unauthenticated and service failures', async () => {
  calls.behavior.catalog = 'ok';
  calls.behavior.audio = false;
  const meeting = await openMeetings();
  const list = meeting.entries.get('meeting.list')!;
  const command = meeting.entries.get('meeting.command')!;
  const sessionId = '019a0000-0000-7000-8000-000000000001';

  expect(await list({ bogus: 1 })).toEqual({
    ok: false,
    status: 400,
    code: 'INVALID_REQUEST',
    message: '请求内容无效，请检查后重试。'
  });
  expect(await list({})).toEqual([]);

  calls.behavior.catalog = 'validate';
  expect(await list({})).toEqual({
    ok: false,
    status: 403,
    code: 'INVALID_REQUEST',
    message: '无权访问该会议。'
  });
  calls.behavior.catalog = 'ok';

  calls.behavior.audio = true;
  expect(await command({ sessionId, command: {} })).toEqual({
    ok: false,
    status: 503,
    code: 'SERVICE_UNAVAILABLE',
    message: '录音附件存储暂不可用，请保留本机录音后重试。'
  });
  calls.behavior.audio = false;
  expect(await command({ sessionId, command: {} })).toEqual({ meeting: null });

  const anonymous = await openMeetings(null);
  expect(await anonymous.entries.get('meeting.list')!({})).toEqual({
    ok: false,
    status: 401,
    code: 'INVALID_REQUEST',
    message: '请重新打开 KeeCo。'
  });
});

it('localizes mobile plugin registry refusals', async () => {
  const registry = await openTrustedPluginRegistry({
    driver: {} as never,
    artifacts: {} as never,
    runs: {} as never,
    permissions: { attachApplications: vi.fn() },
    composition: { mountAll: vi.fn() } as never,
    platform: 'android',
    resolve: async () => owner as never
  });
  await registry.register('meeting', {
    mounted: true,
    destination: 'meeting',
    active: () => true,
    probe: vi.fn()
  });
  const { packages } = (await registry.entries.get('plugin.packages.list')!(null)) as {
    packages: { builtin?: string; digest: string }[];
  };
  const offer = packages.find((pkg) => pkg.builtin === 'meeting')!;
  const control = registry.entries.get('plugin.installations.control')!;
  const refused = await control({
    action: 'install',
    builtin: 'meeting',
    digest: 'sha256:' + 'a'.repeat(64)
  });
  expect(refused).toMatchObject({ ok: false, status: 409, code: 'conflict' });
  expect((refused as { message: string }).message).toMatch(CHINESE);
  const unlisted = await control({ action: 'install', builtin: 'unlisted', digest: offer.digest });
  expect(unlisted).toMatchObject({ ok: false, status: 409, code: 'conflict' });
  expect((unlisted as { message: string }).message).toMatch(CHINESE);

  const anonymous = await openTrustedPluginRegistry({
    driver: {} as never,
    artifacts: {} as never,
    runs: {} as never,
    permissions: { attachApplications: vi.fn() },
    composition: { mountAll: vi.fn() } as never,
    platform: 'android',
    resolve: async () => null
  });
  expect(await anonymous.entries.get('plugin.packages.list')!(null)).toEqual({
    ok: false,
    status: 401,
    code: 'unauthenticated',
    message: '请先登录。'
  });
  expect(
    await anonymous.entries.get('plugin.installations.control')!({
      action: 'install',
      builtin: 'meeting',
      digest: offer.digest
    })
  ).toEqual({
    ok: false,
    status: 401,
    code: 'unauthenticated',
    message: '请先登录。'
  });
});
