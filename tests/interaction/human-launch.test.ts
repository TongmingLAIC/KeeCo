import { describe, it, expect, vi } from 'vitest';
import { newEntityId } from '@keeco/ids';
import { InMemoryInteractionStore } from '@keeco/interaction-runtime';
import { createHumanInteractionLauncher } from '../../apps/api/src/interaction-human-launch.js';
import { DeterministicProvider } from './helpers/deterministic.js';

function setup() {
  const accountId = newEntityId(),
    store = new InMemoryInteractionStore();
  const provider = new DeterministicProvider();
  const directory = {
    kind: 'account' as const,
    subjectOfAuthentication: vi.fn(async (): Promise<string | null> => accountId),
    subjectOfUser: async () => null,
    ownerContextOfSubject: vi.fn(async () => ({ tenantId: newEntityId(), userId: newEntityId() }))
  };
  const principal = {
    accountId,
    accountAuthentication: { kind: 'account-session' as const, accountId, sessionId: newEntityId() }
  };
  const input = {
    store,
    directory,
    workspaceId: newEntityId(),
    browser: null,
    computer: { provider, nodeId: newEntityId(), maxLive: 1 },
    keecoGrant: async () => 'granted' as const
  };
  const launch = createHumanInteractionLauncher(input);
  return { accountId, store, provider, directory, principal, launch, input };
}
describe('explicit human resource launch', () => {
  it('never attaches a real desktop from an account session, even with the computer grant', async () => {
    const f = setup();
    const open = vi.spyOn(f.provider, 'open');
    const launch = createHumanInteractionLauncher({
      ...f.input,
      computer: { ...f.input.computer, desktop: true }
    });
    await expect(launch(f.principal, { kind: 'computer', desktop: true })).rejects.toMatchObject({
      code: 'resource_use_forbidden'
    });
    expect(open).not.toHaveBeenCalled();
  });
  it('associates only an authorized session and rechecks after opening', async () => {
    const f = setup(),
      sessionId = newEntityId();
    const assertSession = vi.fn(async () => {});
    const launch = createHumanInteractionLauncher({ ...f.input, assertSession });
    const resource = await launch(f.principal, {
      kind: 'computer',
      appRef: 'com.apple.calculator',
      sessionId
    });
    expect(assertSession).toHaveBeenCalledTimes(2);
    expect(
      (await f.store.listSessionResources({ sessionId, ownerSubjectId: f.accountId })).map(
        (row) => row.id
      )
    ).toEqual([resource.resourceId]);
    expect(
      await f.store.listSessionResources({ sessionId, ownerSubjectId: newEntityId() })
    ).toEqual([]);
  });
  it('refuses unauthorized session association before allocating a resource', async () => {
    const f = setup();
    const launch = createHumanInteractionLauncher({
      ...f.input,
      assertSession: async () => {
        throw Error('session denied');
      }
    });
    await expect(
      launch(f.principal, {
        kind: 'computer',
        appRef: 'com.apple.calculator',
        sessionId: newEntityId()
      })
    ).rejects.toThrow('session denied');
    expect(
      await f.store.countResourcesByNode(f.input.computer.nodeId, [
        'ready',
        'active',
        'provisioning'
      ])
    ).toBe(0);
  });
  it('closes the allocated resource when session authority changes during opening', async () => {
    const f = setup();
    let calls = 0;
    const launch = createHumanInteractionLauncher({
      ...f.input,
      assertSession: async () => {
        if (++calls > 1) throw Error('session revoked');
      }
    });
    await expect(
      launch(f.principal, {
        kind: 'computer',
        appRef: 'com.apple.calculator',
        sessionId: newEntityId()
      })
    ).rejects.toThrow('session revoked');
    expect(
      await f.store.countResourcesByNode(f.input.computer.nodeId, [
        'ready',
        'active',
        'provisioning'
      ])
    ).toBe(0);
  });

  it('uses host owner authority locally and rejects cloud proofs or mismatched owner scope', async () => {
    const f = setup();
    const principal = {
      kind: 'local-owner' as const,
      ownerId: newEntityId(),
      userId: newEntityId(),
      tenantId: newEntityId()
    };
    let active = true;
    const directory = {
      kind: 'local-owner' as const,
      subjectOfAuthentication: async () => null,
      subjectOfUser: async (id: string) =>
        active && id === principal.userId ? principal.ownerId : null,
      ownerContextOfSubject: async (id: string) =>
        active && id === principal.ownerId
          ? { userId: principal.userId, tenantId: principal.tenantId }
          : null
    };
    const launch = createHumanInteractionLauncher({ ...f.input, directory });
    const request = { kind: 'computer' as const, appRef: 'com.apple.calculator' };
    await expect(launch({ ...principal, tenantId: newEntityId() }, request)).rejects.toMatchObject({
      code: 'resource_use_forbidden'
    });
    await expect(launch(f.principal as never, request)).rejects.toMatchObject({
      code: 'resource_use_forbidden'
    });
    const row = await launch(principal, request);
    expect((await f.store.getResource(row.resourceId))?.ownerSubjectId).toBe(principal.ownerId);
    active = false;
    await expect(launch(principal, request)).rejects.toMatchObject({
      code: 'resource_use_forbidden'
    });
  });
  it('uses verified account ownership and grants a human lease without agent authority', async () => {
    const f = setup();
    const row = await f.launch(f.principal as never, {
      kind: 'computer',
      appRef: 'com.apple.calculator'
    });
    expect((await f.store.getResource(row.resourceId))?.ownerSubjectId).toBe(f.accountId);
    expect((await f.store.listActiveLeases())[0]).toMatchObject({
      mode: 'human',
      holder: { kind: 'controller', subjectId: f.accountId }
    });
  });
  it('refuses forged account identity before provisioning', async () => {
    const f = setup();
    await expect(
      f.launch({ ...f.principal, accountId: newEntityId() } as never, {
        kind: 'computer',
        appRef: 'com.apple.calculator'
      })
    ).rejects.toMatchObject({ code: 'resource_use_forbidden' });
    expect(await f.store.countResourcesByNode(f.input.computer.nodeId, ['ready', 'active'])).toBe(
      0
    );
  });
  it('closes the allocated application if session proof is revoked during opening', async () => {
    const f = setup();
    f.directory.subjectOfAuthentication.mockResolvedValueOnce(f.accountId).mockResolvedValue(null);
    await expect(
      f.launch(f.principal as never, { kind: 'computer', appRef: 'com.apple.calculator' })
    ).rejects.toMatchObject({ code: 'resource_use_forbidden' });
    expect(await f.store.countResourcesByNode(f.input.computer.nodeId, ['ready', 'active'])).toBe(
      0
    );
  });
  it('rejects a user link or old session without an account-session proof', async () => {
    const f = setup();
    await expect(
      f.launch(
        {
          accountId: f.accountId,
          session: { id: newEntityId() },
          authenticatedUserId: newEntityId()
        } as never,
        { kind: 'computer', appRef: 'com.apple.calculator' }
      )
    ).rejects.toMatchObject({ code: 'resource_use_forbidden' });
    expect(await f.store.countResourcesByNode(f.input.computer.nodeId, ['ready', 'active'])).toBe(
      0
    );
  });
  it('does not launch when KeeCo authorization is denied, revoked, or missing', async () => {
    for (const grant of ['denied', 'revoked', 'unset'] as const) {
      const f = setup();
      const launch = createHumanInteractionLauncher({
        ...f.input,
        keecoGrant: async () => grant
      });
      await expect(
        launch(f.principal as never, { kind: 'computer', appRef: 'com.apple.calculator' })
      ).rejects.toMatchObject({ code: 'resource_use_forbidden' });
      expect(f.provider.openCalls).toBe(0);
    }
    const missing = setup();
    const { keecoGrant: _grant, ...withoutGrant } = missing.input;
    const launch = createHumanInteractionLauncher(withoutGrant);
    await expect(
      launch(missing.principal as never, { kind: 'computer', appRef: 'com.apple.calculator' })
    ).rejects.toThrow('尚未获得 KeeCo 授权');
    expect(missing.provider.openCalls).toBe(0);
  });
  it('does not launch when the device is unreachable or OS authorization is denied', async () => {
    const unreachable = setup();
    unreachable.provider.describe = async () => {
      throw new Error('driver transport failure');
    };
    await expect(
      unreachable.launch(unreachable.principal as never, {
        kind: 'computer',
        appRef: 'com.apple.calculator'
      })
    ).rejects.toThrow('执行设备当前不可达');
    expect(unreachable.provider.openCalls).toBe(0);

    const denied = setup();
    const described = await denied.provider.describe();
    denied.provider.describe = async () => ({
      ...described,
      available: false,
      permissionStates: [{ permission: 'screen_capture', state: 'denied' }]
    });
    await expect(
      denied.launch(denied.principal as never, { kind: 'computer', appRef: 'com.apple.calculator' })
    ).rejects.toThrow('系统权限设置');
    expect(denied.provider.openCalls).toBe(0);
  });
  it('honors host capacity and unavailable provider', async () => {
    const f = setup();
    await f.launch(f.principal as never, { kind: 'computer', appRef: 'com.apple.calculator' });
    await expect(
      f.launch(f.principal as never, { kind: 'computer', appRef: 'com.apple.calculator' })
    ).rejects.toMatchObject({ code: 'view_not_negotiable' });
    await expect(
      f.launch(f.principal as never, { kind: 'browser', url: 'https://example.com' })
    ).rejects.toMatchObject({ code: 'not_implemented' });
  });
  it('reports a missing browser runtime separately from OS permissions', async () => {
    const f = setup();
    const caps = await f.provider.describe();
    f.provider.describe = async () => ({
      ...caps,
      available: false,
      permissionStates: [{ permission: 'screen_capture', state: 'not_applicable' }],
      availabilityReason: '浏览器运行环境尚未安装'
    });
    const launch = createHumanInteractionLauncher({ ...f.input, browser: f.input.computer });
    await expect(
      launch(f.principal as never, { kind: 'browser', url: 'https://example.com' })
    ).rejects.toThrow('浏览器运行环境尚未安装');
    expect(f.provider.openCalls).toBe(0);
  });
});

