import { selectOption } from '@keeco/shared/test/selectOption';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type {
  AgentExecutionResultView,
  AgentExecutionView,
  ExecutionPluginCatalogView
} from '@keeco/shared/api';
import type { ResolvedExperienceSurface } from '@keeco/shared/sandbox/experience';

const succeededExecution: AgentExecutionView = {
  id: 'execution-1',
  tenantId: 'tenant-1',
  agentId: 'agent-1',
  runtimeRevisionId: 'runtime-revision-1',
  runtimeAuthority: 'production',
  runtimeRevisionDigest: 'sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
  agentPlanDigest: 'sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
  triggerId: 'conversation-entry',
  triggerKind: 'conversation',
  runtimeSessionId: 'runtime-session-1',
  conversationId: 'installation:installation-1',
  status: 'succeeded',
  deadline: '2026-07-30T08:10:00Z',
  failureCode: '',
  attemptCount: 1,
  maxAttempts: 3,
  version: 3,
  createdAt: '2026-07-30T08:00:00Z',
  updatedAt: '2026-07-30T08:00:02Z'
};

const executionResult: AgentExecutionResultView = {
  executionId: 'execution-1',
  payload: { answer: '执行完成' }
};

const chatSurface: ResolvedExperienceSurface = {
  id: 'chat',
  kind: 'chat',
  title: '对话',
  serviceName: '',
  servicePath: '/',
  presentation: 'chat_panel'
};

const hookState = vi.hoisted(() => ({
  execution: undefined as AgentExecutionView | undefined,
  result: undefined as AgentExecutionResultView | undefined,
  plugins: undefined as ExecutionPluginCatalogView | undefined,
  revisePlugins: vi.fn(),
  trigger: vi.fn(),
  cancel: vi.fn()
}));

vi.mock('@keeco/shared/hooks', () => ({
  useTriggerAgentExecution: () => ({
    mutateAsync: hookState.trigger,
    data: undefined,
    error: null,
    isPending: false
  }),
  useAgentExecution: () => ({
    data: hookState.execution,
    error: null,
    refetch: vi.fn()
  }),
  useAgentExecutionResult: () => ({
    data: hookState.result,
    error: null,
    isLoading: false,
    refetch: vi.fn()
  }),
  useAgentExecutionPlugins: () => ({
    data: hookState.plugins,
    error: null
  }),
  useCancelAgentExecution: () => ({
    mutateAsync: hookState.cancel,
    error: null,
    isPending: false
  }),
  useReviseAgentExecutionPlugins: () => ({
    mutateAsync: hookState.revisePlugins,
    error: null,
    isPending: false
  })
}));
vi.mock('@keeco/shared/pluginUI/sessionExecutions', () => ({
  SessionExecutions: {
    useTriggerAgentExecution: () => ({
      mutateAsync: hookState.trigger,
      data: undefined,
      error: null,
      isPending: false
    }),
    useAgentExecution: () => ({
      data: hookState.execution,
      error: null,
      refetch: vi.fn()
    }),
    useAgentExecutionResult: () => ({
      data: hookState.result,
      error: null,
      isLoading: false,
      refetch: vi.fn()
    }),
    useAgentExecutionPlugins: () => ({
      data: hookState.plugins,
      error: null
    }),
    useCancelAgentExecution: () => ({
      mutateAsync: hookState.cancel,
      error: null,
      isPending: false
    }),
    useReviseAgentExecutionPlugins: () => ({
      mutateAsync: hookState.revisePlugins,
      error: null,
      isPending: false
    })
  }
}));

import { PlatformAgentRuntime } from './PlatformAgentRuntime';

