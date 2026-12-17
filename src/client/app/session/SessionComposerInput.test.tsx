import { App as AntdApp } from 'antd';
import type { SessionTaskMode } from '@keeco/contracts';
import { ComposerCommandCatalog } from '@keeco/components/advanced/ComposerCommandCatalog';
import { goalCommandDefinition } from '@keeco/plugins/command-goal';
import { planCommandDefinition } from '@keeco/plugins/command-plan';
import { useState } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import SessionComposerInput from './SessionComposerInput';
import { ClientActivationContext, ComposerClientsContext } from '../plugins/clientActivation';
import type { AgentInputComposerCommand } from '@keeco/components/advanced/AgentInputComposer';
afterEach(cleanup);
it('opens a decoration only on request and releases it when switching conversations', () => {
  const release = vi.fn();
  const request = vi.fn(() => release);
  const tree = (scope: string) => (
    <AntdApp>
      <ClientActivationContext.Provider value={request}>
        <ComposerClientsContext.Provider
          value={{
            account: 'user',
            modules: [{ installationId: 'id', moduleId: 'demo', generation: 'one' }]
          }}
        >
          <SessionComposerInput
            clientScope={scope}
            value=""
            onValueChange={vi.fn()}
            onSubmit={vi.fn()}
          />
        </ComposerClientsContext.Provider>
      </ClientActivationContext.Provider>
    </AntdApp>
  );
  const view = render(tree('first'));
  fireEvent.click(screen.getByRole('button', { name: '打开扩展菜单' }));
  expect(request).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('option', { name: /打开 demo/ }));
  expect(request).toHaveBeenCalledExactlyOnceWith(['id']);
  view.rerender(tree('second'));
  expect(release).toHaveBeenCalledOnce();
  expect(request).toHaveBeenCalledOnce();
});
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
  it('shows the selected goal or plan below the input and preserves the draft on removal', () => {
    const submit = vi.fn();
    function TaskModeHarness() {
      const [value, setValue] = useState('');
      const [mode, setMode] = useState<SessionTaskMode | 'goal'>('execute');
      return (
        <AntdApp>
          <ComposerCommandCatalog commands={[goalCommandDefinition, planCommandDefinition]}>
            <SessionComposerInput
              value={value}
              onValueChange={setValue}
              onSubmit={submit}
              taskMode={{
                value: mode === 'goal' ? 'execute' : mode,
                onChange: setMode,
                goal: { active: mode === 'goal', onSelect: () => setMode('goal') }
              }}
            />
          </ComposerCommandCatalog>
        </AntdApp>
      );
    }

    render(<TaskModeHarness />);
    const input = screen.getByRole('textbox', { name: '消息输入' }) as HTMLTextAreaElement;
    fireEvent.change(input, { target: { value: '/goal' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    const goal = screen.getByRole('button', { name: '移除指令 目标' });
    expect(goal.closest('.agent-composer__toolbar')).toBeTruthy();
    expect(input.value).toBe('');

    fireEvent.change(input, { target: { value: '保留草稿' } });
    fireEvent.click(screen.getByRole('button', { name: '打开扩展菜单' }));
    fireEvent.click(screen.getByRole('button', { name: /^指令/ }));
    fireEvent.click(screen.getByRole('option', { name: /^计划/ }));
    expect(screen.queryByRole('button', { name: '移除指令 目标' })).toBeNull();
    const plan = screen.getByRole('button', { name: '移除指令 计划' });
    expect(plan.closest('.agent-composer__toolbar')).toBeTruthy();
    expect(document.activeElement).toBe(input);

    fireEvent.click(plan);
    expect(screen.queryByRole('button', { name: '移除指令 计划' })).toBeNull();
    expect(input.value).toBe('保留草稿');
    expect(submit).not.toHaveBeenCalled();
  });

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
