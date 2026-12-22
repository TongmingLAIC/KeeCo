import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import { MemoryRouter, useLocation, useNavigate } from 'react-router-dom';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { MobileDeviceResult } from '@keeco/contracts/mobile-device';
import type { AuthUser } from '@keeco/shared/auth';
import { apiGet } from '@keeco/shared/api/client';
import { markSessionPresent, markSessionAbsent } from '@keeco/shared/api/session';
import { describeMobileDevice, performMobileDeviceAction } from '@keeco/shared/api/mobileDevice';
import { withPluginDeactivation } from '@keeco/shared/pluginUI/deactivation';
import { useContext } from 'react';
import { SlotOutlet } from '@keeco/components/advanced/PluginSurface';
import { UISurfaceProvider } from '@keeco/shared/pluginUI/index';
import { systemUI } from '@keeco/plugins/composition/system-ui';
import { createApplicationUI } from './plugins/runtime';
import { SelectionPublisherContext, HomeSelectionContext, useHomeSelection } from './homeSelection';

let activeUser: AuthUser;
vi.mock('@keeco/shared/auth', () => ({ useAuth: () => ({ user: activeUser }) }));

vi.mock('@keeco/shared/api/client', async (original) => ({
  ...(await original<typeof import('@keeco/shared/api/client')>()),
  apiGet: vi.fn()
}));
vi.mock('@keeco/shared/api/mobileDevice', () => ({
  describeMobileDevice: vi.fn(),
  performMobileDeviceAction: vi.fn()
}));
const describe = vi.mocked(describeMobileDevice);
const take = vi.mocked(performMobileDeviceAction);
const user: AuthUser = {
  kind: 'local-owner',
  ownerId: 'principal',
  id: 'subject',
  tenantId: 'tenant',
  deviceId: 'phone',
  roles: [],
  email: '',
  name: ''
};
const { packageKey, key, version } = systemUI['android-assistant']!;
const installation = {
  id: '01900000-0000-7000-8000-000000000081',
  controlVersion: 1,
  desiredState: 'enabled',
  observedState: 'active',
  scopeKind: 'user',
  scopeId: user.id,
  tenantId: user.tenantId
};
const row = {
  installation,
  control: { phase: 'idle' },
  codeApproved: true,
  revision: {
    packageKey,
    originalVersion: version,
    components: [{ kind: 'bundle-host', id: 'host' }]
  }
};

const runtimes = new Set<ReturnType<typeof createApplicationUI>>();
const binding = { pluginKey: key, version, active: true, generation: 'assistant-1' };

function mount() {
  const runtime = createApplicationUI({ bindings: [binding] });
  runtimes.add(runtime);
  const view = renderHook(
    () => ({
      location: useLocation(),
      navigate: useNavigate(),
      entry: useContext(HomeSelectionContext)
    }),
    {
      wrapper: ({ children }) => {
        const { selection, publish } = useHomeSelection();
        return (
          <MemoryRouter initialEntries={['/?homeDevice=remote']}>
            <UISurfaceProvider value={runtime.registry}>
              <SelectionPublisherContext value={publish}>
                <SlotOutlet name="application.runtime" owner={{ scopeKey: 'application' }} />
              </SelectionPublisherContext>
              <HomeSelectionContext value={selection}>{children}</HomeSelectionContext>
            </UISurfaceProvider>
          </MemoryRouter>
        );
      }
    }
  );
  return { ...view, runtime };
}

beforeEach(() => {
  activeUser = user;
  vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue('Android');
  vi.stubGlobal('__keecoNativeBridge', { request: vi.fn() });
  vi.mocked(apiGet).mockResolvedValue([row]);
  describe.mockResolvedValue({ actions: ['assistant.take'], shared: false });
});
afterEach(async () => {
  cleanup();
  for (const runtime of runtimes) await runtime.dispose();
  runtimes.clear();
  markSessionAbsent();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.resetAllMocks();
});