describe('PlatformAgentRuntime', () => {
  afterEach(() => {
    cleanup();
    hookState.execution = undefined;
    hookState.result = undefined;
    hookState.plugins = undefined;
    hookState.revisePlugins.mockReset();
    hookState.trigger.mockReset();
    hookState.cancel.mockReset();
  });

  it('shows product language for the exact execution plugin plan', () => {
    hookState.execution = { ...succeededExecution, status: 'waiting' };
    hookState.plugins = {
      revision: 2,
      revisionToken: 'opaque-revision-token',
      items: [
        {
          id: 'customer-search',
          contract: 'harness.tool.v1',
          category: 'tool',
          name: '客户资料',
          summary: '查找已授权的客户资料',
          providerName: '企业数据',
          availability: 'ready',
          configurationRequired: false,
          configurationStatus: 'not_required',
          selectable: true,
          removable: false,
          abilities: [
            {
              id: 'search',
              kind: 'tool',
              effect: 'read',
              pendingTitle: '正在查找客户资料',
              succeededTitle: '已找到客户资料'
            }
          ],
          surfaces: ['table']
        }
      ],
      availableItems: [
        {
          id: 'weekly-digest',
          contract: 'harness.skill.v1',
          category: 'skill',
          name: '周报整理',
          summary: '读取已发布的周报整理说明',
          providerName: '技能库',
          availability: 'ready',
          configurationRequired: false,
          configurationStatus: 'not_required',
          selectable: true,
          removable: false,
          abilities: [{ id: 'load', kind: 'context' }],
          surfaces: []
        }
      ]
    };
    render(
      <PlatformAgentRuntime
        title="测试智能体"
        runtimeRevisionId="runtime-revision-1"
        runtimeRevisionDigest="sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
        runtimeSessionId="runtime-session-1"
        triggerId="conversation-entry"
        triggerKind="conversation"
        surface={chatSurface}
      />
    );

    expect(screen.getByText('本次运行的插件')).toBeTruthy();
    expect(screen.getByText('客户资料')).toBeTruthy();
    expect(screen.getByText('已找到客户资料')).toBeTruthy();
    expect(screen.getByText('可用')).toBeTruthy();
    expect(screen.getByText('待接入插件')).toBeTruthy();
    expect(screen.getByRole('button', { name: '用于当前任务' })).toBeTruthy();
    expect(screen.queryByText('provider.mcp.v1')).toBeNull();
    expect(screen.queryByText(/harness\.(tool|skill)\.v1/)).toBeNull();
    expect(screen.getByText('工具')).toBeTruthy();
    expect(screen.getByText('技能')).toBeTruthy();
    expect(screen.getByRole('status').textContent).toBe('正在等待关联工作完成');
  });

  it('replaces a removable plugin atomically at a collaboration pause', async () => {
    hookState.execution = { ...succeededExecution, status: 'waiting' };
    hookState.revisePlugins.mockResolvedValue({});
    hookState.plugins = {
      revision: 7,
      revisionToken: 'opaque-revision-token',
      items: [
        {
          id: 'customer-search',
          contract: 'harness.tool.v1',
          category: 'tool',
          name: '客户资料',
          summary: '查找客户资料',
          providerName: '企业数据',
          availability: 'ready',
          configurationRequired: false,
          configurationStatus: 'not_required',
          selectable: true,
          removable: true,
          abilities: [{ id: 'search', kind: 'tool' }],
          surfaces: []
        }
      ],
      availableItems: [
        {
          id: 'customer-search-plus',
          contract: 'harness.tool.v1',
          category: 'tool',
          name: '客户资料增强版',
          summary: '查找并核对客户资料',
          providerName: '企业数据',
          availability: 'ready',
          configurationRequired: false,
          configurationStatus: 'not_required',
          selectable: true,
          removable: false,
          abilities: [{ id: 'search', kind: 'tool' }],
          surfaces: []
        }
      ]
    };
    render(
      <PlatformAgentRuntime
        title="测试智能体"
        runtimeRevisionId="runtime-revision-1"
        runtimeRevisionDigest="sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
        runtimeSessionId="runtime-session-1"
        triggerId="conversation-entry"
        triggerKind="conversation"
        surface={chatSurface}
      />
    );

    const replacementSelect = screen.getByRole('combobox', { name: '替换客户资料' });
    await selectOption(replacementSelect, '客户资料增强版');

    await waitFor(() =>
      expect(hookState.revisePlugins).toHaveBeenCalledWith({
        executionId: 'execution-1',
        expectedRevision: 7,
        revisionToken: 'opaque-revision-token',
        attachPluginIds: ['customer-search-plus'],
        detachPluginIds: ['customer-search']
      })
    );
    expect(screen.getByRole('button', { name: '拔下客户资料' })).toBeTruthy();
  });

  it('shows an attached plugin whose runtime service is unavailable', () => {
    hookState.execution = { ...succeededExecution, status: 'waiting' };
    hookState.plugins = {
      revision: 2,
      revisionToken: 'opaque-revision-token',
      items: [
        {
          id: 'customer-search',
          contract: 'harness.tool.v1',
          category: 'tool',
          name: '客户资料',
          summary: '查找已授权的客户资料',
          providerName: '企业数据',
          availability: 'unavailable',
          configurationRequired: true,
          configurationStatus: 'unconfigured',
          selectable: false,
          statusDetail: '该插件当前缺少可用的运行服务，请联系管理员完成配置。',
          removable: false,
          abilities: [{ id: 'search', kind: 'tool', effect: 'read' }],
          surfaces: []
        }
      ],
      availableItems: []
    };
    render(
      <PlatformAgentRuntime
        title="测试智能体"
        runtimeRevisionId="runtime-revision-1"
        runtimeRevisionDigest="sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
        runtimeSessionId="runtime-session-1"
        triggerId="conversation-entry"
        triggerKind="conversation"
        surface={chatSurface}
      />
    );

    expect(screen.getByText('未配置')).toBeTruthy();
    expect(screen.getByText('该插件当前缺少可用的运行服务，请联系管理员完成配置。')).toBeTruthy();
  });

  it('keeps unavailable future actions out of completed executions', () => {
    hookState.execution = succeededExecution;
    hookState.plugins = {
      revision: 2,
      revisionToken: 'opaque-revision-token',
      items: [],
      availableItems: [
        {
          id: 'weekly-digest',
          contract: 'harness.skill.v1',
          category: 'skill',
          name: '周报整理',
          summary: '读取已发布的周报整理说明',
          providerName: '技能库',
          availability: 'ready',
          configurationRequired: false,
          configurationStatus: 'not_required',
          selectable: true,
          removable: false,
          abilities: [{ id: 'load', kind: 'context' }],
          surfaces: []
        }
      ]
    };
    render(
      <PlatformAgentRuntime
        title="测试智能体"
        runtimeRevisionId="runtime-revision-1"
        runtimeRevisionDigest="sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
        runtimeSessionId="runtime-session-1"
        triggerId="conversation-entry"
        triggerKind="conversation"
        surface={chatSurface}
      />
    );

    expect(screen.queryByText('待接入插件')).toBeNull();
    expect(screen.queryByRole('button', { name: '当前状态不可接入' })).toBeNull();
  });

  it('explains unavailable plugins without offering a broken attachment', () => {
    hookState.execution = { ...succeededExecution, status: 'waiting' };
    hookState.plugins = {
      revision: 2,
      revisionToken: 'opaque-revision-token',
      items: [],
      availableItems: [
        {
          id: 'enterprise-hook',
          contract: 'harness.tool.v1',
          category: 'tool',
          name: '企业策略检查',
          summary: '在调用前执行策略检查',
          providerName: '扩展中心',
          availability: 'unavailable',
          configurationRequired: true,
          configurationStatus: 'unconfigured',
          selectable: false,
          statusDetail: '该插件需要管理员完成运行服务配置后才能接入。',
          removable: false,
          abilities: [{ id: 'before_tool', kind: 'event' }],
          surfaces: []
        }
      ]
    };
    render(
      <PlatformAgentRuntime
        title="测试智能体"
        runtimeRevisionId="runtime-revision-1"
        runtimeRevisionDigest="sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
        runtimeSessionId="runtime-session-1"
        triggerId="conversation-entry"
        triggerKind="conversation"
        surface={chatSurface}
      />
    );

    expect(screen.getByText('企业策略检查')).toBeTruthy();
    expect(screen.getByText('该插件需要管理员完成运行服务配置后才能接入。')).toBeTruthy();
    expect(
      (screen.getByRole('button', { name: '未配置 · 不可用' }) as HTMLButtonElement).disabled
    ).toBe(true);
  });

  it('renders the decrypted terminal workflow result after execution succeeds', () => {
    hookState.execution = succeededExecution;
    hookState.result = executionResult;
    render(
      <PlatformAgentRuntime
        title="测试智能体"
        runtimeRevisionId="runtime-revision-1"
        runtimeRevisionDigest="sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
        runtimeSessionId="runtime-session-1"
        triggerId="conversation-entry"
        triggerKind="conversation"
        surface={chatSurface}
      />
    );

    expect(screen.getByText('执行成功')).toBeTruthy();
    expect(screen.getByText('执行结果')).toBeTruthy();
    expect(screen.getByText('执行完成')).toBeTruthy();
  });

  it('links the saved report artifacts a terminal execution returned', () => {
    hookState.execution = succeededExecution;
    hookState.result = {
      ...executionResult,
      reports: [
        {
          artifactId: 'report-1',
          title: '周报',
          previewUrl: '/api/v1/reports/report-1/preview',
          downloadUrl: '/api/v1/reports/report-1/download'
        }
      ]
    };
    render(
      <PlatformAgentRuntime
        title="测试智能体"
        runtimeRevisionId="runtime-revision-1"
        runtimeRevisionDigest="sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
        runtimeSessionId="runtime-session-1"
        triggerId="conversation-entry"
        triggerKind="conversation"
        surface={chatSurface}
      />
    );

    // The result view carries saved report artifacts; the runtime page renders the
    // payload but must not drop the reports the automation result already shows.
    expect(screen.getByText('周报')).toBeTruthy();
    expect(screen.getByRole('link', { name: '下载报告' }).getAttribute('href')).toBe(
      '/api/v1/reports/report-1/download'
    );
  });

  it('renders dead letters as terminal failures instead of an in-progress execution', () => {
    hookState.execution = {
      ...succeededExecution,
      id: 'execution-dead-letter',
      status: 'dead_letter',
      failureCode: 'budget_exhausted'
    };
    render(
      <PlatformAgentRuntime
        title="测试智能体"
        runtimeRevisionId="runtime-revision-1"
        runtimeRevisionDigest="sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
        runtimeSessionId="runtime-session-1"
        triggerId="conversation-entry"
        triggerKind="conversation"
        surface={chatSurface}
      />
    );

    expect(screen.getByText('执行未完成')).toBeTruthy();
    // The failure code is a ledger enum; the status line names the reason.
    expect(screen.getByText('本次执行已达到预算上限。')).toBeTruthy();
    expect(screen.queryByText('budget_exhausted')).toBeNull();
    expect(screen.queryByText('执行中')).toBeNull();
  });
});

