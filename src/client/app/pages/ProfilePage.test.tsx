// @vitest-environment-options {"url":"https://company.example/"}
import { gatewayAPIKeysApi } from '@keeco/shared/api';
vi.mock('../../shared/hooks/useUserDefaultModel', () => ({
  useUserDefaultModel: () => ({
    data: { available: false, defaultModelId: '', displayName: null },
    refetch: vi.fn()
  })
}));
import { App as AntdApp } from 'antd';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { setupI18n } from '@keeco/shared/domain';
import ProfilePage from './ProfilePage';
import { ConfigProvider } from '@keeco/components/basic';

vi.mock('./ConnectionCardPage', () => ({ default: () => <div>统一名片页面</div> }));
const connectionMock = vi.hoisted(() => vi.fn());
vi.mock('./ProfileUnifiedConnection', () => ({
  useAccountConnection: connectionMock,
  ProfileUnifiedConnection: () => null
}));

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

const sharedMock = vi.hoisted(() => ({
  useSelfProfile: vi.fn(),
  useAccountWorkContexts: vi.fn(),
  useAccountQuotas: vi.fn(),
  useSelfUsage: vi.fn(),
  useAgentCatalog: vi.fn(),
  useLaunchAgent: vi.fn(),
  useAppNotifications: vi.fn(),
  useSelfModels: vi.fn(),
  useSelfMaasProviders: vi.fn(),
  useSelfMaasModels: vi.fn(),
  useSelfMaasModelSpecs: vi.fn(),
  useCreateSelfMaasProvider: vi.fn(),
  useUpdateSelfMaasProvider: vi.fn(),
  useDeleteSelfMaasProvider: vi.fn(),
  useCreateSelfMaasModel: vi.fn(),
  useUpdateSelfMaasModel: vi.fn(),
  useDeleteSelfMaasModel: vi.fn(),
  useSubmitFeedback: vi.fn(),
  useGatewayKeyModels: vi.fn(),
  useGatewayAPIKeys: vi.fn(),
  useCreateGatewayAPIKey: vi.fn(),
  useDeleteGatewayAPIKey: vi.fn()
}));

vi.mock('@keeco/shared/hooks', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@keeco/shared/hooks')>();
  return {
    ...actual,
    useSelfProfile: sharedMock.useSelfProfile,
    useAccountWorkContexts: sharedMock.useAccountWorkContexts,
    useAccountQuotas: sharedMock.useAccountQuotas,
    useSelfUsage: sharedMock.useSelfUsage,
    useAgentCatalog: sharedMock.useAgentCatalog,
    useLaunchAgent: sharedMock.useLaunchAgent,
    useAppNotifications: sharedMock.useAppNotifications,
    useSelfModels: sharedMock.useSelfModels,
    useSelfExecutionModels: () => ({ data: [], refetch: vi.fn() }),
    useSelfMaasProviders: sharedMock.useSelfMaasProviders,
    useSelfMaasModels: sharedMock.useSelfMaasModels,
    useSelfMaasModelSpecs: sharedMock.useSelfMaasModelSpecs,
    useCreateSelfMaasProvider: sharedMock.useCreateSelfMaasProvider,
    useUpdateSelfMaasProvider: sharedMock.useUpdateSelfMaasProvider,
    useDeleteSelfMaasProvider: sharedMock.useDeleteSelfMaasProvider,
    useCreateSelfMaasModel: sharedMock.useCreateSelfMaasModel,
    useUpdateSelfMaasModel: sharedMock.useUpdateSelfMaasModel,
    useDeleteSelfMaasModel: sharedMock.useDeleteSelfMaasModel,
    useSubmitFeedback: sharedMock.useSubmitFeedback,
    useGatewayKeyModels: sharedMock.useGatewayKeyModels,
    useGatewayAPIKeys: sharedMock.useGatewayAPIKeys,
    useCreateGatewayAPIKey: sharedMock.useCreateGatewayAPIKey,
    useDeleteGatewayAPIKey: sharedMock.useDeleteGatewayAPIKey
  };
});
vi.mock('@keeco/plugins/agents/client/hooks/catalog', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('@keeco/plugins/agents/client/hooks/catalog')>();
  return {
    ...actual,
    useSelfProfile: sharedMock.useSelfProfile,
    useAccountWorkContexts: sharedMock.useAccountWorkContexts,
    useAccountQuotas: sharedMock.useAccountQuotas,
    useSelfUsage: sharedMock.useSelfUsage,
    useAgentCatalog: sharedMock.useAgentCatalog,
    useLaunchAgent: sharedMock.useLaunchAgent,
    useAppNotifications: sharedMock.useAppNotifications,
    useSelfModels: sharedMock.useSelfModels,
    useSelfExecutionModels: () => ({ data: [], refetch: vi.fn() }),
    useSelfMaasProviders: sharedMock.useSelfMaasProviders,
    useSelfMaasModels: sharedMock.useSelfMaasModels,
    useSelfMaasModelSpecs: sharedMock.useSelfMaasModelSpecs,
    useCreateSelfMaasProvider: sharedMock.useCreateSelfMaasProvider,
    useUpdateSelfMaasProvider: sharedMock.useUpdateSelfMaasProvider,
    useDeleteSelfMaasProvider: sharedMock.useDeleteSelfMaasProvider,
    useCreateSelfMaasModel: sharedMock.useCreateSelfMaasModel,
    useUpdateSelfMaasModel: sharedMock.useUpdateSelfMaasModel,
    useDeleteSelfMaasModel: sharedMock.useDeleteSelfMaasModel,
    useSubmitFeedback: sharedMock.useSubmitFeedback,
    useGatewayKeyModels: sharedMock.useGatewayKeyModels,
    useGatewayAPIKeys: sharedMock.useGatewayAPIKeys,
    useCreateGatewayAPIKey: sharedMock.useCreateGatewayAPIKey,
    useDeleteGatewayAPIKey: sharedMock.useDeleteGatewayAPIKey
  };
});

function renderProfile(path = '/profile/insights') {
  return render(
    <AntdApp>
      <MemoryRouter initialEntries={[path]}>
        <ProfilePage />
      </MemoryRouter>
    </AntdApp>
  );
}

async function findModalDialog(title: string): Promise<HTMLElement> {
  const titleNode = await screen.findByText(title, { selector: '.ant-modal-title' });
  const dialog = titleNode.closest<HTMLElement>('[role="dialog"]');
  if (!dialog) throw new Error(`dialog not found for title: ${title}`);
  return dialog;
}