it('rearms after the native session is first marked present without changing the principal', async () => {
  const { result } = mount();
  await waitFor(() => expect(describe).toHaveBeenCalledOnce());
  await act(async () => markSessionPresent());
  await waitFor(() => expect(describe).toHaveBeenCalledTimes(2));
  describe.mockResolvedValueOnce({
    assistantPending: true,
    actions: ['assistant.take'],
    shared: false
  });
  await act(async () => window.dispatchEvent(new Event('keeco:assistant-available')));
  await waitFor(() => expect(result.current.entry).toBeTruthy());
  expect(result.current.location).toMatchObject({ pathname: '/', search: '', state: null });
});

it('routes a cold launch to the local home with no context in history, and applies the selection only once', async () => {
  describe.mockResolvedValueOnce({
    assistantPending: true,
    actions: ['assistant.take'],
    shared: false
  });
  take.mockResolvedValue({ status: 'completed', data: { pending: true, text: '明确选择的文字' } });
  const { result } = mount();
  await waitFor(() => expect(result.current.entry).toBeTruthy());
  expect(result.current.location).toMatchObject({ pathname: '/', search: '', state: null });
  expect(take).not.toHaveBeenCalled();
  const append = vi.fn();
  const first = result.current.entry!;
  await act(async () => {
    first.receive(append);
    first.receive(append);
    window.dispatchEvent(new Event('keeco:assistant-available'));
    document.dispatchEvent(new Event('visibilitychange'));
  });
  await waitFor(() => expect(result.current.entry).not.toBe(first));
  const ready = result.current.entry!;
  act(() => {
    ready.receive(append);
    ready.receive(append);
  });
  expect(take).toHaveBeenCalledExactlyOnceWith('assistant.take', {}, expect.any(AbortSignal), {
    ownerId: user.ownerId,
    installationId: installation.id
  });
  expect(append).toHaveBeenCalledExactlyOnceWith('明确选择的文字');
  await waitFor(() => expect(describe).toHaveBeenCalledTimes(2));
  expect(result.current.entry).toBeUndefined();
});

it('rejects cached draft callbacks on a remote route, even when focus returns and take resolves late', async () => {
  describe.mockResolvedValueOnce({
    assistantPending: true,
    actions: ['assistant.take'],
    shared: false
  });
  let release!: (result: MobileDeviceResult) => void;
  take.mockImplementation(
    () =>
      new Promise((resolve) => {
        release = resolve;
      })
  );
  const { result } = mount();
  await waitFor(() => expect(result.current.entry).toBeTruthy());
  const original = result.current.entry!;
  const append = vi.fn();
  await act(async () => result.current.navigate('/?homeDevice=other'));
  expect(result.current.entry).toBeUndefined();
  await act(async () => original.receive(append));
  expect(take).not.toHaveBeenCalled();
  await act(async () => result.current.navigate('/'));
  await act(async () => result.current.entry?.receive(append));
  await waitFor(() => expect(take).toHaveBeenCalledOnce());
  await act(async () => result.current.navigate('/session/peer?device=other'));
  await act(async () =>
    release({ status: 'completed', data: { pending: true, text: '本人选择' } })
  );
  await act(async () => window.dispatchEvent(new Event('focus')));
  expect(result.current.location.search).toBe('?device=other');
  expect(result.current.entry).toBeUndefined();
  expect(append).not.toHaveBeenCalled();
  await act(async () => result.current.navigate('/'));
  const ready = result.current.entry!;
  await act(async () => result.current.navigate('/?homeDevice=other'));
  act(() => ready.receive(append));
  expect(append).not.toHaveBeenCalled();
  await act(async () => result.current.navigate('/'));
  act(() => result.current.entry?.receive(append));
  expect(append).toHaveBeenCalledExactlyOnceWith('本人选择');
  expect(take).toHaveBeenCalledOnce();
});

