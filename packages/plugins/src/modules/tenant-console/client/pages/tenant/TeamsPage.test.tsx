import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { App as AntdApp } from 'antd';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ManagementToolbarContext } from '@keeco/shared/auth/ManagementScopeContext';
import TeamsPage, { teamErrorMessage, teamMembersErrorMessage } from './TeamsPage';

const { members, teams } = vi.hoisted(() => ({
  teams: [] as Array<Record<string, unknown>>,
  members: {
    data: {
      members: [
        {
          id: 'member-1',
          tenantId: 'Tenant123456',
          email: 'li@example.com',
          displayName: '李工',
          status: 'active',
          roles: ['member'],
          externalRoles: [],
          teamIds: [],
          teamNames: [],
          monthlyTokens: 0,
          monthlyCostCents: 0,
          quotaTokenLimit: 0,
          quotaCostLimitYuan: 0,
          quotaWarningThresholds: [80, 100],
          quotaOveragePolicy: 'block',
          quotaStatus: 'active',
          apiKeyCount: 4,
          runningAgentCount: 0,
          risks: [],
          createdAt: '2026-01-01T00:00:00.000Z',
          updatedAt: '2026-01-01T00:00:00.000Z'
        }
      ]
    },
    isLoading: false,
    isFetching: false,
    isError: false,
    error: null,
    refetch: vi.fn()
  }
}));

vi.mock('@keeco/shared/auth', async () => ({
  ...(await vi.importActual('@keeco/shared/auth')),
  useCan: () => true
}));

vi.mock('@keeco/shared/hooks', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  useMembersGovernance: () => members,
  useTeams: () => ({ data: teams, isLoading: false, isFetching: false, isError: false }),
  useCreateTeam: () => ({ mutateAsync: vi.fn(), isPending: false }),
  useUpdateTeam: () => ({ mutateAsync: vi.fn(), isPending: false }),
  useDeleteTeam: () => ({ mutateAsync: vi.fn(), isPending: false }),
  useMoveTeamMembers: () => ({ mutateAsync: vi.fn(), isPending: false }),
  useRemoveTeamMember: () => ({ mutateAsync: vi.fn(), isPending: false }),
  useUpsertQuotaPolicy: () => ({ mutateAsync: vi.fn(), isPending: false }),
  useTenantUsage: () => ({ data: undefined, error: null, isLoading: false })
}));

