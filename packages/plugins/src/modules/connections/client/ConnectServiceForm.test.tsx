import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { ConnectServiceForm } from './ConnectServiceForm';

const auth = vi.hoisted(() => ({ render: vi.fn() }));
vi.mock('./connectionAttempt', () => ({
  listConnectionProviders: async () => ({
    providers: [
      {
        providerId: 'example-app',
        title: 'Example',
        connectors: [{ connectorId: 'example-calendar' }]
      }
    ]
  })
}));
vi.mock('@keeco/shared/api', () => ({
  apiGet: () => {
    throw new Error('The generic form uses the host provider registry.');
  }
}));
vi.mock('./GenericConnectionDialog', () => ({
  GenericConnectionDialog: (props: unknown) => {
    auth.render(props);
    return <div role="dialog" aria-label="Host authorization" />;
  }
}));
afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

it('resolves a business connector to its registered application and preserves the original connection', async () => {
  render(
    <QueryClientProvider
      client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
    >
      <ConnectServiceForm
        connection={{
          provider: 'example-calendar',
          connectionId: 'existing-connection',
          accountLabel: 'Original account'
        }}
        onConnected={vi.fn()}
      />
    </QueryClientProvider>
  );
  await screen.findByRole('dialog', { name: 'Host authorization' });
  expect(auth.render).toHaveBeenLastCalledWith(
    expect.objectContaining({
      providerId: 'example-app',
      connectionId: 'existing-connection',
      includeGrantedScopes: true
    })
  );
});
