import { act, cleanup, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import {
  readHomeFavorites,
  setHomeFavorites,
  toggleHomeFavorite,
  useHomeFavorites
} from './homeFavorites';

afterEach(() => {
  cleanup();
  localStorage.clear();
  vi.restoreAllMocks();
});

const example = {
  packageKey: '@keeco/plugins/example',
  name: '示例插件',
  href: '/market/plugins?plugin=example'
};

it('stores favorites per person and ignores incomplete records', () => {
  expect(readHomeFavorites('owner')).toEqual([]);
  setHomeFavorites(
    [
      example,
      example,
      { packageKey: 'x', name: '', href: '/x' },
      { ...example, href: 'https://evil' }
    ],
    'owner'
  );
  expect(readHomeFavorites('owner')).toEqual([example]);
  expect(readHomeFavorites('account')).toEqual([]);
  localStorage.setItem('keeco.home-favorites.v1:owner', 'not-json');
  expect(readHomeFavorites('owner')).toEqual([]);
});

it('leaves the saved list in place when storage rejects a write', () => {
  setHomeFavorites([example], 'owner');
  vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
    throw new Error('full');
  });
  expect(() =>
    toggleHomeFavorite({ ...example, packageKey: 'other', name: '其他' }, 'owner')
  ).toThrow('full');
  expect(readHomeFavorites('owner')).toEqual([example]);
});

it('updates a mounted home after a favorite changes', () => {
  function Consumer() {
    const [favorites] = useHomeFavorites('owner');
    return <output>{favorites.map((item) => item.packageKey).join(',')}</output>;
  }
  render(<Consumer />);
  act(() => {
    toggleHomeFavorite(example, 'owner');
  });
  expect(screen.getByRole('status').textContent).toBe('@keeco/plugins/example');
  act(() => {
    toggleHomeFavorite(example, 'owner');
  });
  expect(screen.getByRole('status').textContent).toBe('');
});
