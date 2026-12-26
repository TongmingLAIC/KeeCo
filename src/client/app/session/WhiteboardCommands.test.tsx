import {
  act,
  cleanup,
  fireEvent,
  render,
  renderHook,
  screen,
  waitFor,
  within
} from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { useState } from 'react';
import { createWhiteboardUI, useWhiteboardCommands } from '@keeco/plugins/whiteboard/client';
import { AgentInputComposer } from '@keeco/components/advanced/AgentInputComposer';
import * as host from '@keeco/shared/host/useHostFeature';

const api = vi.hoisted(() => ({ get: vi.fn(), command: vi.fn() }));
vi.mock('@keeco/shared/api/client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@keeco/shared/api/client')>()),
  apiGet: api.get,
  apiCommand: api.command
}));
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});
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
    fireEvent.click(screen.getByRole('button', { name: '打开扩展菜单' }));
    // 指令在 `+` 面板是级联文件夹，展开后才能看到白板命令。
    fireEvent.click(
      within(screen.getByRole('listbox', { name: '添加内容' })).getByRole('button', {
        name: /^指令/
      })
    );
    await screen.findByRole('option', { name: /^白板/ });
    expect(api.get).not.toHaveBeenCalled();
    if (entry === 'slash') {
      fireEvent.click(screen.getByRole('button', { name: '打开扩展菜单' }));
      fireEvent.keyDown(screen.getByRole('textbox', { name: '消息输入' }), { key: 'Enter' });
    } else fireEvent.click(screen.getByRole('option', { name: /^白板/ }));
    await waitFor(() =>
      expect(open).toHaveBeenCalledWith({ id: 'server-owned-id', title: '未命名白板' })
    );
    expect(api.get).toHaveBeenCalledExactlyOnceWith('/api/v1/whiteboards/capabilities', {
      signal: expect.any(AbortSignal)
    });
    expect(api.command).toHaveBeenCalledTimes(1);
    expect(submit).not.toHaveBeenCalled();
    expect(error).not.toHaveBeenCalled();
    expect((screen.getByRole('textbox', { name: '消息输入' }) as HTMLTextAreaElement).value).toBe(
      entry === 'add' ? '保留我的需求' : ''
    );
  }
);

function commands() {
  const onOpen = vi.fn();
  const onError = vi.fn();
  const view = renderHook(
    (scope) => useWhiteboardCommands({ enabled: true, scope, onOpen, onError }),
    { initialProps: 'session-a' }
  );
  return { ...view, onOpen, onError };
}

it('keeps the command hidden when the host does not support whiteboards', async () => {
  vi.spyOn(host, 'useHostFeature').mockReturnValue(false);
  const { result } = commands();
  expect(result.current.commands).toEqual([]);
  expect(result.current.available).toBe(false);
  await act(() => result.current.open());
  expect(api.get).not.toHaveBeenCalled();
});

it('reports a disabled plugin on use and rechecks it on retry without duplicate creation', async () => {
  api.get.mockResolvedValueOnce({ available: false });
  const { result, onOpen, onError } = commands();
  await act(() => result.current.open());
  expect(onError).toHaveBeenCalledWith(expect.stringContaining('白板插件暂不可用'));
  expect(onOpen).not.toHaveBeenCalled();
  expect(api.command).not.toHaveBeenCalled();
  await act(async () => {
    await Promise.all([result.current.open(), result.current.open()]);
  });
  expect(api.get).toHaveBeenCalledTimes(2);
  expect(api.command).toHaveBeenCalledOnce();
  expect(onOpen).toHaveBeenCalledOnce();
});

it('does not create a board from a stale capability response after switching sessions', async () => {
  let confirm!: () => void;
  api.get.mockReturnValueOnce(
    new Promise((resolve) => {
      confirm = () => resolve({ available: true });
    })
  );
  const { result, rerender, onOpen, onError } = commands();
  let opening!: Promise<void>;
  act(() => {
    opening = result.current.open();
  });
  rerender('session-b');
  rerender('session-a');
  await act(async () => {
    confirm();
    await opening;
  });
  expect(api.command).not.toHaveBeenCalled();
  expect(onOpen).not.toHaveBeenCalled();
  expect(onError).not.toHaveBeenCalled();
  expect(result.current.commands[0]?.pending).toBe(false);
});