it('submits through the shared bottom composer and retains cancellation confirmation', async () => {
  const { PlatformAgentRuntime } = await import('./PlatformAgentRuntime');
  hookState.trigger.mockResolvedValue({ ...succeededExecution, status: 'running' });
  const props = {
    title: '对话',
    runtimeRevisionId: 'revision',
    runtimeRevisionDigest: 'digest',
    runtimeSessionId: 'session',
    triggerId: 'trigger',
    triggerKind: 'conversation' as const,
    surface: chatSurface
  };
  const { container, rerender } = render(<PlatformAgentRuntime {...props} />);
  const input = screen.getByRole('textbox', { name: '智能体输入' });
  expect(input.closest('.agent-conversation-layout__composer')).toBeTruthy();
  expect(container.querySelector('.agent-conversation-layout__content textarea')).toBeNull();
  fireEvent.change(input, { target: { value: '处理测试问题' } });
  fireEvent.click(screen.getByRole('button', { name: '运行智能体' }));
  await waitFor(() => expect(hookState.trigger).toHaveBeenCalledOnce());
  expect(hookState.trigger.mock.calls[0]?.[0]).toMatchObject({
    runtimeSessionId: 'session',
    triggerId: 'trigger',
    kind: 'conversation',
    payload: { question: '处理测试问题' }
  });
  hookState.execution = { ...succeededExecution, status: 'running' };
  rerender(<PlatformAgentRuntime {...props} />);
  fireEvent.click(screen.getByRole('button', { name: '取消执行' }));
  expect(hookState.cancel).not.toHaveBeenCalled();
  expect(await screen.findByRole('dialog')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: '确认' }));
  await waitFor(() => expect(hookState.cancel).toHaveBeenCalledOnce());
});
