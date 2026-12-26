import { App as AntdApp, ConfigProvider } from 'antd';
import '../../app/plugins/permissionSlots';
import { MOBILE_FORM_QUERY } from '@keeco/shared/hooks/useMobileForm';

import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { FolderOpen, Plug, Sparkles } from 'lucide-react';
import { useState } from 'react';
import { createMemoryRouter, RouterProvider } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  AgentInputComposer,
  type AgentInputComposerCapabilityGroup,
  type AgentInputComposerCommand,
  type AgentInputComposerContentReference,
  type AgentInputComposerCollaborationMode,
  type AgentInputComposerExtensionAction,
  type AgentInputComposerParticipant,
  type AgentInputComposerPermissionMode,
  type AgentInputComposerProps
} from './AgentInputComposer';

vi.mock('./ComposerCommandCatalog', () => ({
  useCommandCatalogDemand: () => {},
  useReservedComposerCommands: () => ['/permission'],
  useComposerCommandCatalog: () => [
    {
      id: 'permission',
      command: '/permission',
      name: '权限',
      description: '切换操作批准方式',
      plugin: '@keeco/plugins/permission-control',
      version: '0.1.0',
      action: { type: 'permission' }
    }
  ]
}));

function ComposerHarness({
  onSubmit = vi.fn(),
  onFilesSelected,
  commands,
  onCommandSelect,
  extensionActions,
  actionLayout,
  folderMentions,
  pluginControl,
  usageMeter
}: {
  onSubmit?: () => void;
  onFilesSelected?: (files: File[]) => void;
  commands?: readonly AgentInputComposerCommand[];
  onCommandSelect?: (command: AgentInputComposerCommand) => void;
  extensionActions?: readonly AgentInputComposerExtensionAction[];
} & Pick<
  AgentInputComposerProps,
  'actionLayout' | 'folderMentions' | 'pluginControl' | 'usageMeter'
>) {
  const [value, setValue] = useState('');
  const [permission, setPermission] = useState<AgentInputComposerPermissionMode>('on_demand');
  const [collaborationMode, setCollaborationMode] =
    useState<AgentInputComposerCollaborationMode>('adaptive');
  return (
    <AntdApp>
      <AgentInputComposer
        value={value}
        onValueChange={setValue}
        onSubmit={onSubmit}
        permission={permission}
        onPermissionChange={setPermission}
        collaborationMode={collaborationMode}
        onCollaborationModeChange={setCollaborationMode}
        onFilesSelected={onFilesSelected}
        commands={commands}
        onCommandSelect={onCommandSelect}
        extensionActions={extensionActions}
        actionLayout={actionLayout}
        folderMentions={folderMentions}
        pluginControl={pluginControl}
        usageMeter={usageMeter}
        agents={[{ id: 'agent-1', name: '财务助手', description: '审核报销材料' }]}
        modelId="model-1"
        models={[
          {
            modelId: 'model-1',
            displayName: 'Qwen Plus',
            providerName: '通义千问'
          }
        ]}
      />
    </AntdApp>
  );
}

