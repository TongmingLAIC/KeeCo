import { App as AntdApp } from 'antd';
import { Context } from '@keeco/cordis';
import { useState } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import SessionComposerInput from './SessionComposerInput';
import { UISurfaceProvider, UISurfaceRegistry } from '../../shared/pluginUI/index';
import type { AgentInputComposerCommand } from '@keeco/components/advanced/AgentInputComposer';
afterEach(cleanup);

async function dockRegistry() {
  const ctx = new Context();
  const registry = new UISurfaceRegistry(ctx);
  await ctx.plugin({
    name: 'webops-dock-test-host',
    inject: ['uiSurfaces'],
    apply(dctx) {
      dctx.uiSurfaces.register(dctx, {
        pluginKey: 'keeco.webops',
        version: '0.1.0',
        contractVersion: 1,
        id: 'keeco.webops.dock.test',
        slot: 'session.composer.dock',
        load: async () => () => <output data-testid="dock-stub">dock</output>
      });
    }
  });
  return registry;
}
it('preserves the reason a remote composer is locked instead of inviting a message', () => {
  const submit = vi.fn();
  const props = { remote: true, value: '保留草稿', onValueChange: vi.fn(), onSubmit: submit };
  const view = render(
    <AntdApp>
      <SessionComposerInput {...props} inputDisabled placeholder="此会话为只读" />
    </AntdApp>
  );
  const input = screen.getByRole('textbox', { name: '消息输入' }) as HTMLTextAreaElement;
  expect(input.disabled).toBe(true);
  expect(input.placeholder).toBe('此会话为只读');
  fireEvent.keyDown(input, { key: 'Enter' });
  expect(submit).not.toHaveBeenCalled();
  view.rerender(
    <AntdApp>
      <SessionComposerInput {...props} inputDisabled={false} />
    </AntdApp>
  );
  expect(input.value).toBe('保留草稿');
  expect(input.placeholder).toBe('输入消息…');
});
const commands: AgentInputComposerCommand[] = [
  ['agent-creator', '创建智能体', 'Agent Creator'],
  ['skill-creator', '创建技能', 'Skill Creator'],
  ['agent-optimize', '优化智能体', 'Agent Optimizer'],
  ['skill-optimize', '优化技能', 'Skill Optimizer']
].map(([id, name, nameEn]) => ({
  id: id!,
  command: `/${id}`,
  name: name!,
  searchText: `${name} ${nameEn}`,
  description: '在会话内完成',
  placement: 'leading'
}));
function Harness({
  initial = '',
  submit = vi.fn(),
  disabled = false
}: {
  initial?: string;
  submit?: (value: string) => void;
  disabled?: boolean;
}) {
  const [value, setValue] = useState(initial);
  return (
    <AntdApp>
      <SessionComposerInput
        value={value}
        onValueChange={setValue}
        onSubmit={() => submit(value)}
        commands={commands}
        inputDisabled={disabled}
        features={{ model: false }}
      />
      <output data-testid="wire">{value}</output>
      <button onClick={() => setValue('')}>模拟发送成功</button>
    </AntdApp>
  );
}
describe('selected session command toolbar', () => {
  it.each(commands)(
    'shows $id in the toolbar while submitting the canonical command',
    (command) => {
      const submit = vi.fn();
      render(<Harness submit={submit} />);
      const input = screen.getByRole('textbox', { name: '消息输入' }) as HTMLTextAreaElement;
      fireEvent.change(input, { target: { value: `需求 /${command.id}` } });
      fireEvent.click(
        within(screen.getByRole('listbox', { name: '选择快捷指令' })).getByRole('option', {
          name: new RegExp(command.name)
        })
      );
      expect(input.value).toBe('需求 ');
      const selected = screen.getByRole('button', { name: `移除指令 ${command.name}` });
      expect(selected.closest('.agent-composer__toolbar')).toBeTruthy();
      expect(selected.getAttribute('title')).toContain(command.name);
      expect(selected.getAttribute('title')).toContain(command.command);
      fireEvent.change(input, { target: { value: '补充需求' } });
      fireEvent.keyDown(input, { key: 'Enter' });
      expect(submit).toHaveBeenCalledWith(`${command.command} 补充需求`);
    }
  );
  it('restores a draft, switches commands and removes the mode without losing its text', () => {
    render(<Harness initial="/agent-creator 原有需求" />);
    const input = screen.getByRole('textbox', { name: '消息输入' }) as HTMLTextAreaElement;
    expect(input.value).toBe('原有需求');
    fireEvent.change(input, { target: { value: '原有需求 /skill-optimize' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(screen.getByTestId('wire').textContent).toBe('/skill-optimize 原有需求 ');
    expect(screen.queryByRole('button', { name: '移除指令 创建智能体' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: '移除指令 优化技能' }));
    expect(input.value).toBe('原有需求 ');
    expect(screen.getByTestId('wire').textContent).toBe('原有需求 ');
  });
  it('supports command-only sending, Backspace removal and clearing after send', () => {
    const submit = vi.fn();
    render(<Harness initial="/agent-creator " submit={submit} />);
    const input = screen.getByRole('textbox', { name: '消息输入' });
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(submit).toHaveBeenCalledWith('/agent-creator ');
    fireEvent.keyDown(input, { key: 'Backspace' });
    expect(screen.queryByRole('button', { name: '移除指令 创建智能体' })).toBeNull();
    fireEvent.change(input, { target: { value: '/skill-creator ' } });
    expect(screen.getByRole('button', { name: '移除指令 创建技能' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '模拟发送成功' }));
    expect(screen.queryByRole('button', { name: '移除指令 创建技能' })).toBeNull();
  });
  it('does not hide unknown commands and respects read-only input', () => {
    const { unmount } = render(<Harness initial="/unavailable 需求" />);
    expect((screen.getByRole('textbox', { name: '消息输入' }) as HTMLTextAreaElement).value).toBe(
      '/unavailable 需求'
    );
    unmount();
    render(<Harness initial="/agent-creator 需求" disabled />);
    expect(
      (screen.getByRole('button', { name: '移除指令 创建智能体' }) as HTMLButtonElement).disabled
    ).toBe(true);
  });
});

describe('session composer dock', () => {
  it('renders the registered dock for a local composer and forwards the bridge', async () => {
    const registry = await dockRegistry();
    const prefill = vi.fn();
    render(
      <QueryClientProvider client={new QueryClient()}>
        <UISurfaceProvider value={registry}>
          <AntdApp>
            <SessionComposerInput
              value=""
              onValueChange={vi.fn()}
              onSubmit={vi.fn()}
              composerDock={{ prefill, openTool: vi.fn() }}
            />
          </AntdApp>
        </UISurfaceProvider>
      </QueryClientProvider>
    );
    const dock = await screen.findByTestId('dock-stub');
    expect(dock.closest('.agent-input-composer-context-bar')).toBeTruthy();
  });

  it('keeps the dock out of remote composers without touching the bridge', async () => {
    const registry = await dockRegistry();
    const prefill = vi.fn();
    render(
      <QueryClientProvider client={new QueryClient()}>
        <UISurfaceProvider value={registry}>
          <AntdApp>
            <SessionComposerInput
              remote
              value=""
              onValueChange={vi.fn()}
              onSubmit={vi.fn()}
              composerDock={{ prefill, openTool: vi.fn() }}
            />
          </AntdApp>
        </UISurfaceProvider>
      </QueryClientProvider>
    );
    await waitFor(() => expect(screen.queryByTestId('dock-stub')).toBeNull());
    expect(prefill).not.toHaveBeenCalled();
  });
});
