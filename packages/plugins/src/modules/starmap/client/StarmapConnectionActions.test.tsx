import { fireEvent, render, screen } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter } from 'react-router-dom';
import { expect, it } from 'vitest';
import { StarmapConnectionActions } from './StarmapConnectionActions';

it.each([false, true])(
  'offers outbound pairing only for supported phone transports (relay=%s)',
  async (remoteAvailable) => {
    const client = new QueryClient();
    const view = render(
      <MemoryRouter>
        <QueryClientProvider client={client}>
          <StarmapConnectionActions
            local
            peer={{
              available: true,
              clientOnly: true,
              remoteAvailable,
              listener: 'off',
              settings: null,
              device: null,
              endpoint: null,
              error: null,
              pairs: []
            }}
            peerUnavailable={false}
            enterpriseUnavailable={false}
            webAvailable={false}
          />
        </QueryClientProvider>
      </MemoryRouter>
    );
    try {
      fireEvent.click(screen.getByRole('button', { name: '添加连接' }));
      await screen.findByRole('menuitem', { name: '使用连接码' });
      expect(screen.queryByText('出示邀请')).toBeNull();
      expect(screen.getByRole('menuitem', { name: '查找附近设备' })).toBeTruthy();
      const remote = screen.queryByRole('menuitem', { name: '不同网络连接' });
      if (!remoteAvailable) {
        expect(remote).toBeNull();
        return;
      }
      fireEvent.click(remote!);
      await screen.findByText(/使用蜂窝网络时/);
      expect(screen.getByLabelText('连接码').getAttribute('type')).toBe('password');
      expect(screen.queryByText('让对方连接')).toBeNull();
    } finally {
      view.unmount();
      client.clear();
    }
  }
);