it('reports failed browser navigation without leaking a live resource and permits an explicit retry', async () => {
  const f = setup();
  const provider = Object.assign(f.provider, {
    noteBinding: vi.fn(),
    navigate: vi
      .fn()
      .mockRejectedValueOnce(new Error('page.goto: network failure'))
      .mockResolvedValue({ url: 'https://example.test/', revision: 1 })
  });
  const browser = { provider, nodeId: newEntityId(), maxLive: 1 };
  const launch = createHumanInteractionLauncher({ ...f.input, browser });
  const request = { kind: 'browser' as const, url: 'https://example.test' };
  await expect(launch(f.principal, request)).rejects.toMatchObject({
    code: 'view_not_negotiable',
    message: '无法打开此网页，请检查网址、网络或访问权限后重试。'
  });
  expect(provider.closeCalls).toBe(1);
  expect(await f.store.countResourcesByNode(browser.nodeId, ['ready', 'active'])).toBe(0);
  expect(await f.store.listActiveLeases()).toHaveLength(0);
  const resource = await launch(f.principal, request);
  expect(resource.kind).toBe('browser');
  expect(await f.store.countResourcesByNode(browser.nodeId, ['ready', 'active'])).toBe(1);
});

it('lets a second browser navigate while the first waits for its response and still enforces capacity', async () => {
  const f = setup();
  const slowUrl = 'https://slow.example.test/';
  const fastUrl = 'https://fast.example.test/';
  const committedUrl = 'https://fast.example.test/redirected';
  const started = Promise.withResolvers<void>();
  const slow = Promise.withResolvers<{ url: string; revision: number }>();
  const provider = Object.assign(f.provider, {
    noteBinding: vi.fn(),
    navigate: vi.fn(async (_binding, url: string) => {
      if (url !== slowUrl) return { url: committedUrl, revision: 1 };
      started.resolve();
      return slow.promise;
    })
  });
  const recordBrowserPage = vi.fn(async () => {});
  const launch = createHumanInteractionLauncher({
    ...f.input,
    browser: { provider, nodeId: newEntityId(), maxLive: 2 },
    recordBrowserPage
  });
  const first = launch(f.principal, { kind: 'browser', url: slowUrl });
  try {
    await started.promise;
    const second = await launch(f.principal, { kind: 'browser', url: fastUrl });
    expect(second.url).toBe(committedUrl);
    expect(recordBrowserPage).toHaveBeenCalledWith(second.resourceId, committedUrl);
    await expect(launch(f.principal, { kind: 'browser', url: fastUrl })).rejects.toThrow(
      '此设备已达到并发上限'
    );
  } finally {
    slow.resolve({ url: slowUrl, revision: 1 });
    await first;
  }
});
