import { ContentState } from '@keeco/components/basic/ContentState';
import { MemberAccountId } from './MemberAccountId';
import { useCan, useCurrentUser } from '@keeco/shared/auth';
import { EnterpriseInviteDialog } from '@keeco/plugins/connections/client/EnterpriseInviteDialog';
import {
  App,
  Button,
  ConfirmActionButton,
  Grid,
  Pagination,
  RoleTag,
  Skeleton,
  Select,
  Tag,
  UnifiedSearchInput
} from '@keeco/components/basic';
import { PageActionsSlot, PageHeader, PagePanel } from '@keeco/components/advanced/PageSkeletons';
import { DetailSection, FieldGrid } from '@keeco/components/advanced/DetailLayout';
import { ChevronRight, UserPlus, UsersRound } from 'lucide-react';
import { Fragment, useCallback, useContext, useEffect, useState } from 'react';
import { Link, useLocation, useNavigate, useSearchParams } from 'react-router-dom';
import { ManagementToolbarContext } from '@keeco/shared/auth/ManagementScopeContext';
import { ProPageContainer } from '@keeco/components/advanced';
import { type TeamGovernanceNode, type UserDTO } from '@keeco/shared/api';
import { formatFullDateTime, formatTeamPath } from '@keeco/shared/domain';
import {
  useMoveTeamMembers,
  useRestoreUser,
  useSuspendUser,
  useTeams,
  useRoleGovernance,
  useUpdateUserRoles,
  useUsersTable
} from '@keeco/shared/hooks';
import { gatewayRequestTracesPath } from './gatewayRequestNavigation';
import './OrgAccessList.css';
import './UserManagementPage.css';
import { rebaseAdminHref, tenantRoute, useAdminRouteQuery, withRouteQuery } from '../../routing';

type UserStatusFilter = 'all' | UserDTO['status'];

const statusTone: Record<UserDTO['status'], string> = {
  active: 'success',
  invited: 'processing',
  suspended: 'warning',
  archived: 'default'
};

function MemberStatusTag({ status }: { status: UserDTO['status'] }) {
  return (
    <Tag bordered={false} color={statusTone[status] ?? 'default'}>
      {memberStatusLabel(status)}
    </Tag>
  );
}

function pad(value: number) {
  return String(value).padStart(2, '0');
}

function memberDate(value: string) {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return null;
  const month = pad(date.getMonth() + 1);
  const day = pad(date.getDate());
  const hours = pad(date.getHours());
  const minutes = pad(date.getMinutes());
  return {
    list: `${month}-${day} ${hours}:${minutes}`,
    detail: `${date.getFullYear()}-${month}-${day} ${hours}:${minutes}`,
    title: formatFullDateTime(value)
  };
}

function lastLogin(value: UserDTO['lastLoginAt'], variant: 'list' | 'detail' = 'list') {
  if (value === null) return { label: '尚未登录' };
  if (!value) return { label: '未提供' };
  const formatted = memberDate(value);
  if (!formatted) return { label: '未提供' };
  return {
    label: variant === 'list' ? formatted.list : formatted.detail,
    title: formatted.title
  };
}

function joinedLabel(value: UserDTO['joinedAt']) {
  if (!value) return '未提供';
  const formatted = memberDate(value);
  if (!formatted) return '未提供';
  return <span title={formatted.title}>{formatted.detail}</span>;
}

function memberStatusLabel(status: UserDTO['status']) {
  return userStatusOptions.find((option) => option.value === status)?.label ?? status;
}

function roleText(roles: UserDTO['roles']) {
  if (!roles?.length) return '未分配';
  return roles.map((role, index) => (
    <Fragment key={role}>
      {index > 0 && '、'}
      <RoleTag value={role} plain />
    </Fragment>
  ));
}

const userStatusOptions: Array<{ value: UserStatusFilter; label: string }> = [
  { value: 'all', label: '全部状态' },
  { value: 'active', label: '启用' },
  { value: 'invited', label: '邀请中' },
  { value: 'suspended', label: '已停用' },
  { value: 'archived', label: '已归档' }
];

