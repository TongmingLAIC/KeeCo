import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { MemoryRouter } from 'react-router-dom';
import { SettingsPanelGate } from './settingsPanelRoute';

const state = vi.hoisted(() => ({
  compact: false,
  openSettings: vi.fn(),
  activateApplication: vi.fn()
}));
vi.mock('../../shared/hooks/useMobileForm', () => ({
  useMobileForm: () => state.compact
}));
vi.mock('../workspace/WorkspaceMainTabs', () => ({
  useWorkspaceMainTabs: () => ({ openSettings: state.openSettings })
}));
vi.mock('@keeco/components/advanced/DesktopWindowContext', () => ({
  useDesktopWindow: () => ({ activateApplication: state.activateApplication })
}));

afterEach(() => {
  cleanup();
  state.compact = false;
  state.openSettings.mockReset();
  state.activateApplication.mockReset();
});

function renderGate(path: string) {
  return render(
    <MemoryRouter initialEntries={[path]}>
      <SettingsPanelGate>
        <div aria-label="设置页面" />
      </SettingsPanelGate>
    </MemoryRouter>
  );
}

it('lands a settings-family route on the tool panel settings tab and brings the session window forward', () => {
  renderGate('/settings/models?tab=services');
  expect(state.openSettings).toHaveBeenCalledWith('/settings/models?tab=services');
  expect(state.activateApplication).toHaveBeenCalledWith('session', '/session');
  // The covering settings page never mounts: the conversation stays visible.
  expect(screen.queryByLabelText('设置页面')).toBeNull();
});

it('keeps the standalone settings page on compact viewports and hostless windows', () => {
  state.compact = true;
  renderGate('/settings/models');
  expect(state.openSettings).not.toHaveBeenCalled();
  expect(screen.getByLabelText('设置页面')).toBeTruthy();
});
