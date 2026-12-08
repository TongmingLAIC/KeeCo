import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { useState } from 'react';
import { createWhiteboardUI, useWhiteboardCommands } from '@keeco/plugins/whiteboard/client';
import { AgentInputComposer } from '@keeco/components/advanced/AgentInputComposer';

const api = vi.hoisted(() => ({ get: vi.fn(), command: vi.fn() }));
vi.mock('@keeco/shared/api/client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@keeco/shared/api/client')>()),
  apiGet: api.get,
  apiCommand: api.command
}));
afterEach(cleanup);
beforeEach(() => {
  vi.clearAllMocks();
  api.get.mockResolvedValue({ available: true });
  api.command.mockResolvedValue({ id: 'server-owned-id', title: '未命名白板' });
});

it('registers drawing commands with the Cordis UI fiber and removes them on disposal', async () => {
  const host = await createWhiteboardUI();
  expect(host.registry.commands.map((c) => c.command)).toEqual(['/whiteboard']);
  expect(host.registry.load).toBeTypeOf('function');
  await host.dispose();
  expect(host.registry.commands).toEqual([]);
  expect(host.registry.load).toBeUndefined();
});

it.each(['add', 'slash'] as const)(
  'opens a board from %s without submitting or losing the draft',
  async (entry) => {
    const open = vi.fn(),
      submit = vi.fn(),
      error = vi.fn();
    function Harness() {
      const [value, setValue] = useState(entry === 'add' ? '保留我的需求' : '/whiteboard');
      const { commands } = useWhiteboardCommands({
        enabled: true,
        scope: 'new',
        onOpen: open,
        onError: error
      });
      return (
        <AgentInputComposer
          value={value}
          onValueChange={setValue}
          onSubmit={submit}
          commands={commands}
          features={{ files: false, agents: false, quickCommands: false, runtimeModes: false }}
        />
      );
    }
    render(<Harness />);
    await waitFor(() => expect(api.get).toHaveBeenCalled());
    fireEvent.click(screen.getByRole('button', { name: '打开扩展菜单' }));
    // 指令在 `+` 面板是级联文件夹，展开后才能看到白板命令。
    fireEvent.click(
      within(screen.getByRole('listbox', { name: '添加内容' })).getByRole('button', {
        name: /^指令/
      })
    );
    await screen.findByRole('option', { name: /^白板/ });
    if (entry === 'slash') {
      fireEvent.click(screen.getByRole('button', { name: '打开扩展菜单' }));
      fireEvent.keyDown(screen.getByRole('textbox', { name: '消息输入' }), { key: 'Enter' });
    } else fireEvent.click(screen.getByRole('option', { name: /^白板/ }));
    await waitFor(() =>
      expect(open).toHaveBeenCalledWith({ id: 'server-owned-id', title: '未命名白板' })
    );
    expect(api.command).toHaveBeenCalledTimes(1);
    expect(submit).not.toHaveBeenCalled();
    expect(error).not.toHaveBeenCalled();
    expect((screen.getByRole('textbox', { name: '消息输入' }) as HTMLTextAreaElement).value).toBe(
      entry === 'add' ? '保留我的需求' : ''
    );
  }
);

it('does not offer drawing on a backend without the plugin', async () => {
  api.get.mockResolvedValue({ available: false });
  function Harness() {
    const { commands, available } = useWhiteboardCommands({
      enabled: true,
      scope: 'unsupported',
      onOpen: vi.fn(),
      onError: vi.fn()
    });
    return <output>{available ? commands.length : 'unavailable'}</output>;
  }
  render(<Harness />);
  await waitFor(() => expect(api.get).toHaveBeenCalled());
  expect(screen.getByRole('status').textContent).toBe('unavailable');
  expect(api.command).not.toHaveBeenCalled();
});
