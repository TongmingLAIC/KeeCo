import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { useState } from 'react';
import type { SessionCommandDefinition } from '@keeco/contracts';
import { ComposerCommandCatalog } from './ComposerCommandCatalog';
import { AgentInputComposer } from './AgentInputComposer';

afterEach(cleanup);
const commands: SessionCommandDefinition[] = [
  {
    id: 'ask',
    command: '/ask',
    name: '问答',
    description: '读取资料',
    action: { type: 'task-mode', mode: 'ask' }
  },
  {
    id: 'plan',
    command: '/plan',
    name: '计划',
    description: '先制定方案',
    action: { type: 'task-mode', mode: 'plan' }
  },
  {
    id: 'execute',
    command: '/execute',
    name: '执行',
    description: '实施并验证',
    action: { type: 'task-mode', mode: 'execute' }
  },
  { id: 'goal', command: '/goal', name: '目标', description: '持续实施', action: { type: 'goal' } },
  {
    id: 'compact',
    command: '/compact',
    name: '压缩',
    description: '自动总结历史',
    action: { type: 'compact' }
  },
  {
    id: 'permission',
    command: '/permission',
    name: '权限',
    description: '调整批准方式',
    action: { type: 'permission' }
  }
].map((command) => ({
  ...command,
  plugin: 'test-command-' + command.id,
  version: '0.1.0'
})) as SessionCommandDefinition[];

it('uses identical commands, selection and unavailable reasons in slash and Add', () => {
  const onChange = vi.fn();
  function Harness() {
    const [value, setValue] = useState('');
    return (
      <ComposerCommandCatalog commands={commands}>
        <AgentInputComposer
          value={value}
          onValueChange={setValue}
          onSubmit={vi.fn()}
          features={{ files: false, agents: false, quickCommands: false, runtimeModes: false }}
          taskMode={{
            value: 'plan',
            onChange,
            goal: { active: false, disabledReason: '目标暂不可用', onSelect: vi.fn() }
          }}
          compact={{ disabledReason: '任务结束后可压缩', onExecute: vi.fn() }}
        />
      </ComposerCommandCatalog>
    );
  }
  render(<Harness />);
  fireEvent.click(screen.getByRole('button', { name: '打开扩展菜单' }));
  const plus = screen.getByRole('listbox', { name: '添加内容' });
  const snapshot = (root: HTMLElement) =>
    within(root)
      .getAllByRole('option')
      .map((item) => [
        item.textContent,
        (item as HTMLButtonElement).disabled,
        item.getAttribute('aria-selected')
      ]);
  // `+` 面板的指令是级联文件夹：展开后子项快照才与 slash 平铺面板可比。
  fireEvent.click(within(plus).getByRole('button', { name: /^指令/ }));
  const expected = snapshot(plus);
  fireEvent.click(screen.getByRole('button', { name: '打开扩展菜单' }));
  fireEvent.change(screen.getByRole('textbox', { name: '消息输入' }), { target: { value: '/' } });
  expect(snapshot(screen.getByRole('listbox', { name: '选择快捷指令' }))).toEqual(expected);
  fireEvent.click(screen.getByRole('option', { name: /^问答/ }));
  expect(onChange).toHaveBeenCalledWith('ask');
  expect((screen.getByRole('textbox', { name: '消息输入' }) as HTMLTextAreaElement).value).toBe('');
});

it.each(['/ask', '/plan', '/execute', '/goal', '/compact'])(
  'executes %s without submitting a message',
  (command) => {
    const mode = vi.fn(),
      goal = vi.fn(),
      compact = vi.fn(),
      submit = vi.fn(),
      draft = vi.fn();
    render(
      <ComposerCommandCatalog commands={commands}>
        <AgentInputComposer
          value={command}
          onValueChange={draft}
          onSubmit={submit}
          taskMode={{ value: 'execute', onChange: mode, goal: { active: false, onSelect: goal } }}
          compact={{ onExecute: compact }}
        />
      </ComposerCommandCatalog>
    );
    fireEvent.keyDown(screen.getByRole('textbox', { name: '消息输入' }), { key: 'Enter' });
    expect(submit).not.toHaveBeenCalled();
    expect(draft).toHaveBeenCalledWith('');
    if (command === '/goal') expect(goal).toHaveBeenCalledOnce();
    else if (command === '/compact') expect(compact).toHaveBeenCalledOnce();
    else expect(mode).toHaveBeenCalledWith(command.slice(1));
  }
);