describe('ProfilePage', () => {
  const submitFeedback = vi.fn();

  beforeEach(async () => {
    vi.clearAllMocks();
    connectionMock.mockReturnValue({ data: { mode: 'cloud', connections: [] } });
    await setupI18n('zh-CN').changeLanguage('zh-CN');
    submitFeedback.mockReset();
    submitFeedback.mockResolvedValue({});

    vi.stubGlobal(
      'matchMedia',
      vi.fn().mockImplementation((query: string) => ({
        matches: false,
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
    let animationTimestamp = 0;
    vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) =>
      window.setTimeout(() => {
        animationTimestamp += 1_000;
        callback(animationTimestamp);
      }, 0)
    );
    vi.stubGlobal('cancelAnimationFrame', (handle: number) => window.clearTimeout(handle));
    const emptyStyle = document.createElement('div').style;
    vi.spyOn(window, 'getComputedStyle').mockImplementation(
      (element) => (element as HTMLElement).style ?? emptyStyle
    );
    window.localStorage.clear();

    sharedMock.useAccountWorkContexts.mockReturnValue({
      data: {
        accountId: '019f5aa0-1234-7000-8000-123456789abc',
        contexts: [
          {
            kind: 'organization',
            state: 'active',
            name: '测试企业',
            teams: [{ id: 'test-team', name: '全职' }]
          }
        ]
      }
    });
    sharedMock.useSelfProfile.mockReturnValue({
      isLoading: false,
      data: {
        id: 'user-12345678',
        tenantId: 'tenant-a',
        email: 'zhangxiaoming@example.test',
        displayName: '张小明',
        status: 'active',
        roles: ['member']
      }
    });
    sharedMock.useAccountQuotas.mockReturnValue({
      isLoading: false,
      data: [
        {
          tenantId: 'tenant-a',
          tenantName: '测试企业',
          kind: 'organization',
          status: 'available',
          quota: {
            tenantId: 'tenant-a',
            subjectType: 'user',
            subjectId: 'user-12345678',
            month: '2026-06',
            tokenLimit: 5000000,
            costLimitCents: 50000,
            usedTokens: 2350000,
            usedCostCents: 26800
          }
        }
      ]
    });
    sharedMock.useSelfModels.mockReturnValue({
      data: [authorizedModelFixture()],
      isLoading: false,
      isFetching: false,
      isError: false,
      error: null,
      refetch: vi.fn()
    });
    const emptyMaasQuery = {
      data: [],
      isLoading: false,
      isFetching: false,
      error: null,
      refetch: vi.fn()
    };
    sharedMock.useSelfMaasProviders.mockReturnValue(emptyMaasQuery);
    sharedMock.useSelfMaasModels.mockReturnValue(emptyMaasQuery);
    sharedMock.useSelfMaasModelSpecs.mockReturnValue(emptyMaasQuery);
    const idleMutation = {
      mutateAsync: vi.fn().mockResolvedValue({}),
      isPending: false
    };
    sharedMock.useCreateSelfMaasProvider.mockReturnValue(idleMutation);
    sharedMock.useUpdateSelfMaasProvider.mockReturnValue(idleMutation);
    sharedMock.useDeleteSelfMaasProvider.mockReturnValue(idleMutation);
    sharedMock.useCreateSelfMaasModel.mockReturnValue(idleMutation);
    sharedMock.useUpdateSelfMaasModel.mockReturnValue(idleMutation);
    sharedMock.useDeleteSelfMaasModel.mockReturnValue(idleMutation);
    const monthlyUsageQuery = {
      isLoading: false,
      data: {
        tenantId: 'tenant-a',
        userId: 'user-12345678',
        scope: 'self',
        from: '2026-06-01',
        to: '2026-06-30',
        billingPeriod: {
          cycleDay: 6,
          key: '2026-08',
          start: '2026-08-06T00:00:00+08:00',
          end: '2026-09-06T00:00:00+08:00'
        },
        totals: {
          requestCount: 1280,
          promptTokens: 980000,
          completionTokens: 1370000,
          totalTokens: 2350000,
          cachedTokens: 0,
          implicitCacheHitTokens: 0,
          explicitCacheReadTokens: 0,
          explicitCacheCreateTokens: 0,
          costCents: 26800
        },
        trend: [
          {
            bucket: '2026-06-06',
            requestCount: 120,
            promptTokens: 120000,
            completionTokens: 180000,
            totalTokens: 300000,
            cachedTokens: 0,
            implicitCacheHitTokens: 0,
            explicitCacheReadTokens: 0,
            explicitCacheCreateTokens: 0,
            costCents: 3200,
            successCount: 118,
            failureCount: 2
          },
          {
            bucket: '2026-06-12',
            requestCount: 190,
            promptTokens: 230000,
            completionTokens: 340000,
            totalTokens: 570000,
            cachedTokens: 0,
            implicitCacheHitTokens: 0,
            explicitCacheReadTokens: 0,
            explicitCacheCreateTokens: 0,
            costCents: 6100,
            successCount: 188,
            failureCount: 2
          }
        ],
        byModel: [
          {
            id: 'gpt-4.1',
            label: 'GPT-4.1',
            requestCount: 620,
            promptTokens: 420000,
            completionTokens: 780000,
            totalTokens: 1200000,
            cachedTokens: 0,
            implicitCacheHitTokens: 0,
            explicitCacheReadTokens: 0,
            explicitCacheCreateTokens: 0,
            costCents: 15680
          },
          {
            id: 'claude-3.5-sonnet',
            label: 'Claude 3.5 Sonnet',
            requestCount: 330,
            promptTokens: 250000,
            completionTokens: 430000,
            totalTokens: 680000,
            cachedTokens: 0,
            implicitCacheHitTokens: 0,
            explicitCacheReadTokens: 0,
            explicitCacheCreateTokens: 0,
            costCents: 8020
          }
        ],
        byAgent: [
          {
            id: 'agent-customer-service',
            label: '客服智能体',
            requestCount: 720,
            promptTokens: 520000,
            completionTokens: 880000,
            totalTokens: 1400000,
            cachedTokens: 0,
            implicitCacheHitTokens: 0,
            explicitCacheReadTokens: 0,
            explicitCacheCreateTokens: 0,
            costCents: 16800
          },
          {
            id: 'agent-data-analyst',
            label: '数据分析智能体',
            requestCount: 430,
            promptTokens: 310000,
            completionTokens: 510000,
            totalTokens: 820000,
            cachedTokens: 0,
            implicitCacheHitTokens: 0,
            explicitCacheReadTokens: 0,
            explicitCacheCreateTokens: 0,
            costCents: 7800
          }
        ],
        byInstance: []
      }
    };
    const disabledUsageQuery = {
      isLoading: false,
      isFetching: false,
      data: undefined,
      error: null,
      refetch: vi.fn()
    };
    sharedMock.useSelfUsage.mockImplementation(
      (params: unknown, options?: { enabled?: boolean }) => {
        if (options?.enabled === false) {
          return disabledUsageQuery;
        }
        if (
          params &&
          typeof params === 'object' &&
          'sections' in params &&
          typeof (params as { sections?: string }).sections === 'string' &&
          String((params as { sections?: string }).sections).includes('trend_basic') &&
          'from' in params
        ) {
          const now = new Date();
          const morningBucket = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 10);
          const afternoonBucket = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 15);
          return {
            ...monthlyUsageQuery,
            data: {
              ...monthlyUsageQuery.data,
              from: morningBucket.toISOString(),
              to: afternoonBucket.toISOString(),
              trend: [
                {
                  bucket: morningBucket.toISOString(),
                  requestCount: 120,
                  promptTokens: 120000,
                  completionTokens: 180000,
                  totalTokens: 300000,
                  cachedTokens: 0,
                  implicitCacheHitTokens: 0,
                  explicitCacheReadTokens: 0,
                  explicitCacheCreateTokens: 0,
                  costCents: 3200,
                  successCount: 118,
                  failureCount: 2
                },
                {
                  bucket: afternoonBucket.toISOString(),
                  requestCount: 168,
                  promptTokens: 180000,
                  completionTokens: 220000,
                  totalTokens: 400000,
                  cachedTokens: 0,
                  implicitCacheHitTokens: 0,
                  explicitCacheReadTokens: 0,
                  explicitCacheCreateTokens: 0,
                  costCents: 4200,
                  successCount: 166,
                  failureCount: 2
                }
              ]
            }
          };
        }
        if (
          params &&
          typeof params === 'object' &&
          'sections' in params &&
          (params as { sections?: string }).sections === 'totals'
        ) {
          return {
            ...monthlyUsageQuery,
            data: {
              ...monthlyUsageQuery.data,
              trend: [],
              byModel: [],
              byAgent: [],
              byInstance: []
            }
          };
        }
        return monthlyUsageQuery;
      }
    );
    sharedMock.useAgentCatalog.mockReturnValue({
      data: [],
      isLoading: false,
      isFetching: false,
      error: null,
      refetch: vi.fn().mockResolvedValue({ data: [] })
    });
    sharedMock.useLaunchAgent.mockReturnValue({
      mutateAsync: vi.fn(),
      isPending: false
    });
    sharedMock.useAppNotifications.mockReturnValue({
      isLoading: false,
      isFetching: false,
      error: null,
      data: { data: [], unreadCount: 0 },
      refetch: vi.fn()
    });
    sharedMock.useSubmitFeedback.mockReturnValue({
      mutateAsync: submitFeedback,
      isPending: false
    });
    sharedMock.useGatewayKeyModels.mockReturnValue({
      data: [{ id: 'model-a', modelId: 'private/chat', name: 'Chat', provider: 'Private' }],
      refetch: vi.fn()
    });
    sharedMock.useGatewayAPIKeys.mockReturnValue({
      data: [],
      isLoading: false,
      error: null,
      refetch: vi.fn()
    });
    sharedMock.useCreateGatewayAPIKey.mockReturnValue({
      mutateAsync: vi.fn(),
      isPending: false
    });
    sharedMock.useDeleteGatewayAPIKey.mockReturnValue({
      mutateAsync: vi.fn(),
      isPending: false,
      variables: undefined
    });
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('uses the shared page-level scroll container', () => {
    const { container } = renderProfile();

    expect(
      container
        .querySelector('.app-page-container')
        ?.classList.contains('app-page-container-scrollable')
    ).toBe(true);
  });
  it('does not expose a parallel memory system inside the personal center', () => {
    renderProfile();
    expect(screen.queryByRole('link', { name: '个人偏好' })).toBeNull();
    expect(screen.queryByRole('link', { name: '任务经验' })).toBeNull();
    expect(screen.queryByRole('link', { name: '个人材料' })).toBeNull();
    expect(screen.queryByText('记忆与经验')).toBeNull();
    expect(screen.getByRole('link', { name: 'API Keys' })).toBeTruthy();
  });

  it('renders the overview page with live self-service data and focused summary modules', () => {
    const { container } = renderProfile();
    fireEvent.click(
      within(screen.getByLabelText('用量自然时间范围')).getByRole('button', { name: '自然月' })
    );

    expect(screen.getAllByText('张小明').length).toBeGreaterThan(0);
    expect(screen.getByText(/235万 \/ 500万/)).toBeTruthy();
    expect(screen.getByText(/￥268\.00 \/ ￥500\.00/)).toBeTruthy();
    expect(screen.queryByText('用量建议')).toBeNull();
    const postcard = screen.getByLabelText('个人明信片');
    expect(postcard).toBeTruthy();
    expect(container.querySelector('.profile-postcard-avatar')?.textContent).toBe('小明');
    expect(within(postcard).getByText('zhangxiaoming@example.test')).toBeTruthy();
    expect(within(postcard).getByText('个人账号')).toBeTruthy();
    expect(within(postcard).getByText('测试企业 / 全职')).toBeTruthy();
    expect(within(postcard).queryByText('个人明信片')).toBeNull();
    expect(within(postcard).queryByText('用户 ID')).toBeNull();
    expect(within(postcard).queryByText('邮箱')).toBeNull();
    expect(within(postcard).queryByText('角色')).toBeNull();
    expect(within(postcard).queryByText('所属团队')).toBeNull();
    expect(within(postcard).queryByText('启用')).toBeNull();
    expect(within(postcard).queryByText('额度平稳')).toBeNull();
    expect(within(postcard).queryByText('额度需关注')).toBeNull();
    expect(within(postcard).queryByRole('button', { name: '查看账号与安全' })).toBeNull();
    expect(within(postcard).getByText('计入额度的 Token · 已用 / 额度')).toBeTruthy();
    expect(within(postcard).getByText('费用 · 已用 / 额度')).toBeTruthy();
    expect(within(postcard).queryByText('本月请求')).toBeNull();
    expect(within(postcard).queryByText('调用智能体')).toBeNull();
    expect(screen.getByLabelText('额度信息')).toBeTruthy();
    expect(screen.getByRole('heading', { name: '用量洞察' })).toBeTruthy();
    expect(screen.getByLabelText('张小明用量洞察')).toBeTruthy();
    expect(screen.getByRole('button', { name: '导出用量洞察' })).toBeTruthy();
    const usageMetricGroup = screen.getByLabelText('用量指标');
    expect(usageMetricGroup).toBeTruthy();
    expect(within(usageMetricGroup).getByRole('button', { name: /Token 用量/ })).toBeTruthy();
    expect(within(usageMetricGroup).getByRole('button', { name: /费用/ })).toBeTruthy();
    expect(within(usageMetricGroup).getByRole('button', { name: /请求数/ })).toBeTruthy();
    expect(
      within(usageMetricGroup).getByRole('button', { name: /Token 用量\s*70万/ })
    ).toBeTruthy();
    expect(within(usageMetricGroup).getByRole('button', { name: /费用\s*￥74\.00/ })).toBeTruthy();
    expect(within(usageMetricGroup).getByRole('button', { name: /请求数\s*288 次/ })).toBeTruthy();
    expect(within(usageMetricGroup).getByText('成功')).toBeTruthy();
    expect(within(usageMetricGroup).getByText('284 次')).toBeTruthy();
    expect(within(usageMetricGroup).getByText('失败')).toBeTruthy();
    expect(within(usageMetricGroup).getByText('4 次')).toBeTruthy();
    expect(within(usageMetricGroup).getByText('输入')).toBeTruthy();
    expect(within(usageMetricGroup).getByText('输出')).toBeTruthy();
    // 缓存分桶有值才展示；本用例 fixture 全为 0
    expect(within(usageMetricGroup).queryByText('隐式缓存命中')).toBeNull();
    expect(within(usageMetricGroup).queryByText('显式缓存读取')).toBeNull();
    expect(within(usageMetricGroup).queryByText('显式缓存创建')).toBeNull();
    expect(screen.queryByText('当前对象')).toBeNull();
    expect(screen.queryByText('个人维度')).toBeNull();
    expect(screen.queryByText('日-小时')).toBeNull();
    expect(screen.queryByText('月-日')).toBeNull();
    const naturalPeriodControl = screen.getByLabelText('用量自然时间范围');
    fireEvent.click(within(naturalPeriodControl).getByRole('button', { name: '自然月' }));
    expect(naturalPeriodControl).toBeTruthy();
    expect(
      within(naturalPeriodControl)
        .getByRole('button', { name: '自然月' })
        .getAttribute('aria-pressed')
    ).toBe('true');
    expect(within(naturalPeriodControl).getByLabelText('选择统计时间')).toBeTruthy();
    expect(within(naturalPeriodControl).getByLabelText('上一个自然月')).toBeTruthy();
    expect(within(naturalPeriodControl).getByLabelText('下一个自然月')).toBeTruthy();
    expect(screen.getByRole('heading', { name: /Token 用量趋势/ })).toBeTruthy();
    const now = new Date();
    expect(
      screen.getByText(new RegExp(`自然月 · ${now.getFullYear()}-${now.getMonth() + 1}`))
    ).toBeTruthy();
    expect(screen.getByRole('link', { name: /查看明细/ }).getAttribute('href')).toBe(
      '/profile/token'
    );
    expect(within(naturalPeriodControl).getByRole('button', { name: '自然日' })).toBeTruthy();
    expect(within(naturalPeriodControl).getByRole('button', { name: '自然周' })).toBeTruthy();
    expect(within(naturalPeriodControl).getByRole('button', { name: '自然年' })).toBeTruthy();
    expect(within(naturalPeriodControl).getByRole('button', { name: '回到当前周期' })).toBeTruthy();
    expect(screen.queryByLabelText('选择自然月')).toBeNull();
    expect(screen.queryByText('快捷选择')).toBeNull();
    expect(screen.getByLabelText('张小明Token 用量趋势图')).toBeTruthy();
    expect(screen.queryByText('查看用量趋势')).toBeNull();
    expect(screen.queryByRole('button', { name: '查看趋势' })).toBeNull();
    expect(screen.queryByRole('heading', { name: '个人额度' })).toBeNull();
    expect(screen.getByRole('heading', { name: '智能体分布' })).toBeTruthy();
    expect(screen.getByRole('heading', { name: '模型用量' })).toBeTruthy();
    expect(screen.getByLabelText('张小明Token 用量模型用量')).toBeTruthy();
    expect(screen.queryByRole('heading', { name: '智能体 Token 分布' })).toBeNull();
    expect(screen.queryByRole('heading', { name: '智能体费用分布' })).toBeNull();
    expect(screen.queryByRole('heading', { name: '智能体请求分布' })).toBeNull();
    expect(screen.getAllByText('测试企业 / 全职').length).toBeGreaterThan(0);
    expect(screen.queryByText('团队 Token 额度')).toBeNull();
    expect(screen.queryByText('团队费用额度')).toBeNull();
    expect(screen.getAllByText('Token 用量').length).toBeGreaterThan(0);
    expect(screen.getAllByText('费用').length).toBeGreaterThan(0);
    expect(screen.getAllByText('请求数').length).toBeGreaterThan(0);
    expect(screen.getByText('客服智能体')).toBeTruthy();
    expect(screen.getByText('数据分析智能体')).toBeTruthy();
    expect(screen.getAllByText('GPT-4.1').length).toBeGreaterThan(0);
    expect(screen.getAllByText('Claude 3.5 Sonnet').length).toBeGreaterThan(0);
    expect(screen.getByLabelText('张小明Token 用量智能体分布')).toBeTruthy();
    expect(screen.queryByRole('button', { name: '查看分布' })).toBeNull();
    expect(screen.queryByRole('columnheader', { name: '合计 Token' })).toBeNull();
    expect(screen.queryByText('用量中心')).toBeNull();
    expect(screen.queryByText('常用入口')).toBeNull();
    expect(screen.queryByText('插件配置')).toBeNull();
    expect(screen.queryByRole('link', { name: /模型偏好/ })).toBeNull();
    expect(screen.queryByText('可用模型')).toBeNull();
    expect(screen.queryByRole('heading', { name: 'Token 用量分析' })).toBeNull();
    expect(screen.queryByText('接口待接入')).toBeNull();
    expect(container.querySelector('.profile-right-rail')).toBeNull();
    expect(screen.queryByLabelText('个人中心辅助信息')).toBeNull();
    expect(screen.getByLabelText('个人中心模块')).toBeTruthy();
  });

  it('drills from a natural month bucket into a natural day range', async () => {
    renderProfile();
    fireEvent.click(
      within(screen.getByLabelText('用量自然时间范围')).getByRole('button', { name: '自然月' })
    );

    const naturalPeriodControl = screen.getByLabelText('用量自然时间范围');
    expect(
      within(naturalPeriodControl)
        .getByRole('button', { name: '自然月' })
        .getAttribute('aria-pressed')
    ).toBe('true');

    const trendChart = await screen.findByLabelText('张小明Token 用量趋势图');
    fireEvent.click(within(trendChart).getAllByRole('button')[0]);

    await waitFor(() => {
      expect(
        within(naturalPeriodControl)
          .getByRole('button', { name: '自然日' })
          .getAttribute('aria-pressed')
      ).toBe('true');
    });
  });

  it('loads agent distribution on the overview by default', async () => {
    renderProfile();

    expect(await screen.findByText('客服智能体')).toBeTruthy();
    expect(screen.getByLabelText('张小明Token 用量智能体分布')).toBeTruthy();
    expect(screen.getByLabelText('张小明Token 用量模型用量')).toBeTruthy();
    expect(screen.getAllByText('GPT-4.1').length).toBeGreaterThan(0);

    fireEvent.click(
      within(screen.getByLabelText('用量指标')).getByRole('button', { name: /费用/ })
    );

    expect(screen.getByLabelText('张小明费用智能体分布')).toBeTruthy();
    expect(screen.getByLabelText('张小明费用模型用量')).toBeTruthy();

    const insightCalls = sharedMock.useSelfUsage.mock.calls.filter((call) => {
      const params = call[0];
      return (
        params &&
        typeof params === 'object' &&
        ('period' in params || ('from' in params && 'to' in params)) &&
        typeof (params as { sections?: string }).sections === 'string' &&
        String((params as { sections?: string }).sections).includes('by_agent') &&
        String((params as { sections?: string }).sections).includes('by_model')
      );
    });
    expect(insightCalls.length).toBeGreaterThan(0);
    expect(insightCalls.every((call) => !('month' in (call[0] as object)))).toBe(true);
  });

  it('keeps the overview usage request bound to the selected metric dimension', async () => {
    renderProfile();

    fireEvent.click(
      within(screen.getByLabelText('用量指标')).getByRole('button', { name: /费用/ })
    );

    await waitFor(() => {
      const costInsightCall = sharedMock.useSelfUsage.mock.calls.find((call) => {
        const params = call[0];
        return (
          params &&
          typeof params === 'object' &&
          ('period' in params || 'from' in params) &&
          (params as { metric?: string }).metric === 'cost' &&
          String((params as { sections?: string }).sections).includes('by_agent')
        );
      });
      expect(costInsightCall).toBeTruthy();
    });
  });

  it('uses the left rail as routed menu links instead of hash anchors', () => {
    renderProfile();

    expect(screen.queryByText('管理会员权益')).toBeNull();
    expect(screen.queryByText('专属算力额度')).toBeNull();

    const menu = screen.getByLabelText('个人中心菜单');
    expect(within(menu).getByText('平台功能反馈')).toBeTruthy();
    expect(within(menu).getByRole('button', { name: /提交反馈/ })).toBeTruthy();

    const links = within(menu).getAllByRole('link');
    expect(links.some((link) => link.getAttribute('href')?.startsWith('#'))).toBe(false);
    expect(links.some((link) => link.getAttribute('href') === '/usage')).toBe(false);
    expect(
      within(menu)
        .getByRole('link', { name: /我的 KeeCo/ })
        .getAttribute('href')
    ).toBe('/profile');
    expect(
      within(menu)
        .getByRole('link', { name: /Token 用量/ })
        .getAttribute('aria-current')
    ).toBe('page');
    expect(
      within(menu)
        .getByRole('link', { name: /Token 用量/ })
        .getAttribute('href')
    ).toBe('/profile/token');
    expect(
      within(menu)
        .getByRole('link', { name: /费用账单/ })
        .getAttribute('href')
    ).toBe('/profile/billing');
    expect(within(menu).queryByRole('link', { name: '模型偏好' })).toBeNull();
    expect(within(menu).getByRole('link', { name: '模型服务' }).getAttribute('href')).toBe(
      '/profile/model-access'
    );
    expect(within(menu).getByRole('link', { name: 'API Keys' }).getAttribute('href')).toBe(
      '/profile/api-keys'
    );
    for (const migratedLabel of ['渠道绑定', '账号与安全', '通知中心']) {
      expect(within(menu).queryByRole('link', { name: migratedLabel })).toBeNull();
    }
  });

  it('shows and copies the authoritative account ID instead of the member user ID', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText }
    });
    renderProfile();
    const copy = screen.getByRole('button', { name: '复制账号 ID' });
    expect(copy.textContent).toBe('019f5aa0-1234-7000-8000-123456789abc');
    fireEvent.click(copy);
    await waitFor(() =>
      expect(writeText).toHaveBeenCalledWith('019f5aa0-1234-7000-8000-123456789abc')
    );
    expect(writeText).not.toHaveBeenCalledWith('user-12345678');
  });

  it('opens the unified profile without requesting remote billing or usage', () => {
    connectionMock.mockReturnValue({ data: { mode: 'local', connections: [] } });
    renderProfile('/profile');
    expect(screen.getByText('统一名片页面')).toBeTruthy();
    expect(sharedMock.useSelfProfile).not.toHaveBeenCalled();
    expect(sharedMock.useSelfUsage).not.toHaveBeenCalled();
    expect(sharedMock.useAccountQuotas).not.toHaveBeenCalled();
    expect(screen.queryByRole('link', { name: 'Token 用量' })).toBeNull();
    expect(screen.queryByRole('link', { name: '费用账单' })).toBeNull();
  });

  it('removes the retired personal-center navigation', () => {
    renderProfile();
    for (const name of ['任务委托', '委托与预算', '退出与迁移', '退出云端', '下载应用'])
      expect(screen.queryByRole('link', { name })).toBeNull();
  });

  it('omits downloads from local and connected account settings on Web and desktop', () => {
    try {
      vi.stubGlobal('keecoHost', undefined);
      for (const mode of ['cloud', 'local']) {
        connectionMock.mockReturnValue({ data: { mode, connections: [] } });
        const view = renderProfile('/profile');
        expect(screen.queryByRole('link', { name: '下载应用' })).toBeNull();
        view.unmount();
      }
      vi.stubGlobal('keecoHost', { version: 1, getStatus: vi.fn(), onStatus: vi.fn() });
      renderProfile();
      expect(screen.queryByRole('link', { name: '下载应用' })).toBeNull();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it.each([
    [{ isLoading: true }, '正在读取账号 ID…'],
    [{ isError: true }, '账号 ID 读取失败'],
    [{ data: { contexts: [] } }, '账号 ID 暂不可用'],
    [{ isError: true, data: { accountId: 'stale-account', contexts: [] } }, '账号 ID 读取失败']
  ])(
    'does not substitute a member ID when account identity is unavailable (%j)',
    (state, label) => {
      sharedMock.useAccountWorkContexts.mockReturnValue(state);
      renderProfile();
      const copy = screen.getByRole('button', { name: '复制账号 ID' }) as HTMLButtonElement;
      expect(copy.disabled).toBe(true);
      expect(copy.textContent).toBe(label);
      expect(copy.textContent).not.toContain('user-12345678');
    }
  );

  it('opens model services through one connection entry without inline setup forms', async () => {
    renderProfile('/profile/model-access');
    expect(screen.getByRole('link', { name: '模型服务' }).getAttribute('href')).toBe(
      '/profile/model-access'
    );
    expect(await screen.findByRole('button', { name: '连接服务' })).toBeTruthy();
    expect(screen.queryByLabelText('API 地址')).toBeNull();
    expect(screen.queryByText('个人供应商')).toBeNull();
  });

  it('requires a model and copies a key repeatedly from the server without displaying the token', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } });
    const copy = vi
      .spyOn(gatewayAPIKeysApi, 'copy')
      .mockResolvedValue({ token: 'isolated-test-token' });
    const create = vi.fn().mockResolvedValue({
      id: 'key-a',
      name: 'Laptop',
      modelScope: ['model-a'],
      tokenPreview: 'masked',
      status: 'active',
      recoverable: true
    });
    sharedMock.useCreateGatewayAPIKey.mockReturnValue({ mutateAsync: create, isPending: false });
    renderProfile('/profile/api-keys');
    fireEvent.click(screen.getByRole('button', { name: /新建 API Key/ }));
    const dialog = await findModalDialog('新建 API Key');
    expect(within(dialog).queryByRole('radio')).toBeNull();
    fireEvent.change(within(dialog).getByRole('textbox', { name: '名称' }), {
      target: { value: 'Laptop' }
    });
    const submit = within(dialog).getByRole('button', { name: '创建密钥' });
    expect(submit).toHaveProperty('disabled', true);
    fireEvent.click(within(dialog).getByRole('checkbox', { name: /Chat/ }));
    fireEvent.click(submit);
    const details = await screen.findByRole('dialog', { name: '接入信息' });
    expect(create).toHaveBeenCalledWith({
      name: 'Laptop',
      modelScope: ['model-a'],
      expiresAt: expect.any(String)
    });
    const button = within(details).getByRole('button', { name: '复制密钥 Laptop' });
    for (const attempt of [1, 2]) {
      fireEvent.click(button);
      await waitFor(() => expect(writeText).toHaveBeenCalledTimes(attempt));
      expect(copy).toHaveBeenCalledTimes(attempt);
      expect(writeText).toHaveBeenLastCalledWith('isolated-test-token');
      expect(document.body.textContent).not.toContain('isolated-test-token');
      await waitFor(() => expect(button).not.toHaveProperty('disabled', true));
    }
    copy.mockRestore();
  });

  it('only issues a QR on demand and cancels it without dismissing the key details', async () => {
    const ticket = 'q'.repeat(43);
    const transfer = vi.spyOn(gatewayAPIKeysApi, 'transfer').mockResolvedValue({
      ticket,
      expiresAt: new Date(Date.now() + 120_000).toISOString()
    });
    const cancel = vi
      .spyOn(gatewayAPIKeysApi, 'cancelTransfer')
      .mockResolvedValue({ cancelled: true });
    const copy = vi.spyOn(gatewayAPIKeysApi, 'copy');
    sharedMock.useGatewayAPIKeys.mockReturnValue({
      data: [
        {
          id: 'key-a',
          name: '手机',
          status: 'active',
          tokenPreview: 'masked',
          modelScope: ['model-a'],
          recoverable: true
        }
      ]
    });
    renderProfile('/profile/api-keys');
    fireEvent.click(screen.getByRole('button', { name: '接入信息 手机' }));
    const info = await screen.findByRole('dialog', { name: '接入信息' });
    expect(transfer).not.toHaveBeenCalled();
    expect(document.querySelector('.keeco-qr')).toBeNull();
    fireEvent.click(within(info).getByRole('button', { name: '手机扫码添加' }));
    const popup = await screen.findByRole('dialog', { name: '手机扫码添加' });
    await waitFor(() => expect(popup.querySelector('.keeco-qr svg')).toBeTruthy());
    expect(popup.textContent).not.toContain(ticket);
    expect(transfer).toHaveBeenCalledWith('key-a');
    expect(copy).not.toHaveBeenCalled();
    fireEvent.keyDown(popup.querySelector('button')!, { key: 'Escape' });
    await waitFor(() => expect(cancel).toHaveBeenCalledWith('key-a', ticket));
    expect(document.querySelector('.keeco-qr')).toBeNull();
    expect(screen.getByRole('dialog', { name: '接入信息' })).toBe(info);
  });

  it('shows the granted models and does not offer copy for expired keys', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } });
    sharedMock.useGatewayKeyModels.mockReturnValue({
      data: [
        { id: 'a', name: 'Flash', modelId: 'private/flash', provider: 'H100' },
        { id: 'b', name: 'Embed', modelId: 'private/vendor/embed:2', provider: 'H100' }
      ]
    });
    const key = {
      id: 'a',
      name: '工作机',
      status: 'active',
      tokenPreview: 'masked',
      modelScope: ['a', 'b'],
      recoverable: true
    };
    sharedMock.useGatewayAPIKeys.mockReturnValue({
      data: [
        key,
        { ...key, id: 'b', name: '临时任务', expiresAt: '2020-01-01T00:00:00Z', modelScope: ['a'] }
      ]
    });
    renderProfile('/profile/api-keys');
    expect(screen.getByText('+1')).toBeTruthy();
    expect(screen.getByText('已过期')).toBeTruthy();
    const copy = screen.getByRole('button', { name: '复制密钥 工作机' });
    expect(copy.textContent).toBe('');
    expect(copy.previousElementSibling?.textContent).toBe(key.tokenPreview);
    expect(screen.queryByRole('button', { name: '复制密钥 临时任务' })).toBeNull();
    expect(screen.getByRole('button', { name: '手机扫码添加 工作机' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: '手机扫码添加 临时任务' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: '接入信息 工作机' }));
    const info = await screen.findByRole('dialog', { name: '接入信息' });
    const baseUrl = `${window.location.origin}/api/llm/v1`;
    expect(within(info).getByText(baseUrl)).toBeTruthy();
    fireEvent.click(within(info).getByRole('button', { name: '复制 Base URL' }));
    await waitFor(() => expect(writeText).toHaveBeenLastCalledWith(baseUrl));
    for (const id of ['private/flash', 'private/vendor/embed:2']) {
      const field = within(info).getByText(id).parentElement!;
      fireEvent.click(within(field).getByRole('button', { name: /复制 模型调用标识/ }));
      await waitFor(() => expect(writeText).toHaveBeenLastCalledWith(id));
    }
  });

  it('starts the clipboard write on click while the API key is still loading', async () => {
    class Item {
      constructor(readonly data: Record<string, Promise<Blob>>) {}
    }
    vi.stubGlobal('ClipboardItem', Item);
    const write = vi.fn(async ([item]: Item[]) => {
      await item!.data['text/plain'];
    });
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { write } });
    let resolve!: (data: { token: string }) => void;
    const request = new Promise<{ token: string }>((done) => {
      resolve = done;
    });
    const copy = vi.spyOn(gatewayAPIKeysApi, 'copy').mockReturnValue(request);
    sharedMock.useGatewayAPIKeys.mockReturnValue({
      data: [
        {
          id: 'key-a',
          name: 'Laptop',
          status: 'active',
          recoverable: true,
          tokenPreview: 'masked',
          modelScope: ['model-a']
        }
      ]
    });
    renderProfile('/profile/api-keys');
    fireEvent.click(screen.getByRole('button', { name: '复制密钥 Laptop' }));
    expect(write).toHaveBeenCalledOnce();
    expect(copy).toHaveBeenCalledOnce();
    const token = 'keeco-sk-' + 'a'.repeat(48);
    resolve({ token });
    const blob = await write.mock.calls[0]![0][0]!.data['text/plain']!;
    expect(await blob.text()).toBe(token);
    expect(document.body.textContent).not.toContain(token);
  });

  it('distinguishes an API key read error from an empty list and supports retry', () => {
    const refetch = vi.fn();
    sharedMock.useGatewayAPIKeys.mockReturnValue({
      data: [],
      isLoading: false,
      error: new Error('offline'),
      refetch
    });
    renderProfile('/profile/api-keys');
    expect(screen.getByText('API Key 加载失败')).toBeTruthy();
    expect(screen.queryByText('暂无 API Key')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: '重试' }));
    expect(refetch).toHaveBeenCalledOnce();
  });

  it('retains an API key draft after failed creation and retries once', async () => {
    const create = vi
      .fn()
      .mockRejectedValueOnce(new Error('创建暂不可用'))
      .mockResolvedValue({
        id: 'key-retry',
        modelScope: ['model-a'],
        name: 'Retry key',
        status: 'active',
        tokenPreview: 'masked',
        recoverable: true
      });
    sharedMock.useCreateGatewayAPIKey.mockReturnValue({ mutateAsync: create, isPending: false });
    renderProfile('/profile/api-keys');
    fireEvent.click(screen.getByRole('button', { name: /新建 API Key/ }));
    const dialog = await findModalDialog('新建 API Key');
    const input = within(dialog).getByRole('textbox', { name: '名称' });
    fireEvent.change(input, { target: { value: 'Retry key' } });
    fireEvent.click(within(dialog).getByRole('checkbox', { name: /Chat/ }));
    fireEvent.click(within(dialog).getByRole('button', { name: /创\s*建/ }));
    await within(dialog).findByText('创建暂不可用');
    expect(input).toHaveProperty('value', 'Retry key');
    fireEvent.click(within(dialog).getByRole('button', { name: /创\s*建/ }));
    await screen.findByRole('dialog', { name: '接入信息' });
    expect(create).toHaveBeenCalledTimes(2);
    expect(create).toHaveBeenLastCalledWith({
      name: 'Retry key',
      modelScope: ['model-a'],
      expiresAt: expect.any(String)
    });
  });

  it('keeps failed API key deletion open for retry and cancellation never deletes', async () => {
    const deleteKey = vi
      .fn()
      .mockRejectedValueOnce(new Error('删除暂不可用'))
      .mockResolvedValue(undefined);
    sharedMock.useDeleteGatewayAPIKey.mockReturnValue({ mutateAsync: deleteKey, isPending: false });
    sharedMock.useGatewayAPIKeys.mockReturnValue({
      data: [
        {
          id: 'key-retry',
          name: 'Retry key',
          modelScope: ['model-a'],
          recoverable: true,
          tokenPreview: 'sk-…',
          status: 'active',
          createdAt: '2026-07-01T00:00:00Z'
        }
      ],
      isLoading: false,
      error: null,
      refetch: vi.fn()
    });
    render(
      <ConfigProvider theme={{ token: { motion: false } }}>
        <AntdApp>
          <MemoryRouter initialEntries={['/profile/api-keys']}>
            <ProfilePage />
          </MemoryRouter>
        </AntdApp>
      </ConfigProvider>
    );
    fireEvent.click(screen.getByRole('button', { name: '撤销 Retry key' }));
    let dialog = await screen.findByRole('dialog', { name: '撤销 API Key' });
    fireEvent.click(within(dialog).getByRole('button', { name: '取消' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(deleteKey).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: '撤销 Retry key' }));
    dialog = await screen.findByRole('dialog', { name: '撤销 API Key' });
    fireEvent.click(within(dialog).getByRole('button', { name: '确认撤销' }));
    await within(dialog).findByText('操作未完成，请重试。');
    expect(deleteKey).toHaveBeenCalledTimes(1);
    fireEvent.click(within(dialog).getByRole('button', { name: '确认撤销' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(deleteKey).toHaveBeenCalledTimes(2);
  });

  it('submits platform feedback from the full profile card', async () => {
    renderProfile();

    const menu = screen.getByLabelText('个人中心菜单');
    fireEvent.click(within(menu).getByRole('button', { name: /提交反馈/ }));

    const dialog = await findModalDialog('平台功能反馈');
    expect(screen.getByText('扫码打开当前平台入口')).toBeTruthy();
    fireEvent.change(screen.getByPlaceholderText('例如：希望首页支持常用能力置顶'), {
      target: { value: '希望支持常用能力置顶' }
    });
    fireEvent.change(screen.getByPlaceholderText('描述遇到的问题、期望的体验或可改进的流程'), {
      target: { value: '希望个人中心和全局反馈入口保持一致，方便员工随时提建议。' }
    });
    fireEvent.click(within(dialog).getByRole('button', { name: /提\s*交/ }));

    await waitFor(() =>
      expect(submitFeedback).toHaveBeenCalledWith(
        expect.objectContaining({
          title: '希望支持常用能力置顶',
          category: 'experience',
          source: 'app-platform-feedback'
        })
      )
    );
  });

  it('renders token usage inside the profile route', () => {
    renderProfile('/profile/token');

    const menu = screen.getByLabelText('个人中心菜单');
    expect(
      within(menu)
        .getByRole('link', { name: /Token 用量/ })
        .getAttribute('aria-current')
    ).toBe('page');
    expect(screen.getByRole('heading', { name: 'Token 用量' })).toBeTruthy();
    expect(screen.getByRole('heading', { name: '智能体用量排行' })).toBeTruthy();
    expect(screen.getAllByText('客服智能体').length).toBeGreaterThan(0);
    expect(screen.getAllByText('06-12').length).toBeGreaterThan(0);
    expect(screen.queryByRole('heading', { name: '费用与账单' })).toBeNull();
    expect(screen.queryByLabelText('个人中心辅助信息')).toBeNull();
  });

  it('renders billing as a multi-section profile page without jumping to usage center', () => {
    const { container } = renderProfile('/profile/billing');

    expect(screen.getByRole('heading', { name: '费用账单' })).toBeTruthy();
    expect(screen.getByLabelText('费用关键指标')).toBeTruthy();
    expect(screen.getByText('平均单次')).toBeTruthy();
    expect(screen.getByRole('heading', { name: '费用趋势' })).toBeTruthy();
    expect(screen.getByRole('heading', { name: '智能体费用分布' })).toBeTruthy();
    expect(screen.getByRole('heading', { name: '本结算周期模型明细' })).toBeTruthy();
    expect(screen.getAllByText('2026-08-06 ～ 2026-09-05').length).toBeGreaterThan(0);
    expect(screen.getByLabelText('个人用量排行图')).toBeTruthy();
    expect(screen.getAllByRole('table').length).toBeGreaterThan(0);
    expect(screen.getByRole('columnheader', { name: '请求数' })).toBeTruthy();
    const table = screen.getByRole('table', { name: '本结算周期模型明细' });
    expect(within(table).getByRole('columnheader', { name: '合计 Token' })).toBeTruthy();
    const total = within(table).getByRole('button', { name: '合计' });
    expect(total.getAttribute('aria-expanded')).toBe('false');
    fireEvent.click(total);
    const detail = document.getElementById(total.getAttribute('aria-controls')!)!;
    expect(within(detail).getByText('输入 Token')).toBeTruthy();
    expect(within(detail).getByText('输出 Token')).toBeTruthy();
    expect(within(detail).getByText('显式缓存读取')).toBeTruthy();
    expect(total.getAttribute('aria-expanded')).toBe('true');
    expect(screen.queryByRole('heading', { name: '费用建议' })).toBeNull();
    expect(screen.getAllByText('客服智能体').length).toBeGreaterThan(0);
    expect(container.querySelector('.profile-billing-dashboard-grid')).toBeTruthy();
    expect(screen.queryByLabelText('个人中心辅助信息')).toBeNull();

    const links = screen.getAllByRole('link');
    expect(links.some((link) => link.getAttribute('href') === '/usage')).toBe(false);
  });
  it.each(['/profile/token', '/profile/billing'])(
    'uses the same snapshot for model totals and available quota on %s',
    (path) => {
      const previous = sharedMock.useSelfUsage.getMockImplementation()!;
      sharedMock.useSelfUsage.mockImplementation((params, options) => {
        const value = previous(params, options);
        if (!value?.data) return value;
        const data = value.data;
        const model = {
          ...data.totals,
          id: 'model-fixture',
          label: '已退款模型用量',
          costCents: 81856,
          totalTokens: 39602559
        };
        return {
          ...value,
          data: {
            ...data,
            totals: model,
            byModel: [model],
            memberQuota: {
              tenantId: 'tenant-a',
              subjectType: 'user',
              subjectId: 'user-12345678',
              month: '2026-10',
              billingPeriod: {
                cycleDay: 6,
                key: '2026-10',
                start: '2026-10-05T16:00:00Z',
                end: '2026-11-05T16:00:00Z'
              },
              costLimitCents: 200000,
              usedCostCents: 81856,
              usedTokens: 39602559,
              tokenLimit: 0,
              reservedCostCents: 665,
              availableCostCents: 117479,
              reservedCost: '6.658033050000'
            }
          }
        };
      });
      renderProfile(path);
      expect(screen.getByRole('heading', { name: '本结算周期模型明细' })).toBeTruthy();
      expect(screen.getByText('已退款模型用量')).toBeTruthy();
      expect(screen.getByText('合计')).toBeTruthy();
      expect(screen.getByText('￥1,174.79')).toBeTruthy();
      expect(screen.getByText('￥818.56 / ￥2,000.00')).toBeTruthy();
      expect(screen.getByText('账期 2026-10-06 ～ 2026-11-05')).toBeTruthy();
      expect(screen.getByRole('button', { name: '刷新' })).toBeTruthy();
    }
  );
});

function authorizedModelFixture() {
  return {
    modelId: 'qwen-plus',
    upstreamModelId: 'qwen-plus',
    displayName: 'Qwen Plus',
    modelTypes: ['文本生成'],
    modelFeatures: ['Tools', 'Json'],
    contextLength: 128000,
    providerId: 'dashscope',
    providerName: '阿里云百炼',
    providerKind: 'openai_compatible',
    baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
    priceCurrency: 'CNY',
    inputPriceCurrency: 'CNY',
    outputPriceCurrency: 'CNY',
    cachePriceCurrency: 'CNY',
    inputPriceCentsPer1k: 1,
    outputPriceCentsPer1k: 2,
    cachePriceCentsPer1k: 0,
    implicitCacheHitPriceCentsPer1k: 0,
    explicitCacheReadPriceCentsPer1k: 0,
    explicitCacheCreate5mPriceCentsPer1k: 0,
    explicitCacheCreate1hPriceCentsPer1k: 0
  };
}