export default function UserManagementPage() {
  const screens = Grid.useBreakpoint();
  const narrow = screens.md === false;
  const enterpriseName = useContext(ManagementToolbarContext)?.name;
  const canManage = useCan('user.create');

  const { tid: tenantId } = useAdminRouteQuery();
  const [params, setParams] = useSearchParams();
  const search = params.get('users_q') ?? '';
  const status =
    userStatusOptions.find((option) => option.value === params.get('users_status'))?.value ?? 'all';
  const page = Math.max(1, Number.parseInt(params.get('users_page') ?? '1', 10) || 1);
  const pageSize = Math.min(
    200,
    Math.max(1, Number.parseInt(params.get('users_pageSize') ?? '20', 10) || 20)
  );
  const detailId = params.get('users_member') || undefined;
  const location = useLocation();
  const navigate = useNavigate();
  const [createOpen, setCreateOpen] = useState(false);
  const [searchDraft, setSearchDraft] = useState(search);
  const usersQuery = useUsersTable({
    search,
    status: status === 'all' ? undefined : status,
    page,
    pageSize
  });
  const teamsQuery = useTeams();
  const denied = usersQuery.error?.status === 401 || usersQuery.error?.status === 403;
  const users = denied ? [] : (usersQuery.data?.data ?? []);
  const selected = detailId ? users.find((user) => user.id === detailId) : undefined;
  const teams = teamsQuery.data ?? [];
  const total = denied ? 0 : (usersQuery.data?.pagination?.total ?? users.length);
  const filtered = Boolean(search) || status !== 'all';
  const updateQuery = useCallback(
    (values: Record<string, string>) =>
      setParams(
        (previous) => {
          const next = new URLSearchParams(previous);
          for (const [name, value] of Object.entries(values)) {
            if (value) next.set(name, value);
            else next.delete(name);
          }
          return next;
        },
        { replace: true }
      ),
    [setParams]
  );
  useEffect(() => {
    const next = searchDraft.trim();
    if (next === search) return;
    const timer = window.setTimeout(() => updateQuery({ users_q: next, users_page: '' }), 300);
    return () => window.clearTimeout(timer);
  }, [searchDraft, search, updateQuery]);
  const clearFilters = () => {
    setSearchDraft('');
    updateQuery({ users_q: '', users_status: '', users_page: '' });
  };
  const closeDetail = () => {
    if ((location.state as { usersDetail?: string } | null)?.usersDetail === detailId) {
      navigate(-1);
      return;
    }
    updateQuery({ users_member: '' });
  };
  if (selected)
    return (
      <UserDetailPage
        key={selected.id}
        user={selected}
        teams={teams}
        canManage={canManage}
        refreshing={usersQuery.isFetching}
        onUpdated={() => void usersQuery.refetch()}
        onClose={closeDetail}
      />
    );
  if (detailId && usersQuery.data && !usersQuery.isFetching && !denied)
    return (
      <ProPageContainer surface="admin">
        <div className="org-page">
          <PageHeader title="成员详情" back={{ onBack: closeDetail, label: '返回用户列表' }} />
          <PagePanel>
            <ContentState
              icon={<UsersRound size={32} aria-hidden />}
              title="当前列表中没有这名成员"
              description="成员可能已被移除，或不在当前搜索结果中。"
              actions={<Button onClick={closeDetail}>返回用户列表</Button>}
            />
          </PagePanel>
        </div>
      </ProPageContainer>
    );
  const openInvite = () => setCreateOpen(true);
  const refresh = (
    <Button
      loading={usersQuery.isFetching}
      onClick={() => {
        void usersQuery.refetch();
        void teamsQuery.refetch();
      }}
    >
      刷新
    </Button>
  );
  return (
    <ProPageContainer surface="admin">
      <div className="org-page">
        {narrow && enterpriseName ? <p className="org-page-context">{enterpriseName}</p> : null}
        <PageHeader
          title="用户管理"
          description="管理本企业成员的企业角色、所属团队与访问状态。"
          actions={refresh}
          primaryAction={
            canManage && (
              <Button type="primary" icon={<UserPlus size={16} aria-hidden />} onClick={openInvite}>
                邀请成员
              </Button>
            )
          }
        />
        <PagePanel
          title="成员"
          description={usersQuery.data && !denied ? `共 ${total} 人` : undefined}
          flush
          aria-busy={usersQuery.isLoading}
        >
          <div className="org-list-filters">
            <UnifiedSearchInput
              allowClear
              className="org-list-search"
              aria-label="查找成员"
              placeholder="搜索姓名或邮箱"
              value={searchDraft}
              onChange={setSearchDraft}
            />
            <Select
              className="org-list-select"
              aria-label="成员状态"
              value={status}
              options={userStatusOptions}
              onChange={(value: UserStatusFilter) =>
                updateQuery({ users_status: value === 'all' ? '' : value, users_page: '' })
              }
            />
            {(filtered || searchDraft) && (
              <Button type="text" onClick={clearFilters}>
                清除筛选
              </Button>
            )}
            <PageActionsSlot />
          </div>
          {usersQuery.isLoading ? (
            <div role="status" aria-label="正在加载成员" className="org-list-loading">
              <Skeleton active title={false} paragraph={{ rows: 4 }} />
            </div>
          ) : denied ? (
            <ContentState tone="warning" title="无权读取成员列表" />
          ) : usersQuery.error && !users.length ? (
            <ContentState
              tone="error"
              title="成员列表加载失败"
              description={usersQuery.error.message || undefined}
              actions={<Button onClick={() => void usersQuery.refetch()}>重试</Button>}
            />
          ) : users.length === 0 ? (
            <ContentState
              icon={<UsersRound size={32} aria-hidden />}
              title={filtered ? '没有匹配的成员' : '还没有成员'}
              description={
                filtered ? '调整搜索词或状态后再试。' : '邀请成员加入后，即可为其分配角色与团队。'
              }
              actions={
                filtered ? (
                  <Button onClick={clearFilters}>清除筛选</Button>
                ) : (
                  canManage && (
                    <Button type="primary" onClick={openInvite}>
                      邀请成员
                    </Button>
                  )
                )
              }
            />
          ) : (
            <MemberRecords
              users={users}
              teams={teams}
              detailHref={(id) =>
                withRouteQuery(location.pathname + location.search, { users_member: id })
              }
            />
          )}
          {users.length > 0 && (
            <div className="org-list-footer">
              <span>共 {total} 条</span>
              <Pagination
                size="small"
                simple={narrow}
                current={page}
                pageSize={pageSize}
                total={total}
                showSizeChanger={!narrow}
                onChange={(next, size) =>
                  updateQuery({
                    users_page: next === 1 || size !== pageSize ? '' : String(next),
                    users_pageSize: size === 20 ? '' : String(size)
                  })
                }
              />
            </div>
          )}
        </PagePanel>
        <EnterpriseInviteDialog
          key={tenantId || 'current'}
          open={createOpen}
          onCancel={() => setCreateOpen(false)}
        />
      </div>
    </ProPageContainer>
  );
}

