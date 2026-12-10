import { useState } from 'react';
import { useMeetingComposerContribution } from '@keeco/plugins/meeting/client';
import { NodeCatalog } from '@keeco/plugins/authoring/client/agentWorkflow/components/NodeCatalog';
import {
  act,
  cleanup,
  fireEvent,
  render,
  renderHook,
  screen,
  within
} from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { App } from '@keeco/components/basic';
import { setupI18n } from './i18n';
import en from './locales/interface-en-US.json';
import zh from './locales/interface-zh-CN.json';
import { AgentInputComposer } from '../components/advanced/AgentInputComposer';
import { ComposerCommandCatalog } from '../components/advanced/ComposerCommandCatalog';
import { OfficeWordPageSettings } from '@keeco/plugins/documents/client/OfficeWordPageSettings';
import { OfficeToolbarTabs } from '@keeco/plugins/documents/client/OfficeToolbarChrome';
import { OfficeWordSettingsDialog } from '@keeco/plugins/documents/client/OfficeWordSettingsDialog';
import {
  officeSheetFormulaItems,
  officeSheetInsertItems
} from '@keeco/plugins/documents/client/officeSheetMenus';
import { workspaceTabLabel } from '../app/workspace/workspaceTabLabel';
import type { SessionTab } from '../app/workspace/useWorkspaceTabs';
import { applicationCatalog } from './applications/catalog';
const i18n = setupI18n();
const language = async (value: string) =>
  act(async () => {
    await i18n.changeLanguage(value);
  });