describe('TeamsPage member detail', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    teams.length = 0;
  });
  afterEach(cleanup);

  it('shows the team default member token limit, matching the member quota block', async () => {
    teams.push({
      id: 'team-1',
      name: '交付组',
      status: 'active',
      memberCount: 3,
      activeCount: 2,
      monthlyTokenLimit: 0,
      monthlyCostLimitCents: 0,
      memberMonthlyTokenLimit: 500000,
      memberMonthlyCostLimitCents: 0,
      createdAt: '2026-01-01T00:00:00.000Z'
    });
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={client}>
        <AntdApp>
          <ManagementToolbarContext.Provider
            value={{ name: '星河科技', busy: false, chooseScope: vi.fn(async () => undefined) }}
          >
            <MemoryRouter
              initialEntries={['/tenant/teams?tid=Tenant123456&team=team-1&teamView=manage']}
            >
              <TeamsPage />
            </MemoryRouter>
          </ManagementToolbarContext.Provider>
        </AntdApp>
      </QueryClientProvider>
    );
    // The member quota block renders the team default member token limit
    // alongside the default cost; the team-info grid must not drop the tokens.
    const info = within(await screen.findByText('团队信息').then((el) => el.closest('section')!));
    expect(info.getByText('成员默认 Tokens')).toBeTruthy();
    expect(info.getByText('500,000 Tokens')).toBeTruthy();
  });

  it('shows how many active API keys a member holds', async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={client}>
        <AntdApp>
          <ManagementToolbarContext.Provider
            value={{ name: '星河科技', busy: false, chooseScope: vi.fn(async () => undefined) }}
          >
            <MemoryRouter initialEntries={['/tenant/teams?tid=Tenant123456']}>
              <TeamsPage />
            </MemoryRouter>
          </ManagementToolbarContext.Provider>
        </AntdApp>
      </QueryClientProvider>
    );
    fireEvent.click(await screen.findByRole('button', { name: '管理成员 李工' }));
    const dialog = within(await screen.findByRole('dialog'));
    expect(dialog.getByText('活跃 API Key')).toBeTruthy();
    expect(dialog.getByText('4 个')).toBeTruthy();
  });

  it('shows a member quota’s warning thresholds and overage handling', async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={client}>
        <AntdApp>
          <ManagementToolbarContext.Provider
            value={{ name: '星河科技', busy: false, chooseScope: vi.fn(async () => undefined) }}
          >
            <MemoryRouter initialEntries={['/tenant/teams?tid=Tenant123456']}>
              <TeamsPage />
            </MemoryRouter>
          </ManagementToolbarContext.Provider>
        </AntdApp>
      </QueryClientProvider>
    );
    fireEvent.click(await screen.findByRole('button', { name: '管理成员 李工' }));
    const dialog = within(await screen.findByRole('dialog'));
    expect(dialog.getByText('预警阈值')).toBeTruthy();
    expect(dialog.getByText('80% · 100%')).toBeTruthy();
    expect(dialog.getByText('超额处理')).toBeTruthy();
    expect(dialog.getByText('拦截超额调用')).toBeTruthy();
  });

  it('names English team errors in Chinese and keeps Chinese server messages', () => {
    const unavailable = new Error('Team or member is unavailable in this organization.');
    expect(teamErrorMessage(unavailable, '保存团队失败')).toBe(
      '团队或成员已不存在，请刷新后重试。'
    );
    expect(teamMembersErrorMessage(unavailable, '移出团队失败')).toBe(
      '团队或成员已不存在，请刷新后重试。'
    );
    expect(teamErrorMessage(new Error('unexpected backend failure'), '保存团队失败')).toBe(
      '保存团队失败'
    );
    expect(teamMembersErrorMessage(new Error('unexpected backend failure'), '移出团队失败')).toBe(
      '移出团队失败'
    );
    expect(teamErrorMessage(new Error('请先移出成员及下级团队。'), '删除团队失败')).toBe(
      '请先移出成员及下级团队。'
    );
    expect(teamErrorMessage(new Error('team name already exists under the same parent'), 'x')).toBe(
      '同一上级团队下已存在同名团队'
    );
    expect(teamErrorMessage(new Error('同一上级团队下已存在同名团队。'), 'x')).toBe(
      '同一上级团队下已存在同名团队'
    );
    expect(teamMembersErrorMessage(new Error('未找到该团队成员。'), 'x')).toBe(
      '该成员已不在当前团队。'
    );
    expect(teamErrorMessage(new Error('团队或成员在当前企业中不存在或不可用。'), 'x')).toBe(
      '团队或成员已不存在，请刷新后重试。'
    );
  });

  it('dates when the member joined, matching the user management list', async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={client}>
        <AntdApp>
          <ManagementToolbarContext.Provider
            value={{ name: '星河科技', busy: false, chooseScope: vi.fn(async () => undefined) }}
          >
            <MemoryRouter initialEntries={['/tenant/teams?tid=Tenant123456']}>
              <TeamsPage />
            </MemoryRouter>
          </ManagementToolbarContext.Provider>
        </AntdApp>
      </QueryClientProvider>
    );
    fireEvent.click(await screen.findByRole('button', { name: '管理成员 李工' }));
    const dialog = within(await screen.findByRole('dialog'));
    // The user management list dates a member with 加入时间; the teams member
    // drawer must keep when the member joined.
    expect(dialog.getByText('加入时间')).toBeTruthy();
    expect(dialog.getByText(/2026/)).toBeTruthy();
  });
});
