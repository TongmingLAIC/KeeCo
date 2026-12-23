import { renderWithApplicationUI } from '../test/applicationUI';
const render = renderWithApplicationUI(['keeco.automation']);
import { selectOption } from '../../shared/test/selectOption';
import { App as AntdApp } from 'antd';
import { cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import { MOBILE_FORM_QUERY } from '@keeco/shared/hooks/useMobileForm';
import AutomationPage from '../../../../packages/plugins/src/modules/automation/client/AutomationRoute';
import { AutomationEditorPage } from '@keeco/plugins/automation/client/AutomationEditorPage';
import { keeAttentionPrompt } from '@keeco/plugins/kee/skills/attention';
import attentionSkill from '../../../../packages/plugins/src/modules/kee/skills/attention/SKILL.md?raw';
import { fromAutomationTaskWire } from '@keeco/plugins/automation/client/automationTaskModel';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { PageErrorBoundary } from '@keeco/components/basic/PageErrorBoundary';
import type {
  AutomationEnablementRequest,
  AutomationTask,
  AutomationRun,
  AutomationTaskRequest
} from '@keeco/plugins/automation/client/api';

// The page reads and writes automation tasks through the platform API. The
// hook module is mocked with an in-memory tenant so the assertions describe
// what the page sent, not how a store happens to be shaped.
const tenant = {
  mobile: false,
  resources: [] as import('@keeco/automation/contracts').AutomationResourceChoice[],
  tasks: [] as AutomationTask[],
  runs: [] as AutomationRun[],
  tasksLoading: false,
  runsLoading: false,
  created: [] as AutomationTaskRequest[],
  updated: [] as { id: string; body: AutomationTaskRequest }[],
  enablement: [] as AutomationEnablementRequest[],
  enablementFailure: undefined as unknown,
  deleted: [] as string[]
};

const peerDirectory = vi.hoisted(() => vi.fn());
vi.mock('@keeco/plugins/connections/client/usePeerSessionDirectory', () => ({
  usePeerSessionDirectory: peerDirectory
}));
const refetchTasks = vi.fn();
const projectId = '01942255-7ab1-7112-8d38-8fbdb6c46512';
vi.mock('@keeco/shared/auth', () => ({
  useAuth: () => ({ user: { accountId: 'owner', tenantId: 'tenant-1' } })
}));
vi.mock('@keeco/plugins/projects/client/projectApi', () => ({
  listProjects: async () => ({
    projects: [{ id: projectId, name: '工程项目', lifecycle: 'active' }]
  })
}));

vi.mock('@keeco/shared/hooks', () => ({
  useAgentCatalog: () => ({
    data: [{ id: 'agent-existing', name: '验收执行智能体', status: 'enabled' }],
    isLoading: false
  }),
  useSelfModels: () => ({ data: [], isLoading: false }),
  useAutomationTask: (id?: string) => ({
    data: tenant.tasks.find((task) => task.id === id),
    isLoading: false,
    error: null,
    refetch: refetchTasks
  }),
  useAutomationTasks: () => ({ data: tenant.tasks, isLoading: false, refetch: refetchTasks }),
  useAutomationRuns: () => ({ data: tenant.runs, isLoading: false }),
  useAgentExecutionResult: (executionId: string) => ({
    data: {
      executionId,
      payload: '{"answer":"来自实际运行的报告"}',
      reports: [
        {
          artifactId: 'report',
          title: '真实 HTML',
          previewUrl: '/api/v1/reports/report/preview',
          downloadUrl: '/api/v1/reports/report/download'
        }
      ]
    },
    isLoading: false,
    error: null,
    refetch: vi.fn()
  }),
  useCreateAutomationTask: () => ({
    mutateAsync: async (body: AutomationTaskRequest) => {
      tenant.created.push(body);
      const created: AutomationTask = {
        id: 'automation-created',
        tenantId: 'tenant-1',
        name: body.name,
        prompt: body.prompt,
        agentId: body.agentId,
        modelId: body.modelId ?? 'auto',
        permission: body.permission ?? 'request_approval',
        schedule: body.schedule,
        enabled: body.enabled ?? true,
        source: body.source ?? 'manual',
        createdAt: '2026-11-12T02:00:00.000Z',
        updatedAt: '2026-11-12T02:00:00.000Z',
        nextDueAt: '2026-11-13T01:00:00.000Z'
      };
      tenant.tasks.push(created);
      return created;
    }
  }),
  useUpdateAutomationTask: () => ({
    mutateAsync: async (variables: { id: string; body: AutomationTaskRequest }) => {
      tenant.updated.push(variables);
      return variables.body;
    }
  }),
  useSetAutomationTaskEnabled: () => ({
    mutateAsync: async (variables: AutomationEnablementRequest) => {
      // Record the attempt even when it fails so assertions can describe
      // exactly what the page sent.
      tenant.enablement.push(variables);
      if (tenant.enablementFailure !== undefined) {
        throw tenant.enablementFailure;
      }
      return variables;
    }
  }),
  useDeleteAutomationTask: () => ({
    mutateAsync: async (id: string) => {
      tenant.deleted.push(id);
      return { deleted: true, id };
    }
  })
}));
vi.mock('@keeco/plugins/agents/client/hooks/catalog', () => ({
  useAgentCatalog: () => ({
    data: [{ id: 'agent-existing', name: '验收执行智能体', status: 'enabled' }],
    isLoading: false
  }),
  useSelfModels: () => ({ data: [], isLoading: false }),
  useAutomationTask: (id?: string) => ({
    data: tenant.tasks.find((task) => task.id === id),
    isLoading: false,
    error: null,
    refetch: refetchTasks
  }),
  useAutomationTasks: () => ({ data: tenant.tasks, isLoading: false, refetch: refetchTasks }),
  useAutomationRuns: () => ({ data: tenant.runs, isLoading: false }),
  useAgentExecutionResult: (executionId: string) => ({
    data: {
      executionId,
      payload: '{"answer":"来自实际运行的报告"}',
      reports: [
        {
          artifactId: 'report',
          title: '真实 HTML',
          previewUrl: '/api/v1/reports/report/preview',
          downloadUrl: '/api/v1/reports/report/download'
        }
      ]
    },
    isLoading: false,
    error: null,
    refetch: vi.fn()
  }),
  useCreateAutomationTask: () => ({
    mutateAsync: async (body: AutomationTaskRequest) => {
      tenant.created.push(body);
      const created: AutomationTask = {
        id: 'automation-created',
        tenantId: 'tenant-1',
        name: body.name,
        prompt: body.prompt,
        agentId: body.agentId,
        modelId: body.modelId ?? 'auto',
        permission: body.permission ?? 'request_approval',
        schedule: body.schedule,
        enabled: body.enabled ?? true,
        source: body.source ?? 'manual',
        createdAt: '2026-11-12T02:00:00.000Z',
        updatedAt: '2026-11-12T02:00:00.000Z',
        nextDueAt: '2026-11-13T01:00:00.000Z'
      };
      tenant.tasks.push(created);
      return created;
    }
  }),
  useUpdateAutomationTask: () => ({
    mutateAsync: async (variables: { id: string; body: AutomationTaskRequest }) => {
      tenant.updated.push(variables);
      return variables.body;
    }
  }),
  useSetAutomationTaskEnabled: () => ({
    mutateAsync: async (variables: AutomationEnablementRequest) => {
      // Record the attempt even when it fails so assertions can describe
      // exactly what the page sent.
      tenant.enablement.push(variables);
      if (tenant.enablementFailure !== undefined) {
        throw tenant.enablementFailure;
      }
      return variables;
    }
  }),
  useDeleteAutomationTask: () => ({
    mutateAsync: async (id: string) => {
      tenant.deleted.push(id);
      return { deleted: true, id };
    }
  })
}));
vi.mock('@keeco/plugins/sessions/client/hooks/executions', () => ({
  useAgentCatalog: () => ({
    data: [{ id: 'agent-existing', name: '验收执行智能体', status: 'enabled' }],
    isLoading: false
  }),
  useSelfModels: () => ({ data: [], isLoading: false }),
  useAutomationTask: (id?: string) => ({
    data: tenant.tasks.find((task) => task.id === id),
    isLoading: false,
    error: null,
    refetch: refetchTasks
  }),
  useAutomationTasks: () => ({ data: tenant.tasks, isLoading: false, refetch: refetchTasks }),
  useAutomationRuns: () => ({ data: tenant.runs, isLoading: false }),
  useAgentExecutionResult: (executionId: string) => ({
    data: {
      executionId,
      payload: '{"answer":"来自实际运行的报告"}',
      reports: [
        {
          artifactId: 'report',
          title: '真实 HTML',
          previewUrl: '/api/v1/reports/report/preview',
          downloadUrl: '/api/v1/reports/report/download'
        }
      ]
    },
    isLoading: false,
    error: null,
    refetch: vi.fn()
  }),
  useCreateAutomationTask: () => ({
    mutateAsync: async (body: AutomationTaskRequest) => {
      tenant.created.push(body);
      const created: AutomationTask = {
        id: 'automation-created',
        tenantId: 'tenant-1',
        name: body.name,
        prompt: body.prompt,
        agentId: body.agentId,
        modelId: body.modelId ?? 'auto',
        permission: body.permission ?? 'request_approval',
        schedule: body.schedule,
        enabled: body.enabled ?? true,
        source: body.source ?? 'manual',
        createdAt: '2026-11-12T02:00:00.000Z',
        updatedAt: '2026-11-12T02:00:00.000Z',
        nextDueAt: '2026-11-13T01:00:00.000Z'
      };
      tenant.tasks.push(created);
      return created;
    }
  }),
  useUpdateAutomationTask: () => ({
    mutateAsync: async (variables: { id: string; body: AutomationTaskRequest }) => {
      tenant.updated.push(variables);
      return variables.body;
    }
  }),
  useSetAutomationTaskEnabled: () => ({
    mutateAsync: async (variables: AutomationEnablementRequest) => {
      // Record the attempt even when it fails so assertions can describe
      // exactly what the page sent.
      tenant.enablement.push(variables);
      if (tenant.enablementFailure !== undefined) {
        throw tenant.enablementFailure;
      }
      return variables;
    }
  }),
  useDeleteAutomationTask: () => ({
    mutateAsync: async (id: string) => {
      tenant.deleted.push(id);
      return { deleted: true, id };
    }
  })
}));
vi.mock('@keeco/plugins/automation/client/hooks', () => ({
  useAutomationResourceChoices: () => ({
    data: tenant.resources,
    isError: false,
    refetch: vi.fn()
  }),
  useAgentCatalog: () => ({
    data: [{ id: 'agent-existing', name: '验收执行智能体', status: 'enabled' }],
    isLoading: false
  }),
  useSelfModels: () => ({ data: [], isLoading: false }),
  useAutomationTask: (id?: string) => ({
    data: tenant.tasks.find((task) => task.id === id),
    isLoading: false,
    error: null,
    refetch: refetchTasks
  }),
  useAutomationTasks: () => ({
    data: tenant.tasksLoading ? undefined : tenant.tasks,
    isLoading: tenant.tasksLoading,
    refetch: refetchTasks
  }),
  useAutomationRuns: () => ({
    data: tenant.runsLoading ? undefined : tenant.runs,
    isLoading: tenant.runsLoading
  }),
  useAgentExecutionResult: (executionId: string) => ({
    data: {
      executionId,
      payload: '{"answer":"来自实际运行的报告"}',
      reports: [
        {
          artifactId: 'report',
          title: '真实 HTML',
          previewUrl: '/api/v1/reports/report/preview',
          downloadUrl: '/api/v1/reports/report/download'
        }
      ]
    },
    isLoading: false,
    error: null,
    refetch: vi.fn()
  }),
  useCreateAutomationTask: () => ({
    mutateAsync: async (body: AutomationTaskRequest) => {
      tenant.created.push(body);
      const created: AutomationTask = {
        id: 'automation-created',
        tenantId: 'tenant-1',
        name: body.name,
        prompt: body.prompt,
        agentId: body.agentId,
        modelId: body.modelId ?? 'auto',
        permission: body.permission ?? 'request_approval',
        schedule: body.schedule,
        enabled: body.enabled ?? true,
        source: body.source ?? 'manual',
        createdAt: '2026-11-12T02:00:00.000Z',
        updatedAt: '2026-11-12T02:00:00.000Z',
        nextDueAt: '2026-11-13T01:00:00.000Z'
      };
      tenant.tasks.push(created);
      return created;
    }
  }),
  useUpdateAutomationTask: () => ({
    mutateAsync: async (variables: { id: string; body: AutomationTaskRequest }) => {
      tenant.updated.push(variables);
      return variables.body;
    }
  }),
  useSetAutomationTaskEnabled: () => ({
    mutateAsync: async (variables: AutomationEnablementRequest) => {
      // Record the attempt even when it fails so assertions can describe
      // exactly what the page sent.
      tenant.enablement.push(variables);
      if (tenant.enablementFailure !== undefined) {
        throw tenant.enablementFailure;
      }
      return variables;
    }
  }),
  useDeleteAutomationTask: () => ({
    mutateAsync: async (id: string) => {
      tenant.deleted.push(id);
      return { deleted: true, id };
    }
  })
}));
vi.mock('@keeco/plugins/automation/client/api', () => ({
  useAgentCatalog: () => ({
    data: [{ id: 'agent-existing', name: '验收执行智能体', status: 'enabled' }],
    isLoading: false
  }),
  useSelfModels: () => ({ data: [], isLoading: false }),
  useAutomationTask: (id?: string) => ({
    data: tenant.tasks.find((task) => task.id === id),
    isLoading: false,
    error: null,
    refetch: refetchTasks
  }),
  useAutomationTasks: () => ({ data: tenant.tasks, isLoading: false, refetch: refetchTasks }),
  useAutomationRuns: () => ({ data: tenant.runs, isLoading: false }),
  useAgentExecutionResult: (executionId: string) => ({
    data: {
      executionId,
      payload: '{"answer":"来自实际运行的报告"}',
      reports: [
        {
          artifactId: 'report',
          title: '真实 HTML',
          previewUrl: '/api/v1/reports/report/preview',
          downloadUrl: '/api/v1/reports/report/download'
        }
      ]
    },
    isLoading: false,
    error: null,
    refetch: vi.fn()
  }),
  useCreateAutomationTask: () => ({
    mutateAsync: async (body: AutomationTaskRequest) => {
      tenant.created.push(body);
      const created: AutomationTask = {
        id: 'automation-created',
        tenantId: 'tenant-1',
        name: body.name,
        prompt: body.prompt,
        agentId: body.agentId,
        modelId: body.modelId ?? 'auto',
        permission: body.permission ?? 'request_approval',
        schedule: body.schedule,
        enabled: body.enabled ?? true,
        source: body.source ?? 'manual',
        createdAt: '2026-11-12T02:00:00.000Z',
        updatedAt: '2026-11-12T02:00:00.000Z',
        nextDueAt: '2026-11-13T01:00:00.000Z'
      };
      tenant.tasks.push(created);
      return created;
    }
  }),
  useUpdateAutomationTask: () => ({
    mutateAsync: async (variables: { id: string; body: AutomationTaskRequest }) => {
      tenant.updated.push(variables);
      return variables.body;
    }
  }),
  useSetAutomationTaskEnabled: () => ({
    mutateAsync: async (variables: AutomationEnablementRequest) => {
      // Record the attempt even when it fails so assertions can describe
      // exactly what the page sent.
      tenant.enablement.push(variables);
      if (tenant.enablementFailure !== undefined) {
        throw tenant.enablementFailure;
      }
      return variables;
    }
  }),
  useDeleteAutomationTask: () => ({
    mutateAsync: async (id: string) => {
      tenant.deleted.push(id);
      return { deleted: true, id };
    }
  })
}));

function LocationProbe() {
  const location = useLocation();
  const initialPrompt = (location.state as { initialPrompt?: string } | null)?.initialPrompt;
  return (
    <output data-testid="location">
      {location.pathname}
      {location.search}
      {initialPrompt ? `|${initialPrompt}` : ''}
      {location.state?.sessionReturnTo ? `|return:${location.state.sessionReturnTo}` : ''}
    </output>
  );
}

function AutomationRoutes() {
  const { key } = useLocation();
  return (
    <PageErrorBoundary resetKey={key}>
      <Routes>
        <Route path="/automations" element={<AutomationPage />} />
        <Route path="/automations/new" element={<AutomationPage />} />
        <Route path="/automations/edit" element={<AutomationPage />} />
        <Route path="/automations/:taskId" element={<AutomationPage />} />
        <Route path="/notifications" element={<LocationProbe />} />
        <Route path="/" element={<LocationProbe />} />
        <Route path="/session/:id" element={<LocationProbe />} />
      </Routes>
    </PageErrorBoundary>
  );
}

async function renderAutomation(initialEntry = '/automations') {
  const rendered = render(
    <QueryClientProvider
      client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
    >
      <AntdApp>
        <MemoryRouter initialEntries={[initialEntry]}>
          <AutomationRoutes />
        </MemoryRouter>
      </AntdApp>
    </QueryClientProvider>
  );
  await waitFor(() => expect(rendered.container.querySelector('.automation-page')).not.toBeNull(), {
    timeout: 5000
  });
  return rendered;
}

function task(overrides: Partial<AutomationTask> = {}): AutomationTask {
  return {
    id: 'automation-daily',
    tenantId: 'tenant-1',
    name: '每日简报',
    prompt: '整理今日工作重点与风险。',
    agentId: 'agent-existing',
    modelId: 'auto',
    permission: 'auto_approve',
    schedule: { kind: 'daily', time: '09:00', weekdays: [1, 2, 3, 4, 5], timezone: 'UTC' },
    enabled: true,
    source: 'manual',
    createdAt: '2026-08-23T01:00:00.000Z',
    updatedAt: '2026-08-23T01:00:00.000Z',
    ...overrides
  };
}

describe('AutomationPage interactions', () => {
  beforeEach(() => {
    tenant.mobile = false;
    tenant.tasks = [];
    tenant.resources = [];
    tenant.runs = [];
    tenant.tasksLoading = false;
    tenant.runsLoading = false;
    tenant.created = [];
    tenant.updated = [];
    tenant.enablement = [];
    tenant.enablementFailure = undefined;
    tenant.deleted = [];
    refetchTasks.mockClear();
    vi.stubGlobal(
      'matchMedia',
      vi.fn().mockImplementation((query: string) => ({
        matches: tenant.mobile && query === MOBILE_FORM_QUERY,
        media: query,
        onchange: null,
        addListener: vi.fn(),
        removeListener: vi.fn(),
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        dispatchEvent: vi.fn()
      }))
    );
    vi.stubGlobal(
      'ResizeObserver',
      class ResizeObserverMock {
        observe() {}
        unobserve() {}
        disconnect() {}
      }
    );
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it('opens only authorized live device sessions on a native task link', async () => {
    tenant.mobile = true;
    const bridge = vi.fn();
    vi.stubGlobal('__keecoNativeBridge', { request: bridge });
    const session = {
      id: 'session-one',
      title: '共享的周报',
      grantId: 'granted',
      pairingId: 'specific',
      actions: ['read'],
      liveRun: { status: 'waiting' }
    };
    const group = {
      deviceId: 'computer',
      label: '工作电脑',
      state: 'available',
      sessionsState: 'ready',
      pairingId: 'pair',
      sessions: [session, { ...session, id: 'closed', title: '未授权', actions: [] }]
    };
    peerDirectory.mockReturnValue({
      enabled: true,
      isSuccess: true,
      data: {
        groups: [
          group,
          {
            ...group,
            deviceId: 'other',
            state: 'blocked',
            label: '失效电脑',
            sessions: [{ ...session, id: 'removed', title: '已撤销' }]
          }
        ]
      }
    });
    render(
      <MemoryRouter initialEntries={['/automations/task?runId=run']}>
        <AutomationRoutes />
      </MemoryRouter>
    );
    expect(screen.getByText('当前设备尚未接入自动化任务')).toBeTruthy();
    expect(screen.queryByText('未授权')).toBeNull();
    expect(screen.queryByText('已撤销')).toBeNull();
    expect(screen.getByRole('link', { name: /失效电脑/ }).getAttribute('href')).toBe(
      '/profile/devices?peer=pair'
    );
    fireEvent.click(screen.getByRole('link', { name: /共享的周报.*等待处理/ }));
    expect(screen.getByTestId('location').textContent).toBe(
      '/session/session-one?device=computer&pairing=specific&grant=granted|return:/automations/task?runId=run'
    );
    expect(bridge).not.toHaveBeenCalled();
  });

  it('opens pending runs from the mobile task tabs and preserves the session return path', async () => {
    tenant.mobile = true;
    tenant.tasks = [task()];
    tenant.runs = [
      {
        id: 'pending',
        taskId: 'automation-daily',
        tenantId: 'tenant-1',
        taskName: '每日简报',
        status: 'running',
        scheduledAt: '2026-11-12T01:00:00Z',
        createdAt: '2026-11-12T01:00:00Z',
        sessionId: 'current',
        pendingInteraction: true
      }
    ];
    await renderAutomation();
    fireEvent.click(screen.getByRole('tab', { name: '运行记录' }));
    fireEvent.click(await screen.findByRole('link', { name: /待你处理/ }));
    fireEvent.click(await screen.findByRole('button', { name: '前往处理' }));
    expect((await screen.findByTestId('location')).textContent).toBe(
      '/session/current|return:/automations?tab=runs&runId=pending'
    );
  });

  it('requires confirmation and the displayed revision when pausing from a mobile task', async () => {
    tenant.mobile = true;
    tenant.tasks = [task({ version: 7, definitionDigest: 'sha256:mobile' })];
    await renderAutomation();
    fireEvent.click(screen.getByRole('button', { name: '管理任务' }));
    fireEvent.click(await screen.findByRole('button', { name: '暂停任务' }));
    const dialog = await screen.findByRole('dialog', { name: /暂停「每日简报」/ });
    expect(tenant.enablement).toHaveLength(0);
    fireEvent.click(within(dialog).getByRole('button', { name: '暂停任务' }));
    await waitFor(() =>
      expect(tenant.enablement[0]).toMatchObject({
        id: 'automation-daily',
        enabled: false,
        expectedVersion: 7,
        expectedDefinitionDigest: 'sha256:mobile'
      })
    );
  });

  it('keeps task tabs and filters available while the list is loading', async () => {
    tenant.tasksLoading = true;
    await renderAutomation('/automations?q=简报');

    expect(screen.getByRole('heading', { name: '自动化任务' })).toBeTruthy();
    expect(screen.getByRole<HTMLInputElement>('searchbox', { name: '搜索任务' }).value).toBe(
      '简报'
    );
    fireEvent.click(screen.getByRole('tab', { name: '已开启' }));
    expect(
      within(screen.getByRole('tabpanel', { name: '已开启' })).getByRole('heading', {
        name: '读取中'
      })
    ).toBeTruthy();
  });

  it('keeps task controls and navigation available while loading run history', async () => {
    tenant.tasks = [task()];
    tenant.runsLoading = true;
    await renderAutomation('/automations?filter=enabled&q=简报');

    fireEvent.click(screen.getByRole('link', { name: '每日简报' }));
    expect(screen.getByRole('heading', { name: '每日简报' })).toBeTruthy();
    const recent = within(screen.getByRole('region', { name: '最近运行' }));
    expect(recent.getByRole('heading', { name: '读取中' })).toBeTruthy();

    fireEvent.click(recent.getByRole('link', { name: '运行记录' }));
    expect(screen.getByRole('tab', { name: '运行记录', selected: true })).toBeTruthy();
    fireEvent.click(screen.getByRole('tab', { name: '已开启' }));
    expect(screen.getByRole('link', { name: '每日简报' })).toBeTruthy();
    expect(screen.getByRole<HTMLInputElement>('searchbox', { name: '搜索任务' }).value).toBe(
      '简报'
    );
  });

  it('shows the referenced plan in task details and preserves it while editing a schedule', async () => {
    const ref = { provider: 'knowledge-subscription', id: '019a0000-0000-7000-8000-000000000000' };
    tenant.resources = [{ name: '工程周报', ref }];
    tenant.tasks = [task({ agentId: '', resources: [ref] })];
    await renderAutomation('/automations/automation-daily');
    expect(await screen.findByText('工程周报')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '编辑' }));
    expect(await screen.findByRole('combobox', { name: '执行对象' })).toBeTruthy();
    expect(screen.getByText('工程周报')).toBeTruthy();
  });

  it('opens the current editor from the empty-state action', async () => {
    await renderAutomation();
    fireEvent.click(screen.getByRole('button', { name: '创建任务' }));
    expect(await screen.findByRole('region', { name: '创建任务内容' })).toBeTruthy();
    expect(screen.getByLabelText('任务名称')).toBeTruthy();
  });

  it('offers creation from the empty run history instead of the header', async () => {
    await renderAutomation('/automations?tab=runs');
    const create = screen.getByRole('button', { name: '创建任务' });
    expect(create.closest('.automation-empty-state')).toBeTruthy();
    expect(document.querySelector('.automation-header')?.textContent).not.toContain('创建任务');
    fireEvent.click(create);
    expect(await screen.findByRole('region', { name: '创建任务内容' })).toBeTruthy();
  });

  it('keeps creation in the header once run history exists', async () => {
    tenant.tasks = [task()];
    tenant.runs = [
      {
        id: 'run',
        tenantId: 'tenant-1',
        taskId: 'automation-daily',
        status: 'succeeded',
        scheduledAt: '2026-10-11T01:00:00Z',
        createdAt: '2026-10-11T01:00:00Z'
      }
    ];
    await renderAutomation('/automations?tab=runs');
    expect(screen.getByRole('link', { name: /查看运行：每日简报/ })).toBeTruthy();
    expect(
      screen.getByRole('button', { name: '创建任务' }).closest('.automation-header')
    ).toBeTruthy();
    expect(document.querySelector('.automation-empty-state')).toBeNull();
  });

  it.each([false, true])(
    'opens a completed native result without inventing a conversation ID, mobile %s',
    async (mobile) => {
      tenant.mobile = mobile;
      tenant.tasks = [task()];
      tenant.runs = [
        {
          id: 'run',
          tenantId: 'tenant-1',
          taskId: 'automation-daily',
          status: 'succeeded',
          scheduledAt: '2026-10-11T01:00:00Z',
          createdAt: '2026-10-11T01:00:00Z',
          startedAt: '2026-10-11T01:00:00Z',
          finishedAt: '2026-10-11T01:01:25Z',
          agentExecutionId: 'actual-execution'
        }
      ];
      await renderAutomation('/automations?tab=runs');
      fireEvent.click(
        screen.getByRole('link', { name: mobile ? /每日简报.*已完成/ : /查看运行：每日简报/ })
      );
      expect(await screen.findByText('来自实际运行的报告')).toBeTruthy();
      if (mobile) expect(screen.getByText('1 分 25 秒')).toBeTruthy();
      expect(screen.queryByRole('button', { name: '打开会话' })).toBeNull();
      expect(screen.getByRole('region', { name: '运行详情内容' }).textContent).toContain(
        '每日简报'
      );
      expect(screen.getByRole('link', { name: '真实 HTML' }).getAttribute('href')).toBe(
        '/api/v1/reports/report/preview'
      );
      expect(screen.getByRole('link', { name: '下载报告' }).getAttribute('href')).toBe(
        '/api/v1/reports/report/download'
      );
    }
  );

  it('opens the form directly and starts conversation creation from the form header', async () => {
    tenant.tasks = [task()];
    await renderAutomation();
    fireEvent.click(screen.getByRole('button', { name: '创建任务' }));
    expect(await screen.findByRole('heading', { name: '创建任务' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '对话创建' }));
    expect(screen.getByTestId('location').textContent).toBe(
      '/?purpose=automation|return:/automations/new'
    );
  });

  it('creates a task through the platform contract', async () => {
    const { container } = await renderAutomation('/automations/new');

    expect(screen.getByRole('region', { name: '创建任务内容' })).toBeTruthy();
    expect(container.querySelectorAll('form')).toHaveLength(1);
    fireEvent.change(screen.getByLabelText('任务名称'), {
      target: { value: '每日待办摘要' }
    });
    fireEvent.change(screen.getByLabelText('任务内容'), {
      target: { value: '每天整理优先级最高的待办事项。' }
    });
    await selectOption(screen.getByRole('combobox', { name: '所属项目' }), '工程项目');
    fireEvent.mouseDown(screen.getByRole('combobox', { name: '执行智能体' }));
    fireEvent.click((await screen.findAllByText('验收执行智能体')).at(-1)!);
    fireEvent.click(screen.getByRole('button', { name: '创建任务' }));

    await waitFor(() => {
      expect(tenant.created).toHaveLength(1);
    });
    const [created] = tenant.created;
    expect(created.name).toBe('每日待办摘要');
    expect(created.projectId).toBe(projectId);
    expect(created.permission).toBe('request_approval');
    expect(created.notifyOnCompletion).toBe(true);
    expect(created.schedule.kind).toBe('weekly');
    expect(created.schedule.weekdays).toEqual([1, 2, 3, 4, 5]);
    // A recurring schedule is meaningless without the zone it is read in.
    expect(created.schedule.timezone).toBeTruthy();
  });

  it('shows creation time and links a conversation task back to its source', async () => {
    const createdAt = '2026-11-12T02:00:00.000Z';
    tenant.tasks = [
      task(),
      task({
        id: 'from-chat',
        name: '会话提醒',
        source: 'conversation',
        createdAt,
        creationSession: { id: 'source-session', title: '安排工作提醒' }
      }),
      task({ id: 'old-chat-task', name: '早期提醒', source: 'conversation' })
    ];
    await renderAutomation('/automations?filter=enabled');

    expect(screen.getByRole('columnheader', { name: '创建时间' })).toBeTruthy();
    const row = screen.getByRole('link', { name: '会话提醒' }).closest('tr')!;
    expect(within(row).getByText(/对话内创建/)).toBeTruthy();
    expect(row.querySelector('td time')?.getAttribute('datetime')).toBe(createdAt);
    expect(row.querySelector('td time')?.textContent).toContain('11月12日');
    const older = screen.getByRole('link', { name: '早期提醒' }).closest('tr')!;
    expect(within(older).getByText(/来源会话不可用/)).toBeTruthy();
    expect(within(older).getAllByRole('link')).toHaveLength(1);
    expect(screen.getByText(/手动创建/)).toBeTruthy();

    fireEvent.click(within(row).getByRole('link', { name: '安排工作提醒' }));
    expect((await screen.findByTestId('location')).textContent).toBe(
      '/session/source-session|return:/automations?filter=enabled'
    );
  });

  it('filters paused tasks, opens their detail page and edits from there', async () => {
    tenant.tasks = [task(), task({ id: 'automation-weekly', name: '每周回顾', enabled: false })];
    await renderAutomation();

    const tabs = screen.getByRole('tablist', { name: '自动化任务' });
    expect(
      within(tabs)
        .getAllByRole('tab')
        .map((tab) => tab.textContent)
    ).toEqual(['全部任务', '已开启', '已暂停', '运行记录']);
    const all = within(tabs).getByRole('tab', { name: '全部任务', selected: true });
    fireEvent.keyDown(all, { key: 'End' });
    const runs = within(tabs).getByRole('tab', { name: '运行记录', selected: true });
    expect(document.activeElement).toBe(runs);
    expect(screen.getByRole('tabpanel', { name: '运行记录' }).textContent).toContain(
      '还没有运行记录'
    );
    fireEvent.keyDown(runs, { key: 'ArrowLeft' });
    expect(within(tabs).getByRole('tab', { name: '已暂停', selected: true })).toBe(
      document.activeElement
    );
    expect(screen.queryByRole('link', { name: '每日简报' })).toBeNull();
    expect(screen.getAllByRole('link', { name: '每周回顾' })).toHaveLength(1);

    fireEvent.click(screen.getAllByRole('link', { name: '每周回顾' })[0]);
    expect(await screen.findByRole('heading', { name: '每周回顾' })).toBeTruthy();
    expect(screen.getByText('整理今日工作重点与风险。')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: '编辑' }));
    expect(await screen.findByRole('region', { name: '编辑任务内容' })).toBeTruthy();
    fireEvent.change(screen.getByLabelText('任务名称'), {
      target: { value: '周五项目回顾' }
    });
    fireEvent.click(screen.getByRole('button', { name: '保存修改' }));

    await waitFor(() => {
      expect(tenant.updated).toHaveLength(1);
    });
    expect(tenant.updated[0].id).toBe('automation-weekly');
    expect(tenant.updated[0].body.name).toBe('周五项目回顾');
    expect(tenant.updated[0].body.schedule).toMatchObject({
      kind: 'weekly',
      time: '09:00',
      timezone: expect.any(String)
    });
  });

  it('renders the task detail page with trigger condition and recent runs', async () => {
    tenant.tasks = [task({ nextDueAt: new Date('2026-11-13T08:00:00').toISOString() })];
    tenant.runs = [
      {
        id: 'run-1',
        tenantId: 'tenant-1',
        taskId: 'automation-daily',
        taskName: '每日简报',
        status: 'succeeded',
        scheduledAt: '2026-11-12T01:00:00Z',
        createdAt: '2026-11-12T01:00:00Z',
        sessionId: 'session-1'
      }
    ];
    await renderAutomation('/automations/automation-daily');

    expect(await screen.findByRole('heading', { name: '每日简报' })).toBeTruthy();
    const detail = screen.getByRole('article', { name: '自动化任务详情' });
    expect(within(detail).getByText('已开启')).toBeTruthy();
    expect(screen.getByText('每周一至周五 09:00')).toBeTruthy();
    expect(screen.getByText(/UTC/)).toBeTruthy();
    expect(screen.getByText('验收执行智能体')).toBeTruthy();
    expect(screen.getByText('整理今日工作重点与风险。')).toBeTruthy();
    // 最近运行 shows the run and its session link.
    expect(screen.getByText('下次执行').nextElementSibling?.textContent).toContain('08:00');
    const recent = within(screen.getByRole('region', { name: '最近运行' }));
    expect(recent.getByRole('link', { name: '运行记录' }).getAttribute('href')).toBe(
      '/automations?tab=runs&taskId=automation-daily'
    );
    fireEvent.click(recent.getByRole('link', { name: /已完成/ }));
    expect(screen.getByRole('button', { name: '打开会话' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '返回' }));
    fireEvent.click(screen.getByRole('button', { name: '返回列表' }));
    expect(screen.getByRole('heading', { name: '自动化任务' })).toBeTruthy();
  });

  it('returns to notifications after reviewing a task run and its history', async () => {
    tenant.tasks = [task()];
    tenant.runs = [
      {
        id: 'run-1',
        tenantId: 'tenant-1',
        taskId: 'automation-daily',
        status: 'succeeded',
        scheduledAt: '2026-11-12T01:00:00Z',
        createdAt: '2026-11-12T01:00:00Z'
      }
    ];
    await renderAutomation('/automations/automation-daily?returnTo=%2Fnotifications');
    expect(screen.getByRole('button', { name: '返回通知' })).toBeTruthy();

    const recent = within(screen.getByRole('region', { name: '最近运行' }));
    fireEvent.click(recent.getByRole('link', { name: /已完成/ }));
    expect(screen.getByRole('heading', { name: '运行详情' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '返回' }));
    fireEvent.click(screen.getByRole('link', { name: '运行记录' }));
    fireEvent.click(screen.getByRole('button', { name: '返回通知' }));
    expect(screen.getByTestId('location').textContent).toBe('/notifications');
  });

  it('returns to notifications when the linked task is missing', async () => {
    await renderAutomation('/automations/automation-missing?returnTo=%2Fnotifications');
    const dialog = await screen.findByRole('dialog', { name: '找不到这个自动化任务' });
    fireEvent.click(within(dialog).getByRole('button', { name: '返回通知' }));
    expect(screen.getByTestId('location').textContent).toBe('/notifications');
  });

  it('pauses from the detail page through a designed confirmation', async () => {
    tenant.tasks = [task({ version: 5, definitionDigest: 'sha256:detail' })];
    await renderAutomation('/automations/automation-daily');

    fireEvent.click(screen.getByRole('button', { name: '暂停任务' }));
    const dialog = await screen.findByRole('dialog');
    expect(dialog.textContent).toContain('暂停「每日简报」？');
    expect(dialog.textContent).toContain('已有运行记录会保留');

    fireEvent.click(within(dialog).getByRole('button', { name: '暂停任务' }));
    await waitFor(() => {
      expect(tenant.enablement[0]).toMatchObject({
        id: 'automation-daily',
        enabled: false,
        expectedVersion: 5,
        expectedDefinitionDigest: 'sha256:detail'
      });
    });
  });

  it('restores a paused task from the detail page with the trigger restated', async () => {
    tenant.tasks = [
      task({ enabled: false, schedule: { ...task().schedule, timezone: 'Asia/Shanghai' } })
    ];
    await renderAutomation('/automations/automation-daily');

    fireEvent.click(screen.getByRole('button', { name: '恢复任务' }));
    const dialog = await screen.findByRole('dialog');
    expect(dialog.textContent).toContain('恢复「每日简报」？');
    expect(dialog.textContent).toContain('每周一至周五 09:00');
    expect(dialog.textContent).toContain('北京时间 · UTC+08:00');

    fireEvent.click(within(dialog).getByRole('button', { name: '恢复任务' }));
    await waitFor(() => {
      expect(tenant.enablement[0]).toMatchObject({ id: 'automation-daily', enabled: true });
    });
  });

  it('deletes a task from the detail page with the digest guard', async () => {
    tenant.tasks = [task({ definitionDigest: 'sha256:gone' })];
    await renderAutomation('/automations/automation-daily');

    fireEvent.click(screen.getByRole('button', { name: '删除任务' }));
    const dialog = await screen.findByRole('dialog');
    expect(dialog.textContent).toContain('删除「每日简报」？');

    fireEvent.click(within(dialog).getByRole('button', { name: '删除任务' }));
    await waitFor(() => {
      expect(tenant.deleted[0]).toMatchObject({
        id: 'automation-daily',
        expectedDefinitionDigest: 'sha256:gone'
      });
    });
  });

  it('lands on the created task detail after saving', async () => {
    await renderAutomation('/automations/new');

    fireEvent.change(screen.getByLabelText('任务名称'), { target: { value: '每周风险摘要' } });
    fireEvent.change(screen.getByLabelText('任务内容'), {
      target: { value: '整理本周风险与应对。' }
    });
    fireEvent.mouseDown(screen.getByRole('combobox', { name: '执行智能体' }));
    fireEvent.click((await screen.findAllByText('验收执行智能体')).at(-1)!);
    fireEvent.click(screen.getByRole('button', { name: '创建任务' }));

    await waitFor(() => {
      expect(tenant.created).toHaveLength(1);
    });
    expect(await screen.findByRole('heading', { name: '每周风险摘要' })).toBeTruthy();
    expect(screen.getByText('整理本周风险与应对。')).toBeTruthy();
  });

  it('orders tasks by update time and filters the current table by name and trigger', async () => {
    tenant.tasks = [
      task({ id: 'automation-b', name: 'B任务', updatedAt: '2026-11-13T00:00:00Z' }),
      task({ id: 'automation-a', name: 'A任务', enabled: false })
    ];
    await renderAutomation();
    const list = screen.getByRole('region', { name: '已安排任务列表' });
    expect(
      within(list)
        .getAllByRole('link')
        .map((item) => item.textContent)
    ).toEqual(['B任务', 'A任务']);
    fireEvent.change(screen.getByRole('searchbox', { name: '搜索任务' }), {
      target: { value: 'A任务' }
    });
    expect(
      within(list)
        .getAllByRole('link')
        .map((item) => item.textContent)
    ).toEqual(['A任务']);
    fireEvent.click(screen.getByRole('tab', { name: '已暂停' }));
    await selectOption(screen.getByRole('combobox', { name: '全部触发方式' }), '单次');
    expect(screen.queryByRole('region', { name: '已安排任务列表' })).toBeNull();
    expect(screen.getByRole('heading', { name: '没有符合条件的任务' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '清除筛选' }));
    expect(screen.getByRole('tab', { name: '已暂停', selected: true })).toBeTruthy();
    expect(screen.getByRole('link', { name: 'A任务' }).textContent).toBe('A任务');
  });

  it('preserves an unbound paused draft when it is edited', async () => {
    tenant.tasks = [
      task({
        id: 'automation-model-only',
        name: '每天教我一句单词',
        prompt: '每天教我一句单词',
        agentId: undefined,
        source: 'conversation',
        enabled: false
      })
    ];
    await renderAutomation('/automations/edit?id=automation-model-only');

    fireEvent.change(screen.getByLabelText('任务名称'), {
      target: { value: '每天教我一句新单词' }
    });
    fireEvent.click(screen.getByRole('button', { name: '保存修改' }));

    await waitFor(() => {
      expect(tenant.updated).toHaveLength(1);
    });
    // A paused draft can be completed later without silently assigning an agent.
    expect(tenant.updated[0]).toMatchObject({
      id: 'automation-model-only',
      body: { agentId: undefined, source: 'conversation' }
    });
  });

  it('does not silently rewrite a task without an execution agent', async () => {
    tenant.tasks = [task({ agentId: undefined })];
    await renderAutomation();
    await screen.findAllByText('每日简报');
    expect(tenant.updated).toHaveLength(0);
  });
  it('opens the editor instead of enabling an unbound task', async () => {
    tenant.tasks = [task({ enabled: false, agentId: undefined })];
    await renderAutomation();
    fireEvent.click(screen.getByRole('link', { name: '每日简报' }));
    fireEvent.click(screen.getByRole('button', { name: '恢复任务' }));
    expect(await screen.findByRole('region', { name: '编辑任务内容' })).toBeTruthy();
    expect(tenant.enablement).toHaveLength(0);
  });

  it('explains a stale enablement as a refresh, never a raw error', async () => {
    tenant.tasks = [task({ enabled: false, version: 3, definitionDigest: 'sha256:live' })];
    tenant.enablementFailure = { body: { code: 'automation_definition_conflict' } };
    await renderAutomation('/automations');

    fireEvent.click(screen.getByRole('link', { name: '每日简报' }));
    fireEvent.click(screen.getByRole('button', { name: '恢复任务' }));

    fireEvent.click(
      within(await screen.findByRole('dialog')).getByRole('button', { name: '恢复任务' })
    );
    // The toggle still echoes the row version and digest it was rendered
    // from; the failure is surfaced in plain language and the list reloads.
    expect(await screen.findByText('任务内容已有更新，请刷新后重试')).toBeTruthy();
    await waitFor(() => {
      expect(tenant.enablement[0]).toMatchObject({
        id: 'automation-daily',
        enabled: true,
        expectedVersion: 3,
        expectedDefinitionDigest: 'sha256:live'
      });
      expect(refetchTasks).toHaveBeenCalled();
    });
  });

  it('pauses a task through the platform contract', async () => {
    tenant.tasks = [task()];
    await renderAutomation();

    fireEvent.click(screen.getByRole('link', { name: '每日简报' }));
    fireEvent.click(screen.getByRole('button', { name: '暂停任务' }));
    fireEvent.click(
      within(await screen.findByRole('dialog')).getByRole('button', { name: '暂停任务' })
    );

    await waitFor(() => {
      expect(tenant.enablement).toEqual([{ id: 'automation-daily', enabled: false }]);
    });
  });

  it('keeps the reviewed definition when refreshed data arrives during editing', async () => {
    const save = vi.fn();
    const client = new QueryClient();
    const view = (digest: string) => (
      <QueryClientProvider client={client}>
        <AntdApp>
          <AutomationEditorPage
            mode="edit"
            task={fromAutomationTaskWire(task({ definitionDigest: digest }))}
            onCancel={() => {}}
            onSave={save}
          />
        </AntdApp>
      </QueryClientProvider>
    );
    const rendered = render(view('reviewed'));
    fireEvent.change(screen.getByLabelText('任务名称'), { target: { value: '我的修改' } });
    rendered.rerender(view('changed-elsewhere'));
    fireEvent.click(screen.getByRole('button', { name: '保存修改' }));
    await waitFor(() =>
      expect(save).toHaveBeenCalledWith(
        expect.objectContaining({ name: '我的修改', definitionDigest: 'reviewed' })
      )
    );
  });

  it('keeps a KeeBot change source intact through the directory, detail and editor', async () => {
    const base = keeAttentionPrompt(attentionSkill.replace(/^---[\s\S]*?\n---\s*/, ''), true);
    const original = base + '\n\n优先提醒本周到期的事项。';
    const summary = '核对需要你处理的事项，说明变化并附上来源链接。';
    tenant.tasks = [
      task({
        prompt: original,
        schedule: {
          kind: 'change',
          source: 'items.due@1',
          resource: 'owner',
          timezone: 'UTC'
        },
        observation: { status: 'waiting' }
      })
    ];
    await renderAutomation();
    expect(screen.getAllByText(/到期跟进事项有更新时/).length).toBeGreaterThan(0);
    fireEvent.click(screen.getByRole('link', { name: '每日简报' }));
    expect(screen.getByText('等待到期跟进事项更新')).toBeTruthy();
    expect(screen.getByText(summary, { exact: false }).textContent).toContain(
      '优先提醒本周到期的事项。'
    );
    expect(screen.queryByText(/items\.read/)).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: '编辑' }));
    expect((screen.getByLabelText('任务内容') as HTMLTextAreaElement).value).toBe(
      summary + '\n\n优先提醒本周到期的事项。'
    );
    expect(screen.getByLabelText('来源').textContent).toBe('到期跟进事项');
    expect(screen.queryByText('owner')).toBeNull();
    expect(screen.queryByRole('combobox', { name: '关注的记忆' })).toBeNull();
    fireEvent.click(screen.getByRole('radio', { name: '按时间' }));
    fireEvent.click(screen.getByRole('radio', { name: '来源变化时' }));
    fireEvent.change(screen.getByLabelText('任务名称'), { target: { value: '更新后的名称' } });
    fireEvent.click(screen.getByRole('button', { name: '保存修改' }));
    await waitFor(() => expect(tenant.updated[0]?.body.patchFields).toEqual(['name']));
    expect(tenant.updated[0]?.body.prompt).toBe(original);
    fireEvent.click(await screen.findByRole('button', { name: '编辑' }));
    fireEvent.change(screen.getByLabelText('任务内容'), {
      target: { value: summary + '\n\n只提醒今天。' }
    });
    fireEvent.click(screen.getByRole('button', { name: '保存修改' }));
    await waitFor(() =>
      expect(tenant.updated[1]?.body).toMatchObject({
        prompt: base + '\n\n只提醒今天。',
        patchFields: ['prompt']
      })
    );
  });

  it('saves a timezone-only edit for an overdue pending one-shot', async () => {
    const save = vi.fn();
    const runAt = '2001-01-02T01:00:00.000Z';
    render(
      <QueryClientProvider client={new QueryClient()}>
        <AntdApp>
          <AutomationEditorPage
            mode="edit"
            task={fromAutomationTaskWire(
              task({
                nextDueAt: runAt,
                schedule: { kind: 'once', runAt, timezone: 'Asia/Shanghai' }
              })
            )}
            onCancel={() => {}}
            onSave={save}
          />
        </AntdApp>
      </QueryClientProvider>
    );
    const zone = screen.getByRole('combobox', { name: '时区' });
    fireEvent.mouseDown(zone);
    fireEvent.mouseUp(zone);
    fireEvent.click(await screen.findByText('东京'));
    fireEvent.click(screen.getByRole('button', { name: '保存修改' }));
    await waitFor(() =>
      expect(save).toHaveBeenCalledWith(
        expect.objectContaining({
          patchFields: ['schedule'],
          frequency: expect.objectContaining({ runAt, timezone: 'Asia/Tokyo' })
        })
      )
    );
  });

  it('shows a one-shot instant in its saved timezone and preserves that instant', async () => {
    const save = vi.fn();
    const runAt = '2035-01-02T01:00:00.000Z';
    render(
      <QueryClientProvider client={new QueryClient()}>
        <AntdApp>
          <AutomationEditorPage
            mode="edit"
            task={fromAutomationTaskWire(
              task({ schedule: { kind: 'once', runAt, timezone: 'Asia/Shanghai' } })
            )}
            onCancel={() => {}}
            onSave={save}
          />
        </AntdApp>
      </QueryClientProvider>
    );
    expect(
      (screen.getByRole('textbox', { name: '执行日期与时间' }) as HTMLInputElement).value
    ).toBe('2035-01-02 09:00');
    fireEvent.click(screen.getByRole('button', { name: '保存修改' }));
    await waitFor(() =>
      expect(save).toHaveBeenCalledWith(
        expect.objectContaining({
          frequency: expect.objectContaining({ runAt, timezone: 'Asia/Shanghai' })
        })
      )
    );
  });
});

it.each(['/automations/automation-daily', '/automations?tab=runs'])(
  'opens a pending request in its own session and preserves task context from %s',
  async (origin) => {
    tenant.tasks = [task()];
    tenant.runs = [
      {
        id: 'run-pending',
        tenantId: 'tenant-1',
        taskId: 'automation-daily',
        taskName: '每日简报',
        status: 'running',
        scheduledAt: '2026-11-12T01:00:00Z',
        createdAt: '2026-11-12T01:00:00Z',
        sessionId: 'session-pending',
        pendingInteraction: true
      }
    ];
    await renderAutomation(origin);
    expect(await screen.findByText('待你处理')).toBeTruthy();
    fireEvent.click(screen.getByRole('link', { name: /待你处理|每日简报/ }));
    expect(screen.getByRole('heading', { name: '运行详情' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '前往处理' }));
    expect((await screen.findByTestId('location')).textContent).toBe(
      `/session/session-pending|return:${origin}${origin.includes('?') ? '&' : '?'}runId=run-pending`
    );
  }
);
