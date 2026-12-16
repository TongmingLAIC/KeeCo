import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render } from '@testing-library/react';
import type { ReactElement } from 'react';
import { createReadCache } from '../hooks/querySupport';

export function renderWithQueryClient(ui: ReactElement) {
  const client = new QueryClient({
    queryCache: createReadCache(),
    defaultOptions: { queries: { retry: false, gcTime: 0 } }
  });
  return render(ui, {
    wrapper: ({ children }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>
  });
}
