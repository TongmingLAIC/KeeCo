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

it('shows an unavailable result once a succeeded job lost its video', async () => {
  vi.mocked(apiQuery).mockResolvedValue({
    data: [
      {
        id: 'job-2',
        status: 'succeeded',
        progress: null,
        canCancel: false,
        cancelRequested: false,
        delivery: 'unavailable',
        billing: 'recorded',
        errorCode: 'video_output_expired',
        createdAt: '2026-12-18T01:00:00Z'
      }
    ]
  });
  renderWithQueryClient(
    <App>
      <ModelVideoJobs modelId="video-model" />
    </App>
  );
  expect(await screen.findByText('视频不可用')).toBeTruthy();
  expect(screen.queryByText('正在保存视频')).toBeNull();
});

it('explains an expired video output instead of a generic failure', async () => {
  vi.mocked(apiQuery).mockResolvedValue({
    data: [
      {
        id: 'job-3',
        status: 'succeeded',
        progress: null,
        canCancel: false,
        cancelRequested: false,
        delivery: 'unavailable',
        billing: 'recorded',
        errorCode: 'video_output_expired',
        createdAt: '2026-12-18T01:00:00Z'
      }
    ]
  });
  renderWithQueryClient(
    <App>
      <ModelVideoJobs modelId="video-model" />
    </App>
  );
  expect(await screen.findByText(/视频输出已过期/)).toBeTruthy();
});

it('names an unknown video job status instead of leaking its code', async () => {
  vi.mocked(apiQuery).mockResolvedValue({
    data: [
      {
        id: 'job-3',
        status: 'future_state',
        progress: null,
        canCancel: false,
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
  expect(await screen.findByText('未知状态')).toBeTruthy();
  expect(screen.queryByText('future_state')).toBeNull();
});
