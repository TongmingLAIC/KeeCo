import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { ExternalAgentAccessDialog } from './ExternalAgentAccessDialog';

const command = vi.hoisted(() => vi.fn());
vi.mock('../../shared/api/client', () => ({ apiCommand: command }));

afterEach(() => {
  cleanup();
  command.mockReset();
});

it('reviews, approves and revokes only the selected project directory', async () => {
  const base = '/api/v1/external-agents/codex/projects';
  const grant = { id: 'grant', path: '/test/project', state: 'pending' };
  command
    .mockResolvedValueOnce({ grant })
    .mockResolvedValueOnce({ grant: { ...grant, state: 'active' } })
    .mockResolvedValueOnce({ grant: { ...grant, state: 'revoked' } });
  render(
    <ExternalAgentAccessDialog
      provider="codex"
      name="Codex"
      project={{ projectId: 'project' }}
      onClose={vi.fn()}
    />
  );
  const approve = await screen.findByRole('button', { name: '授权访问目录' });
  expect(screen.getByText('/test/project')).toBeTruthy();
  expect(command).toHaveBeenCalledExactlyOnceWith(`${base}/choose`, { projectId: 'project' });
  fireEvent.click(approve);
  const revoke = await screen.findByRole('button', { name: '撤销目录授权' });
  expect(command).toHaveBeenLastCalledWith(`${base}/grant/approve`, {});
  fireEvent.click(revoke);
  await screen.findByText('目录授权已撤销。');
  expect(command).toHaveBeenLastCalledWith(`${base}/grant/revoke`, {});
});

it('checks the original directory by session ID and can retry a failed lookup', async () => {
  const base = '/api/v1/external-agents/codex/projects';
  command
    .mockRejectedValueOnce(new Error('offline'))
    .mockResolvedValueOnce({ grant: { id: 'grant', path: '/test/original', state: 'active' } });
  render(
    <ExternalAgentAccessDialog
      provider="codex"
      name="Codex"
      project={{ sessionId: 'session' }}
      onClose={vi.fn()}
    />
  );
  const retry = await screen.findByRole('button', { name: '重新检查' });
  expect(screen.queryByRole('button', { name: '授权访问目录' })).toBeNull();
  fireEvent.click(retry);
  await screen.findByText('目录已授权。');
  expect(command.mock.calls).toEqual([
    [`${base}/choose`, { sessionId: 'session' }],
    [`${base}/choose`, { sessionId: 'session' }]
  ]);
});
