import { expect, it, vi } from 'vitest';
import { listenForMobileSystemEntry } from './mobileSystemEntry';

function launch(detail: unknown, cancelable = true) {
  return !window.dispatchEvent(new CustomEvent('keeco:system-entry', { detail, cancelable }));
}

it('acknowledges fixed system destinations once and stops after logout', () => {
  const navigate = vi.fn();
  const stop = listenForMobileSystemEntry(navigate);
  try {
    for (const key of ['camera', 'share', 'calendar', 'dialer', 'permissions'])
      expect(launch(key)).toBe(true);
    for (const key of ['https://example.org', '/settings', 'toString', ['camera'], null]) {
      expect(launch(key)).toBe(false);
    }
    expect(launch('share', false)).toBe(false);
    expect(navigate.mock.calls.flat().map(decodeURIComponent)).toEqual([
      '/market/plugins?plugin=@keeco/plugins/ios-camera',
      '/market/plugins?plugin=@keeco/plugins/ios-share',
      '/market/plugins?plugin=@keeco/plugins/ios-calendar',
      '/market/plugins?plugin=@keeco/plugins/ios-dialer',
      '/settings/device-data'
    ]);
  } finally {
    stop();
  }
  expect(launch('camera')).toBe(false);
});
