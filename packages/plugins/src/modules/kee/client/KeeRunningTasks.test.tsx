import { render, screen } from '@testing-library/react';
import { expect, it } from 'vitest';
import { MemoryRouter } from 'react-router-dom';
import { App } from 'antd';
import type { RunningAgentsSnapshot } from '@keeco/contracts';
import type { useRunningAgents } from '@keeco/shared/hooks/useRunningAgents';
import KeeRunningTasks from './KeeRunningTasks';

function running(snapshot: RunningAgentsSnapshot) {
  return {
    isError: false,
    isPending: false,
    isFetching: false,
    data: snapshot,
    refetch: () => {}
  } as unknown as ReturnType<typeof useRunningAgents>;
}

it('dates the running snapshot so a live panel is not undated', () => {
  const snapshot: RunningAgentsSnapshot = {
    observedAt: '2026-12-20T04:05:06.000Z',
    agents: [
      {
        key: 'keeco',
        name: 'KeeCo',
        taskCount: 1,
        scope: 'keeco',
        sessions: [{ sessionId: 'active', title: '正在处理的会话', taskCount: 1 }]
      }
    ],
    originalApps: []
  };
  render(
    <MemoryRouter>
      <App>
        <KeeRunningTasks running={running(snapshot)} count={1} />
      </App>
    </MemoryRouter>
  );
  // The endpoint stamps every snapshot with observedAt; the live panel must not
  // present the tasks without saying when that read happened.
  expect(document.querySelector('time[datetime="2026-12-20T04:05:06.000Z"]')).not.toBeNull();
  expect(screen.getByText(/更新于/)).toBeTruthy();
});