it.each(['/ask', '/plan'])(
  'blocks unsupported %s in both menus and on Enter while keeping execute available',
  (value) => {
    const mode = vi.fn(),
      submit = vi.fn();
    const renderComposer = (draft: string) => (
      <ComposerCommandCatalog commands={commands}>
        <AgentInputComposer
          value={draft}
          onValueChange={vi.fn()}
          onSubmit={submit}
          features={{ files: false, agents: false, quickCommands: false, runtimeModes: false }}
          taskMode={{
            value: 'execute',
            onChange: mode,
            unavailableModes: {
              ask: '不支持问答模式',
              plan: '不支持计划模式'
            }
          }}
        />
      </ComposerCommandCatalog>
    );
    const view = render(renderComposer(''));
    fireEvent.click(screen.getByRole('button', { name: '打开扩展菜单' }));
    fireEvent.click(
      within(screen.getByRole('listbox', { name: '添加内容' })).getByRole('button', {
        name: /^指令/
      })
    );
    for (const name of [/^问答/, /^计划/]) {
      const option = screen.getByRole('option', { name }) as HTMLButtonElement;
      expect(option.disabled).toBe(true);
      fireEvent.click(option);
    }
    expect((screen.getByRole('option', { name: /^执行/ }) as HTMLButtonElement).disabled).toBe(
      false
    );
    fireEvent.click(screen.getByRole('button', { name: '打开扩展菜单' }));
    view.rerender(renderComposer(value));
    const option = screen.getByRole('option', {
      name: value === '/ask' ? /^问答/ : /^计划/
    }) as HTMLButtonElement;
    expect(option.disabled).toBe(true);
    fireEvent.keyDown(screen.getByRole('textbox', { name: '消息输入' }), { key: 'Enter' });
    expect(mode).not.toHaveBeenCalled();
    expect(submit).not.toHaveBeenCalled();
  }
);

it('removes and restores live contributions in both menus and blocks a retired typed command', () => {
  const submit = vi.fn(),
    compact = vi.fn();
  const content = (available: SessionCommandDefinition[], value = '') => (
    <ComposerCommandCatalog commands={available} reservedCommands={commands.map((c) => c.command)}>
      <AgentInputComposer
        value={value}
        onValueChange={vi.fn()}
        onSubmit={submit}
        compact={{ onExecute: compact }}
        features={{ files: false, agents: false, quickCommands: false, runtimeModes: false }}
      />
    </ComposerCommandCatalog>
  );
  const view = render(content(commands));
  fireEvent.click(screen.getByRole('button', { name: '打开扩展菜单' }));
  fireEvent.click(
    within(screen.getByRole('listbox', { name: '添加内容' })).getByRole('button', {
      name: /^指令/
    })
  );
  expect(screen.getByRole('option', { name: /^压缩/ })).toBeTruthy();
  const disabled = commands.filter((c) => c.id !== 'compact');
  view.rerender(content(disabled));
  expect(screen.queryByRole('option', { name: /^压缩/ })).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: '打开扩展菜单' }));
  view.rerender(content(disabled, '/'));
  expect(screen.getByRole('listbox', { name: '选择快捷指令' })).toBeTruthy();
  expect(screen.queryByRole('option', { name: /^压缩/ })).toBeNull();
  view.rerender(content(disabled, '/compact'));
  fireEvent.keyDown(screen.getByRole('textbox', { name: '消息输入' }), { key: 'Enter' });
  expect(submit).not.toHaveBeenCalled();
  expect(compact).not.toHaveBeenCalled();
  view.rerender(content(commands, '/'));
  expect(screen.getByRole('option', { name: /^压缩/ })).toBeTruthy();
});
