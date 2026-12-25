import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import * as api from '@keeco/shared/api/client';
import { ModelVideoAction } from './ModelVideoAction';

const endpoint = '/api/self/v1/gateway/videos';
const task = {
  id: 'task-1',
  status: 'running',
  canCancel: true,
  delivery: 'pending',
  progress: 30,
  createdAt: '2026-01-01T00:00:00Z'
};

afterEach(() => vi.restoreAllMocks());

function show() {
  render(
    <QueryClientProvider client={new QueryClient()}>
      <ModelVideoAction model="atlas-video" />
    </QueryClientProvider>
  );
  fireEvent.click(screen.getByRole('button', { name: '视频任务' }));
}

it('submits only on command and reuses the idempotency key when retrying the same video', async () => {
  const list = vi
    .spyOn(api, 'apiGet')
    .mockResolvedValueOnce({ data: [] })
    .mockResolvedValue({ data: [task] });
  const command = vi
    .spyOn(api, 'apiCommand')
    .mockRejectedValueOnce(new Error('offline'))
    .mockResolvedValue(task);
  show();
  await screen.findByText('暂无视频任务');
  expect(list).toHaveBeenCalledWith(
    endpoint,
    expect.objectContaining({ query: { model: 'atlas-video' } })
  );
  const create = screen.getByRole('button', { name: '创建视频任务' });
  fireEvent.click(create);
  expect(command).not.toHaveBeenCalled();
  fireEvent.change(screen.getByLabelText('视频描述'), { target: { value: 'Birds flying' } });
  fireEvent.click(screen.getByLabelText('同时生成尾帧'));
  fireEvent.click(create);
  await screen.findByText('offline');
  const key = new Headers(command.mock.calls[0]?.[2]?.headers).get('Idempotency-Key');
  expect(key).toMatch(/^model-video:/);
  fireEvent.click(create);
  await screen.findByText('30%');
  expect(command).toHaveBeenLastCalledWith(
    endpoint,
    {
      model: 'atlas-video',
      prompt: 'Birds flying',
      seconds: 4,
      size: '1280x720',
      returnLastFrame: true
    },
    { headers: { 'Idempotency-Key': key } }
  );
});

it('limits downloads to host content URLs and confirms cancellation of the selected task', async () => {
  vi.spyOn(api, 'apiGet').mockResolvedValue({
    data: [
      task,
      {
        ...task,
        id: 'task-2',
        status: 'succeeded',
        canCancel: false,
        delivery: 'ready',
        artifactId: 'clip',
        lastFrameArtifactId: 'frame'
      }
    ]
  });
  const command = vi.spyOn(api, 'apiCommand').mockResolvedValue({ ...task, cancelRequested: true });
  show();
  const video = await screen.findByRole('link', { name: '下载视频' });
  expect(video.getAttribute('href')).toBe(endpoint + '/task-2/content');
  expect(screen.getByRole('link', { name: '下载尾帧' }).getAttribute('href')).toBe(
    endpoint + '/task-2/last-frame'
  );
  fireEvent.click(screen.getByRole('button', { name: '取消任务' }));
  expect(command).not.toHaveBeenCalled();
  fireEvent.click(await screen.findByRole('button', { name: '确认' }));
  await waitFor(() => expect(command).toHaveBeenCalledWith(endpoint + '/task-1/cancel', {}));
});

it('names a failed video task in the UI language instead of showing its raw error code', async () => {
  vi.spyOn(api, 'apiGet').mockResolvedValue({
    data: [
      {
        ...task,
        status: 'failed',
        canCancel: false,
        delivery: 'unavailable',
        errorCode: 'video_admission_refused'
      }
    ]
  });
  show();
  expect(await screen.findByText('权限、路由或额度检查未通过。')).toBeTruthy();
  expect(screen.queryByText(/video_admission_refused/)).toBeNull();
});

it('attaches user-selected first and last frames only to the submitted task', async () => {
  vi.spyOn(api, 'apiGet').mockResolvedValue({ data: [] });
  const command = vi.spyOn(api, 'apiCommand').mockResolvedValue(task);
  show();
  await screen.findByText('暂无视频任务');
  expect(screen.queryByLabelText('尾帧（可选）')).toBeNull();
  const file = new File(['img'], 'first.png', { type: 'image/png' });
  fireEvent.change(screen.getByLabelText('首帧（可选）'), { target: { files: [file] } });
  fireEvent.change(screen.getByLabelText('尾帧（可选）'), { target: { files: [file] } });
  expect(command).not.toHaveBeenCalled();
  fireEvent.change(screen.getByLabelText('视频描述'), { target: { value: 'Moving' } });
  fireEvent.click(screen.getByRole('button', { name: '创建视频任务' }));
  const frame = { type: 'base64', media_type: 'image/png', data: 'aW1n' };
  await waitFor(() =>
    expect(command).toHaveBeenCalledWith(
      endpoint,
      expect.objectContaining({ image: frame, lastFrame: frame }),
      expect.anything()
    )
  );
  await waitFor(() => expect(screen.queryByLabelText('尾帧（可选）')).toBeNull());
});