function UserDetailPage({
  user,
  canManage,
  refreshing,
  onUpdated,
  teams,
  onClose
}: {
  user: UserDTO;
  canManage: boolean;
  refreshing: boolean;
  onUpdated: () => void;
  teams: TeamGovernanceNode[];
  onClose: () => void;
}) {
  const { message } = App.useApp();
  const operator = useCurrentUser();

  const { pathname } = useLocation();
  const { tid } = useAdminRouteQuery();
  const [roleDraft, setRoleDraft] = useState<UserDTO['roles']>();
  const canAssign = useCan('team.manage');
  const [newTeam, setNewTeam] = useState<string>();
  const assign = useMoveTeamMembers();
  const assignTeam = async () => {
    if (!newTeam) return;
    try {
      await assign.mutateAsync({ teamId: newTeam, body: { userIds: [user.id] } });
      setNewTeam(undefined);
      onUpdated();
      message.success('团队已分配');
    } catch (error) {
      message.error(error instanceof Error ? error.message : '分配团队失败');
    }
  };
  const [accountRefresh, setAccountRefresh] = useState(0);
  const refreshDetail = () => {
    setAccountRefresh((value) => value + 1);
    onUpdated();
  };

  const roleCatalog = useRoleGovernance({ enabled: !!roleDraft && canManage });
  const updateRoles = useUpdateUserRoles();
  const saveRoles = async () => {
    if (!user || !roleDraft) return;
    try {
      await updateRoles.mutateAsync({ id: user.id, body: { roles: roleDraft } });
      setRoleDraft(undefined);
      onUpdated();
      message.success('企业角色已保存');
    } catch (error) {
      message.error(error instanceof Error ? error.message : '角色保存失败');
    }
  };
  const canSuspend = useCan('user.suspend');
  const suspendUser = useSuspendUser();
  const restoreUser = useRestoreUser();
  const memberStatus = user.status;
  const statusAction = {
    active: {
      label: '停用成员',
      confirm: '确认停用',
      detail: '该成员将失去本企业资源的访问权限，其个人账号和个人资源保留。'
    },
    suspended: {
      label: '恢复成员',
      confirm: '确认恢复',
      detail: '该成员将恢复对本企业资源的访问。'
    },
    invited: {
      label: '批准加入',
      confirm: '确认批准',
      detail: '该成员将以当前企业角色加入，并获得该角色及所在团队授予的权限。'
    },
    archived: null
  }[memberStatus];
  const canChangeStatus = canSuspend && operator?.id !== user.id && statusAction;
  const recentLogin = lastLogin(user.lastLoginAt, 'detail');
  const changeMemberStatus = async () => {
    const change = memberStatus === 'active' ? suspendUser : restoreUser;
    await change.mutateAsync(user.id);
    message.success(
      memberStatus === 'active'
        ? `已停用 ${user.displayName}`
        : memberStatus === 'invited'
          ? `已批准 ${user.displayName} 加入`
          : `已恢复 ${user.displayName}`
    );
    onUpdated();
  };
  const loginEventsHref = rebaseAdminHref(
    tenantRoute(tid, 'login-events', {
      logins_member: user.id,
      logins_member_label: user.email
    }),
    pathname
  );
  const tracesHref = rebaseAdminHref(
    gatewayRequestTracesPath(tid, { q: user.email || user.id }),
    pathname
  );
  return (
    <ProPageContainer surface="admin">
      <div className="org-page">
        <PageHeader
          title={user.displayName}
          meta={<MemberStatusTag status={memberStatus} />}
          back={{ onBack: onClose, label: '返回用户列表' }}
          actions={
            <Button loading={refreshing} onClick={refreshDetail}>
              刷新
            </Button>
          }
          primaryAction={
            canManage &&
            operator?.id !== user.id &&
            !roleDraft && (
              <Button type="primary" onClick={() => setRoleDraft(user.roles ?? [])}>
                修改企业角色
              </Button>
            )
          }
        />
        <PagePanel>
          <div className="org-detail">
            <DetailSection title="基本信息">
              <FieldGrid
                items={[
                  { key: 'email', label: '邮箱', value: user.email },
                  { key: 'joined', label: '加入时间', value: joinedLabel(user.joinedAt) },
                  {
                    key: 'login',
                    label: '最近登录',
                    value: recentLogin.title ? (
                      <span title={recentLogin.title}>{recentLogin.label}</span>
                    ) : (
                      recentLogin.label
                    )
                  },
                  {
                    key: 'account',
                    label: '账号 ID',
                    value: canManage ? (
                      <MemberAccountId
                        userId={user.id}
                        blockedIds={[user.id, user.email, user.tenantId]}
                        refreshKey={accountRefresh}
                      />
                    ) : (
                      '无读取权限'
                    )
                  }
                ]}
              />
            </DetailSection>
            <DetailSection title="团队与角色">
              <FieldGrid
                columns={1}
                items={[
                  {
                    key: 'team',
                    label: '团队',
                    value:
                      canAssign &&
                      user.status === 'active' &&
                      !user.teamId &&
                      teams.some((team) => team.status === 'active') ? (
                        <div className="keeco-member-inline-form">
                          <Select
                            aria-label="分配团队"
                            placeholder="选择团队"
                            className="keeco-member-team-select"
                            showSearch={{ optionFilterProp: 'label' }}
                            value={newTeam}
                            onChange={setNewTeam}
                            disabled={assign.isPending}
                            options={teams
                              .filter((team) => team.status === 'active')
                              .map((team) => ({
                                value: team.id,
                                label: formatTeamPath(teams, team.id, team.name)
                              }))}
                          />
                          <Button
                            onClick={() => void assignTeam()}
                            disabled={!newTeam}
                            loading={assign.isPending}
                          >
                            分配团队
                          </Button>
                        </div>
                      ) : user.teamId ? (
                        <Link
                          to={rebaseAdminHref(
                            tenantRoute(tid, 'teams', { team: user.teamId }),
                            pathname
                          )}
                        >
                          {teamPathForUser(user, teams)}
                        </Link>
                      ) : (
                        teamPathForUser(user, teams)
                      )
                  },
                  {
                    key: 'roles',
                    label: '企业角色',
                    value: !roleDraft ? (
                      roleText(user.roles)
                    ) : (
                      <div className="keeco-member-inline-form">
                        <Select
                          mode="multiple"
                          aria-label="企业角色"
                          className="keeco-member-roles"
                          value={roleDraft}
                          loading={roleCatalog.isLoading}
                          disabled={updateRoles.isPending}
                          options={(roleCatalog.data?.roles ?? [])
                            .filter(
                              (r) => r.code !== 'system_admin' || user.roles?.includes(r.code)
                            )
                            .map((r) => ({ value: r.code, label: r.name }))}
                          onChange={setRoleDraft}
                        />
                        {roleCatalog.error && (
                          <Button onClick={() => void roleCatalog.refetch()}>重新读取角色</Button>
                        )}
                        <Button
                          type="text"
                          disabled={updateRoles.isPending}
                          onClick={() => setRoleDraft(undefined)}
                        >
                          取消
                        </Button>
                        <Button
                          type="primary"
                          disabled={!roleCatalog.data || !roleDraft.length}
                          loading={updateRoles.isPending}
                          onClick={() => void saveRoles()}
                        >
                          保存角色
                        </Button>
                      </div>
                    )
                  }
                ]}
              />
            </DetailSection>
            <DetailSection
              title="登录安全"
              description="密码由账号本人在账号设置中管理，管理端不重置密码。"
            >
              <FieldGrid
                items={[
                  {
                    key: 'reset',
                    label: '首次登录改密',
                    value:
                      user.passwordResetRequired === undefined
                        ? '未提供'
                        : user.passwordResetRequired
                          ? '需要'
                          : '不需要'
                  },
                  {
                    key: 'failures',
                    label: '登录错误次数',
                    value: user.loginFailureCount ?? '未提供'
                  }
                ]}
              />
            </DetailSection>
            <DetailSection title="相关记录">
              <div className="org-actions">
                <Link className="org-text-link" to={loginEventsHref}>
                  登录记录
                  <ChevronRight size={14} aria-hidden />
                </Link>
                <Link className="org-text-link" to={tracesHref}>
                  模型调用记录
                  <ChevronRight size={14} aria-hidden />
                </Link>
              </div>
            </DetailSection>
            {canChangeStatus && (
              <DetailSection title={statusAction.label} description={statusAction.detail}>
                <div className="org-actions">
                  <ConfirmActionButton
                    variant="outlined"
                    danger={memberStatus === 'active'}
                    confirmTitle={`${statusAction.label}「${user.displayName}」？`}
                    confirmContent={statusAction.detail}
                    confirmLabel={statusAction.confirm}
                    onConfirm={changeMemberStatus}
                  >
                    {statusAction.label}
                  </ConfirmActionButton>
                </div>
              </DetailSection>
            )}
          </div>
        </PagePanel>
      </div>
    </ProPageContainer>
  );
}

