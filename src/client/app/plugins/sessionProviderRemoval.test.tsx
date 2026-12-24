import { render, screen } from '@testing-library/react';
import { sessionNavigation } from './sessionNavigation';
import { sessionProjects } from './sessionProjects';
import { useSharedSessionLayout } from '../session/SessionLayoutContext';
import { expect, it, vi } from 'vitest';
import { resolveSessionTransport } from './sessionTransport';
import * as local from '../session/sessionApi';

vi.mock('@keeco/shared/pluginUI/discovery', async (original) => {
  const discovery = await original<typeof import('@keeco/shared/pluginUI/discovery')>();
  return {
    ...discovery,
    optionalContribution: (slot: string, modules: Record<string, unknown>) =>
      discovery.optionalContribution(
        slot,
        ['session.transport', 'session.navigation', 'session.projects'].includes(slot)
          ? {}
          : modules
      )
  };
});

it('keeps local sessions reachable and rejects remote addresses without their transport', () => {
  const current = resolveSessionTransport('?tab=history', 'local');
  expect('api' in current && current.api).toBe(local);
  for (const query of ['?device=external', '?pairing=external', '?grant=external']) {
    const result = resolveSessionTransport(query, 'local');
    expect(result).toHaveProperty('error');
    expect(result).not.toHaveProperty('api');
  }
});

it('keeps ordinary history entries and the host layout when project navigation is removed', () => {
  function Entry() {
    const layout = useSharedSessionLayout();
    return <span>{layout?.historyPanelId}</span>;
  }
  expect(sessionProjects).toBeUndefined();
  expect(sessionNavigation.Sidebar).toBeUndefined();
  render(
    <sessionNavigation.Provider
      value={{
        historyOpen: true,
        historyPanelId: 'history',
        toggleHistory: vi.fn(),
        refreshHistory: vi.fn()
      }}
    >
      <sessionNavigation.Menu session={{ id: 'local', title: 'Local' }}>
        <Entry />
      </sessionNavigation.Menu>
    </sessionNavigation.Provider>
  );
  expect(screen.getByText('history')).toBeTruthy();
});