beforeEach(async () => {
  await language('zh-CN');
});
afterEach(async () => {
  cleanup();
  vi.restoreAllMocks();
  await language('zh-CN');
});
it('keeps all fixed-copy keys and interpolation parameters aligned', () => {
  expect(Object.keys(en).sort()).toEqual(Object.keys(zh).sort());
  const parameters = (value: string) =>
    [...value.matchAll(/{{\s*([^}]+?)\s*}}/g)].map((m) => m[1]).sort();
  for (const key of Object.keys(zh) as (keyof typeof zh)[]) {
    expect(en[key], key).toBeTruthy();
    expect(parameters(en[key]), key).toEqual(parameters(zh[key]));
  }
});
it('translates the meeting recording action shown in the composer', async () => {
  const action = renderHook(() => useMeetingComposerContribution().action);
  expect(action.result.current?.label).toBe('录音');
  await language('en-US');
  expect(action.result.current?.label).toBe('Record');
});
it('switches composer copy and plugin commands without replacing the input, draft, selection, or task mode', async () => {
  const submit = vi.fn(),
    mode = vi.fn();
  function Composer() {
    const [value, setValue] = useState('保留用户草稿 Save');
    return (
      <App>
        <ComposerCommandCatalog
          commands={[
            {
              id: 'plan',
              command: '/plan',
              plugin: 'command-plan',
              version: '1',
              name: { zh: '计划', en: 'Plan' },
              description: { zh: '先制定方案', en: 'Make a plan first' },
              action: { type: 'task-mode', mode: 'plan' }
            }
          ]}
        >
          <AgentInputComposer
            value={value}
            onValueChange={setValue}
            onSubmit={submit}
            taskMode={{ value: 'execute', onChange: mode }}
          />
        </ComposerCommandCatalog>
      </App>
    );
  }
  render(<Composer />);
  const input = screen.getByRole('textbox', { name: '消息输入' }) as HTMLTextAreaElement;
  input.focus();
  input.setSelectionRange(2, 5);
  await language('en-US');
  expect(screen.getByRole('textbox', { name: 'Message input' })).toBe(input);
  expect(input.value).toBe('保留用户草稿 Save');
  expect(input.selectionStart).toBe(2);
  expect(input.selectionEnd).toBe(5);
  expect(document.activeElement).toBe(input);
  expect(submit).not.toHaveBeenCalled();
  expect(mode).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: 'Open extensions menu' }));
  // Commands live in the cascade folder of the Add menu.
  fireEvent.click(
    within(screen.getByRole('listbox', { name: 'Add content' })).getByRole('button', {
      name: /^Instructions/
    })
  );
  fireEvent.click(screen.getByRole('option', { name: /Plan/ }));
  expect(mode).toHaveBeenCalledExactlyOnceWith('plan');
  expect(input.value).toBe('保留用户草稿 Save');
});
it('preserves Office tab identity, keyboard focus and the selected panel across live switches', async () => {
  function Ribbon() {
    const [active, setActive] = useState('插入');
    return (
      <OfficeToolbarTabs
        tabs={['开始', '插入', '页面']}
        active={active}
        onChange={setActive}
        label="Office"
      >
        <input aria-label="document draft" defaultValue="不要改正文" />
      </OfficeToolbarTabs>
    );
  }
  render(<Ribbon />);
  const tab = screen.getByRole('tab', { name: '插入' });
  tab.focus();
  const draft = screen.getByRole('textbox', { name: 'document draft' });
  await language('en-US');
  expect(screen.getByRole('tab', { name: 'Insert' })).toBe(tab);
  expect(tab.getAttribute('aria-selected')).toBe('true');
  expect(document.activeElement).toBe(tab);
  expect(screen.getByRole('textbox', { name: 'document draft' })).toBe(draft);
  fireEvent.keyDown(tab, { key: 'ArrowRight' });
  expect(screen.getByRole('tab', { name: 'Page' }).getAttribute('aria-selected')).toBe('true');
});
it('keeps page settings numeric units and selected tabs independent from translated labels', async () => {
  render(<OfficeWordPageSettings onClose={() => {}} />);
  const input = screen.getByRole('spinbutton', { name: '上' }) as HTMLInputElement;
  fireEvent.change(input, { target: { value: '3.25' } });
  fireEvent.blur(input);
  await language('en-US');
  expect(screen.getByRole('spinbutton', { name: 'top' })).toBe(input);
  expect(input.value).toBe('3.25');
  fireEvent.click(screen.getByText('Paper', { exact: true }));
  expect(screen.getByRole('spinbutton', { name: 'Width' })).toBeTruthy();
  await language('zh-CN');
  expect(screen.getByRole('spinbutton', { name: '宽度' })).toBeTruthy();
  fireEvent.click(screen.getByText('页边距', { exact: true }));
  expect(input.isConnected).toBe(false);
  expect((screen.getByRole('spinbutton', { name: '上' }) as HTMLInputElement).value).toBe('3.25');
});
it('keeps font draft semantics and user font families unchanged when changing language', async () => {
  render(
    <OfficeWordSettingsDialog
      kind="font"
      format={{ bold: true, italic: true, fontEa: '用户字体' }}
      onClose={() => {}}
    />
  );
  const preview = screen.getByLabelText('设置示例预览').querySelector('span') as HTMLElement;
  const before = preview?.style.cssText;
  await language('en-US');
  expect(screen.getByText('用户字体', { exact: true })).toBeTruthy();
  expect(screen.getByText('Bold italic', { exact: true })).toBeTruthy();
  expect(screen.getByLabelText('Settings preview').querySelector('span')?.style.cssText).toBe(
    before
  );
});
it('updates static menus while keeping keys stable and never translates user filenames', async () => {
  const keys = (items: ReturnType<typeof officeSheetInsertItems>): unknown[] =>
    items.map((item) =>
      item && 'key' in item
        ? [item.key, 'children' in item ? keys(item.children ?? []) : null]
        : null
    );
  const before = keys(officeSheetInsertItems('A1:C3'));
  const tabs = [
    { key: 'start', kind: 'start', title: '新标签页' },
    { key: 'file', kind: 'project-file', projectId: 'p', path: '保存', title: '保存' }
  ] as SessionTab[];
  const original = JSON.stringify(tabs);
  await language('en-US');
  expect(keys(officeSheetInsertItems('A1:C3'))).toEqual(before);
  expect(JSON.stringify(officeSheetFormulaItems())).toContain('Common functions');
  expect(JSON.stringify(officeSheetFormulaItems())).not.toContain('财务');
  expect(workspaceTabLabel(tabs[0], tabs).label).toBe('New tab');
  expect(workspaceTabLabel(tabs[1], tabs).label).toBe('保存');
  expect(JSON.stringify(tabs)).toBe(original);
  expect(applicationCatalog.profile.name).not.toMatch(/\p{Script=Han}/u);
});

it('localizes workflow materials while retaining the search draft and semantic insertion key', async () => {
  const onAdd = vi.fn();
  const { container } = render(<NodeCatalog onAdd={onAdd} />);
  const input = screen.getByRole('textbox', { name: '搜索节点' }) as HTMLInputElement;
  fireEvent.change(input, { target: { value: 'llm' } });
  await language('en-US');
  expect(screen.getByRole('textbox', { name: 'Search nodes' })).toBe(input);
  expect(input.value).toBe('llm');
  expect(container.textContent).not.toMatch(/\p{Script=Han}/u);
  fireEvent.click(screen.getByRole('button', { name: /Call model/ }));
  expect(onAdd).toHaveBeenCalledExactlyOnceWith('ModelCall');
});