it('requires both an enabled assistant action and a matching installation before navigating', async () => {
  describe.mockResolvedValueOnce({ assistantPending: true, actions: [], shared: false });
  vi.mocked(apiGet).mockResolvedValueOnce([{ ...row, codeApproved: false }]);
  const { result } = mount();
  await waitFor(() => expect(describe).toHaveBeenCalledOnce());
  expect(apiGet).not.toHaveBeenCalled();
  describe.mockResolvedValue({
    assistantPending: true,
    actions: ['assistant.take'],
    shared: false
  });
  await act(async () => window.dispatchEvent(new Event('keeco:assistant-available')));
  await waitFor(() => expect(apiGet).toHaveBeenCalledOnce());
  expect(result.current.location.search).toBe('?homeDevice=remote');
  expect(result.current.entry).toBeUndefined();
  document.dispatchEvent(new Event('visibilitychange'));
  await waitFor(() => expect(result.current.entry).toBeTruthy());
  expect(result.current.location.search).toBe('');
  expect(take).not.toHaveBeenCalled();
});

it.each(['logout', 'disabled', 'cancelled', 'empty'] as const)(
  'drops a stale or empty assistant response (%s)',
  async (reason) => {
    describe.mockResolvedValueOnce({
      assistantPending: true,
      actions: ['assistant.take'],
      shared: false
    });
    let release!: (result: MobileDeviceResult) => void;
    take.mockImplementation(
      () =>
        new Promise((resolve) => {
          release = resolve;
        })
    );
    const { result, rerender } = mount();
    await waitFor(() => expect(result.current.entry).toBeTruthy());
    const append = vi.fn();
    await act(async () => result.current.entry?.receive(append));
    await waitFor(() => expect(take).toHaveBeenCalledOnce());
    if (reason === 'logout') {
      activeUser = { ...user, ownerId: 'other' };
      rerender();
    }
    if (reason === 'disabled')
      await act(async () => withPluginDeactivation({ packageKey }, async () => {}));
    await act(async () =>
      release(
        reason === 'cancelled'
          ? { status: 'cancelled' }
          : {
              status: 'completed',
              data: reason === 'empty' ? { pending: false } : { pending: true, text: 'private' }
            }
      )
    );
    await waitFor(() => expect(result.current.entry).toBeUndefined());
    expect(append).not.toHaveBeenCalled();
  }
);

it('stops claiming requests on runtime disposal and requires a fresh claim after reactivation', async () => {
  describe.mockResolvedValue({
    assistantPending: true,
    actions: ['assistant.take'],
    shared: false
  });
  const { result, runtime } = mount();
  await waitFor(() => expect(result.current.entry).toBeTruthy());
  const stale = result.current.entry!;
  await act(async () => {
    await runtime.reconcile({ bindings: [] });
  });
  await waitFor(() => expect(result.current.entry).toBeUndefined());
  act(() => {
    stale.receive(vi.fn());
    window.dispatchEvent(new Event('keeco:assistant-available'));
  });
  expect(take).not.toHaveBeenCalled();
  expect(describe).toHaveBeenCalledOnce();
  await act(async () => {
    await runtime.reconcile({ bindings: [{ ...binding, generation: 'assistant-2' }] });
  });
  await waitFor(() => expect(result.current.entry).toBeTruthy());
  expect(result.current.entry).not.toBe(stale);
  expect(describe).toHaveBeenCalledTimes(2);
  expect(take).not.toHaveBeenCalled();
});

it.each([
  ['a different release', [{ ...row, revision: { ...row.revision, originalVersion: '0.0.1' } }]],
  ['ambiguous installations', [row, row]]
] as const)('ignores a pending selection with %s', async (_reason, rows) => {
  vi.mocked(apiGet).mockResolvedValueOnce(rows);
  describe.mockResolvedValue({
    assistantPending: true,
    actions: ['assistant.take'],
    shared: false
  });
  const { result } = mount();
  await waitFor(() => expect(apiGet).toHaveBeenCalledOnce());
  expect(result.current.entry).toBeUndefined();
  expect(result.current.location.search).toBe('?homeDevice=remote');
  expect(take).not.toHaveBeenCalled();
});