describe('AgentInputComposer', () => {
  afterEach(cleanup);

  it('opens permission from Add without changing the draft or granting access', async () => {
    const onPermissionChange = vi.fn();
    const onValueChange = vi.fn();
    const onSubmit = vi.fn();
    render(
      <AntdApp>
        <AgentInputComposer
          value="保留 A + B"
          onValueChange={onValueChange}
          onSubmit={onSubmit}
          onPermissionChange={onPermissionChange}
        />
      </AntdApp>
    );
    fireEvent.click(screen.getByRole('button', { name: '打开扩展菜单' }));
    fireEvent.click(
      within(screen.getByRole('listbox', { name: '添加内容' })).getByRole('button', {
        name: /^指令/
      })
    );
    fireEvent.click(screen.getByRole('option', { name: /^权限/ }));
    expect(await screen.findByRole('menu', { name: '执行权限' })).toBeTruthy();
    expect(onValueChange).not.toHaveBeenCalled();
    expect(onSubmit).not.toHaveBeenCalled();
    expect(onPermissionChange).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('menuitemradio', { name: /完全访问/ }));
    expect(await screen.findByRole('dialog')).toBeTruthy();
    expect(onPermissionChange).not.toHaveBeenCalled();
  });

  it('focuses the selected permission and returns to the trigger on Escape', async () => {
    render(<ComposerHarness />);
    const trigger = screen.getByRole('button', { name: '选择执行权限' });
    fireEvent.click(trigger);
    const selected = await screen.findByRole('menuitemradio', { checked: true });
    await waitFor(() => expect(document.activeElement).toBe(selected));
    fireEvent.keyDown(selected, { key: 'Escape' });
    expect(document.activeElement).toBe(trigger);
    expect(trigger.getAttribute('aria-expanded')).toBe('false');
  });

  it('links the execution permission menu to the plugin detail from the current session', async () => {
    const sessionPath = '/session/session-1';
    const router = createMemoryRouter(
      [
        { path: '/session/:id', element: <ComposerHarness /> },
        { path: '/market/plugins', element: null }
      ],
      { initialEntries: [sessionPath] }
    );
    render(<RouterProvider router={router} />);
    fireEvent.click(screen.getByRole('button', { name: '选择执行权限' }));
    const menu = await screen.findByRole('menu', { name: '执行权限' });
    const link = within(menu).getByRole('link', { name: '权限许可' });
    fireEvent.click(link);
    expect(router.state.location).toMatchObject({
      pathname: '/market/plugins',
      search: '?plugin=%40keeco%2Fplugins%2Fpermission-control',
      state: { marketReturnTo: { pathname: sessionPath } }
    });
  });

  it.each(['Enter', 'send'])(
    'executes /permission through %s without a model or message admission',
    async (method) => {
      const onSubmit = vi.fn();
      const onValueChange = vi.fn();
      render(
        <AntdApp>
          <AgentInputComposer
            value="/permission"
            onValueChange={onValueChange}
            onSubmit={onSubmit}
            modelUnavailableReason="未配置模型"
            submitDisabled
          />
        </AntdApp>
      );
      if (method === 'Enter')
        fireEvent.keyDown(screen.getByRole('textbox', { name: '消息输入' }), { key: 'Enter' });
      else fireEvent.click(screen.getByRole('button', { name: '发送消息' }));
      expect(await screen.findByRole('menu', { name: '执行权限' })).toBeTruthy();
      expect(onValueChange).toHaveBeenCalledWith('');
      expect(onSubmit).not.toHaveBeenCalled();
    }
  );

  it('routes compaction to the host action and respects unavailable commands', () => {
    const onExecute = vi.fn();
    const onSubmit = vi.fn();
    const onValueChange = vi.fn();
    const command = {
      id: 'compact',
      command: '/compact',
      name: '压缩',
      description: '确认摘要',
      onExecute
    };
    const props = { value: '草稿', onValueChange, onSubmit, commands: [command] };
    const { rerender } = render(<AgentInputComposer {...props} />);
    fireEvent.click(screen.getByRole('button', { name: '打开扩展菜单' }));
    fireEvent.click(
      within(screen.getByRole('listbox', { name: '添加内容' })).getByRole('button', {
        name: /^指令/
      })
    );
    fireEvent.click(screen.getByRole('option', { name: /^压缩/ }));
    expect(onExecute).toHaveBeenCalledTimes(1);
    expect(onValueChange).not.toHaveBeenCalled();
    expect(onSubmit).not.toHaveBeenCalled();
    rerender(
      <AgentInputComposer {...props} value="/compact" commands={[{ ...command, disabled: true }]} />
    );
    fireEvent.keyDown(screen.getByRole('textbox', { name: '消息输入' }), { key: 'Enter' });
    expect((screen.getByRole('button', { name: '发送消息' }) as HTMLButtonElement).disabled).toBe(
      true
    );
    expect(onExecute).toHaveBeenCalledTimes(1);
    expect(onSubmit).not.toHaveBeenCalled();
  });

  it('sends the same draft with the opposite delivery on ⌘/Ctrl+Enter or a modified click', () => {
    const onSubmit = vi.fn();
    const onModifiedSubmit = vi.fn();
    const props = { value: '插队处理', onValueChange: vi.fn(), onSubmit, onModifiedSubmit };
    const { rerender } = render(<AgentInputComposer {...props} />);
    const input = screen.getByRole('textbox', { name: '消息输入' });
    const send = screen.getByRole('button', { name: '发送消息' });
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(onSubmit).toHaveBeenCalledTimes(1);
    expect(onModifiedSubmit).not.toHaveBeenCalled();
    fireEvent.keyDown(input, { key: 'Enter', metaKey: true });
    fireEvent.keyDown(input, { key: 'Enter', ctrlKey: true });
    fireEvent.click(send, { metaKey: true });
    fireEvent.click(send, { ctrlKey: true });
    expect(onModifiedSubmit).toHaveBeenCalledTimes(4);
    expect(onSubmit).toHaveBeenCalledTimes(1);
    // Without the handler the modifier changes nothing.
    rerender(<AgentInputComposer {...props} onModifiedSubmit={undefined} />);
    fireEvent.keyDown(input, { key: 'Enter', metaKey: true });
    fireEvent.click(send, { ctrlKey: true });
    expect(onModifiedSubmit).toHaveBeenCalledTimes(4);
    expect(onSubmit).toHaveBeenCalledTimes(3);
  });

  it('shows the selected model name without an origin mark', () => {
    const props = { value: '', onValueChange: vi.fn(), onSubmit: vi.fn(), modelId: 'model-1' };
    const { rerender } = render(
      <AgentInputComposer
        {...props}
        models={[{ modelId: 'model-1', displayName: '工作模型', enterpriseProvided: true }]}
      />
    );
    const trigger = screen.getByRole('button', { name: '配置模型与执行偏好' });
    expect(within(trigger).getByText('工作模型')).toBeTruthy();
    expect(within(trigger).queryByRole('img', { name: '云端企业模型' })).toBeNull();
    rerender(
      <AgentInputComposer
        {...props}
        models={[{ modelId: 'model-1', displayName: '工作模型', enterpriseProvided: false }]}
      />
    );
    expect(within(trigger).queryByRole('img', { name: '云端企业模型' })).toBeNull();
    expect(within(trigger).getByText('工作模型')).toBeTruthy();
  });

  it('shows the active question mode and lets the user return to execution', () => {
    const onChange = vi.fn();
    render(
      <AgentInputComposer
        value=""
        onValueChange={vi.fn()}
        onSubmit={vi.fn()}
        taskMode={{ value: 'ask', onChange }}
      />
    );
    fireEvent.click(screen.getByRole('button', { name: '移除指令 问答' }));
    expect(onChange).toHaveBeenCalledWith('execute');
  });

  it('describes full access as applying immediately to the active task', () => {
    render(
      <AgentInputComposer
        value=""
        onValueChange={vi.fn()}
        onSubmit={vi.fn()}
        permission="full_access"
        execution={{ busy: true, stop: { onAction: vi.fn() } }}
      />
    );
    const trigger = screen.getByRole('button', { name: '选择执行权限' });
    fireEvent.click(trigger);
    fireEvent.click(screen.getByRole('menuitemradio', { name: /完全访问/ }));
    expect(screen.getByText(/当前任务会立即切换为完全访问/)).toBeTruthy();
  });

  it('restores a pasted leading agent mention with spaces as a real selection before sending', async () => {
    const submitted = vi.fn();
    const name = 'Agent 行业发展报告';
    function Harness() {
      const [value, setValue] = useState(`@${name} 请生成 HTML`);
      const [participants, setParticipants] = useState<AgentInputComposerParticipant[]>([]);
      return (
        <AntdApp>
          <AgentInputComposer
            value={value}
            onValueChange={setValue}
            agents={[
              {
                id: 'report-agent',
                name,
                installationId: 'installed-report',
                installationRevisionId: 'pinned-report'
              }
            ]}
            selectedParticipants={participants}
            onSelectedParticipantsChange={setParticipants}
            onSubmit={() => submitted(participants)}
          />
        </AntdApp>
      );
    }
    render(<Harness />);
    await waitFor(() =>
      expect(document.querySelector('.agent-composer__tag-mirror mark')?.textContent).toBe(
        `@${name}`
      )
    );
    fireEvent.click(screen.getByRole('button', { name: '发送消息' }));
    expect(submitted).toHaveBeenCalledWith([
      expect.objectContaining({
        id: 'report-agent',
        name,
        installationId: 'installed-report',
        installationRevisionId: 'pinned-report'
      })
    ]);
  });

  it('resolves a case-insensitive provider alias to an explicit selection', async () => {
    const submitted = vi.fn();
    function Harness() {
      const [value, setValue] = useState('@cLaUdE 审查这段代码');
      const [participants, setParticipants] = useState<AgentInputComposerParticipant[]>([]);
      return (
        <AntdApp>
          <AgentInputComposer
            value={value}
            onValueChange={setValue}
            agents={[
              {
                id: 'external:claude-code',
                name: 'Claude Code',
                aliases: ['claude', 'claude-code']
              }
            ]}
            selectedParticipants={participants}
            onSelectedParticipantsChange={setParticipants}
            onSubmit={() => submitted(participants)}
          />
        </AntdApp>
      );
    }
    render(<Harness />);
    await waitFor(() =>
      expect((screen.getByRole('button', { name: '发送消息' }) as HTMLButtonElement).disabled).toBe(
        false
      )
    );
    fireEvent.click(screen.getByRole('button', { name: '发送消息' }));
    expect(submitted).toHaveBeenCalledWith([
      expect.objectContaining({ id: 'external:claude-code' })
    ]);
  });

  it('blocks a pasted unavailable provider and opens installation guidance without selecting it', () => {
    const choose = vi.fn(),
      guide = vi.fn(),
      submit = vi.fn();
    render(
      <AntdApp>
        <AgentInputComposer
          value="@opencode 生成函数"
          onValueChange={vi.fn()}
          agents={[
            {
              id: 'external:opencode',
              name: 'OpenCode',
              aliases: ['opencode'],
              disabled: true,
              description: '未检测到安装',
              actionLabel: '安装指引',
              onUnavailable: guide
            }
          ]}
          selectedParticipants={[]}
          onSelectedParticipantsChange={choose}
          onSubmit={submit}
        />
      </AntdApp>
    );
    expect((screen.getByRole('button', { name: '发送消息' }) as HTMLButtonElement).disabled).toBe(
      true
    );
    fireEvent.click(screen.getByRole('button', { name: '安装指引' }));
    expect(guide).toHaveBeenCalledOnce();
    expect(choose).not.toHaveBeenCalled();
    expect(submit).not.toHaveBeenCalled();
  });

  it('does not guess between duplicate agent names or send to the default assistant', () => {
    const submitted = vi.fn();
    const selection = vi.fn();
    render(
      <AntdApp>
        <AgentInputComposer
          value="@报告助手 研究 openJiuwen"
          onValueChange={vi.fn()}
          agents={[
            { id: 'first', name: '报告助手' },
            { id: 'second', name: '报告助手' }
          ]}
          onSelectedParticipantsChange={selection}
          onSubmit={submitted}
        />
      </AntdApp>
    );
    const alert = screen.getByRole('alert');
    expect(alert.textContent).toContain('同名智能体');
    expect(alert.closest('[data-agent-composer]')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: '发送消息' }));
    fireEvent.keyDown(screen.getByRole('textbox', { name: '消息输入' }), { key: 'Enter' });
    expect(submitted).not.toHaveBeenCalled();
    expect(selection).not.toHaveBeenCalled();
  });

  it('waits for the agent catalog before sending a restored leading mention', () => {
    const submitted = vi.fn();
    render(
      <AntdApp>
        <AgentInputComposer
          value="@报告助手 分析"
          onValueChange={vi.fn()}
          agentsLoading
          onSelectedParticipantsChange={vi.fn()}
          onSubmit={submitted}
        />
      </AntdApp>
    );
    fireEvent.click(screen.getByRole('button', { name: '发送消息' }));
    fireEvent.keyDown(screen.getByRole('textbox', { name: '消息输入' }), { key: 'Enter' });
    expect(submitted).not.toHaveBeenCalled();
    expect(screen.getByRole('status').textContent).toContain('正在加载智能体');
  });

  it.each(['iPhone', 'Android'])('portals mobile menus outside clipping cards on %s', (device) => {
    const userAgent = vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue(device);
    const matchMedia = vi.spyOn(window, 'matchMedia').mockImplementation((query) => ({
      matches: query === MOBILE_FORM_QUERY,
      media: query,
      onchange: null,
      addListener: vi.fn(),
      removeListener: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn()
    }));
    try {
      render(
        <ComposerHarness
          onFilesSelected={vi.fn()}
          pluginControl={{ count: 0, onOpen: vi.fn() }}
          usageMeter={<button type="button">上下文统计</button>}
        />
      );
      const statistics = screen.getByRole('button', { name: '上下文统计' });
      expect(statistics.closest('.agent-home-composer-actions')).toBeTruthy();
      fireEvent.focus(screen.getByRole('textbox', { name: '消息输入' }));
      fireEvent.click(screen.getByRole('button', { name: '打开扩展菜单' }));
      const palette = screen.getByRole('listbox', { name: '添加内容' });
      expect(palette.parentElement).toBe(document.body);
      expect(within(palette).getByRole('option', { name: '文件' })).toBeTruthy();
      expect(within(palette).queryByRole('option', { name: '插件' })).toBeNull();
      fireEvent.click(screen.getByRole('button', { name: '选择执行权限' }));
      const permission = screen.getByRole('menu', { name: '执行权限' });
      expect(permission.closest('.agent-home-composer')).toBeNull();
      expect(within(permission).getAllByRole('menuitemradio')).toHaveLength(4);
      fireEvent.blur(screen.getByRole('textbox', { name: '消息输入' }), {
        relatedTarget: document.body
      });
      expect(screen.getByRole('button', { name: '上下文统计' })).toBe(statistics);
    } finally {
      cleanup();
      userAgent.mockRestore();
      matchMedia.mockRestore();
    }
  });

  it('hides the default mechanism and lets an alternative reset to it', () => {
    const mode = {
      id: 'react',
      revision: '1',
      name: 'ReAct',
      summary: '',
      mechanism: { name: 'ReAct', idea: 'Reason and act' },
      packageKey: 'react',
      providerVersion: '1'
    };
    const onReset = vi.fn();
    const props = {
      value: '',
      onValueChange: vi.fn(),
      onSubmit: vi.fn(),
      runtimeModes: {
        catalog: { revision: '1', defaultId: 'react', items: [] },
        selected: mode,
        onSelect: vi.fn(),
        onReset,
        onReload: vi.fn()
      }
    };
    const { rerender } = render(
      <AntdApp>
        <AgentInputComposer {...props} />
      </AntdApp>
    );
    expect(screen.queryByLabelText('已选执行机制')).toBeNull();
    rerender(
      <AntdApp>
        <AgentInputComposer
          {...props}
          runtimeModes={{
            ...props.runtimeModes,
            selected: { ...mode, id: 'code', name: '代码编排' }
          }}
        />
      </AntdApp>
    );
    fireEvent.click(screen.getByRole('button', { name: '移除执行机制 代码编排，使用默认机制' }));
    expect(onReset).toHaveBeenCalledOnce();
    rerender(
      <AntdApp>
        <AgentInputComposer {...props} />
      </AntdApp>
    );
    expect(screen.queryByLabelText('已选执行机制')).toBeNull();
  });

  it('opens the default model provider directly and returns keyboard focus within the same menu', async () => {
    const loadProvider = vi.fn();
    const changeModel = vi.fn();
    render(
      <AntdApp>
        <AgentInputComposer
          value="保留草稿"
          onValueChange={vi.fn()}
          onSubmit={vi.fn()}
          modelId="auto"
          defaultModelId="z-model"
          onModelProviderSelect={loadProvider}
          onModelChange={changeModel}
          models={[
            { modelId: 'a-model', providerId: 'a', providerName: 'Alpha' },
            { modelId: 'z-model', providerId: 'z', providerName: 'Zeta' }
          ]}
        />
      </AntdApp>
    );
    const trigger = screen.getByRole('button', { name: '配置模型与执行偏好' });
    fireEvent.click(trigger);
    const provider = await screen.findByRole('menuitem', { name: '模型供应商' });
    expect(provider.textContent).toContain('Zeta');
    expect(loadProvider).toHaveBeenCalledWith('z');
    expect(screen.getByRole('menuitemradio', { name: 'z-model，供应商：Zeta' })).toBeTruthy();
    expect(screen.queryByRole('menuitemradio', { name: 'a-model，供应商：Alpha' })).toBeNull();
    await waitFor(() => expect(document.activeElement).toBe(provider));
    fireEvent.keyDown(provider, { key: 'ArrowDown' });
    const search = screen.getByRole('searchbox', { name: '搜索模型' });
    expect(document.activeElement).toBe(search);
    fireEvent.click(provider);
    const firstChoice = within(screen.getByRole('navigation', { name: '模型供应商' })).getByRole(
      'button',
      { name: 'Alpha，1 个模型' }
    );
    await waitFor(() => expect(document.activeElement).toBe(firstChoice));
    expect(screen.getByRole('searchbox', { name: '搜索模型' })).toBe(search);
    fireEvent.keyDown(firstChoice, { key: 'Escape' });
    await waitFor(() =>
      expect(document.activeElement).toBe(screen.getByRole('menuitem', { name: '模型供应商' }))
    );
    expect(screen.queryByText('跟随默认模型')).toBeNull();
    expect(
      screen
        .getByRole('menuitemradio', { name: 'z-model，供应商：Zeta' })
        .getAttribute('aria-checked')
    ).toBe('true');
    expect(changeModel).not.toHaveBeenCalled();
    fireEvent.keyDown(screen.getByRole('searchbox', { name: '搜索模型' }), { key: 'Escape' });
    expect(trigger.getAttribute('aria-expanded')).toBe('false');
    expect(document.activeElement).toBe(trigger);
    expect((screen.getByRole('textbox', { name: '消息输入' }) as HTMLTextAreaElement).value).toBe(
      '保留草稿'
    );
  });

  it('lets a fixed model switch back to automatic when offered by the host', async () => {
    const onModelChange = vi.fn();
    const props = {
      value: '',
      onValueChange: vi.fn(),
      onSubmit: vi.fn(),
      models: [{ modelId: 'fixed', displayName: '固定模型', providerName: '服务商' }],
      defaultModelId: 'fixed',
      onModelChange
    };
    const { rerender } = render(
      <AntdApp>
        <AgentInputComposer {...props} modelId="fixed" automaticModelMode="auto" />
      </AntdApp>
    );
    const modelPicker = screen.getByRole('button', { name: '配置模型与执行偏好' });
    fireEvent.click(modelPicker);
    const automatic = await screen.findByRole('menuitemradio', { name: '自动' });
    expect(automatic.getAttribute('aria-checked')).toBe('false');
    fireEvent.click(automatic);
    expect(onModelChange).toHaveBeenCalledWith('auto');
    rerender(
      <AntdApp>
        <AgentInputComposer {...props} modelId="auto" automaticModelMode="auto" />
      </AntdApp>
    );
    expect(modelPicker.textContent).toBe('自动');
    fireEvent.click(modelPicker);
    expect(
      (await screen.findByRole('menuitemradio', { name: '自动' })).getAttribute('aria-checked')
    ).toBe('true');
    expect(
      screen.getByRole('menuitemradio', { name: /固定模型/ }).getAttribute('aria-checked')
    ).toBe('false');
    rerender(
      <AntdApp>
        <AgentInputComposer
          {...props}
          defaultModelId="unresolved"
          modelId="auto"
          automaticModelMode="auto"
        />
      </AntdApp>
    );
    expect(onModelChange).toHaveBeenCalledTimes(1);
    expect(modelPicker.textContent).toBe('自动');
    rerender(
      <AntdApp>
        <AgentInputComposer {...props} modelId="auto" />
      </AntdApp>
    );
    expect(screen.queryByRole('menuitemradio', { name: '自动' })).toBeNull();
    expect(modelPicker.textContent).toBe('固定模型');
  });

  it('keeps models visible while hovering between side panels and distinguishes same-name providers', async () => {
    const loadProvider = vi.fn();
    const changeModel = vi.fn();
    render(
      <AntdApp>
        <AgentInputComposer
          value=""
          onValueChange={vi.fn()}
          onSubmit={vi.fn()}
          modelId="current"
          onModelChange={changeModel}
          onModelProviderSelect={loadProvider}
          modelProviders={[
            { id: 'first', name: '同名服务', personal: true, modelsLoaded: true },
            { id: 'second', name: '同名服务', personal: true, alias: '  ' }
          ]}
          models={[
            { modelId: 'alternative', providerId: 'first', providerName: '同名服务' },
            { modelId: 'current', providerId: 'first', providerName: '同名服务' }
          ]}
        />
      </AntdApp>
    );
    fireEvent.click(screen.getByRole('button', { name: '配置模型与执行偏好' }));
    const trigger = await screen.findByRole('menuitem', { name: '模型供应商' });
    expect(within(trigger).getByText('同名服务')).toBeTruthy();
    expect(within(trigger).queryByText(/供应商配置/)).toBeNull();
    const model = screen.getByRole('menuitemradio', { name: /current/ });
    expect(screen.getAllByRole('menuitemradio')[0]).toBe(model);
    fireEvent.pointerOver(trigger, { pointerType: 'mouse' });
    const providers = screen.getByRole('navigation', { name: '模型供应商' });
    const second = within(providers).getByRole('button', { name: /供应商配置 2/ });
    fireEvent.pointerOut(trigger, { pointerType: 'mouse', relatedTarget: second });
    fireEvent.pointerOver(second, { pointerType: 'mouse', relatedTarget: trigger });
    expect(screen.getByRole('navigation', { name: '模型供应商' })).toBe(providers);
    expect(screen.getByRole('menuitemradio', { name: /current/ })).toBe(model);
    expect(within(second).getByText('同名服务')).toBeTruthy();
    expect(within(providers).queryByText(/个人|供应商配置|加载/)).toBeNull();
    fireEvent.pointerOut(second, { pointerType: 'mouse', relatedTarget: document.body });
    expect(screen.queryByRole('navigation', { name: '模型供应商' })).toBeNull();
    expect(screen.getByRole('menuitemradio', { name: /current/ })).toBe(model);
    fireEvent.pointerOver(trigger, { pointerType: 'mouse', relatedTarget: document.body });
    fireEvent.click(screen.getByRole('button', { name: /供应商配置 2/ }));
    expect(loadProvider).toHaveBeenLastCalledWith('second');
    expect(within(trigger).getByText('同名服务')).toBeTruthy();
    expect(changeModel).not.toHaveBeenCalled();
  });

  it('uses the saved alias to distinguish and find personal provider models', async () => {
    render(
      <AntdApp>
        <AgentInputComposer
          value=""
          onValueChange={vi.fn()}
          onSubmit={vi.fn()}
          modelId="selected"
          modelProviders={[
            { id: 'a', name: 'Acme', personal: true, alias: '主账号' },
            { id: 'b', name: 'Acme', personal: true, alias: '备用账号' }
          ]}
          models={[
            { modelId: 'selected', providerId: 'a', providerName: 'Acme' },
            { modelId: 'alternate', providerId: 'b', providerName: 'Acme' }
          ]}
        />
      </AntdApp>
    );
    fireEvent.click(screen.getByRole('button', { name: '配置模型与执行偏好' }));
    const supplier = await screen.findByRole('menuitem', { name: '模型供应商' });
    expect(supplier.querySelector('b')?.textContent).toBe('主账号');
    fireEvent.click(supplier);
    const backup = screen.getByRole('button', { name: 'Acme，个人供应商，备用账号' });
    expect(within(backup).getByText('备用账号')).toBeTruthy();
    fireEvent.change(screen.getByRole('searchbox', { name: '搜索模型' }), {
      target: { value: '备用账号' }
    });
    const results = screen.getByRole('group', { name: '模型搜索结果' });
    expect(within(results).getByRole('menuitemradio', { name: /alternate/ })).toBeTruthy();
    expect(within(results).queryByRole('menuitemradio', { name: /selected/ })).toBeNull();
  });

  it('loads matching provider models from alias search without clearing the query', async () => {
    const loadProvider = vi.fn();
    const composer = (loaded: boolean) => (
      <AntdApp>
        <AgentInputComposer
          value=""
          onValueChange={vi.fn()}
          onSubmit={vi.fn()}
          modelId="current"
          onModelProviderSelect={loadProvider}
          modelProviders={[
            { id: 'current', name: 'Acme', modelsLoaded: true },
            { id: 'travel', name: 'Acme', alias: '出差专用', personal: true, modelsLoaded: loaded }
          ]}
          models={[
            { modelId: 'current', providerId: 'current', providerName: 'Acme' },
            ...(loaded
              ? [{ modelId: 'travel-model', providerId: 'travel', providerName: 'Acme' }]
              : [])
          ]}
        />
      </AntdApp>
    );
    const view = render(composer(false));
    fireEvent.click(screen.getByRole('button', { name: '配置模型与执行偏好' }));
    const search = await screen.findByRole('searchbox', { name: '搜索模型' });
    fireEvent.change(search, { target: { value: '出差专用' } });
    const results = within(screen.getByRole('group', { name: '模型搜索结果' }));
    expect(results.getByText(/出差专用/)).toBeTruthy();
    fireEvent.click(results.getByRole('button', { name: '加载模型' }));
    expect(loadProvider).toHaveBeenLastCalledWith('travel');
    view.rerender(composer(true));
    expect((search as HTMLInputElement).value).toBe('出差专用');
    expect(results.getByRole('menuitemradio', { name: /travel-model/ })).toBeTruthy();
    expect(results.queryByRole('button', { name: '加载模型' })).toBeNull();
  });

  it('selects the first available model when the default is missing', async () => {
    const changeModel = vi.fn();
    const fallback = vi.fn();
    render(
      <AntdApp>
        <AgentInputComposer
          value=""
          onValueChange={vi.fn()}
          onSubmit={vi.fn()}
          modelId="auto"
          modelUnavailableReason="默认模型暂不可用"
          onModelChange={changeModel}
          onModelFallback={fallback}
          models={[
            {
              modelId: 'gone',
              displayName: '已失效',
              providerName: '智谱',
              unavailableReason: '模型已停用'
            },
            { modelId: 'glm-5.4', displayName: 'glm-5.4', providerName: '智谱' },
            { modelId: 'glm-5.3', displayName: 'glm-5.3', providerName: '智谱' }
          ]}
        />
      </AntdApp>
    );
    await waitFor(() => expect(fallback).toHaveBeenCalledWith('glm-5.4'));
    expect(changeModel).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: '配置模型与执行偏好' }).textContent).toContain(
      '模型'
    );
  });

  it('searches loaded models across providers even when the selected provider failed to load', async () => {
    const onModelChange = vi.fn();
    render(
      <AntdApp>
        <AgentInputComposer
          value="保留草稿"
          onValueChange={vi.fn()}
          onSubmit={vi.fn()}
          modelId="deepseek"
          onModelChange={onModelChange}
          modelProviders={[
            { id: 'deepseek-provider', name: 'DeepSeek', error: '加载失败' },
            { id: 'personal', name: '个人服务', personal: true }
          ]}
          models={[
            { modelId: 'deepseek', providerId: 'deepseek-provider', providerName: 'DeepSeek' },
            {
              modelId: 'qwen',
              modelCatalogId: 'qwen-catalog',
              displayName: 'Qwen Plus',
              providerId: 'qwen-provider',
              providerName: 'Qwen'
            },
            {
              modelId: 'qwen-disabled',
              displayName: 'Qwen Disabled',
              providerId: 'qwen-provider',
              providerName: 'Qwen',
              unavailableReason: '模型已停用'
            }
          ]}
        />
      </AntdApp>
    );
    fireEvent.click(screen.getByRole('button', { name: '配置模型与执行偏好' }));
    expect(screen.getByText('加载失败')).toBeTruthy();
    fireEvent.change(screen.getByRole('searchbox', { name: '搜索模型' }), {
      target: { value: ' QWEN ' }
    });
    const results = screen.getByRole('group', { name: '模型搜索结果' });
    expect(screen.queryByText('加载失败')).toBeNull();
    expect(within(results).getByRole('group', { name: 'Qwen' })).toBeTruthy();
    expect(within(results).getAllByText('Qwen')).toHaveLength(1);
    const disabled = within(results).getByRole('menuitemradio', {
      name: 'Qwen Disabled，供应商：Qwen'
    }) as HTMLButtonElement;
    expect(disabled.disabled).toBe(true);
    fireEvent.click(disabled);
    expect(onModelChange).not.toHaveBeenCalled();
    expect(screen.getByText('搜索已加载的模型；个人供应商可点击加载更多模型。')).toBeTruthy();
    fireEvent.change(screen.getByRole('searchbox', { name: '搜索模型' }), {
      target: { value: '' }
    });
    expect(screen.getByText('加载失败')).toBeTruthy();
    fireEvent.change(screen.getByRole('searchbox', { name: '搜索模型' }), {
      target: { value: 'qwen plus' }
    });
    fireEvent.click(screen.getByRole('menuitemradio', { name: 'Qwen Plus，供应商：Qwen' }));
    expect(onModelChange).toHaveBeenCalledWith('qwen-catalog');
    expect(
      screen.getByRole('button', { name: '配置模型与执行偏好' }).getAttribute('aria-expanded')
    ).toBe('false');
    expect((screen.getByRole('textbox', { name: '消息输入' }) as HTMLTextAreaElement).value).toBe(
      '保留草稿'
    );
  });

  it('separates named providers in a legacy connected catalog and preserves the selected resource locator', async () => {
    const onModelChange = vi.fn();
    const modelId = 'connected/connection/device/enterprise/sophnet-flash';
    render(
      <AntdApp>
        <AgentInputComposer
          value="草稿"
          onValueChange={vi.fn()}
          onSubmit={vi.fn()}
          modelId="auto"
          onModelChange={onModelChange}
          models={[
            {
              modelId,
              displayName: 'DeepSeek-V4-Flash',
              providerId: 'connection',
              providerName: 'SophNet',
              enterpriseProvided: true
            },
            {
              modelId: 'connected/connection/device/enterprise/direct-flash',
              displayName: 'DeepSeek-Flash',
              providerId: 'connection',
              providerName: 'DeepSeek',
              enterpriseProvided: true
            }
          ]}
        />
      </AntdApp>
    );
    fireEvent.click(screen.getByRole('button', { name: '配置模型与执行偏好' }));
    fireEvent.click(await screen.findByRole('menuitem', { name: '模型供应商' }));
    expect(screen.getByRole('button', { name: 'DeepSeek，1 个模型' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'SophNet，1 个模型' }));
    expect(
      screen.queryByRole('menuitemradio', { name: 'DeepSeek-Flash，供应商：DeepSeek' })
    ).toBeNull();
    fireEvent.click(
      screen.getByRole('menuitemradio', { name: 'DeepSeek-V4-Flash，供应商：SophNet' })
    );
    expect(onModelChange).toHaveBeenCalledWith(modelId);
  });

  it('selects a personal upstream model immediately without a catalog import', async () => {
    const onModelChange = vi.fn();
    render(
      <AntdApp>
        <AgentInputComposer
          value="草稿"
          onValueChange={vi.fn()}
          onSubmit={vi.fn()}
          modelId="auto"
          onModelChange={onModelChange}
          models={[
            {
              modelId: 'personal/mine/vendor/upstream',
              displayName: 'upstream',
              providerId: 'mine',
              providerName: '自建供应商',
              personalDirect: true
            }
          ]}
        />
      </AntdApp>
    );
    fireEvent.click(screen.getByRole('button', { name: '配置模型与执行偏好' }));
    expect(
      screen.getByRole('menuitemradio', { name: 'upstream，供应商：自建供应商' }).title
    ).toContain('个人供应商 · 直接使用');
    fireEvent.click(screen.getByRole('menuitemradio', { name: 'upstream，供应商：自建供应商' }));
    expect(onModelChange).toHaveBeenCalledWith('personal/mine/vendor/upstream');
  });

  it('keeps personal providers visible before models load and requests their models on selection', async () => {
    const loadProvider = vi.fn();
    const reloadProviders = vi.fn();
    const onModelChange = vi.fn();
    const props = {
      value: '保留草稿',
      onValueChange: vi.fn(),
      onSubmit: vi.fn(),
      onModelProviderSelect: loadProvider,
      onModelProvidersReload: reloadProviders,
      onModelChange,
      modelId: 'auto'
    };
    const provider = { id: 'personal', name: '我的供应商', personal: true };
    const { rerender } = render(
      <AntdApp>
        <AgentInputComposer {...props} modelProviders={[provider]} />
      </AntdApp>
    );
    fireEvent.click(screen.getByRole('button', { name: '配置模型与执行偏好' }));
    expect(reloadProviders).toHaveBeenCalledTimes(1);
    expect(loadProvider).toHaveBeenCalledWith('personal');
    fireEvent.click(await screen.findByRole('menuitem', { name: '模型供应商' }));
    const supplier = screen.getByRole('button', { name: '我的供应商，个人供应商' });
    fireEvent.click(supplier);
    expect(loadProvider).toHaveBeenCalledTimes(2);
    expect(screen.queryByRole('navigation', { name: '模型供应商' })).toBeNull();
    rerender(
      <AntdApp>
        <AgentInputComposer {...props} modelProviders={[{ ...provider, loading: true }]} />
      </AntdApp>
    );
    const modelList = within(screen.getByRole('group', { name: '我的供应商' }));
    expect(modelList.getByRole('status').textContent).toBe('正在加载该供应商的模型…');
    rerender(
      <AntdApp>
        <AgentInputComposer
          {...props}
          modelProviders={[{ ...provider, error: '个人模型加载失败，请重试' }]}
        />
      </AntdApp>
    );
    fireEvent.click(modelList.getByRole('button', { name: '重试加载模型' }));
    expect(loadProvider).toHaveBeenCalledTimes(3);
    rerender(
      <AntdApp>
        <AgentInputComposer {...props} modelProviders={[{ ...provider, modelsLoaded: true }]} />
      </AntdApp>
    );
    expect(screen.getByText('供应商暂未返回可用模型，点击供应商可重新加载')).toBeTruthy();
    rerender(
      <AntdApp>
        <AgentInputComposer
          {...props}
          modelProviders={[{ ...provider, modelsLoaded: true }]}
          models={[
            {
              modelId: 'gpt',
              modelCatalogId: 'personal-catalog-id',
              providerId: 'personal',
              providerName: '我的供应商',
              displayName: '自建模型'
            },
            {
              modelId: 'disabled',
              providerId: 'personal',
              providerName: '我的供应商',
              unavailableReason: '模型已停用'
            }
          ]}
        />
      </AntdApp>
    );
    expect(
      (
        screen.getByRole('menuitemradio', {
          name: 'disabled，供应商：我的供应商'
        }) as HTMLButtonElement
      ).disabled
    ).toBe(true);
    fireEvent.click(screen.getByRole('menuitemradio', { name: '自建模型，供应商：我的供应商' }));
    expect(onModelChange).toHaveBeenCalledWith('personal-catalog-id');
    expect((screen.getByRole('textbox', { name: '消息输入' }) as HTMLTextAreaElement).value).toBe(
      '保留草稿'
    );
  });

  it('renders model parameters from the selected ModelHub profile', async () => {
    const onModelParameterChange = vi.fn();
    render(
      <AntdApp>
        <AgentInputComposer
          value=""
          onValueChange={vi.fn()}
          onSubmit={vi.fn()}
          modelId="qwen"
          onModelParameterChange={onModelParameterChange}
          modelParameters={{ 'reasoning.effort': 'medium' }}
          models={[
            {
              modelId: 'qwen',
              displayName: 'Qwen',
              providerName: 'SophNet',
              nativeProtocols: ['openai.chat'],
              protocolCapabilities: {
                'openai.chat': {
                  parameterProfile: {
                    revision: 'qwen-v1',
                    controls: [
                      {
                        id: 'reasoning.effort',
                        label: '思考强度',
                        widget: 'select',
                        default: 'low',
                        options: [
                          { value: 'low', label: '低' },
                          { value: 'max', label: '最高' }
                        ],
                        bindings: [
                          {
                            target: 'body',
                            path: 'reasoning_effort',
                            values: { low: 'low', max: 'max' }
                          }
                        ]
                      }
                    ]
                  }
                }
              }
            }
          ]}
        />
      </AntdApp>
    );
    fireEvent.click(screen.getByRole('button', { name: '配置模型与执行偏好' }));
    const effort = await screen.findByRole('group', { name: '思考强度' });
    const low = within(effort).getByRole('menuitemradio', { name: '低' });
    const max = within(effort).getByRole('menuitemradio', { name: '最高' });
    expect(within(effort).getAllByRole('menuitemradio')).toHaveLength(2);
    expect(low.getAttribute('aria-checked')).toBe('true');
    low.focus();
    fireEvent.keyDown(low, { key: 'ArrowRight' });
    expect(document.activeElement).toBe(max);
    fireEvent.click(max);
    expect(onModelParameterChange).toHaveBeenCalledWith('reasoning.effort', 'max');
    expect(screen.queryByRole('menuitem', { name: /速度/ })).toBeNull();
  });

  it('offers service defaults, custom effort choices, toggles and a clearable integer budget', async () => {
    const change = vi.fn();
    function Controls() {
      const [parameters, setParameters] = useState<Record<string, string | number | boolean>>({
        'thinking.enabled': false
      });
      return (
        <AntdApp>
          <AgentInputComposer
            value=""
            onValueChange={vi.fn()}
            onSubmit={vi.fn()}
            modelId="model"
            onModelParameterChange={(id, value) => {
              change(id, value);
              const next = { ...parameters };
              if (value === undefined) delete next[id];
              else next[id] = value;
              setParameters(next);
            }}
            modelParameters={parameters}
            models={[
              {
                modelId: 'model',
                sessionProtocol: 'openai.responses',
                nativeProtocols: ['openai.chat'],
                protocolCapabilities: {
                  'openai.chat': { parameterProfile: { revision: 'other', controls: [] } }
                },
                sessionParameterProfile: {
                  revision: 'r1',
                  controls: [
                    {
                      id: 'reasoning.effort',
                      label: '推理强度',
                      widget: 'select',
                      options: [
                        { value: 'medium', label: '中' },
                        { value: 'xhigh', label: '极高' }
                      ],
                      bindings: [{ target: 'body', path: 'reasoning.effort' }]
                    },
                    {
                      id: 'thinking.enabled',
                      label: '思考',
                      widget: 'toggle',
                      bindings: [{ target: 'body', path: 'thinking' }]
                    },
                    {
                      id: 'thinking.budget',
                      label: '思考预算',
                      widget: 'integer',
                      minimum: 1,
                      maximum: 1000,
                      bindings: [{ target: 'body', path: 'thinking.budget' }]
                    }
                  ]
                }
              }
            ]}
          />
        </AntdApp>
      );
    }
    render(<Controls />);
    fireEvent.click(screen.getByRole('button', { name: '配置模型与执行偏好' }));
    const effort = within(await screen.findByRole('group', { name: '推理强度' }));
    const defaults = effort.getByRole('menuitemradio', { name: '默认（中）', checked: true });
    fireEvent.click(effort.getByRole('menuitemradio', { name: '极高' }));
    expect(change).toHaveBeenLastCalledWith('reasoning.effort', 'xhigh');
    fireEvent.click(defaults);
    expect(change).toHaveBeenLastCalledWith('reasoning.effort', undefined);
    expect(screen.getByRole('menuitem', { name: /思考.*关闭/ })).toBeTruthy();
    fireEvent.click(screen.getByRole('menuitem', { name: /思考预算/ }));
    const budget = await screen.findByRole<HTMLInputElement>('spinbutton', { name: '思考预算' });
    expect(budget.value).toBe('');
    fireEvent.change(budget, { target: { value: '250' } });
    expect(change).toHaveBeenLastCalledWith('thinking.budget', 250);
    fireEvent.change(budget, { target: { value: '' } });
    expect(change).toHaveBeenLastCalledWith('thinking.budget', undefined);
  });

  it('keeps a model selectable when no protocol route is configured', async () => {
    const onModelChange = vi.fn();
    render(
      <AntdApp>
        <AgentInputComposer
          value="保留我的PPT需求"
          onValueChange={vi.fn()}
          onSubmit={vi.fn()}
          modelId="ready"
          onModelChange={onModelChange}
          models={[
            {
              modelId: 'ready',
              displayName: '可用模型',
              providerName: '供应商',
              nativeProtocols: ['openai.chat']
            },
            {
              modelId: 'unconfigured',
              displayName: '未配置模型',
              providerName: '供应商',
              nativeProtocols: []
            }
          ]}
        />
      </AntdApp>
    );
    fireEvent.click(screen.getByRole('button', { name: '配置模型与执行偏好' }));
    expect(screen.queryByRole('group', { name: '思考强度' })).toBeNull();
    expect(screen.queryByRole('menuitem', { name: /速度/ })).toBeNull();
    const unconfigured = await screen.findByRole('menuitemradio', {
      name: '未配置模型，供应商：供应商'
    });
    expect((unconfigured as HTMLButtonElement).disabled).toBe(false);
    expect(unconfigured.textContent).not.toContain('未配置可用聊天协议');
    expect(
      (screen.getByRole('menuitemradio', { name: '可用模型，供应商：供应商' }) as HTMLButtonElement)
        .disabled
    ).toBe(false);
    fireEvent.click(unconfigured);
    expect(onModelChange).toHaveBeenCalledWith('unconfigured');
    expect((screen.getByRole('textbox', { name: '消息输入' }) as HTMLTextAreaElement).value).toBe(
      '保留我的PPT需求'
    );
  });

  it('shows the resolved default capabilities and distinguishes understanding from generation in model choices', async () => {
    render(
      <AntdApp>
        <AgentInputComposer
          value=""
          onValueChange={vi.fn()}
          onSubmit={vi.fn()}
          modelId="auto"
          defaultModelId="vision"
          models={[
            {
              modelCatalogId: 'vision',
              modelId: 'chat',
              displayName: '视觉模型',
              providerName: '测试服务',
              nativeProtocols: ['openai.chat'],
              protocolCapabilities: {
                'openai.chat': {
                  inputModalities: ['text', 'image', 'video'],
                  outputModalities: ['text'],
                  tools: true,
                  reasoning: true
                }
              }
            },
            {
              modelId: 'media',
              displayName: '媒体模型',
              providerName: '测试服务',
              protocolCapabilities: {
                'openai.chat': { inputModalities: ['text'], outputModalities: ['image', 'video'] }
              }
            },
            { modelId: 'unknown', displayName: '自定义模型', providerName: '测试服务' }
          ]}
        />
      </AntdApp>
    );
    fireEvent.click(screen.getByRole('button', { name: '配置模型与执行偏好' }));
    const vision = await screen.findByRole('menuitemradio', { name: '视觉模型，供应商：测试服务' });
    expect(vision.getAttribute('aria-checked')).toBe('true');
    expect(vision.querySelector('.agent-home-model-badge')?.textContent).toBe('视觉');
    expect(vision.textContent).not.toContain('图片理解');
    expect(vision.textContent).not.toContain('工具调用');
    const media = await screen.findByRole('menuitemradio', { name: '媒体模型，供应商：测试服务' });
    expect(media.querySelector('.agent-home-model-badge')).toBeNull();
    expect(media.textContent).not.toContain('图片生成');
    expect(media.textContent).not.toContain('视频生成');
    expect(
      screen.getByRole('menuitemradio', { name: '自定义模型，供应商：测试服务' }).textContent
    ).not.toContain('能力未标注');
    expect(
      screen.getByRole('menuitemradio', { name: '自定义模型，供应商：测试服务' }).textContent
    ).not.toContain('文本输入');
  });

  it.each(['full', 'single'] as const)(
    'keeps the retired model notice in the %s project toolbar row and the draft when changing models',
    async (actionLayout) => {
      const onModelChange = vi.fn();
      const onSubmit = vi.fn();
      const props: AgentInputComposerProps = {
        actionLayout,
        value: '继续整理发布说明',
        contextControls: <button type="button">选择项目</button>,
        onValueChange: vi.fn(),
        onSubmit,
        onModelChange,
        models: [{ modelId: 'replacement', displayName: '可用模型', providerName: '供应商' }]
      };
      const { rerender } = render(
        <AgentInputComposer {...props} modelId="retired" modelExpired submitDisabled />
      );
      const notice = screen.getByText('模型已失效', { exact: true });
      const toolbar = screen.getByRole('group', { name: '会话上下文' });
      const input = screen.getByRole<HTMLTextAreaElement>('textbox', { name: '消息输入' });
      const send = screen.getByRole<HTMLButtonElement>('button', { name: '发送消息' });
      expect(notice.closest('[data-agent-composer]')).toBeNull();
      expect(
        toolbar.compareDocumentPosition(notice) & Node.DOCUMENT_POSITION_FOLLOWING
      ).toBeTruthy();
      expect(
        toolbar.compareDocumentPosition(input) & Node.DOCUMENT_POSITION_FOLLOWING
      ).toBeTruthy();
      expect(send.disabled).toBe(true);
      fireEvent.keyDown(input, { key: 'Enter' });
      expect(onSubmit).not.toHaveBeenCalled();

      fireEvent.click(screen.getByRole('button', { name: '更换模型' }));
      fireEvent.click(await screen.findByRole('menuitemradio', { name: /^可用模型/ }));
      expect(onModelChange).toHaveBeenCalledWith('replacement');

      rerender(<AgentInputComposer {...props} modelId="replacement" />);
      expect(screen.queryByText('模型已失效', { exact: true })).toBeNull();
      expect(input.value).toBe(props.value);
      expect(send.disabled).toBe(false);
    }
  );

  it('preserves a draft and send guard while keeping model recovery in the model menu', async () => {
    const onSubmit = vi.fn();
    const onModelsReload = vi.fn();
    const props = {
      value: '继续整理发布说明',
      onValueChange: vi.fn(),
      onSubmit,
      onModelsReload
    };
    const { rerender } = render(
      <AgentInputComposer {...props} modelsError="模型列表加载失败，请重试。" />
    );
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.queryByText('模型列表加载失败，请重试。')).toBeNull();
    expect(screen.queryByRole('button', { name: '重新加载模型' })).toBeNull();
    const input = screen.getByRole('textbox', { name: '消息输入' });
    expect((input as HTMLTextAreaElement).value).toBe(props.value);
    fireEvent.keyDown(input, { key: 'Enter' });
    fireEvent.click(screen.getByRole('button', { name: '发送消息' }));
    expect(onSubmit).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: '配置模型与执行偏好' }));
    fireEvent.click(await screen.findByRole('button', { name: '刷新模型' }));
    expect(onModelsReload).toHaveBeenCalledOnce();

    rerender(<AgentInputComposer {...props} />);
    expect(screen.queryByRole('alert')).toBeNull();
    expect((input as HTMLTextAreaElement).value).toBe(props.value);
    fireEvent.click(screen.getByRole('button', { name: '发送消息' }));
    expect(onSubmit).toHaveBeenCalledOnce();
  });

  it('keeps unavailable local model controls and their cached errors out of other conversations', () => {
    const submit = vi.fn();
    render(
      <AgentInputComposer
        value="发送到电脑"
        onValueChange={vi.fn()}
        onSubmit={submit}
        features={{ model: false }}
        actionLayout="single"
        modelsError="本机目录读取失败"
        modelUnavailableReason="本机默认模型不可用"
        onModelsReload={vi.fn()}
      />
    );
    expect(screen.queryByText('本机目录读取失败')).toBeNull();
    expect(screen.queryByText('本机默认模型不可用')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: '发送消息' }));
    expect(submit).toHaveBeenCalledOnce();
  });

  it('keeps cancellation available when the model list fails during execution', () => {
    const stop = vi.fn();
    render(
      <AgentInputComposer
        value=""
        onValueChange={vi.fn()}
        onSubmit={vi.fn()}
        modelsError="模型列表加载失败，请重试。"
        actionLayout="single"
        execution={{ busy: true, stop: { onAction: stop } }}
      />
    );
    fireEvent.click(screen.getByRole('button', { name: '中断执行' }));
    expect(stop).toHaveBeenCalledOnce();
  });

  it('opens unavailable-model recovery directly while preserving the message and blocking send', () => {
    const configure = vi.fn();
    const reload = vi.fn();
    const submit = vi.fn();
    const onModelChange = vi.fn();
    const props = {
      value: '保留我的问题',
      onValueChange: vi.fn(),
      onSubmit: submit,
      onModelsConfigure: configure,
      onModelsReload: reload,
      onModelChange,
      defaultModelLabel: '默认模型不可用',
      models: [
        {
          modelCatalogId: 'available',
          modelId: 'available',
          displayName: '可用模型',
          providerId: 'provider',
          providerName: '模型服务'
        }
      ]
    };
    render(
      <AgentInputComposer
        {...props}
        modelUnavailableReason="所选企业模型当前不可用，请核对授权。"
      />
    );
    fireEvent.click(screen.getByRole('button', { name: '发送消息' }));
    expect(submit).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: '配置模型与执行偏好' }));
    expect(screen.queryByText('模型列表加载失败')).toBeNull();
    expect(screen.queryByRole('menu')).toBeNull();
    expect(configure).toHaveBeenCalledOnce();
    expect((screen.getByRole('textbox', { name: '消息输入' }) as HTMLTextAreaElement).value).toBe(
      props.value
    );
  });

  it('owns the homepage extension, permission and send interactions', () => {
    const onSubmit = vi.fn();
    render(<ComposerHarness onSubmit={onSubmit} onFilesSelected={vi.fn()} />);

    fireEvent.click(screen.getByRole('button', { name: '打开扩展菜单' }));
    const panel = screen.getByRole('listbox', { name: '添加内容' });
    fireEvent.click(within(panel).getByRole('button', { name: /^指令/ }));
    expect(within(panel).getByRole('option', { name: /^权限/ })).toBeTruthy();
    fireEvent.click(screen.getByRole('option', { name: /\/总结/ }));
    expect((screen.getByRole('textbox', { name: '消息输入' }) as HTMLTextAreaElement).value).toBe(
      '/总结 '
    );

    fireEvent.click(screen.getByRole('button', { name: '选择执行权限' }));
    fireEvent.click(
      within(screen.getByRole('menu', { name: '执行权限' })).getAllByRole('menuitemradio')[0]
    );
    expect(screen.getByRole('button', { name: '选择执行权限' }).textContent).toContain('始终询问');

    fireEvent.click(screen.getByRole('button', { name: '发送消息' }));
    expect(onSubmit).toHaveBeenCalledTimes(1);
  });

  it('opens Add without editing literal plus signs, whitespace or the draft caret', () => {
    const onValueChange = vi.fn();
    const draft = '第一行 +\n  第二行';
    render(
      <AgentInputComposer
        value={draft}
        onValueChange={onValueChange}
        onSubmit={vi.fn()}
        onFilesSelected={vi.fn()}
      />
    );
    const input = screen.getByRole('textbox', { name: '消息输入' }) as HTMLTextAreaElement;
    input.setSelectionRange(2, 2);
    const trigger = screen.getByRole('button', { name: '打开扩展菜单' });
    expect(screen.queryByRole('listbox', { name: '添加内容' })).toBeNull();
    fireEvent.click(trigger);
    const file = screen.getByRole('option', { name: /^附件/ });
    expect(document.activeElement).toBe(file);
    expect(input.value).toBe(draft);
    expect(input.selectionStart).toBe(2);
    fireEvent.keyDown(file, { key: 'ArrowDown' });
    expect(document.activeElement).not.toBe(file);
    fireEvent.keyDown(document.activeElement!, { key: 'Escape' });
    expect(screen.queryByRole('listbox', { name: '添加内容' })).toBeNull();
    expect(document.activeElement).toBe(trigger);
    fireEvent.click(trigger);
    fireEvent.click(trigger);
    expect(screen.queryByRole('listbox', { name: '添加内容' })).toBeNull();
    fireEvent.click(trigger);
    fireEvent.pointerDown(document.body);
    expect(screen.queryByRole('listbox', { name: '添加内容' })).toBeNull();
    expect(input.value).toBe(draft);
    expect(onValueChange).not.toHaveBeenCalled();
  });

  it('closes + and @ palettes on Escape or a click outside', () => {
    render(<ComposerHarness onFilesSelected={vi.fn()} />);

    fireEvent.click(screen.getByRole('button', { name: '打开扩展菜单' }));
    expect(screen.getByRole('listbox', { name: '添加内容' })).toBeTruthy();
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(screen.queryByRole('listbox', { name: '添加内容' })).toBeNull();
    expect((screen.getByRole('textbox', { name: '消息输入' }) as HTMLTextAreaElement).value).toBe(
      ''
    );

    const input = screen.getByRole('textbox', { name: '消息输入' });
    fireEvent.change(input, { target: { value: '@' } });
    expect(screen.getByRole('listbox', { name: '选择智能体' })).toBeTruthy();
    fireEvent.pointerDown(document.body);
    expect(screen.queryByRole('listbox', { name: '选择智能体' })).toBeNull();
    expect((input as HTMLTextAreaElement).value).toBe('');
  });

  it('finds linked folders by name or path in @ and inserts the chosen full path', () => {
    const onSubmit = vi.fn();
    render(
      <ComposerHarness
        folderMentions={['/work/KeeCo', '/archive/My Notes', 'C:\\work\\My Notes']}
        onSubmit={onSubmit}
      />
    );
    const input = screen.getByRole('textbox', { name: '消息输入' }) as HTMLTextAreaElement;
    fireEvent.change(input, { target: { value: '@' } });
    const list = screen.getByRole('listbox', { name: '引用上下文' });
    expect(within(list).getAllByRole('option')[0].textContent).toContain('/work/KeeCo');
    expect(within(list).getByRole('option', { name: /财务助手/ })).toBeTruthy();
    fireEvent.change(input, { target: { value: '查看 @my notes' } });
    const matches = within(list).getAllByRole('option');
    expect(matches).toHaveLength(2);
    expect(list.textContent).not.toContain('没有匹配');
    fireEvent.keyDown(input, { key: 'ArrowDown' });
    expect(document.activeElement).toBe(matches[0]);
    fireEvent.keyDown(matches[0], { key: 'ArrowDown' });
    expect(document.activeElement).toBe(matches[1]);
    expect(within(matches[1]).getByText('My Notes')).toBeTruthy();
    fireEvent.click(matches[1]);
    expect(input.value).toBe('查看 `C:\\work\\My Notes` ');
    expect(screen.queryByRole('listbox')).toBeNull();
    fireEvent.change(input, { target: { value: '比较 @/archive/my' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(input.value).toBe('比较 `/archive/My Notes` ');
    expect(onSubmit).not.toHaveBeenCalled();
  });

  it('chooses a folder before a matching plugin or agent without selecting either', () => {
    const select = vi.fn();
    const onValueChange = vi.fn();
    render(
      <AgentInputComposer
        value="@docs"
        onValueChange={onValueChange}
        onSubmit={vi.fn()}
        folderMentions={['/work/docs']}
        agents={[{ id: 'agent', name: 'docs' }]}
        onSelectedParticipantsChange={select}
        pluginControl={{
          count: 0,
          onOpen: vi.fn(),
          palette: {
            plugins: [{ id: 'plugin', name: 'docs', description: 'plugin', onSelect: select }],
            loading: false,
            onBrowse: vi.fn(),
            onRetry: vi.fn()
          }
        }}
      />
    );
    expect(screen.getAllByRole('option')).toHaveLength(3);
    fireEvent.keyDown(screen.getByRole('textbox', { name: '消息输入' }), { key: 'Enter' });
    expect(onValueChange).toHaveBeenCalledWith('`/work/docs` ');
    expect(select).not.toHaveBeenCalled();
  });

  it('opens the file picker immediately from the plus attachment item', () => {
    render(<ComposerHarness onFilesSelected={vi.fn()} />);

    fireEvent.click(screen.getByRole('button', { name: '打开扩展菜单' }));
    const fileInput = document.querySelector<HTMLInputElement>('input[type="file"]');
    expect(fileInput).toBeTruthy();
    const openPicker = vi.spyOn(fileInput as HTMLInputElement, 'click');
    fireEvent.click(screen.getByRole('option', { name: /^附件/ }));
    expect(openPicker).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('listbox', { name: '添加内容' })).toBeNull();
    expect(screen.queryByRole('listbox', { name: '附件' })).toBeNull();
  });

  it('leads Add with attachments and opens the plugin editor from the slash palette', () => {
    const onExtension = vi.fn();
    const onPluginOpen = vi.fn();
    render(
      <ComposerHarness
        actionLayout="single"
        onFilesSelected={vi.fn()}
        pluginControl={{ count: 0, onOpen: onPluginOpen }}
        commands={[{ id: 'ask', command: '/ask', name: '问答', description: '读取资料' }]}
        extensionActions={[
          {
            id: 'local-folder',
            label: '访问本地文件夹',
            description: '在本会话中使用所选目录里的文件',
            icon: FolderOpen,
            onSelect: onExtension
          }
        ]}
      />
    );

    fireEvent.click(screen.getByRole('button', { name: '打开扩展菜单' }));
    const panel = screen.getByRole('listbox', { name: '添加内容' });
    expect(panel.classList.contains('is-add')).toBe(true);
    expect(within(panel).getByText('添加')).toBeTruthy();
    const attachments = within(panel).getByRole('option', { name: /^附件/ });
    expect(document.activeElement).toBe(attachments);
    expect(
      within(panel)
        .getAllByRole('option')
        .map((option) => option.querySelector('b')?.textContent)
        .slice(0, 2)
    ).toEqual(['附件', '访问本地文件夹']);
    expect(within(panel).queryByRole('option', { name: /^插件/ })).toBeNull();
    // 指令在 `+` 面板是级联文件夹， slash 面板仍是平铺 region。
    expect(within(panel).queryByRole('region', { name: '指令' })).toBeNull();
    fireEvent.click(within(panel).getByRole('button', { name: /^指令/ }));
    const commandFlyout = within(panel).getByRole('listbox', { name: '指令' });
    expect(
      within(commandFlyout)
        .getAllByRole('option')
        .map((option) => option.querySelector('b')?.textContent)
    ).toEqual(['权限', '问答']);
    fireEvent.click(within(panel).getByRole('option', { name: /^访问本地文件夹/ }));
    expect(onExtension).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('listbox', { name: '添加内容' })).toBeNull();

    // The slash palette keeps its untitled groups and its own attachment group.
    fireEvent.change(screen.getByRole('textbox', { name: '消息输入' }), {
      target: { value: '/' }
    });
    const slash = screen.getByRole('listbox', { name: '选择快捷指令' });
    expect(slash.classList.contains('is-add')).toBe(false);
    expect(within(slash).queryByText('添加')).toBeNull();
    expect(
      within(slash)
        .getAllByRole('region')
        .map((section) => section.getAttribute('aria-label'))
    ).toEqual(['附件', '指令', '智能体', '执行机制', '技能']);
    expect(
      within(slash)
        .getAllByRole('option')
        .map((option) => option.querySelector('b')?.textContent)
        .slice(0, 3)
    ).toEqual(['访问本地文件夹', '插件', '附件']);
    fireEvent.click(within(slash).getByRole('option', { name: /^插件/ }));
    expect(onPluginOpen).toHaveBeenCalledOnce();
  });

  it('moves the agent list into an Add cascade folder; slash keeps the flat section', () => {
    render(<ComposerHarness />);
    fireEvent.click(screen.getByRole('button', { name: '打开扩展菜单' }));
    const panel = screen.getByRole('listbox', { name: '添加内容' });
    // 智能体不再平铺在 `+` 面板尾段，而是第四个级联文件夹行。
    expect(within(panel).queryByRole('region', { name: '智能体' })).toBeNull();
    fireEvent.click(within(panel).getByRole('button', { name: /^智能体/ }));
    const flyout = within(panel).getByRole('listbox', { name: '智能体' });
    const option = within(flyout).getByRole('option', { name: /财务助手/ });
    fireEvent.click(option);
    expect(
      (screen.getByRole('textbox', { name: '消息输入' }) as HTMLTextAreaElement).value
    ).toContain('@财务助手');
    expect(screen.queryByRole('listbox', { name: '添加内容' })).toBeNull();
  });

  it('keeps all skill options reachable from the Add skills folder with a count badge', () => {
    render(
      <AgentInputComposer
        value=""
        onValueChange={vi.fn()}
        onSubmit={vi.fn()}
        capabilities={[
          {
            id: 'skill',
            label: '技能',
            description: '',
            icon: Sparkles,
            onToggle: vi.fn(),
            items: Array.from({ length: 8 }, (_, index) => ({
              id: String(index),
              name: '技能 ' + (index + 1),
              selected: false
            }))
          }
        ]}
      />
    );
    fireEvent.click(screen.getByRole('button', { name: '打开扩展菜单' }));
    const panel = screen.getByRole('listbox', { name: '添加内容' });
    const folder = within(panel).getByRole('button', { name: /^技能/ });
    expect(within(folder).getByLabelText('8 项')).toBeTruthy();
    expect(within(panel).queryByRole('option', { name: '技能 8' })).toBeNull();
    fireEvent.click(folder);
    expect(within(panel).getByRole('option', { name: '技能 8' })).toBeTruthy();
    expect(within(panel).queryByText(/继续输入名称筛选/)).toBeNull();
    expect(panel.querySelector('footer')).toBeNull();
  });

  it('opens plus cascade folders on hover intent and lazy-browses plugins', () => {
    vi.useFakeTimers();
    try {
      const onBrowse = vi.fn();
      render(
        <ComposerHarness
          pluginControl={{
            count: 0,
            onOpen: vi.fn(),
            palette: {
              plugins: [
                {
                  id: 'p1',
                  name: '网页阅读',
                  description: '读取网页内容',
                  onSelect: vi.fn()
                }
              ],
              operations: [],
              loading: false,
              onBrowse,
              onRetry: vi.fn()
            }
          }}
        />
      );
      fireEvent.click(screen.getByRole('button', { name: '打开扩展菜单' }));
      const panel = screen.getByRole('listbox', { name: '添加内容' });
      const node = within(panel).getByRole('button', { name: /^插件/ });
      expect(within(node).getByLabelText('1 项')).toBeTruthy();
      expect(screen.queryByRole('listbox', { name: '插件' })).toBeNull();
      fireEvent.mouseEnter(node);
      act(() => {
        vi.advanceTimersByTime(119);
      });
      expect(screen.queryByRole('listbox', { name: '插件' })).toBeNull();
      // 挂载时 browsingPlugins 恒为 false；120ms 意图窗口内不应触发真正的浏览请求
      expect(onBrowse).not.toHaveBeenCalledWith(true);
      act(() => {
        vi.advanceTimersByTime(1);
      });
      expect(screen.getByRole('listbox', { name: '插件' })).toBeTruthy();
      expect(onBrowse).toHaveBeenCalledWith(true);
      // hover 展开不抢焦点：焦点保持在展开前的节点，不进入浮层
      expect(document.activeElement).toBe(node);
      const item = node.closest('.agent-home-palette-cascade-item') as Element;
      fireEvent.mouseLeave(item);
      act(() => {
        vi.advanceTimersByTime(149);
      });
      expect(screen.getByRole('listbox', { name: '插件' })).toBeTruthy();
      act(() => {
        vi.advanceTimersByTime(1);
      });
      expect(screen.queryByRole('listbox', { name: '插件' })).toBeNull();
      expect(onBrowse).toHaveBeenCalledWith(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it('walks the plus cascade with ArrowRight, ArrowLeft and levelled Escape', () => {
    render(<ComposerHarness />);
    fireEvent.click(screen.getByRole('button', { name: '打开扩展菜单' }));
    const panel = screen.getByRole('listbox', { name: '添加内容' });
    const node = within(panel).getByRole('button', { name: /^指令/ });
    node.focus();
    fireEvent.keyDown(node, { key: 'ArrowRight' });
    const flyout = screen.getByRole('listbox', { name: '指令' });
    const firstOption = within(flyout).getByRole('option', { name: /^权限/ });
    expect(document.activeElement).toBe(firstOption);
    fireEvent.keyDown(document.activeElement!, { key: 'ArrowLeft' });
    expect(document.activeElement).toBe(node);
    expect(screen.getByRole('listbox', { name: '指令' })).toBeTruthy();
    // Esc 逐级：先只关子菜单并把焦点还给节点，再一次 Esc 才关整个面板回 + 按钮
    fireEvent.keyDown(node, { key: 'Escape' });
    expect(screen.queryByRole('listbox', { name: '指令' })).toBeNull();
    expect(screen.getByRole('listbox', { name: '添加内容' })).toBeTruthy();
    expect(document.activeElement).toBe(node);
    fireEvent.keyDown(node, { key: 'Escape' });
    expect(screen.queryByRole('listbox', { name: '添加内容' })).toBeNull();
    expect(document.activeElement).toBe(screen.getByRole('button', { name: '打开扩展菜单' }));
  });

  it('closes the plus palette from an outside click even with a flyout open', () => {
    render(<ComposerHarness />);
    fireEvent.click(screen.getByRole('button', { name: '打开扩展菜单' }));
    const panel = screen.getByRole('listbox', { name: '添加内容' });
    fireEvent.click(within(panel).getByRole('button', { name: /^指令/ }));
    const flyout = screen.getByRole('listbox', { name: '指令' });
    // 浮层在 palette DOM 内：点击浮层不算外点
    fireEvent.pointerDown(within(flyout).getByRole('option', { name: /^权限/ }));
    expect(screen.getByRole('listbox', { name: '添加内容' })).toBeTruthy();
    fireEvent.pointerDown(document.body);
    expect(screen.queryByRole('listbox', { name: '添加内容' })).toBeNull();
    expect(screen.queryByRole('listbox', { name: '指令' })).toBeNull();
  });

  it('inserts a plugin mention from the plus plugin folder and closes the palette', () => {
    const onSelect = vi.fn();
    render(
      <ComposerHarness
        pluginControl={{
          count: 0,
          onOpen: vi.fn(),
          palette: {
            plugins: [{ id: 'p1', name: '网页阅读', description: '', onSelect }],
            operations: [],
            loading: false,
            onBrowse: vi.fn(),
            onRetry: vi.fn()
          }
        }}
      />
    );
    fireEvent.click(screen.getByRole('button', { name: '打开扩展菜单' }));
    const panel = screen.getByRole('listbox', { name: '添加内容' });
    fireEvent.click(within(panel).getByRole('button', { name: /^插件/ }));
    fireEvent.click(
      within(screen.getByRole('listbox', { name: '插件' })).getByRole('option', {
        name: /网页阅读/
      })
    );
    expect(onSelect).toHaveBeenCalledOnce();
    expect(screen.queryByRole('listbox', { name: '添加内容' })).toBeNull();
  });

  it('hides the plugin count while loading and flags folder errors for retry', () => {
    const onRetry = vi.fn();
    render(
      <ComposerHarness
        pluginControl={{
          count: 0,
          onOpen: vi.fn(),
          palette: {
            plugins: [],
            operations: [],
            loading: true,
            onBrowse: vi.fn(),
            onRetry
          }
        }}
      />
    );
    fireEvent.click(screen.getByRole('button', { name: '打开扩展菜单' }));
    let panel = screen.getByRole('listbox', { name: '添加内容' });
    const node = within(panel).getByRole('button', { name: /^插件/ });
    expect(within(node).queryByLabelText(/项/)).toBeNull();
    fireEvent.click(node);
    expect(
      within(screen.getByRole('listbox', { name: '插件' })).getByText('正在读取插件…')
    ).toBeTruthy();

    cleanup();
    render(
      <ComposerHarness
        pluginControl={{
          count: 0,
          onOpen: vi.fn(),
          palette: {
            plugins: [],
            operations: [],
            loading: false,
            error: '插件目录读取失败，请重试。',
            onBrowse: vi.fn(),
            onRetry
          }
        }}
      />
    );
    fireEvent.click(screen.getByRole('button', { name: '打开扩展菜单' }));
    panel = screen.getByRole('listbox', { name: '添加内容' });
    const errorNode = within(panel).getByRole('button', { name: /^插件/ });
    expect(within(errorNode).getByText('!')).toBeTruthy();
    fireEvent.click(errorNode);
    const flyout = screen.getByRole('listbox', { name: '插件' });
    expect(within(flyout).getByText('插件目录读取失败，请重试。')).toBeTruthy();
    fireEvent.click(within(flyout).getByRole('option', { name: '重试读取插件' }));
    expect(onRetry).toHaveBeenCalledOnce();
  });

  it('explains unavailable skills from the plus skills folder', () => {
    render(
      <AgentInputComposer
        value=""
        onValueChange={vi.fn()}
        onSubmit={vi.fn()}
        capabilities={[
          {
            id: 'skill',
            label: '技能',
            description: '',
            icon: Sparkles,
            disabledReason: '登录后可选择技能',
            onToggle: vi.fn(),
            items: []
          }
        ]}
      />
    );
    fireEvent.click(screen.getByRole('button', { name: '打开扩展菜单' }));
    const panel = screen.getByRole('listbox', { name: '添加内容' });
    fireEvent.click(within(panel).getByRole('button', { name: /^技能/ }));
    const flyout = screen.getByRole('listbox', { name: '技能' });
    expect(within(flyout).getByText('登录后可选择技能')).toBeTruthy();
  });

  it('exposes explicit host commands in their own plus-menu category', () => {
    const onCommandSelect = vi.fn();
    const command: AgentInputComposerCommand = {
      id: 'compact-context',
      name: '压缩/compact',
      description: '整理当前协作历史，并归并到会话记忆'
    };
    render(<ComposerHarness commands={[command]} onCommandSelect={onCommandSelect} />);

    fireEvent.click(screen.getByRole('button', { name: '打开扩展菜单' }));
    const panel = screen.getByRole('listbox', { name: '添加内容' });
    fireEvent.click(within(panel).getByRole('button', { name: /^指令/ }));
    fireEvent.click(within(panel).getByRole('option', { name: /压缩\/compact/ }));

    expect(onCommandSelect).not.toHaveBeenCalled();
    expect(screen.queryByRole('listbox', { name: '添加内容' })).toBeNull();
    expect((screen.getByRole('textbox', { name: '消息输入' }) as HTMLTextAreaElement).value).toBe(
      '/压缩 '
    );
  });

  it('lists all development commands and searches Chinese names, English names and slash tokens', () => {
    const commands: AgentInputComposerCommand[] = [
      {
        id: 'agent-creator',
        command: '/agent-creator',
        name: '创建智能体',

        searchText: 'Agent Creator',
        description: '会话内创建',
        placement: 'leading'
      },
      {
        id: 'skill-creator',
        command: '/skill-creator',
        name: '创建技能',

        searchText: 'Skill Creator',
        description: '会话内创建',
        placement: 'leading'
      },
      {
        id: 'agent-optimize',
        command: '/agent-optimize',
        name: '优化智能体',

        searchText: 'Agent Optimizer',
        description: '会话内优化',
        placement: 'leading'
      },
      {
        id: 'skill-optimize',
        command: '/skill-optimize',
        name: '优化技能',

        searchText: 'Skill Optimizer',
        description: '会话内优化',
        placement: 'leading'
      }
    ];
    const onSubmit = vi.fn();
    render(<ComposerHarness commands={commands} onSubmit={onSubmit} />);
    const input = screen.getByRole('textbox', { name: '消息输入' }) as HTMLTextAreaElement;
    fireEvent.change(input, { target: { value: '/' } });
    const palette = screen.getByRole('listbox', { name: '选择快捷指令' });
    for (const command of commands) {
      expect(within(palette).getByRole('option', { name: new RegExp(command.name) })).toBeTruthy();
      expect(within(palette).getByText(`${command.command} · ${command.description}`)).toBeTruthy();
    }
    for (const [query, command] of [
      ['agent-creator', commands[0]!],
      ['Skill Creator', commands[1]!],
      ['优化智能体', commands[2]!],
      ['skill-optimize', commands[3]!]
    ] as const) {
      fireEvent.change(input, { target: { value: `/${query}` } });
      const current = screen.getByRole('listbox', { name: '选择快捷指令' });
      fireEvent.click(within(current).getByRole('option', { name: new RegExp(command.name) }));
      expect(input.value).toBe(`${command.command} `);
    }
    expect(onSubmit).not.toHaveBeenCalled();
  });

  it('places session commands first while retaining the requirement and replacing an earlier command', () => {
    const commands: AgentInputComposerCommand[] = [
      { id: 'agent-creator', name: '创建智能体', description: '创建', placement: 'leading' },
      { id: 'skill-creator', name: '创建技能', description: '创建', placement: 'leading' }
    ];
    render(<ComposerHarness commands={commands} />);
    const input = screen.getByRole('textbox', { name: '消息输入' }) as HTMLTextAreaElement;
    fireEvent.change(input, { target: { value: '分析销售 /agent-creator' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(input.value).toBe('/agent-creator 分析销售 ');
    fireEvent.change(input, { target: { value: '/agent-creator 分析销售 /skill-creator' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(input.value).toBe('/skill-creator 分析销售 ');
  });

  it('groups orchestration modes in the slash palette and keeps the current mode selected', () => {
    render(<ComposerHarness />);

    const input = screen.getByRole('textbox', { name: '消息输入' });
    fireEvent.change(input, { target: { value: '/' } });
    const palette = screen.getByRole('listbox', { name: '选择快捷指令' });
    expect(
      within(palette)
        .getAllByRole('region')
        .map((section) => section.getAttribute('aria-label'))
    ).toEqual(['指令', '智能体', '执行机制', '技能']);
    expect(
      within(palette).getByRole('option', { name: /ReAct/ }).getAttribute('aria-selected')
    ).toBe('true');

    fireEvent.change(input, { target: { value: '/并行' } });
    expect(within(palette).getByRole('option', { name: /依赖并行/ })).toBeTruthy();
    expect(within(palette).queryByRole('option', { name: /ReAct/ })).toBeNull();
    expect(within(palette).queryByRole('option', { name: /总结/ })).toBeNull();
    fireEvent.click(within(palette).getByRole('option', { name: /依赖并行/ }));
    expect((input as HTMLTextAreaElement).value).toBe('#依赖并行 ');
    expect(screen.queryByRole('listbox', { name: '选择快捷指令' })).toBeNull();
  });

  it('keeps multiple file-content references compact, continuously numbered and individually editable', () => {
    const locate = vi.fn();
    const commit = vi.fn();
    function ReferenceHarness() {
      const [references, setReferences] = useState<AgentInputComposerContentReference[]>([
        {
          id: 'office:deck:title',
          title: '计划.pptx',
          location: '第 1 页 · 标题',
          detail: 'PPTX · 版本 3',
          items: [
            { id: 'note-1', text: '标题压缩到十二个字。' },
            { id: 'note-2', text: '保留绿色。' }
          ]
        },
        {
          id: 'office:deck:summary',
          title: '计划.pptx',
          location: '第 2 页 · 摘要',
          detail: 'PPTX · 版本 3',
          items: [{ id: 'note-3', text: '改成三条结论。' }]
        },
        {
          id: 'office:deck:timeline',
          title: '计划.pptx',
          location: '第 3 页 · 时间轴',
          detail: 'PPTX · 版本 3',
          items: [{ id: 'note-4', text: '突出九月节点。' }]
        }
      ]);
      return (
        <AntdApp>
          <AgentInputComposer
            value=""
            onValueChange={vi.fn()}
            onSubmit={vi.fn()}
            contentReferences={references}
            onContentReferenceSelect={locate}
            onContentReferenceRemove={(reference) =>
              setReferences((current) => current.filter((item) => item.id !== reference.id))
            }
            onContentReferenceItemChange={(reference, itemId, text) =>
              setReferences((current) =>
                current.map((item) =>
                  item.id === reference.id
                    ? {
                        ...item,
                        items: item.items.map((note) =>
                          note.id === itemId ? { ...note, text } : note
                        )
                      }
                    : item
                )
              )
            }
            onContentReferenceItemCommit={commit}
            onContentReferenceItemRemove={(reference, itemId) =>
              setReferences((current) =>
                current.map((item) =>
                  item.id === reference.id
                    ? { ...item, items: item.items.filter((note) => note.id !== itemId) }
                    : item
                )
              )
            }
          />
        </AntdApp>
      );
    }

    render(<ReferenceHarness />);
    const region = screen.getByRole('region', { name: '已引用文件内容' });
    expect(within(region).getByText('3 个引用')).toBeTruthy();
    expect(within(region).getByLabelText('文件内容引用 1：第 1 页 · 标题')).toBeTruthy();
    expect(within(region).getByLabelText('文件内容引用 2：第 2 页 · 摘要')).toBeTruthy();
    expect(within(region).getByLabelText('文件内容引用 3：第 3 页 · 时间轴')).toBeTruthy();
    expect(within(region).queryAllByRole('textbox')).toHaveLength(0);

    fireEvent.click(
      within(region).getByRole('button', { name: '展开并定位引用 2：第 2 页 · 摘要' })
    );
    expect(locate).toHaveBeenLastCalledWith(expect.objectContaining({ id: 'office:deck:summary' }));
    expect(within(region).getByRole('textbox', { name: '编辑引用 2 的批注 1' })).toBeTruthy();
    expect(within(region).queryByRole('textbox', { name: '编辑引用 1 的批注 1' })).toBeNull();

    fireEvent.click(
      within(region).getByRole('button', { name: '展开并定位引用 1：第 1 页 · 标题' })
    );
    const first = within(region).getByRole('textbox', { name: '编辑引用 1 的批注 1' });
    fireEvent.change(first, { target: { value: '标题改为十二字以内。' } });
    fireEvent.blur(first);
    expect(commit).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'office:deck:title' }),
      'note-1',
      '标题改为十二字以内。'
    );
    fireEvent.click(within(region).getByRole('button', { name: '移除引用 1 的批注 2' }));
    expect(within(region).queryByRole('textbox', { name: '编辑引用 1 的批注 2' })).toBeNull();

    fireEvent.click(within(region).getByRole('button', { name: '移除文件内容引用 2' }));
    expect(within(region).getByText('2 个引用')).toBeTruthy();
    expect(within(region).getByLabelText('文件内容引用 1：第 1 页 · 标题')).toBeTruthy();
    expect(within(region).getByLabelText('文件内容引用 2：第 3 页 · 时间轴')).toBeTruthy();
    expect(within(region).queryByLabelText('文件内容引用 3：第 3 页 · 时间轴')).toBeNull();
  });

  it('keeps draft-owned model settings read-only and hides unsupported runtime choices', () => {
    render(
      <AntdApp>
        <AgentInputComposer
          value="+"
          onValueChange={vi.fn()}
          onSubmit={vi.fn()}
          onFilesSelected={vi.fn()}
          models={[{ modelId: 'draft-model', displayName: '草稿模型' }]}
          modelId="draft-model"
          modelReadOnly
          features={{ runtimeModes: false, agents: false, quickCommands: false }}
        />
      </AntdApp>
    );
    expect(
      (screen.getByRole('button', { name: '当前模型：草稿模型' }) as HTMLButtonElement).disabled
    ).toBe(true);
    fireEvent.click(screen.getByRole('button', { name: '打开扩展菜单' }));
    expect(screen.getByRole('option', { name: /^附件/ })).toBeTruthy();
    expect(screen.queryByRole('menuitem', { name: '执行机制' })).toBeNull();
  });

  it('lets a host disable capabilities and use the compact variant', () => {
    render(
      <AntdApp>
        <AgentInputComposer
          ariaLabel="工作流调试输入区"
          density="compact"
          inputAriaLabel="调试消息"
          inputDisabled
          value=""
          onValueChange={vi.fn()}
          onSubmit={vi.fn()}
          features={{
            extensions: false,
            files: false,
            agents: false,
            quickCommands: false,
            permission: false,
            model: false,
            pluginActions: false
          }}
        />
      </AntdApp>
    );

    const composer = screen.getByRole('region', { name: '工作流调试输入区' });
    expect(composer.getAttribute('data-density')).toBe('compact');
    expect(screen.queryByRole('button', { name: '打开扩展菜单' })).toBeNull();
    expect(screen.queryByRole('button', { name: '选择执行权限' })).toBeNull();
    expect(
      (screen.getByRole('textbox', { name: '调试消息' }) as HTMLTextAreaElement).disabled
    ).toBe(true);
  });

  it('owns optional suggestion rendering and seeds the controlled input', () => {
    render(
      <AntdApp>
        <ComposerHarnessWithSuggestions />
      </AntdApp>
    );

    fireEvent.click(screen.getByRole('button', { name: '生成一个材料初审技能' }));
    expect((screen.getByRole('textbox', { name: '消息输入' }) as HTMLTextAreaElement).value).toBe(
      '生成一个材料初审技能'
    );
  });

  it('pastes copied files and drops mixed formats into the host', () => {
    const onFilesSelected = vi.fn();
    render(
      <AntdApp>
        <AgentInputComposer
          value=""
          onValueChange={vi.fn()}
          onSubmit={vi.fn()}
          onFilesSelected={onFilesSelected}
        />
      </AntdApp>
    );

    const notes = new File(['brief'], 'brief.md', { type: 'text/markdown' });
    const screenshot = new File([new Uint8Array([0x89, 0x50, 0x4e, 0x47])], 'shot.png', {
      type: 'image/png'
    });
    const composer = screen
      .getByRole('region', { name: '消息输入区' })
      .closest('.agent-input-composer');
    expect(composer).toBeTruthy();
    fireEvent.paste(composer!, {
      clipboardData: {
        files: [notes],
        items: [{ kind: 'file', type: notes.type, getAsFile: () => notes }],
        types: ['Files']
      }
    });
    fireEvent.drop(composer!, {
      dataTransfer: {
        files: [screenshot],
        items: [{ kind: 'file', type: screenshot.type, getAsFile: () => screenshot }],
        types: ['Files']
      }
    });

    expect(onFilesSelected).toHaveBeenCalledTimes(2);
    expect(onFilesSelected.mock.calls[0][0]).toHaveLength(1);
    expect(onFilesSelected.mock.calls[0][0][0].name).toBe('brief.md');
    expect(onFilesSelected.mock.calls[1][0][0].name).toBe('shot.png');
    expect(document.querySelector<HTMLInputElement>('input[type="file"]')?.accept).toBe('');
  });

  it('pastes a clipboard image only once when files and items both carry it', () => {
    const onFilesSelected = vi.fn();
    render(
      <AntdApp>
        <AgentInputComposer
          value=""
          onValueChange={vi.fn()}
          onSubmit={vi.fn()}
          onFilesSelected={onFilesSelected}
        />
      </AntdApp>
    );

    const bytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47]);
    const fromFiles = new File([bytes], 'image.png', { type: 'image/png', lastModified: 1 });
    const fromItems = new File([bytes], 'image.png', { type: 'image/png', lastModified: 2 });
    const composer = screen
      .getByRole('region', { name: '消息输入区' })
      .closest('.agent-input-composer');
    fireEvent.paste(composer!, {
      clipboardData: {
        files: [fromFiles],
        items: [{ kind: 'file', type: fromItems.type, getAsFile: () => fromItems }],
        types: ['Files']
      }
    });

    expect(onFilesSelected).toHaveBeenCalledTimes(1);
    expect(onFilesSelected.mock.calls[0][0]).toHaveLength(1);
    expect(onFilesSelected.mock.calls[0][0][0].name).toBe('image.png');
  });

  it('converts a paste longer than 500 characters into an input.md attachment', async () => {
    const onFilesSelected = vi.fn();
    render(
      <AntdApp>
        <AgentInputComposer
          value=""
          onValueChange={vi.fn()}
          onSubmit={vi.fn()}
          onFilesSelected={onFilesSelected}
          attachments={[
            {
              localId: 'existing',
              name: 'input.md',
              mediaType: 'text/markdown',
              sizeBytes: 12,
              state: 'ready'
            }
          ]}
        />
      </AntdApp>
    );

    const longText = '字'.repeat(501);
    const composer = screen
      .getByRole('region', { name: '消息输入区' })
      .closest('.agent-input-composer');
    fireEvent.paste(composer!, {
      clipboardData: {
        files: [],
        items: [],
        types: ['text/plain'],
        getData: (type: string) => (type === 'text/plain' || type === 'text' ? longText : '')
      }
    });

    expect(onFilesSelected).toHaveBeenCalledTimes(1);
    const [files] = onFilesSelected.mock.calls[0] as [File[]];
    expect(files[0].name).toBe('input-2.md');
    await expect(files[0].text()).resolves.toBe(longText);
  });

  it('keeps short pasted text in the input instead of attaching it', () => {
    const onFilesSelected = vi.fn();
    const onValueChange = vi.fn();
    render(
      <AntdApp>
        <AgentInputComposer
          value=""
          onValueChange={onValueChange}
          onSubmit={vi.fn()}
          onFilesSelected={onFilesSelected}
        />
      </AntdApp>
    );

    fireEvent.paste(screen.getByRole('textbox', { name: '消息输入' }), {
      clipboardData: {
        files: [],
        items: [],
        types: ['text/plain'],
        getData: () => '请总结这段短内容'
      }
    });

    expect(onFilesSelected).not.toHaveBeenCalled();
  });

  it('renders compact attachment tiles and only exposes zoom and remove actions', () => {
    const onAttachmentRemove = vi.fn();
    render(
      <AntdApp>
        <AgentInputComposer
          value=""
          onValueChange={vi.fn()}
          onSubmit={vi.fn()}
          onAttachmentRemove={onAttachmentRemove}
          attachments={[
            {
              localId: 'image-1',
              name: 'image.png',
              mediaType: 'image/png',
              sizeBytes: 2048,
              state: 'uploading',
              previewUrl: 'blob:image-preview'
            },
            {
              localId: 'file-1',
              name: 'brief.md',
              mediaType: 'text/markdown',
              sizeBytes: 12,
              state: 'ready'
            }
          ]}
        />
      </AntdApp>
    );

    const attachments = screen.getByLabelText('本轮附件');
    expect(within(attachments).queryByText('image.png')).toBeNull();
    expect(within(attachments).queryByText('brief.md')).toBeNull();
    expect(within(attachments).queryByText('上传解析中')).toBeNull();
    expect(within(attachments).queryByText('2 KB')).toBeNull();
    expect(attachments.querySelector('.agent-home-attachment-thumb')?.getAttribute('src')).toBe(
      'blob:image-preview'
    );

    fireEvent.click(within(attachments).getByRole('button', { name: '放大附件 image.png' }));
    expect(screen.getByRole('dialog', { name: 'image.png' })).toBeTruthy();
    fireEvent.click(within(attachments).getByRole('button', { name: '移除附件 image.png' }));
    expect(onAttachmentRemove).toHaveBeenCalledWith('image-1');
  });

  it('keeps file access while submission is pending', () => {
    const onAttachmentRemove = vi.fn();
    render(
      <AntdApp>
        <AgentInputComposer
          value="read"
          onValueChange={vi.fn()}
          onSubmit={vi.fn()}
          submitPending
          onAttachmentRemove={onAttachmentRemove}
          attachments={[
            {
              localId: 'one',
              name: 'note.txt',
              mediaType: 'text/plain',
              sizeBytes: 4,
              state: 'ready'
            }
          ]}
        />
      </AntdApp>
    );
    fireEvent.click(screen.getByRole('button', { name: '移除附件 note.txt' }));
    expect(onAttachmentRemove).not.toHaveBeenCalled();
  });

  it('summarizes image sizes separately from other composer references', () => {
    render(
      <AntdApp>
        <AgentInputComposer
          actionLayout="single"
          value=""
          onValueChange={vi.fn()}
          onSubmit={vi.fn()}
          attachments={['one.png', 'two.png', 'notes.md'].map((name) => ({
            localId: name,
            name,
            mediaType: name.endsWith('.png') ? 'image/png' : 'text/markdown',
            sizeBytes: 2048,
            state: 'ready'
          }))}
        />
      </AntdApp>
    );
    const attachments = screen.getByLabelText('本轮附件');
    expect(within(attachments).getByRole('status').textContent).toBe('2 张图片 · 4 KB');
  });

  it('surfaces a failed attachment as an alert without hiding send', () => {
    const onSubmit = vi.fn();
    render(
      <AntdApp>
        <AgentInputComposer
          value="读一下这个文件在做什么"
          onValueChange={vi.fn()}
          onSubmit={onSubmit}
          attachments={[
            {
              localId: 'file-1',
              name: '论文升级版.doc',
              mediaType: 'application/msword',
              sizeBytes: 12,
              state: 'error',
              error: '暂不支持这种文件格式'
            }
          ]}
        />
      </AntdApp>
    );

    const attachments = screen.getByLabelText('本轮附件');
    const alert = screen.getByRole('alert');
    expect(alert.textContent).toContain('暂不支持这种文件格式');
    expect(alert.closest('[data-agent-composer]')).toBeNull();
    expect(
      within(attachments).getByRole('button', { name: '移除附件 论文升级版.doc' })
    ).toBeTruthy();
    const send = screen.getByRole('button', { name: '发送消息' }) as HTMLButtonElement;
    expect(send.disabled).toBe(false);
    fireEvent.click(send);
    expect(onSubmit).toHaveBeenCalledTimes(1);
  });

  it('keeps a failed attachment until the user chooses a replacement', () => {
    const onAttachmentRemove = vi.fn();
    const onFilesSelected = vi.fn();
    const { container } = render(
      <AgentInputComposer
        value=""
        onValueChange={vi.fn()}
        onSubmit={vi.fn()}
        onFilesSelected={onFilesSelected}
        onAttachmentRemove={onAttachmentRemove}
        attachments={[
          {
            localId: 'failed',
            name: 'notes.txt',
            mediaType: 'text/plain',
            sizeBytes: 11,
            state: 'error'
          }
        ]}
      />
    );
    const input = container.querySelector('input[type="file"][multiple]')!;
    const retry = screen.getByRole('button', { name: '重新选择文件' });
    fireEvent.click(retry);
    fireEvent.change(input, { target: { files: [] } });
    expect(onAttachmentRemove).not.toHaveBeenCalled();
    fireEvent.click(retry);
    const file = new File(['hello'], 'new.txt');
    fireEvent.change(input, { target: { files: [file] } });
    expect(onAttachmentRemove).toHaveBeenCalledWith('failed');
    expect(onFilesSelected).toHaveBeenCalledWith([file]);
  });

  it('lets ready attachments send without typed text and keeps them above the input', () => {
    const onSubmit = vi.fn();
    render(
      <AntdApp>
        <AgentInputComposer
          value=""
          onValueChange={vi.fn()}
          onSubmit={onSubmit}
          attachments={[
            {
              localId: 'file-1',
              name: 'brief.md',
              mediaType: 'text/markdown',
              sizeBytes: 12,
              state: 'ready',
              attachment: {
                id: 'attachment-1',
                name: 'brief.md',
                mediaType: 'text/markdown',
                sizeBytes: 12,
                contentDigest: `sha256:${'a'.repeat(64)}`,
                extractedCharacters: 12,
                truncated: false,
                status: 'ready',
                createdAt: '2026-08-26T12:00:00Z'
              }
            }
          ]}
        />
      </AntdApp>
    );

    const stack = document.querySelector('.agent-home-composer-input-stack');
    expect(stack).toBeTruthy();
    const attachments = within(stack as HTMLElement).getByLabelText('本轮附件');
    const input = within(stack as HTMLElement).getByRole('textbox', { name: '消息输入' });
    expect(
      attachments.compareDocumentPosition(input) & Node.DOCUMENT_POSITION_FOLLOWING
    ).toBeTruthy();
    expect(within(attachments).queryByText('brief.md')).toBeNull();
    expect(within(attachments).queryByText('上传解析中')).toBeNull();
    expect(within(attachments).getByRole('button', { name: '放大附件 brief.md' })).toBeTruthy();
    expect(within(attachments).getByRole('button', { name: '移除附件 brief.md' })).toBeTruthy();
    const send = screen.getByRole('button', { name: '发送消息' }) as HTMLButtonElement;
    expect(send.disabled).toBe(false);
    fireEvent.click(send);
    expect(onSubmit).toHaveBeenCalledTimes(1);
  });

  it('highlights selected agents within the text while keeping attachments above it', () => {
    render(
      <AntdApp>
        <AgentInputComposer
          value="@信息核验助手 "
          onValueChange={vi.fn()}
          onSubmit={vi.fn()}
          selectedParticipants={[{ id: 'agent-verify', kind: 'agent', name: '信息核验助手' }]}
          onSelectedParticipantsChange={vi.fn()}
          attachments={[
            {
              localId: 'file-1',
              name: 'brief.md',
              mediaType: 'text/markdown',
              sizeBytes: 12,
              state: 'ready',
              attachment: {
                id: 'attachment-1',
                name: 'brief.md',
                mediaType: 'text/markdown',
                sizeBytes: 12,
                contentDigest: `sha256:${'a'.repeat(64)}`,
                extractedCharacters: 12,
                truncated: false,
                status: 'ready',
                createdAt: '2026-08-26T12:00:00Z'
              }
            }
          ]}
        />
      </AntdApp>
    );

    const stack = document.querySelector('.agent-home-composer-input-stack');
    expect(stack).toBeTruthy();
    const attachments = within(stack as HTMLElement).getByLabelText('本轮附件');
    const input = within(stack as HTMLElement).getByRole('textbox', { name: '消息输入' });
    expect(
      attachments.compareDocumentPosition(input) & Node.DOCUMENT_POSITION_FOLLOWING
    ).toBeTruthy();
    expect(
      input.parentElement?.querySelector('.agent-composer__tag-mirror mark')?.textContent
    ).toBe('@信息核验助手');
    expect(screen.queryByLabelText('已选择的智能体')).toBeNull();
  });

  it.each(['Backspace', 'Delete', 'replace'])(
    'removes the selected agent through inline %s editing',
    (key) => {
      const onParticipantsChange = vi.fn();
      const name = 'DeepResearch 资料分析助手';
      function Harness() {
        const [value, setValue] = useState('请帮我分析');
        const [participants, setParticipants] = useState<AgentInputComposerParticipant[]>([
          { id: 'agent-research', kind: 'agent', name }
        ]);
        return (
          <AntdApp>
            <AgentInputComposer
              value={value}
              onValueChange={setValue}
              onSubmit={vi.fn()}
              selectedParticipants={participants}
              onSelectedParticipantsChange={(next) => {
                onParticipantsChange(next);
                setParticipants(next);
              }}
            />
          </AntdApp>
        );
      }
      render(<Harness />);
      const input = screen.getByRole('textbox', { name: '消息输入' }) as HTMLTextAreaElement;
      expect(input.value).toBe(`@${name} 请帮我分析`);
      expect(document.querySelector('.agent-composer__tag-mirror mark')?.textContent).toBe(
        `@${name}`
      );
      if (key === 'replace') fireEvent.change(input, { target: { value: '请帮我分析' } });
      else {
        const caret = key === 'Backspace' ? `@${name}`.length : 0;
        input.setSelectionRange(caret, caret);
        fireEvent.keyDown(input, { key });
      }
      expect(input.value.trim()).toBe('请帮我分析');
      expect(onParticipantsChange).toHaveBeenLastCalledWith([]);
      expect(document.querySelector('.agent-composer__tag-mirror mark')).toBeNull();
    }
  );

  it('stages busy drafts above the input and dispatches steer or queue from hover actions', async () => {
    const onSteer = vi.fn().mockResolvedValue(true);
    const onQueue = vi.fn().mockResolvedValue(true);
    render(
      <AntdApp>
        <BusyDraftComposerHarness onSteer={onSteer} onQueue={onQueue} />
      </AntdApp>
    );

    expect(screen.queryByRole('button', { name: '引导当前轮' })).toBeNull();
    expect(screen.queryByRole('button', { name: '排队下一轮' })).toBeNull();
    const input = screen.getByRole('textbox', { name: '消息输入' }) as HTMLTextAreaElement;
    const send = screen.getByRole('button', { name: '发送消息' }) as HTMLButtonElement;
    fireEvent.change(input, { target: { value: '补充负责人信息' } });
    expect(send.disabled).toBe(false);
    fireEvent.click(send);
    expect(onSteer).not.toHaveBeenCalled();
    expect(onQueue).not.toHaveBeenCalled();
    expect(input.value).toBe('');
    const queue = screen.getByRole('region', { name: '候选队列' });
    expect(within(queue).getByText('补充负责人信息')).toBeTruthy();
    expect(within(queue).getByText('1 条候选消息')).toBeTruthy();

    fireEvent.click(within(queue).getByRole('button', { name: '选择发送方式' }));
    fireEvent.click(screen.getByRole('menuitem', { name: '立即发出' }));
    await waitFor(() => expect(onSteer).toHaveBeenCalledTimes(1));
    expect(onSteer).toHaveBeenCalledWith('补充负责人信息');
    expect(screen.queryByRole('region', { name: '候选队列' })).toBeNull();

    fireEvent.change(input, { target: { value: '下一轮再核对结论' } });
    fireEvent.click(send);
    const queued = screen.getByRole('region', { name: '候选队列' });
    fireEvent.click(within(queued).getByRole('button', { name: '选择发送方式' }));
    fireEvent.click(screen.getByRole('menuitem', { name: '排队' }));
    await waitFor(() => expect(onQueue).toHaveBeenCalledTimes(1));
    expect(onQueue).toHaveBeenCalledWith('下一轮再核对结论');
  });

  it('lets a busy draft return to the input and requires confirmation before removing it', async () => {
    render(
      <ConfigProvider theme={{ token: { motion: false } }}>
        <AntdApp>
          <BusyDraftComposerHarness />
        </AntdApp>
      </ConfigProvider>
    );

    const input = screen.getByRole('textbox', { name: '消息输入' }) as HTMLTextAreaElement;
    fireEvent.change(input, { target: { value: '先核对风险' } });
    fireEvent.click(screen.getByRole('button', { name: '发送消息' }));
    fireEvent.change(input, { target: { value: '再补负责人' } });
    fireEvent.click(
      within(screen.getByRole('region', { name: '候选队列' })).getByRole('button', {
        name: '编辑候选消息'
      })
    );
    expect(input.value).toBe('先核对风险');
    expect(
      within(screen.getByRole('region', { name: '候选队列' })).getByText('再补负责人')
    ).toBeTruthy();

    fireEvent.click(
      within(screen.getByRole('region', { name: '候选队列' })).getByRole('button', {
        name: '删除候选消息'
      })
    );
    const dialog = await screen.findByRole('dialog', { name: '删除这条候选消息？' });
    expect(
      within(screen.getByRole('region', { name: '候选队列' })).getByText('再补负责人')
    ).toBeTruthy();
    fireEvent.click(within(dialog).getByRole('button', { name: '取消' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    fireEvent.click(screen.getByRole('button', { name: '删除候选消息' }));
    fireEvent.click(
      within(await screen.findByRole('dialog', { name: '删除这条候选消息？' })).getByRole(
        'button',
        { name: '确认' }
      )
    );
    await waitFor(() => expect(screen.queryByRole('region', { name: '候选队列' })).toBeNull());
  });

  it('blocks staging a busy draft when references would be lost', () => {
    render(
      <AntdApp>
        <AgentInputComposer
          value="补充负责人信息"
          onValueChange={vi.fn()}
          onSubmit={vi.fn()}
          messageReferences={[
            { id: 'message-1', role: 'assistant', author: '主持人', content: '原结论' }
          ]}
          execution={{
            busy: true,
            append: { onSteer: vi.fn(), onQueue: vi.fn() }
          }}
        />
      </AntdApp>
    );
    expect((screen.getByRole('button', { name: '发送消息' }) as HTMLButtonElement).disabled).toBe(
      true
    );
    expect(screen.queryByRole('region', { name: '候选队列' })).toBeNull();
  });

  it('renders usage, then plugin icon, then the model selector', () => {
    const onOpen = vi.fn();
    render(
      <AntdApp>
        <AgentInputComposer
          value=""
          onValueChange={vi.fn()}
          onSubmit={vi.fn()}
          pluginControl={{ count: 3, onOpen }}
          usageMeter={
            <span role="meter" aria-label="用量">
              用量
            </span>
          }
          modelId="model-1"
          models={[
            {
              modelId: 'model-1',
              displayName: 'Qwen Plus',
              providerName: '通义千问'
            }
          ]}
        />
      </AntdApp>
    );

    const usage = screen.getByRole('meter', { name: '用量' });
    const control = screen.getByRole('button', { name: '插件，当前 3 项' });
    const model = screen.getByRole('button', { name: '配置模型与执行偏好' });
    expect(control.closest('.agent-home-composer-actions')).toBeTruthy();
    expect(control.querySelector('[data-spectrum-icon="plugin"]')).toBeTruthy();
    expect(control.textContent).not.toContain('插件');
    expect(usage.compareDocumentPosition(control) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(control.compareDocumentPosition(model) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    fireEvent.click(control);
    expect(onOpen).toHaveBeenCalledTimes(1);
  });

  it('keeps plus, permission, plugin, model and send visible without an installed voice plugin in start and end clusters', () => {
    render(
      <AntdApp>
        <AgentInputComposer
          value=""
          onValueChange={vi.fn()}
          onSubmit={vi.fn()}
          pluginControl={{ count: 2, onOpen: vi.fn() }}
          modelId="model-1"
          models={[
            {
              modelId: 'model-1',
              displayName: 'Qwen Plus',
              providerName: '通义千问'
            }
          ]}
        />
      </AntdApp>
    );

    const composer = screen.getByRole('region', { name: '消息输入区' });
    const plus = within(composer).getByRole('button', { name: '打开扩展菜单' });
    const permission = within(composer).getByRole('button', { name: '选择执行权限' });
    const plugin = within(composer).getByRole('button', { name: '插件，当前 2 项' });
    const model = within(composer).getByRole('button', { name: '配置模型与执行偏好' });
    expect(within(composer).queryByRole('button', { name: /语音/ })).toBeNull();
    const send = within(composer).getByRole('button', { name: '发送消息' });
    const start = plus.closest('.agent-composer__actions');
    const end = send.closest('.agent-composer__actions');

    expect(start).toBeTruthy();
    expect(end).toBeTruthy();
    expect(start).not.toBe(end);
    expect(start?.contains(permission)).toBe(true);
    expect(end?.contains(plugin)).toBe(true);
    expect(end?.contains(model)).toBe(true);
    expect(model.querySelector('.lucide-sparkles')).toBeNull();
    expect(model.querySelector('.model-origin-mark')).toBeNull();
    expect(model.querySelector('img')).toBeNull();
    expect(composer.querySelector('.agent-home-composer-actions')?.childElementCount).toBe(2);
  });

  it('shows a single stop control while execution is busy', () => {
    const onStop = vi.fn();
    render(
      <AntdApp>
        <AgentInputComposer
          value=""
          onValueChange={vi.fn()}
          onSubmit={vi.fn()}
          execution={{
            busy: true,
            stop: { onAction: onStop }
          }}
        />
      </AntdApp>
    );

    const composer = screen.getByRole('region', { name: '消息输入区' });
    expect(within(composer).getByRole('button', { name: '停止当前执行' })).toBeTruthy();
    expect(within(composer).queryByRole('button', { name: '暂停执行' })).toBeNull();
    expect(within(composer).queryByRole('button', { name: '继续执行' })).toBeNull();
    expect(within(composer).queryByRole('button', { name: '发送消息' })).toBeNull();
    fireEvent.click(within(composer).getByRole('button', { name: '停止当前执行' }));
    expect(onStop).toHaveBeenCalledTimes(1);
  });
});

function BusyDraftComposerHarness({
  onSteer = vi.fn().mockResolvedValue(true),
  onQueue = vi.fn().mockResolvedValue(true)
}: {
  onSteer?: (text: string) => void | Promise<boolean | void>;
  onQueue?: (text: string) => void | Promise<boolean | void>;
}) {
  const [value, setValue] = useState('');
  return (
    <AgentInputComposer
      value={value}
      onValueChange={setValue}
      onSubmit={vi.fn()}
      execution={{ busy: true, append: { onSteer, onQueue } }}
    />
  );
}

function ComposerHarnessWithSuggestions() {
  const [value, setValue] = useState('');
  return (
    <AgentInputComposer
      value={value}
      onValueChange={setValue}
      onSubmit={vi.fn()}
      suggestions={['生成一个材料初审技能']}
    />
  );
}

it('restores a selected personal model label and its provider after page reload', async () => {
  const loadProvider = vi.fn();
  const props = {
    value: '',
    onValueChange: vi.fn(),
    onSubmit: vi.fn(),
    modelId: 'personal/owned/glm-5.3-flash',
    onModelChange: vi.fn(),
    onModelProviderSelect: loadProvider
  };
  const { rerender } = render(
    <AntdApp>
      <AgentInputComposer {...props} />
    </AntdApp>
  );
  expect(screen.getByRole('button', { name: '配置模型与执行偏好' }).textContent).toContain(
    'glm-5.3-flash'
  );
  expect(screen.getByRole('button', { name: '配置模型与执行偏好' }).textContent).not.toContain(
    'personal/'
  );
  expect(loadProvider).not.toHaveBeenCalled();
  const provider = { id: 'owned', name: '智谱 Z.AI', personal: true };
  rerender(
    <AntdApp>
      <AgentInputComposer {...props} modelProviders={[provider]} />
    </AntdApp>
  );
  await waitFor(() => expect(loadProvider).toHaveBeenCalledWith('owned'));
  rerender(
    <AntdApp>
      <AgentInputComposer
        {...props}
        modelProviders={[provider]}
        models={[
          {
            modelId: props.modelId,
            displayName: 'GLM-5.3-Flash',
            providerId: 'owned',
            providerName: provider.name,
            personalDirect: true
          }
        ]}
      />
    </AntdApp>
  );
  expect(screen.getByRole('button', { name: '配置模型与执行偏好' }).textContent).toContain(
    'GLM-5.3-Flash'
  );
  expect(loadProvider).toHaveBeenCalledTimes(1);
  cleanup();
});

function CapabilityHarness({ onOpen }: { onOpen: () => void }) {
  const [value, setValue] = useState('');
  const [selected, setSelected] = useState<string[]>([]);
  const group = (
    id: string,
    label: string,
    icon: AgentInputComposerCapabilityGroup['icon'],
    items: { id: string; name: string; description?: string; group?: string }[],
    limit?: number
  ): AgentInputComposerCapabilityGroup => ({
    id,
    label,
    description: `${label}说明`,
    icon,
    limit,
    onOpen,
    items: items.map((item) => ({ ...item, selected: selected.includes(item.id) })),
    onToggle: (item, next) =>
      setSelected((prior) =>
        next ? [...prior, item.id] : prior.filter((entry) => entry !== item.id)
      )
  });
  return (
    <AntdApp>
      <AgentInputComposer
        value={value}
        onValueChange={setValue}
        onSubmit={vi.fn()}
        features={{ quickCommands: false }}
        pluginControl={{
          count: selected.filter((id) => id.includes('|')).length,
          capabilityGroupId: 'tool'
        }}
        capabilities={[
          group(
            'skill',
            '技能',
            Sparkles,
            [
              { id: 'word', name: 'Word processor', description: '处理文档' },
              { id: 'sheet', name: '表格整理' },
              { id: 'slides', name: '演示文稿' }
            ],
            2
          ),
          group('tool', '工具', Plug, [
            { id: 'text|upper', name: '转换为大写', group: 'Text tools' },
            { id: 'web|search', name: '网页搜索', group: 'Web' }
          ])
        ]}
      />
    </AntdApp>
  );
}

describe('AgentInputComposer capabilities', () => {
  afterEach(cleanup);

  it('opens plugin tools without changing the draft and shares selections with the slash picker', async () => {
    const onOpen = vi.fn();
    render(<CapabilityHarness onOpen={onOpen} />);
    const input = screen.getByRole('textbox', { name: '消息输入' }) as HTMLTextAreaElement;
    fireEvent.change(input, { target: { value: '保留这段草稿' } });
    expect(onOpen).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: '插件，当前 0 项' }));
    const picker = await screen.findByRole('listbox', { name: '本轮插件工具' });
    expect(onOpen).toHaveBeenCalledTimes(1);
    fireEvent.click(within(picker).getByRole('option', { name: '转换为大写' }));
    expect(input.value).toBe('保留这段草稿');
    expect(screen.getByRole('button', { name: '插件，当前 1 项' })).toBeTruthy();
    expect(
      within(picker).getByRole('option', { name: '转换为大写' }).getAttribute('aria-selected')
    ).toBe('true');
    fireEvent.click(screen.getByRole('button', { name: '插件，当前 1 项' }));
    fireEvent.change(input, { target: { value: '保留这段草稿 /大写' } });
    const slash = screen.getByRole('listbox', { name: '选择快捷指令' });
    const selected = within(slash).getByRole('option', { name: '转换为大写' });
    expect(selected.getAttribute('aria-selected')).toBe('true');
    fireEvent.click(selected);
    expect(screen.queryByRole('button', { name: '移除工具 转换为大写' })).toBeNull();
  });

  it('offers only skills from a dollar sign and inserts the picked skill in its place', () => {
    const onOpen = vi.fn();
    render(<CapabilityHarness onOpen={onOpen} />);
    const input = screen.getByRole('textbox', { name: '消息输入' }) as HTMLTextAreaElement;

    fireEvent.change(input, { target: { value: '整理 $表' } });
    const picker = screen.getByRole('listbox', { name: '选择技能' });
    expect(
      within(picker)
        .getAllByRole('option')
        .map((option) => option.querySelector('b')?.textContent)
    ).toEqual(['表格整理']);
    expect(within(picker).queryByRole('region', { name: '指令' })).toBeNull();
    expect(within(picker).queryByText('工具')).toBeNull();
    expect(onOpen).toHaveBeenCalled();

    fireEvent.click(within(picker).getByRole('option', { name: /表格整理/ }));
    expect(input.value).toBe('整理 /表格整理 ');
    expect(screen.queryByRole('listbox', { name: '选择技能' })).toBeNull();

    fireEvent.change(input, { target: { value: '整理 $演示' } });
    fireEvent.keyDown(input, { key: 'Escape' });
    expect(input.value).toBe('整理 ');
    expect(screen.queryByRole('listbox', { name: '选择技能' })).toBeNull();

    // A dollar sign inside a word is ordinary text.
    fireEvent.change(input, { target: { value: 'a$b' } });
    expect(screen.queryByRole('listbox')).toBeNull();
  });

  function SkillKindHarness({
    standalone = true,
    restored = false
  }: {
    standalone?: boolean;
    restored?: boolean;
  }) {
    const [value, setValue] = useState('');
    const [selected, setSelected] = useState<string[]>(restored ? ['plugin-doc'] : []);
    return (
      <AgentInputComposer
        value={value}
        onValueChange={setValue}
        onSubmit={vi.fn()}
        features={{ quickCommands: false }}
        capabilities={[
          {
            id: 'skill',
            label: '技能',
            description: '',
            icon: Sparkles,
            emptyText: '还没有可用的技能，可先在技能目录安装',
            limit: 1,
            onToggle: (item, next) =>
              setSelected((prior) =>
                next ? [...prior, item.id] : prior.filter((id) => id !== item.id)
              ),
            items: [
              ...(standalone
                ? [
                    {
                      id: 'standalone',
                      name: '周报助手',
                      selected: selected.includes('standalone')
                    }
                  ]
                : []),
              {
                id: 'plugin-doc',
                name: 'Word文档',
                description: '插件内的技能',
                selected: selected.includes('plugin-doc'),
                userInvocable: false
              }
            ]
          }
        ]}
      />
    );
  }

  it('offers only standalone skills in Add, slash and dollar pickers', () => {
    render(<SkillKindHarness />);
    let input = screen.getByRole('textbox', { name: '消息输入' }) as HTMLTextAreaElement;
    fireEvent.click(screen.getByRole('button', { name: '打开扩展菜单' }));
    const add = screen.getByRole('listbox', { name: '添加内容' });
    fireEvent.click(within(add).getByRole('button', { name: /^技能/ }));
    expect(within(add).getByRole('option', { name: /Word文档/ })).toBeTruthy();
    fireEvent.click(within(add).getByRole('option', { name: /Word文档/ }));
    expect(input.value).toBe('/Word文档 ');
    expect(screen.queryByRole('listbox', { name: '添加内容' })).toBeNull();

    cleanup();
    render(<SkillKindHarness />);
    input = screen.getByRole('textbox', { name: '消息输入' }) as HTMLTextAreaElement;
    fireEvent.change(input, { target: { value: '$' } });
    const picker = screen.getByRole('listbox', { name: '选择技能' });
    expect(
      within(picker)
        .getAllByRole('option')
        .map((option) => option.querySelector('b')?.textContent)
    ).toEqual(['周报助手']);
  });

  it('does not offer plugin skills from a dollar sign even when they are the only installed skills', () => {
    render(<SkillKindHarness standalone={false} />);
    const input = screen.getByRole('textbox', { name: '消息输入' }) as HTMLTextAreaElement;

    fireEvent.change(input, { target: { value: '$' } });
    const picker = screen.getByRole('listbox', { name: '选择技能' });
    expect(within(picker).queryByRole('option')).toBeNull();
    expect(within(picker).getByText('暂无可用的技能')).toBeTruthy();
    expect(within(picker).queryByText('还没有可用的技能，可先在技能目录安装')).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: '打开扩展菜单' }));
    const addPanel = screen.getByRole('listbox', { name: '添加内容' });
    fireEvent.click(within(addPanel).getByRole('button', { name: /^技能/ }));
    expect(within(addPanel).getByRole('option', { name: /Word文档/ })).toBeTruthy();
  });

  it('keeps the draft unchanged until an asynchronous skill choice is accepted', () => {
    const onValueChange = vi.fn();
    const onToggle = vi.fn();
    render(
      <AntdApp>
        <AgentInputComposer
          value="保留正文"
          onValueChange={onValueChange}
          onSubmit={vi.fn()}
          capabilities={[
            {
              id: 'skill',
              label: '技能',
              description: '',
              icon: Sparkles,
              onToggle,
              items: [{ id: 'installed', name: '待确认组合', selected: false }]
            }
          ]}
        />
      </AntdApp>
    );
    fireEvent.click(screen.getByRole('button', { name: '打开扩展菜单' }));
    fireEvent.click(
      within(screen.getByRole('listbox', { name: '添加内容' })).getByRole('button', {
        name: /^技能/
      })
    );
    fireEvent.click(screen.getByRole('option', { name: '待确认组合' }));
    expect(onToggle).toHaveBeenCalled();
    expect(onValueChange).not.toHaveBeenCalled();
    expect((screen.getByRole('textbox', { name: '消息输入' }) as HTMLTextAreaElement).value).toBe(
      '保留正文'
    );
  });

  it('keeps edits made while a skill selection is pending when the selection later succeeds', async () => {
    let accept!: () => void;
    function PendingSkill() {
      const [value, setValue] = useState('原文 /Async');
      const [selected, setSelected] = useState(false);
      accept = () => setSelected(true);
      return (
        <AgentInputComposer
          value={value}
          onValueChange={setValue}
          onSubmit={vi.fn()}
          capabilities={[
            {
              id: 'skill',
              label: '技能',
              description: '',
              icon: Sparkles,
              onToggle: () => {},
              items: [{ id: 'installed', name: 'Async skill', selected }]
            }
          ]}
        />
      );
    }
    render(
      <AntdApp>
        <PendingSkill />
      </AntdApp>
    );
    const input = screen.getByRole('textbox', { name: '消息输入' }) as HTMLTextAreaElement;
    fireEvent.click(screen.getByRole('option', { name: 'Async skill' }));
    fireEvent.change(input, { target: { value: '等待时编辑的新正文' } });
    act(() => accept());
    await waitFor(() => expect(input.value).toContain('/Async skill'));
    expect(input.value).toContain('等待时编辑的新正文');
    expect(input.value).not.toContain('原文');
  });

  it('keeps an existing inline tag whole when a restored selection is inserted at its caret', async () => {
    function RestoreSelection() {
      const [value, setValue] = useState('/Existing skill 正文');
      const [added, setAdded] = useState(false);
      return (
        <>
          <button onClick={() => setAdded(true)}>恢复组合</button>
          <AgentInputComposer
            value={value}
            onValueChange={setValue}
            onSubmit={vi.fn()}
            capabilities={[
              {
                id: 'skill',
                label: '技能',
                description: '',
                icon: Sparkles,
                onToggle: () => {},
                items: [
                  { id: 'existing', name: 'Existing skill', selected: true },
                  { id: 'new', name: 'New group', selected: added }
                ]
              }
            ]}
          />
        </>
      );
    }
    render(
      <AntdApp>
        <RestoreSelection />
      </AntdApp>
    );
    const input = screen.getByRole('textbox', { name: '消息输入' }) as HTMLTextAreaElement;
    input.focus();
    input.setSelectionRange(5, 5);
    fireEvent.select(input);
    fireEvent.click(screen.getByRole('button', { name: '恢复组合' }));
    await waitFor(() => expect(input.value).toContain('/New group'));
    expect(input.value.replace('/Existing skill', '').replace('/New group', '').trim()).toBe(
      '正文'
    );
    expect(input.value.match(/\/Existing skill/g)).toHaveLength(1);
  });

  it('does not treat a caret inside a selected tag as an editable slash search', () => {
    const onValueChange = vi.fn();
    const content = () => (
      <AntdApp>
        <AgentInputComposer
          value="/Existing skill 正文"
          onValueChange={onValueChange}
          onSubmit={vi.fn()}
          capabilities={[
            {
              id: 'skill',
              label: '技能',
              description: '',
              icon: Sparkles,
              onToggle: () => {},
              items: [{ id: 'existing', name: 'Existing skill', selected: true }]
            }
          ]}
        />
      </AntdApp>
    );
    const view = render(content());
    const input = screen.getByRole('textbox', { name: '消息输入' }) as HTMLTextAreaElement;
    input.focus();
    input.setSelectionRange(5, 5);
    fireEvent.select(input);
    view.rerender(content());
    expect(screen.queryByRole('listbox', { name: '选择快捷指令' })).toBeNull();
    fireEvent.pointerDown(document.body);
    expect(onValueChange).not.toHaveBeenCalled();
  });

  it('inserts skills at the caret as inline tags and deletes a tag with Backspace', () => {
    render(<CapabilityHarness onOpen={vi.fn()} />);
    const input = screen.getByRole('textbox', { name: '消息输入' }) as HTMLTextAreaElement;
    fireEvent.change(input, { target: { value: '请用 /Word' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(input.value).toBe('请用 /Word processor ');
    expect(document.querySelector('.agent-composer__tag-mirror mark')?.textContent).toBe(
      '/Word processor'
    );
    expect(screen.queryByRole('button', { name: '移除技能 Word processor' })).toBeNull();
    fireEvent.change(input, { target: { value: input.value + '完成报告' } });
    expect(input.value).toBe('请用 /Word processor 完成报告');
    input.setSelectionRange('请用 /Word processor'.length, '请用 /Word processor'.length);
    fireEvent.keyDown(input, { key: 'Backspace' });
    expect(input.value).toBe('请用  完成报告');
    expect(document.querySelector('.agent-composer__tag-mirror mark')).toBeNull();
  });

  it('inserts skills from + and retains independent tool selections', () => {
    render(<CapabilityHarness onOpen={vi.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: '打开扩展菜单' }));
    fireEvent.click(
      within(screen.getByRole('listbox', { name: '添加内容' })).getByRole('button', {
        name: /^技能/
      })
    );
    fireEvent.click(screen.getByRole('option', { name: /Word processor/ }));
    const input = screen.getByRole('textbox', { name: '消息输入' }) as HTMLTextAreaElement;
    expect(input.value).toBe('/Word processor ');
    fireEvent.change(input, { target: { value: input.value + '/大写' } });
    input.setSelectionRange(input.value.length, input.value.length);
    fireEvent.select(input);
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(screen.getByRole('button', { name: '移除工具 转换为大写' })).toBeTruthy();
    fireEvent.change(input, { target: { value: '只保留工具' } });
    expect(document.querySelector('.agent-composer__tag-mirror mark')).toBeNull();
    expect(screen.getByRole('button', { name: '移除工具 转换为大写' })).toBeTruthy();
  });

  it('explains an unavailable group while keeping its selections removable', () => {
    const onToggle = vi.fn();
    render(
      <AntdApp>
        <AgentInputComposer
          value="/"
          onValueChange={vi.fn()}
          onSubmit={vi.fn()}
          features={{ quickCommands: false }}
          capabilities={[
            {
              id: 'skill',
              label: '技能',
              description: '技能说明',
              icon: Sparkles,
              disabledReason: '智能体发布自带技能，不能追加技能选择。',
              onToggle,
              items: [
                { id: 'word', name: 'Word processor', selected: true },
                { id: 'sheet', name: '表格整理', selected: false }
              ]
            }
          ]}
        />
      </AntdApp>
    );
    const palette = screen.getByRole('listbox', { name: '选择快捷指令' });
    expect(within(palette).getByText('智能体发布自带技能，不能追加技能选择。')).toBeTruthy();
    expect(
      (within(palette).getByRole('option', { name: /表格整理/ }) as HTMLButtonElement).disabled
    ).toBe(true);
    fireEvent.click(within(palette).getByRole('option', { name: /Word processor/ }));
    expect(onToggle).toHaveBeenCalledWith(expect.objectContaining({ id: 'word' }), false);
  });
});

it('offers an actionable authorization button without an inline error and preserves the draft', () => {
  const authorize = vi.fn(),
    submit = vi.fn(),
    change = vi.fn();
  render(
    <AntdApp>
      <AgentInputComposer
        value="@Codex 继续处理这个项目"
        onValueChange={change}
        onSubmit={submit}
        agents={[
          {
            id: 'external:codex',
            name: 'Codex',
            disabled: true,
            description: '等待任务委托授权',
            actionLabel: '授权 Codex',
            onUnavailable: authorize
          }
        ]}
        selectedParticipants={[{ id: 'external:codex', name: 'Codex', kind: 'agent' }]}
      />
    </AntdApp>
  );
  expect(screen.queryByText('所选智能体当前不可用，请重新扫描或检查授权。')).toBeNull();
  expect((screen.getByRole('button', { name: '发送消息' }) as HTMLButtonElement).disabled).toBe(
    true
  );
  fireEvent.click(screen.getByRole('button', { name: '授权 Codex' }));
  expect(authorize).toHaveBeenCalledOnce();
  expect(change).not.toHaveBeenCalled();
  expect(submit).not.toHaveBeenCalled();
});
