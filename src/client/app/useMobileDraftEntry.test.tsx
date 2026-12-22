import { act, cleanup, renderHook } from '@testing-library/react';
import { MemoryRouter, useLocation, useNavigate } from 'react-router-dom';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { markSessionAbsent, markSessionPresent } from '@keeco/shared/api/session';
import type { AuthUser } from '@keeco/shared/auth';
import { useMobileDraftEntry } from './useMobileDraftEntry';

const user: AuthUser = {
  kind: 'local-owner',
  id: 'owner-id',
  tenantId: 'tenant',
  ownerId: 'owner',
  deviceId: 'device',
  roles: [],
  name: '',
  email: ''
};
function mount() {
  return renderHook(
    (owner: AuthUser | undefined) => ({
      entry: useMobileDraftEntry(owner),
      location: useLocation(),
      navigate: useNavigate()
    }),
    {
      initialProps: user as AuthUser | undefined,
      wrapper: ({ children }) => (
        <MemoryRouter initialEntries={['/?homeDevice=remote']}>{children}</MemoryRouter>
      )
    }
  );
}
function launch(detail: unknown) {
  let accepted = false;
  act(() => {
    accepted = !window.dispatchEvent(
      new CustomEvent('keeco:system-entry', { cancelable: true, detail })
    );
  });
  return accepted;
}
beforeEach(() => {
  vi.stubGlobal('__keecoNativeBridge', { request: vi.fn() });
  markSessionPresent();
});
afterEach(() => {
  cleanup();
  markSessionAbsent();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});
it.each([
  ['draftFile', 'file'],
  ['draftPhoto', 'photo'],
  ['draftPhotos', 'photos']
])('takes only a fixed %s in a new local draft, once', (detail, action) => {
  const { result, rerender } = mount();
  expect(result.current.location.search).not.toBe('');
  for (const invalid of [
    detail + '?file=/etc/a',
    { detail },
    [detail],
    'https://example.org',
    'draftVideo',
    'draftAudio',
    '__proto__'
  ])
    expect(launch(invalid)).toBe(false);
  expect(launch(detail)).toBe(true);
  expect(result.current.location).toMatchObject({ pathname: '/', search: '', state: null });
  const held = result.current.entry!;
  expect(held.ownerId).toBe('owner');
  act(() => {
    expect(held.take()).toBe(action);
    expect(held.take()).toBeUndefined();
  });
  expect(result.current.entry).toBeUndefined();
  expect(launch(detail)).toBe(true);
  const stale = result.current.entry!;
  rerender(undefined);
  expect(stale.take()).toBeUndefined();
  expect(launch(detail)).toBe(false);
});
it('drops stale claims on replacement, route departure, session change, hiding or expiry', () => {
  vi.useFakeTimers();
  const { result } = mount();
  const request = () => {
    expect(launch('draftPhotos')).toBe(true);
    return result.current.entry!;
  };
  const old = request();
  const newer = request();
  expect(old.take()).toBeUndefined();
  act(() => {
    void result.current.navigate('/settings');
  });
  expect(newer.take()).toBeUndefined();
  const stale = request();
  act(() => {
    markSessionAbsent();
  });
  expect(stale.take()).toBeUndefined();
  act(() => {
    markSessionPresent();
  });
  const background = request();
  const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(true);
  act(() => document.dispatchEvent(new Event('visibilitychange')));
  expect(launch('draftFile')).toBe(false);
  hidden.mockReturnValue(false);
  expect(background.take()).toBeUndefined();
  const expired = request();
  act(() => {
    vi.advanceTimersByTime(15001);
  });
  expect(expired.take()).toBeUndefined();
  expect(result.current.entry).toBeUndefined();
});
