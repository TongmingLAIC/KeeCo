import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import { StrictMode } from 'react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { vi } from 'vitest';
import type {
  AgentExperienceSurface,
  AgentLaunchResult,
  AgentExecutionResultView,
  AgentExecutionView,
  TriggerAgentExecutionRequest
} from '@keeco/shared/api';

const readyLaunch: AgentLaunchResult = {
  requestId: 'request-1',
  agentId: 'install-1',
  installationId: 'install-1',
  targetId: 'install-1',
  targetKind: 'installation',
  launchMode: 'internal_route',
  targetUrl: '/agent-runtime',
  routePath: '/agent-runtime',
  context: {
    targetKind: 'installation',
    installationId: 'install-1',
    agentId: 'project-1',
    environmentId: 'production',
    deploymentRevisionId: 'deployment-revision-1',
    deploymentRevisionDigest:
      'sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
    runtimeRevisionId: 'runtime-revision-1',
    runtimeRevisionDigest:
      'sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
    runtimeSessionId: 'runtime-session-1',
    conversationId: 'installation:install-1',
    triggerId: 'conversation-entry',
    triggerKind: 'conversation',
    executionMode: 'platform'
  },
  status: 'ready'
};

let mockLaunch: () => Promise<AgentLaunchResult> = async () => readyLaunch;
let mockLaunchPending = false;
let mockRuntimeExecution: AgentExecutionView | undefined;
let mockRuntimeResult: AgentExecutionResultView | undefined;
let triggerRequests: TriggerAgentExecutionRequest[] = [];

function installationWithSurfaces(
  surfaces: AgentExperienceSurface[],
  identity: { key?: string; name?: string; displayName?: string } = {}
) {
  return [
    {
      grant: {
        grantId: 'install-1',
        tenantId: 'tenant-1',
        agentId: 'project-1',
        currentReleaseId: 'release-1',
        ownerUserId: 'user-1',
        displayName: identity.displayName ?? '通用工作区智能体',
        status: 'enabled',
        visibility: { scope: 'tenant', userIds: [] },
        pinned: false,
        grantedAt: '2026-07-29T00:00:00Z',
        createdAt: '2026-07-29T00:00:00Z',
        updatedAt: '2026-07-29T00:00:00Z'
      },
      release: {
        releaseId: 'release-1',
        agentId: 'project-1',
        revisionId: 'revision-1',
        revisionDigest: 'sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
        key: identity.key ?? 'generic_agent',
        name: identity.name ?? '通用工作区智能体',
        description: 'data-driven',
        tags: [],
        channel: 'stable',
        plugins: [],
        surfaces: surfaces,
        sandbox: true,
        status: 'published',
        publishedAt: '2026-07-29T00:00:00Z'
      }
    }
  ];
}

let mockInstallations = installationWithSurfaces([
  {
    id: 'ui',
    kind: 'workspace',
    title: '工作区',
    serviceName: 'webui',
    path: '/sophclaw/webui'
  },
  {
    id: 'chat',
    kind: 'chat',
    title: '对话',
    serviceName: 'chat',
    path: '/chat'
  }
]);

vi.mock('@keeco/shared/api', async () => {
  const actual = await vi.importActual<typeof import('@keeco/shared/api')>('@keeco/shared/api');
  return {
    ...actual,
    apiCommand: vi.fn(async () => ({ sessionId: 'shared-session', agentId: 'project-1' }))
  };
});
vi.mock('../api/endpoints', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../api/endpoints')>();
  return {
    ...actual,
    agentCenterApi: {
      ...actual.agentCenterApi,
      launch: vi.fn(() => mockLaunch())
    }
  };
});

vi.mock('@keeco/shared/auth', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@keeco/shared/auth')>();
  return {
    ...actual,
    useAuth: () => ({
      status: 'authenticated',
      user: { name: 'Tester' }
    })
  };
});
vi.mock('@keeco/shared/auth/authChallengeContext', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@keeco/shared/auth/authChallengeContext')>();
  return {
    ...actual,
    useAuthChallenge: () => ({
      loginOpen: false,
      requestLogin: vi.fn(),
      closeLogin: vi.fn()
    })
  };
});

