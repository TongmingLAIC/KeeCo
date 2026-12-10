import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import type { StarmapAgentGroup, StarmapAgentMember } from '@keeco/contracts';
import { apiRequest } from '@keeco/shared/api/client';
import { ApiError } from '@keeco/shared/api/errors';
import { StarmapGroupEditor } from './StarmapGroupEditor';

vi.mock('@keeco/shared/api/client', async (original) => ({
  ...(await original<typeof import('@keeco/shared/api/client')>()),
  apiRequest: vi.fn()
}));

const candidates = Array.from({ length: 12 }, (_, index) => ({
  id: 'agent:' + index,
  name: '智能体 ' + index
}));
function fixture(available: StarmapAgentMember[], group?: StarmapAgentGroup) {
  const props = {
    candidates: available,
    ...(group ? { group } : {}),
    onSaved: vi.fn(),
    onClose: vi.fn(),
    refresh: vi.fn(),
    onRemoved: vi.fn()
  };
  const client = new QueryClient({ defaultOptions: { mutations: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <StarmapGroupEditor {...props} />
    </QueryClientProvider>
  );
  return props;
}

it('keeps selections while searching and allows reviewing only the chosen members', () => {
  fixture(candidates);
  const search = screen.getByRole('textbox', { name: '搜索智能体' });
  fireEvent.change(search, { target: { value: '智能体 11' } });
  expect(screen.getAllByRole('checkbox')).toHaveLength(1);
  fireEvent.click(screen.getByRole('checkbox', { name: '智能体 11' }));
  fireEvent.change(search, { target: { value: 'absent' } });
  expect(screen.getByText('没有匹配的智能体')).toBeTruthy();
  expect(screen.getByText('已选 1 位')).toBeTruthy();
  fireEvent.change(search, { target: { value: '' } });
  const selected = screen.getByRole('button', { name: '仅看已选' });
  fireEvent.click(selected);
  expect(selected.getAttribute('aria-pressed')).toBe('true');
  expect(screen.getAllByRole('checkbox')).toHaveLength(1);
  fireEvent.click(screen.getByRole('checkbox', { name: '智能体 11' }));
  expect(screen.getByText('尚未选择成员。')).toBeTruthy();
  fireEvent.click(selected);
  expect(screen.getAllByRole('checkbox')).toHaveLength(12);
});

it('allows a named empty group when there are no authorized candidates', async () => {
  const created = { id: 'test', name: '空组', members: [], version: 1 };
  vi.mocked(apiRequest).mockResolvedValueOnce({ group: created });
  const actions = fixture([]);
  const save = screen.getByRole('button', { name: '保存' });
  expect((save as HTMLButtonElement).disabled).toBe(true);
  expect(screen.getByText('当前没有可选的智能体。')).toBeTruthy();
  fireEvent.change(screen.getByRole('textbox', { name: '群名称' }), { target: { value: '空组' } });
  fireEvent.click(save);
  await waitFor(() => expect(actions.onSaved).toHaveBeenCalledWith(created));
  expect(apiRequest).toHaveBeenCalledWith('/api/v1/starmap/agent-groups', {
    method: 'POST',
    body: { name: '空组', memberIds: [] }
  });
});

it('merges local membership edits with intervening changes and saves only after review', async () => {
  const [remove, keep, add, remote] = candidates as [
    StarmapAgentMember,
    StarmapAgentMember,
    StarmapAgentMember,
    StarmapAgentMember
  ];
  const group = { id: 'test', name: '旧名称', members: [remove, keep], version: 1 };
  const latest = { ...group, name: '其他管理员的新名称', members: [remove, remote], version: 2 };
  const actions = fixture(candidates, group);
  actions.refresh.mockResolvedValue({ groups: [latest], candidates, canManage: true });
  vi.mocked(apiRequest).mockRejectedValueOnce(
    new ApiError(409, 'Conflict', { error: { code: 'starmap_group_changed' } })
  );
  fireEvent.click(screen.getByRole('checkbox', { name: remove.name }));
  fireEvent.click(screen.getByRole('checkbox', { name: add.name }));
  const save = screen.getByRole('button', { name: '保存' });
  fireEvent.click(save);
  const merge = await screen.findByRole('button', { name: '合并最新更改' });
  expect((save as HTMLButtonElement).disabled).toBe(true);
  fireEvent.click(merge);
  await screen.findByText('已合并最新更改，请核对后保存。');
  expect((screen.getByRole('textbox', { name: '群名称' }) as HTMLInputElement).value).toBe(
    latest.name
  );
  expect(screen.getAllByRole('checkbox', { checked: true })).toEqual([
    screen.getByRole('checkbox', { name: add.name }),
    screen.getByRole('checkbox', { name: remote.name })
  ]);
  expect(actions.onSaved).not.toHaveBeenCalled();
  const saved = { ...latest, members: [remote, add], version: 3 };
  vi.mocked(apiRequest).mockResolvedValueOnce({ group: saved });
  fireEvent.click(save);
  await waitFor(() => expect(actions.onSaved).toHaveBeenCalledWith(saved));
  expect(apiRequest).toHaveBeenLastCalledWith('/api/v1/starmap/agent-groups/test', {
    method: 'PATCH',
    body: {
      name: latest.name,
      memberIds: [remote.id, add.id],
      previousMemberIds: [remove.id, remote.id],
      version: 2
    }
  });
});

it('keeps a local rename and shows the intervening remote name for review', async () => {
  const group = { id: 'test', name: 'Original', version: 1, members: [] };
  const latest = { ...group, name: 'Remote', version: 2 };
  const actions = fixture([], group);
  actions.refresh.mockResolvedValue({ groups: [latest], candidates: [], canManage: true });
  vi.mocked(apiRequest).mockRejectedValueOnce(
    new ApiError(409, 'Conflict', { error: { code: 'starmap_group_changed' } })
  );
  const field = screen.getByRole('textbox', { name: '群名称' });
  fireEvent.change(field, { target: { value: 'Local' } });
  fireEvent.click(screen.getByRole('button', { name: '保存' }));
  fireEvent.click(await screen.findByRole('button', { name: '合并最新更改' }));
  expect(await screen.findByText('最新保存的群名：Remote')).toBeTruthy();
  expect((field as HTMLInputElement).value).toBe('Local');
  expect(actions.onSaved).not.toHaveBeenCalled();
});

it('searches the whole directory while mounting candidate rows in batches', () => {
  const many = Array.from({ length: 123 }, (_, i) => ({ id: String(i), name: 'Researcher ' + i }));
  fixture(many);
  expect(screen.getAllByRole('checkbox')).toHaveLength(50);
  fireEvent.click(screen.getByRole('button', { name: '加载更多结果' }));
  expect(screen.getAllByRole('checkbox')).toHaveLength(100);
  const search = screen.getByRole('textbox', { name: '搜索智能体' });
  fireEvent.change(search, { target: { value: 'researcher 122' } });
  fireEvent.click(screen.getByRole('checkbox', { name: 'Researcher 122' }));
  expect(screen.getByText('已选 1 位')).toBeTruthy();
});
