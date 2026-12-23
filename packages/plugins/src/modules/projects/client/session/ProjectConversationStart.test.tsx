import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, expect, it, vi } from 'vitest';
import { ProjectConversationStart } from './ProjectConversationStart';

const api = vi.hoisted(() => ({ get: vi.fn() }));
vi.mock('@keeco/plugins/projects/client/projectApi', () => ({ getProject: api.get }));
beforeEach(() => vi.clearAllMocks());

it('blocks input until the owned project is active and responds to archive changes', async () => {
  api.get.mockResolvedValue({ project: { lifecycle: 'active' } });
  const ready = vi.fn();
  render(<ProjectConversationStart projectId="owned" onAvailability={ready} />);
  expect(ready).toHaveBeenCalledWith(false);
  await waitFor(() => expect(ready).toHaveBeenLastCalledWith(true));
  api.get.mockResolvedValue({ project: { lifecycle: 'archived' } });
  act(() => window.dispatchEvent(new Event('keeco-projects-changed')));
  await screen.findByText('项目已归档，历史会话仍然保留。恢复后可以继续工作。');
  expect(ready).toHaveBeenLastCalledWith(false);
});

it('offers retry on failure and ignores a late response for the previous project', async () => {
  let finish!: (value: unknown) => void;
  api.get.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        finish = resolve;
      })
  );
  const ready = vi.fn();
  const view = render(<ProjectConversationStart projectId="first" onAvailability={ready} />);
  api.get.mockRejectedValueOnce(new Error('项目读取失败'));
  view.rerender(<ProjectConversationStart projectId="second" onAvailability={ready} />);
  await screen.findByRole('alert');
  await act(async () => finish({ project: { lifecycle: 'active' } }));
  expect(ready).not.toHaveBeenCalledWith(true);
  api.get.mockResolvedValue({ project: { lifecycle: 'active' } });
  fireEvent.click(screen.getByRole('button', { name: '重试' }));
  await waitFor(() => expect(ready).toHaveBeenLastCalledWith(true));
  expect(api.get).toHaveBeenLastCalledWith('second');
});
