import { act, cleanup, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { MOBILE_FORM_QUERY, useMobileForm } from './useMobileForm';

function Probe() {
  return <output>{useMobileForm() ? 'mobile' : 'desktop'}</output>;
}
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

it('follows the mobile form query and unsubscribes', () => {
  const query = Object.assign(new EventTarget(), { matches: false });
  const remove = vi.spyOn(query, 'removeEventListener');
  const matchMedia = vi.fn(() => query);
  vi.stubGlobal('matchMedia', matchMedia);
  const view = render(<Probe />);
  expect(screen.getByText('desktop')).toBeTruthy();
  expect(matchMedia).toHaveBeenCalledWith(MOBILE_FORM_QUERY);
  act(() => {
    query.matches = true;
    query.dispatchEvent(new Event('change'));
  });
  expect(screen.getByText('mobile')).toBeTruthy();
  view.unmount();
  expect(remove).toHaveBeenCalledWith('change', expect.any(Function));
});

it('uses the desktop form when media queries are unavailable', () => {
  vi.stubGlobal('matchMedia', undefined);
  render(<Probe />);
  expect(screen.getByText('desktop')).toBeTruthy();
});
