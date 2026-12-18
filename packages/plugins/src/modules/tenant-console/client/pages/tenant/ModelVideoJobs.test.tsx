import { renderWithQueryClient } from '@keeco/shared/test/renderWithQueryClient';
import { cleanup, screen } from '@testing-library/react';
import { App } from 'antd';
import { afterEach, expect, it, vi } from 'vitest';
import { apiQuery } from '@keeco/shared/api/client';
import { ModelVideoJobs } from './ModelVideoJobs';

vi.mock('@keeco/shared/api/client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@keeco/shared/api/client')>()),
  apiQuery: vi.fn()
}));
afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

it('shows generation progress for a running video job', async () => {
  vi.mocked(apiQuery).mockResolvedValue({
    data: [
      {
        id: 'job-1',
        status: 'running',
        progress: 42,
        canCancel: true,
        cancelRequested: false,
        delivery: 'pending',
        billing: 'pending',
        errorCode: null,
        createdAt: '2026-12-18T01:00:00Z'
      }
    ]
  });
  renderWithQueryClient(
    <App>
      <ModelVideoJobs modelId="video-model" />
    </App>
  );
  expect(await screen.findByText('已生成 42%')).toBeTruthy();
});
