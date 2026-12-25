import { Context } from '@keeco/cordis';
import { PluginSurface } from '@keeco/components/advanced/PluginSurface';
import { apiCommand, apiGet } from '@keeco/shared/api/client';
import { UISurfaceProvider, UISurfaceRegistry } from '@keeco/shared/pluginUI/index';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { systemRecordsPlugins } from '../identity';
import { systemRecordsUI } from './index';
import SystemAccess from './SystemAccess';

vi.mock('@keeco/shared/api/client', async (original) => ({
  ...(await original<object>()),
  apiGet: vi.fn(),
  apiCommand: vi.fn()
}));
const check = vi.mocked(apiGet);
const ask = vi.mocked(apiCommand);
const { packageKey } = systemRecordsPlugins.reminders;

beforeEach(() => vi.resetAllMocks());
afterEach(cleanup);
const open = () => {
  render(<SystemAccess pluginPackage={packageKey} installationId="installed" />);
  fireEvent.click(screen.getByRole('button', { name: '系统权限' }));
};

it('offers the system access of an installed plugin only', async () => {
  const root = new Context();
  const registry = new UISurfaceRegistry(root);
  const fiber = root.plugin(systemRecordsUI(systemRecordsPlugins.reminders));
  await fiber;
  try {
    const ui = (pluginPackage: string, installationId?: string) => (
      <UISurfaceProvider value={registry}>
        <PluginSurface
          slot="plugin.launch"
          pluginPackage={pluginPackage}
          installationId={installationId}
        />
      </UISurfaceProvider>
    );
    const view = render(ui(packageKey));
    expect(screen.queryByRole('button')).toBeNull();
    view.rerender(ui(systemRecordsPlugins.contacts.packageKey, 'other'));
    expect(screen.queryByRole('button')).toBeNull();
    view.rerender(ui(packageKey, 'installed'));
    expect(await screen.findByRole('button', { name: '系统权限' })).toBeTruthy();
    expect(check).not.toHaveBeenCalled();
  } finally {
    await fiber.dispose();
  }
});

it('asks the system only when the person chooses to, and leaves its prompt alone', async () => {
  check.mockResolvedValue({ access: 'not-determined' });
  let answer!: (value: { access: string }) => void;
  ask.mockImplementation(() => new Promise((resolve) => (answer = resolve as typeof answer)));
  open();
  const allow = await screen.findByRole('button', { name: '允许访问' });
  expect(ask).not.toHaveBeenCalled();
  fireEvent.click(allow);
  await waitFor(() => expect(ask).toHaveBeenCalledOnce());
  window.dispatchEvent(new Event('focus'));
  expect(check).toHaveBeenCalledOnce();
  answer({ access: 'granted' });
  expect(await screen.findByText('系统已允许 KeeCo 使用提醒事项。')).toBeTruthy();
  expect(screen.queryByRole('button', { name: '允许访问' })).toBeNull();
});

it('checks again when the person returns from the system settings', async () => {
  check.mockResolvedValueOnce({ access: 'denied' }).mockResolvedValue({ access: 'granted' });
  open();
  expect(await screen.findByText(/系统设置 → 隐私与安全性 → 提醒事项/)).toBeTruthy();
  window.dispatchEvent(new Event('focus'));
  expect(await screen.findByText('系统已允许 KeeCo 使用提醒事项。')).toBeTruthy();
});
