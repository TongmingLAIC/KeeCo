import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { App, ComponentsProvider } from '@keeco/components/basic';
import { useWebUpdate } from '@keeco/shared/host/useWebUpdate';
import { ClientUpdateProvider, WebUpdateActions, WebUpdateNotice } from './ClientUpdates';

vi.mock('@keeco/shared/host/useWebUpdate', () => ({ useWebUpdate: vi.fn() }));

afterEach(() => localStorage.removeItem('keeco.update.skipped.web'));

it('defers a Web refresh and keeps the manual action available for skipped releases', async () => {
  const renderPage = () => (
    <ComponentsProvider theme={{ token: { motion: false } }}>
      <App>
        <ClientUpdateProvider>
          <WebUpdateNotice />
          <section aria-label="设置">
            <WebUpdateActions />
          </section>
        </ClientUpdateProvider>
      </App>
    </ComponentsProvider>
  );
  const title = 'KeeCo 网页版有新版本';
  vi.mocked(useWebUpdate).mockReturnValue('deploy1');
  const page = render(renderPage());
  expect(await screen.findByText(title)).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: '稍后' }));
  await waitFor(() => expect(screen.queryByText(title)).toBeNull());
  const settings = within(screen.getByRole('region', { name: '设置' }));
  fireEvent.click(settings.getByRole('button', { name: '跳过此版本' }));
  expect(localStorage.getItem('keeco.update.skipped.web')).toBe('deploy1');
  expect(settings.getByRole('button', { name: '刷新页面' })).toBeTruthy();
  expect(settings.getByRole('button', { name: '恢复提醒' })).toBeTruthy();
  vi.mocked(useWebUpdate).mockReturnValue('deploy2');
  page.rerender(renderPage());
  expect(await screen.findByText(title)).toBeTruthy();
});