vi.mock('@keeco/shared/hooks', async () => {
  const actual = await vi.importActual<typeof import('@keeco/shared/hooks')>('@keeco/shared/hooks');
  return {
    ...actual,
    useSelfAgentGrants: () => ({
      data: mockInstallations,
      isLoading: false,
      isError: false,
      refetch: vi.fn()
    }),
    useLaunchAgent: () => ({
      mutateAsync: vi.fn(() => mockLaunch()),
      mutate: vi.fn(
        (
          _agentId: string,
          options?: {
            onSuccess?: (value: AgentLaunchResult) => void;
            onError?: (error: unknown) => void;
          }
        ) => {
          void mockLaunch().then(options?.onSuccess, options?.onError);
        }
      ),
      isPending: mockLaunchPending
    }),
    useTriggerAgentExecution: () => ({
      mutateAsync: vi.fn((request: TriggerAgentExecutionRequest) => {
        triggerRequests.push(request);
        if (!mockRuntimeExecution) {
          return Promise.reject(new Error('mock runtime execution is required'));
        }
        return Promise.resolve(mockRuntimeExecution);
      }),
      data: undefined,
      error: null,
      isPending: false
    }),
    useAgentExecution: (executionId: string | undefined) => ({
      data: executionId ? mockRuntimeExecution : undefined,
      refetch: vi.fn()
    }),
    useAgentExecutionResult: (executionId: string | undefined) => ({
      data: executionId ? mockRuntimeResult : undefined,
      error: null,
      isLoading: false,
      refetch: vi.fn()
    }),
    useCancelAgentExecution: () => ({
      mutateAsync: vi.fn(),
      error: null,
      isPending: false
    })
  };
});
vi.mock('../hooks/catalog', async () => {
  const actual = await vi.importActual<typeof import('../hooks/catalog')>('../hooks/catalog');
  return {
    ...actual,
    useSelfAgentGrants: () => ({
      data: mockInstallations,
      isLoading: false,
      isError: false,
      refetch: vi.fn()
    }),
    useLaunchAgent: () => ({
      mutateAsync: vi.fn(() => mockLaunch()),
      mutate: vi.fn(
        (
          _agentId: string,
          options?: {
            onSuccess?: (value: AgentLaunchResult) => void;
            onError?: (error: unknown) => void;
          }
        ) => {
          void mockLaunch().then(options?.onSuccess, options?.onError);
        }
      ),
      isPending: mockLaunchPending
    }),
    useTriggerAgentExecution: () => ({
      mutateAsync: vi.fn((request: TriggerAgentExecutionRequest) => {
        triggerRequests.push(request);
        if (!mockRuntimeExecution) {
          return Promise.reject(new Error('mock runtime execution is required'));
        }
        return Promise.resolve(mockRuntimeExecution);
      }),
      data: undefined,
      error: null,
      isPending: false
    }),
    useAgentExecution: (executionId: string | undefined) => ({
      data: executionId ? mockRuntimeExecution : undefined,
      refetch: vi.fn()
    }),
    useAgentExecutionResult: (executionId: string | undefined) => ({
      data: executionId ? mockRuntimeResult : undefined,
      error: null,
      isLoading: false,
      refetch: vi.fn()
    }),
    useCancelAgentExecution: () => ({
      mutateAsync: vi.fn(),
      error: null,
      isPending: false
    })
  };
});
vi.mock('@keeco/shared/pluginUI/sessionExecutions', async () => {
  const { SessionExecutions } = await vi.importActual<
    typeof import('@keeco/shared/pluginUI/sessionExecutions')
  >('@keeco/shared/pluginUI/sessionExecutions');
  return {
    SessionExecutions: {
      ...SessionExecutions,
      useTriggerAgentExecution: () => ({
        mutateAsync: vi.fn((request: TriggerAgentExecutionRequest) => {
          triggerRequests.push(request);
          if (!mockRuntimeExecution) {
            return Promise.reject(new Error('mock runtime execution is required'));
          }
          return Promise.resolve(mockRuntimeExecution);
        }),
        data: undefined,
        error: null,
        isPending: false
      }),
      useAgentExecution: (executionId: string | undefined) => ({
        data: executionId ? mockRuntimeExecution : undefined,
        refetch: vi.fn()
      }),
      useAgentExecutionResult: (executionId: string | undefined) => ({
        data: executionId ? mockRuntimeResult : undefined,
        error: null,
        isLoading: false,
        refetch: vi.fn()
      }),
      useCancelAgentExecution: () => ({
        mutateAsync: vi.fn(),
        error: null,
        isPending: false
      })
    }
  };
});

vi.mock(import('./WorkspaceEmbeddedFrame'), async (original) => ({
  ...(await original()),
  WorkspaceEmbeddedFrame: ({ embeddedUrl, title }: { embeddedUrl: string; title: string }) => (
    <div>{`frame:${title}:${embeddedUrl}`}</div>
  )
}));

import AgentWorkspacePage from './AgentWorkspacePage';

function renderWorkspace(path: string) {
  return render(workspaceTree(path));
}

