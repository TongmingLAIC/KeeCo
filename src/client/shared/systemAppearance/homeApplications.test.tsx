import { act, cleanup, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import {
  readHomeApplications,
  readHomeLayout,
  setHomeApplications,
  useHomeApplications
} from './homeApplications';

afterEach(() => {
  cleanup();
  localStorage.clear();
  vi.restoreAllMocks();
});
it('defaults to no shortcuts and persists selections independently for each identity', () => {
  expect(readHomeApplications('owner')).toEqual([]);
  setHomeApplications(['files', 'knowledge'], 'owner');
  expect(readHomeApplications('owner')).toEqual(['files', 'knowledge']);
  expect(readHomeApplications('account')).toEqual([]);
  expect(readHomeApplications()).toEqual([]);
  setHomeApplications([], 'owner');
  expect(readHomeApplications('owner')).toEqual([]);
});
it('ignores corrupt, duplicate and unknown entries without changing saved data', () => {
  for (const raw of ['invalid', '{}', 'null']) {
    localStorage.setItem('keeco.home-applications.v1:owner', raw);
    expect(readHomeApplications('owner')).toEqual([]);
  }
  localStorage.setItem(
    'keeco.home-applications.v1:owner',
    '["files","unknown","files",null,"memory"]'
  );
  expect(readHomeApplications('owner')).toEqual(['files', 'memory']);
});
it('keeps the last saved selection when storage rejects a write', () => {
  setHomeApplications(['files'], 'owner');
  vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
    throw new Error('full');
  });
  expect(() => setHomeApplications(['memory'], 'owner')).toThrow('full');
  expect(readHomeApplications('owner')).toEqual(['files']);
});
it('updates mounted consumers after local saves, storage events and identity changes', () => {
  function Consumer({ subject }: { subject: string }) {
    const [apps] = useHomeApplications(subject);
    return <output>{apps.join(',')}</output>;
  }
  const view = render(<Consumer subject="owner" />);
  act(() => setHomeApplications(['files'], 'owner'));
  expect(screen.getByRole('status').textContent).toBe('files');
  act(() => {
    localStorage.setItem('keeco.home-layout.v1:owner', '{"applications":["memory"],"panels":[]}');
    window.dispatchEvent(new StorageEvent('storage'));
  });
  expect(screen.getByRole('status').textContent).toBe('memory');
  view.rerender(<Consumer subject="account" />);
  expect(screen.getByRole('status').textContent).toBe('');
});

it('preserves ordered shortcut and panel choices when first saving the combined layout', () => {
  const original = '["memory","files"]';
  localStorage.setItem('keeco.home-applications.v1:owner', original);
  localStorage.setItem('keeco.home-panel-selection.v1:owner', '["files","a.panel","files",7,""]');
  expect(readHomeLayout('owner')).toEqual({
    applications: ['memory', 'files'],
    panels: ['files', 'a.panel']
  });
  expect(readHomeLayout('other')).toEqual({ applications: [], panels: [] });
  const write = vi.spyOn(Storage.prototype, 'setItem');
  setHomeApplications(['knowledge'], 'owner');
  expect(write).toHaveBeenCalledTimes(1);
  expect(readHomeLayout('owner')).toEqual({
    applications: ['knowledge'],
    panels: ['files', 'a.panel']
  });
  expect(localStorage.getItem('keeco.home-applications.v1:owner')).toBe(original);
});
