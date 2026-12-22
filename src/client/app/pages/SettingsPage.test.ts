import { createElement } from 'react';
import { createMemoryRouter, RouterProvider } from 'react-router-dom';
import { render, screen, waitFor } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import SettingsPage, { migratedSettingsHref } from './SettingsPage';

vi.mock('../../shared/hooks/useMobileForm', () => ({ useMobileForm: () => true }));
vi.mock('../shells/UserTaskDefaultsSettings', () => ({
  UserTaskDefaultsSettingsPage: ({ section }: { section: string }) => section
}));

it('opens the about panel for a compact settings bookmark', () => {
  const router = createMemoryRouter([{ path: '/settings', Component: SettingsPage }], {
    initialEntries: ['/settings#settings-about']
  });
  render(createElement(RouterProvider, { router }));
  expect(screen.getByText('about')).toBeTruthy();
});

it('keeps the model destination and settings origin when migrating a section', async () => {
  const state = { settingsReturnTo: '/files?q=notes' };
  const router = createMemoryRouter(
    [
      { path: '/settings', Component: SettingsPage },
      { path: '/settings/models', element: null }
    ],
    {
      initialEntries: [
        { pathname: '/settings', search: '?section=models&tab=services&setup=model', state }
      ]
    }
  );
  render(createElement(RouterProvider, { router }));
  await waitFor(() => expect(router.state.location.pathname).toBe('/settings/models'));
  expect(router.state.historyAction).toBe('REPLACE');
  expect(router.state.location.search).toBe('?tab=services&setup=model');
  expect(router.state.location.state).toEqual(state);
});

describe('migratedSettingsHref', () => {
  it.each([
    ['?section=authorizations', '/settings/capabilities/plugins'],
    ['?section=external-agents', '/market/agents?tab=local'],
    ['?section=models', '/settings/models'],
    ['?section=model-access', '/settings/models'],
    ['?section=api-keys', '/profile/api-keys'],
    ['?section=notifications', '/notifications'],
    ['?section=memory', '/memory'],
    ['?section=downloads', '/settings?section=about']
  ])('moves the retired settings section %s to %s', (search, expected) => {
    expect(migratedSettingsHref(search)).toBe(expected);
  });

  it('keeps current global settings sections in place', () => {
    expect(migratedSettingsHref('?section=appearance')).toBeUndefined();
    expect(migratedSettingsHref('?section=plugins')).toBe('/market/plugins');
    expect(migratedSettingsHref('?section=account')).toBe('/profile');
    expect(migratedSettingsHref('?section=about')).toBeUndefined();
  });
});