function workspaceTree(path: string) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return (
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={[path]}>
        <Routes>
          <Route path="/workspace/:installationId" element={<AgentWorkspacePage />} />
          <Route path="/workspace/:installationId/:surfaceId" element={<AgentWorkspacePage />} />
          <Route path="/session/:sessionId" element={<p>共享会话页面</p>} />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>
  );
}

describe('AgentWorkspacePage', () => {
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  beforeEach(() => {
    vi.stubGlobal(
      'ResizeObserver',
      class ResizeObserverMock {
        observe() {}
        unobserve() {}
        disconnect() {}
      }
    );
    mockLaunch = async () => readyLaunch;
    mockLaunchPending = false;
    mockRuntimeExecution = undefined;
    mockRuntimeResult = undefined;
    triggerRequests = [];
  });

  it('opens the shared Session without a separate application conversation runtime', async () => {
    mockInstallations = installationWithSurfaces([
      {
        id: 'chat',
        kind: 'chat',
        title: '通用工作区智能体',
        serviceName: '',
        path: '/'
      }
    ]);
    mockLaunch = async () => ({
      requestId: 'request-2',
      agentId: 'install-1',
      installationId: 'install-1',
      targetId: 'install-1',
      targetKind: 'installation',
      launchMode: 'internal_route',
      targetUrl: '/agent-runtime',
      routePath: '/agent-runtime',
      context: {
        targetKind: 'installation',
        installationId: 'install-1',
        agentId: 'project-1',
        environmentId: 'production',
        deploymentRevisionId: 'deployment-revision-1',
        deploymentRevisionDigest:
          'sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
        runtimeRevisionId: 'runtime-revision-1',
        runtimeRevisionDigest:
          'sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
        runtimeSessionId: 'runtime-session-1',
        conversationId: 'installation:install-1',
        triggerId: 'conversation-entry',
        triggerKind: 'conversation',
        executionMode: 'platform'
      },
      status: 'ready'
    });
    renderWorkspace('/workspace/install-1');
    expect(await screen.findByText('共享会话页面')).toBeTruthy();
    expect(screen.queryByText(/runtime-revision-1/)).toBeNull();
    expect(screen.queryByRole('button', { name: '运行智能体' })).toBeNull();
    expect(triggerRequests).toEqual([]);
  });

  it('renders an authoritative installation launch result even while mutation state settles', async () => {
    mockInstallations = installationWithSurfaces([
      {
        id: 'chat',
        kind: 'chat',
        title: '通用工作区智能体',
        serviceName: '',
        path: '/'
      }
    ]);
    mockLaunchPending = true;
    let resolveLaunch: ((value: AgentLaunchResult) => void) | undefined;
    mockLaunch = () =>
      new Promise<AgentLaunchResult>((resolve) => {
        resolveLaunch = resolve;
      });
    const launchResult: AgentLaunchResult = {
      requestId: 'request-3',
      agentId: 'install-1',
      installationId: 'install-1',
      targetId: 'install-1',
      targetKind: 'installation',
      launchMode: 'internal_route',
      targetUrl: '/agent-runtime',
      routePath: '/agent-runtime',
      context: {
        targetKind: 'installation',
        installationId: 'install-1',
        agentId: 'project-1',
        environmentId: 'production',
        deploymentRevisionId: 'deployment-revision-1',
        deploymentRevisionDigest:
          'sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
        runtimeRevisionId: 'runtime-revision-1',
        runtimeRevisionDigest:
          'sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
        runtimeSessionId: 'runtime-session-1',
        conversationId: 'installation:install-1',
        triggerId: 'conversation-entry',
        triggerKind: 'conversation',
        executionMode: 'platform'
      },
      status: 'ready'
    };

    render(<StrictMode>{workspaceTree('/workspace/install-1')}</StrictMode>);
    await waitFor(() => expect(resolveLaunch).toBeTypeOf('function'));
    resolveLaunch?.(launchResult);
    expect(await screen.findByText('共享会话页面')).toBeTruthy();
  });

  it('renders a data-driven workspace without product SPA routes', async () => {
    mockInstallations = installationWithSurfaces([
      {
        id: 'ui',
        kind: 'workspace',
        title: '工作区',
        serviceName: 'webui',
        path: '/sophclaw/webui'
      }
    ]);
    mockRuntimeExecution = {
      id: 'execution-1',
      tenantId: 'tenant-1',
      agentId: 'project-1',
      runtimeRevisionId: 'runtime-revision-1',
      runtimeAuthority: 'production',
      runtimeRevisionDigest:
        'sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
      agentPlanDigest: 'sha256:cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc',
      triggerId: 'conversation-entry',
      triggerKind: 'conversation',
      runtimeSessionId: 'runtime-session-1',
      conversationId: 'installation:install-1',
      status: 'succeeded',
      deadline: '2026-08-02T08:10:00Z',
      failureCode: '',
      attemptCount: 1,
      maxAttempts: 3,
      version: 3,
      createdAt: '2026-08-02T08:00:00Z',
      updatedAt: '2026-08-02T08:00:02Z'
    };
    mockRuntimeResult = {
      executionId: 'execution-1',
      payload: {
        sandboxId: 'Sandbox00001',
        serviceName: 'webui',
        ready: true,
        routes: [{ serviceName: 'webui', state: 'active' }]
      }
    };
    renderWorkspace('/workspace/install-1');
    expect(
      await screen.findByText(
        'frame:工作区:/api/self/v1/workspace/sandboxes/Sandbox00001/services/webui/sophclaw/webui'
      )
    ).toBeTruthy();
    expect(screen.queryByText(/TL-Claw/i)).toBeNull();
    expect(screen.queryByRole('link', { name: /打开对话/ })).toBeNull();
    expect(screen.queryByRole('textbox', { name: '智能体输入' })).toBeNull();
    expect(screen.queryByRole('button', { name: '运行智能体' })).toBeNull();
    expect(triggerRequests).toEqual([
      expect.objectContaining({
        runtimeSessionId: 'runtime-session-1',
        payload: {
          action: 'open_workspace',
          surfaceId: 'ui',
          serviceName: 'webui',
          path: '/sophclaw/webui'
        }
      })
    ]);
  });

  it('renders named products through the same ExperienceSpec contract', async () => {
    mockInstallations = installationWithSurfaces(
      [
        {
          id: 'workspace',
          kind: 'workspace',
          title: 'OpenClaw',
          serviceName: 'workspace',
          path: '/'
        }
      ],
      { key: 'openclaw-jmygdt', name: 'OpenClaw', displayName: 'OpenClaw' }
    );
    mockRuntimeExecution = {
      id: 'execution-openclaw',
      tenantId: 'tenant-1',
      agentId: 'project-1',
      runtimeRevisionId: 'runtime-revision-1',
      runtimeAuthority: 'production',
      runtimeRevisionDigest:
        'sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
      agentPlanDigest: 'sha256:cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc',
      triggerId: 'conversation-entry',
      triggerKind: 'conversation',
      runtimeSessionId: 'runtime-session-1',
      conversationId: 'installation:install-1',
      status: 'succeeded',
      deadline: '2026-08-02T08:10:00Z',
      failureCode: '',
      attemptCount: 1,
      maxAttempts: 3,
      version: 3,
      createdAt: '2026-08-02T08:00:00Z',
      updatedAt: '2026-08-02T08:00:02Z'
    };
    mockRuntimeResult = {
      executionId: 'execution-openclaw',
      payload: {
        sandboxId: 'Sandbox00001',
        serviceName: 'workspace',
        ready: true,
        routes: [{ serviceName: 'workspace', state: 'active' }]
      }
    };

    renderWorkspace('/workspace/install-1');
    expect(
      await screen.findByText(
        'frame:OpenClaw:/api/self/v1/workspace/sandboxes/Sandbox00001/services/workspace'
      )
    ).toBeTruthy();
    expect(screen.queryByRole('textbox', { name: '智能体输入' })).toBeNull();
    expect(screen.queryByRole('button', { name: '运行智能体' })).toBeNull();
  });

  it('names a failed workspace execution reason instead of leaking its raw failure code', async () => {
    mockInstallations = installationWithSurfaces([
      {
        id: 'ui',
        kind: 'workspace',
        title: '工作区',
        serviceName: 'webui',
        path: '/sophclaw/webui'
      }
    ]);
    mockRuntimeExecution = {
      id: 'execution-failed',
      tenantId: 'tenant-1',
      agentId: 'project-1',
      runtimeRevisionId: 'runtime-revision-1',
      runtimeAuthority: 'production',
      runtimeRevisionDigest:
        'sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
      agentPlanDigest: 'sha256:cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc',
      triggerId: 'conversation-entry',
      triggerKind: 'conversation',
      runtimeSessionId: 'runtime-session-1',
      conversationId: 'installation:install-1',
      status: 'failed',
      deadline: '2026-08-02T08:10:00Z',
      failureCode: 'budget_exhausted',
      attemptCount: 1,
      maxAttempts: 3,
      version: 3,
      createdAt: '2026-08-02T08:00:00Z',
      updatedAt: '2026-08-02T08:00:02Z'
    };
    renderWorkspace('/workspace/install-1');
    expect(await screen.findByText('智能体工作区启动失败')).toBeTruthy();
    expect(screen.getByText('本次执行已达到预算上限。')).toBeTruthy();
    expect(screen.queryByText(/budget_exhausted|AgentExecution/)).toBeNull();
  });

  it('names a cancelled workspace execution instead of showing its English status', async () => {
    mockInstallations = installationWithSurfaces([
      {
        id: 'ui',
        kind: 'workspace',
        title: '工作区',
        serviceName: 'webui',
        path: '/sophclaw/webui'
      }
    ]);
    mockRuntimeExecution = {
      id: 'execution-cancelled',
      tenantId: 'tenant-1',
      agentId: 'project-1',
      runtimeRevisionId: 'runtime-revision-1',
      runtimeAuthority: 'production',
      runtimeRevisionDigest:
        'sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
      agentPlanDigest: 'sha256:cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc',
      triggerId: 'conversation-entry',
      triggerKind: 'conversation',
      runtimeSessionId: 'runtime-session-1',
      conversationId: 'installation:install-1',
      status: 'cancelled',
      deadline: '2026-08-02T08:10:00Z',
      failureCode: '',
      attemptCount: 1,
      maxAttempts: 3,
      version: 3,
      createdAt: '2026-08-02T08:00:00Z',
      updatedAt: '2026-08-02T08:00:02Z'
    };
    renderWorkspace('/workspace/install-1');
    expect(await screen.findByText('智能体工作区启动失败')).toBeTruthy();
    expect(screen.getByText('执行已取消')).toBeTruthy();
    expect(screen.queryByText(/AgentExecution/)).toBeNull();
  });

  it('does not reuse a terminal workspace execution after the page is reopened', async () => {
    mockInstallations = installationWithSurfaces([
      {
        id: 'workspace',
        kind: 'workspace',
        title: '工作区',
        serviceName: 'workspace',
        path: '/'
      }
    ]);
    mockRuntimeExecution = {
      id: 'execution-ready',
      tenantId: 'tenant-1',
      agentId: 'project-1',
      runtimeRevisionId: 'runtime-revision-1',
      runtimeAuthority: 'production',
      runtimeRevisionDigest:
        'sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
      agentPlanDigest: 'sha256:cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc',
      triggerId: 'conversation-entry',
      triggerKind: 'conversation',
      runtimeSessionId: 'runtime-session-1',
      conversationId: 'installation:install-1',
      status: 'succeeded',
      deadline: '2026-08-02T08:10:00Z',
      failureCode: '',
      attemptCount: 1,
      maxAttempts: 3,
      version: 3,
      createdAt: '2026-08-02T08:00:00Z',
      updatedAt: '2026-08-02T08:00:02Z'
    };
    mockRuntimeResult = {
      executionId: 'execution-ready',
      payload: {
        sandboxId: 'Sandbox00001',
        serviceName: 'workspace',
        ready: true,
        routes: [{ serviceName: 'workspace', state: 'active' }]
      }
    };

    const firstRender = renderWorkspace('/workspace/install-1');
    await waitFor(() => expect(triggerRequests).toHaveLength(1));
    const firstRequestKey = triggerRequests[0]?.requestKey;
    firstRender.unmount();

    renderWorkspace('/workspace/install-1');
    await waitFor(() => expect(triggerRequests).toHaveLength(2));
    expect(triggerRequests[1]?.requestKey).not.toBe(firstRequestKey);
  });

  it('shows a recoverable boundary for malformed ExperienceSpec paths', async () => {
    mockInstallations = installationWithSurfaces([
      {
        id: 'ui',
        kind: 'workspace',
        title: '工作区',
        serviceName: 'webui',
        path: 'https://invalid.example/workspace'
      }
    ]);
    renderWorkspace('/workspace/install-1');
    expect(await screen.findByText('工作区配置有误')).toBeTruthy();
  });

  it('does not silently fall back when preferred surface is missing', async () => {
    mockInstallations = installationWithSurfaces([
      {
        id: 'ui',
        kind: 'workspace',
        title: '工作区',
        serviceName: 'webui',
        path: '/app'
      },
      {
        id: 'logs',
        kind: 'logs',
        title: '日志',
        serviceName: 'logs',
        path: '/logs'
      }
    ]);
    renderWorkspace('/workspace/install-1/secrets');
    expect(await screen.findByText('所选页面不可用')).toBeTruthy();
    expect(screen.queryByText(/frame:日志/)).toBeNull();
  });
});
