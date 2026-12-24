import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { MemoryRouter, useLocation } from 'react-router-dom';
import { HomeRunningAgents } from './HomeRunningAgents';
import { apiCommand } from '@keeco/shared/api';
vi.mock('@keeco/shared/api', () => ({ apiCommand: vi.fn() }));
afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});
it('opens grouped task sessions from keyboard and touch, closes on Escape, and links the original conversation', async () => {
  render(
    <MemoryRouter>
      <HomeRunningAgents
        agents={[
          {
            key: 'codex',
            name: 'Codex',
            taskCount: 3,
            scope: 'keeco',
            sessions: [
              { sessionId: 'one', title: '修复首页', taskCount: 2 },
              { sessionId: 'two', title: '准备发布', taskCount: 1 }
            ]
          }
        ]}
      />
    </MemoryRouter>
  );
  const button = screen.getByRole('button', { name: 'Codex，3 项执行任务' });
  button.focus();
  fireEvent.keyDown(button, { key: 'ArrowDown' });
  const link = await screen.findByRole('link', { name: /修复首页/ });
  expect(link.getAttribute('href')).toBe('/session/one');
  await waitFor(() => expect(document.activeElement).toBe(link));
  fireEvent.keyDown(link, { key: 'Escape' });
  await waitFor(() => expect(button.getAttribute('aria-expanded')).toBe('false'));
  expect(document.activeElement).toBe(button);
  fireEvent.click(button);
  expect(await screen.findByRole('link', { name: '准备发布' })).toBeTruthy();
  fireEvent.click(screen.getByRole('link', { name: '准备发布' }));
  await waitFor(() => expect(button.getAttribute('aria-expanded')).toBe('false'));
});

function Location() {
  return <output data-testid="location">{useLocation().pathname}</output>;
}
it('limits the inline preview across agents without changing original conversation targets', () => {
  render(
    <MemoryRouter>
      <HomeRunningAgents
        inline
        maxSessions={3}
        agents={[
          {
            key: 'keeco',
            name: 'KeeCo',
            taskCount: 2,
            scope: 'keeco',
            sessions: [
              { sessionId: 'one', title: '任务一', taskCount: 1 },
              { sessionId: 'two', title: '任务二', taskCount: 1 }
            ]
          },
          {
            key: 'codex',
            name: 'Codex',
            taskCount: 2,
            scope: 'keeco',
            sessions: [
              { sessionId: 'three', title: '任务三', taskCount: 1 },
              { sessionId: 'four', title: '任务四', taskCount: 1 }
            ]
          }
        ]}
      />
    </MemoryRouter>
  );
  expect(screen.getAllByRole('link')).toHaveLength(3);
  expect(screen.getByRole('link', { name: '任务三' }).getAttribute('href')).toBe('/session/three');
  expect(screen.queryByRole('link', { name: '任务四' })).toBeNull();
});
it('opens an original-app session through the host, preserves failures for retry and then navigates', async () => {
  vi.mocked(apiCommand)
    .mockRejectedValueOnce(new Error('temporary'))
    .mockResolvedValueOnce({ sessionId: 'linked-session' });
  render(
    <MemoryRouter>
      <Location />
      <HomeRunningAgents
        agents={[
          {
            key: 'claude-code',
            name: 'Claude Code',
            taskCount: 1,
            scope: 'local',
            sessions: [{ nativeRef: 'original-ref', title: '原应用任务', taskCount: 1 }]
          }
        ]}
      />
    </MemoryRouter>
  );
  const tile = screen.getByRole('button', { name: 'Claude Code，1 项执行任务' });
  fireEvent.keyDown(tile, { key: 'ArrowDown' });
  const task = await screen.findByRole('button', { name: /原应用任务/ });
  await waitFor(() => expect(document.activeElement).toBe(task));
  fireEvent.click(task);
  expect(await screen.findByRole('alert')).toBeTruthy();
  expect(screen.getByTestId('location').textContent).toBe('/');
  fireEvent.click(task);
  await waitFor(() =>
    expect(screen.getByTestId('location').textContent).toBe('/session/linked-session')
  );
  expect(apiCommand).toHaveBeenLastCalledWith('/api/v1/running-agents/open', {
    provider: 'claude-code',
    nativeRef: 'original-ref'
  });
});