function teamPathForUser(user: UserDTO, teams: Parameters<typeof formatTeamPath>[0]) {
  if (user.teamPath) return user.teamPath;
  if (!user.teamId) return '未分配';
  return formatTeamPath(teams, user.teamId, user.teamName || '团队名称未提供') || '未分配';
}

function MemberRecords({
  users,
  teams,
  detailHref
}: {
  users: UserDTO[];
  teams: Parameters<typeof formatTeamPath>[0];
  detailHref: (id: string) => string;
}) {
  return (
    <nav className="org-list keeco-member-list" aria-label="成员记录">
      <div className="org-list-row org-list-head" aria-hidden>
        <span>成员</span>
        <span>状态</span>
        <span>团队</span>
        <span>企业角色</span>
        <span>最近登录</span>
        <span />
      </div>
      {users.map((user) => {
        const login = lastLogin(user.lastLoginAt);
        return (
          <Link
            key={user.id}
            className="org-list-row"
            to={detailHref(user.id)}
            state={{ usersDetail: user.id }}
            aria-label={user.displayName}
          >
            <span className="org-list-name">
              <strong>{user.displayName}</strong>
              <small>{user.email}</small>
            </span>
            <span>
              <MemberStatusTag status={user.status} />
            </span>
            <span data-wide>
              <span className="org-list-label">团队：</span>
              {teamPathForUser(user, teams)}
            </span>
            <span data-wide>
              <span className="org-list-label">企业角色：</span>
              {roleText(user.roles)}
            </span>
            <span data-wide title={login.title}>
              <span className="org-list-label">最近登录：</span>
              {login.label}
            </span>
            <ChevronRight size={16} aria-hidden />
          </Link>
        );
      })}
    </nav>
  );
}
