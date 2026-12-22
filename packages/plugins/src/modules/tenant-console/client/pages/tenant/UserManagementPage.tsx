import { RecordOverlayTitle } from './RecordOverlayTitle';
import { TriangleAlert } from 'lucide-react';
import { ContentState } from '@keeco/components/basic/ContentState';
import { EnterpriseResult } from './EnterpriseResult';
import { MemberAccountId } from './MemberAccountId';
import { useCan, useCurrentUser } from '@keeco/shared/auth';
import { MemberInvitation } from './MemberInvitation';
import {
  App,
  Button,
  ConfirmActionButton,
  Grid,
  Drawer,
  Modal,
  Pagination,
  RoleTag,
  Skeleton,
  StatusNotice,
  Select,
  Tag,
  NameAvatar,
  IconButton
} from '@keeco/components/basic';
import { TenantListToolbar } from './TenantListToolbar';
import { useActivityTime } from './useActivityTime';
import { useDebouncedParam } from './agents/monitorControls';
import { PageHeader, PagePanel } from '@keeco/components/advanced/PageSkeletons';
import { FieldGrid } from '@keeco/components/advanced/DetailLayout';
import { ArrowLeft, ChevronRight, RefreshCw, UsersRound } from 'lucide-react';
import { Fragment, useCallback, useContext, useState } from 'react';
import { Link, useLocation, useNavigate, useSearchParams } from 'react-router-dom';
import { ManagementToolbarContext } from '@keeco/shared/auth/ManagementScopeContext';
import { useManagementDraft } from '@keeco/shared/auth/managementDrafts';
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
import {
  rebaseAdminHref,
  tenantRoute,
  useAdminRouteQuery,
  withRouteQuery
} from '@keeco/shared/menu/consoleRoutes';

type UserStatusFilter = 'all' | UserDTO['status'];

const statusTone: Record<UserDTO['status'], string> = {
  active: 'success',
  invited: 'processing',
  suspended: 'warning',
  archived: 'default'
};

function MemberStatusTag({ status }: { status: UserDTO['status'] }) {
  return (
    <Tag
      variant="filled"
      className="tenant-list-badge"
      data-tone={statusTone[status]}
      color={statusTone[status] ?? 'default'}
    >
      {memberStatusLabel(status)}
    </Tag>
  );
}

function memberDate(value: string) {
  const title = formatFullDateTime(value);
  return title === '—' ? null : { detail: title.slice(0, 16), title };
}

function lastLogin(value: UserDTO['lastLoginAt'], activityTime?: (value: string) => string) {
  if (value === null) return { label: '尚未登录' };
  if (!value) return { label: '未提供' };
  const formatted = memberDate(value);
  if (!formatted) return { label: '未提供' };
  return {
    label: activityTime ? activityTime(value) : formatted.detail,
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
  const [pendingId, setPendingId] = useState<string>();
  const [suspended, setSuspended] = useState<{ user: UserDTO; key: string }>();
  const restore = useRestoreUser();
  const operator = useCurrentUser();
  const canChangeStatus = useCan('user.suspend');
  const { message } = App.useApp();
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
  const pending = users.find((user) => user.id === pendingId && user.status === 'invited');
  const receipt =
    !usersQuery.error && suspended?.key === location.key && suspended.user.id === detailId
      ? suspended.user
      : undefined;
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
  const [searchDraft, setSearchDraft] = useDebouncedParam(search, (value) => {
    const next = value.trim();
    if (!detailId && next !== search) updateQuery({ users_q: next, users_page: '' });
  });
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
  if (receipt)
    return (
      <ProPageContainer surface="admin">
        <EnterpriseResult
          success
          title={'已停用' + receipt.displayName}
          description={'该成员暂时无法使用' + (enterpriseName ?? '本企业') + '的企业资源。'}
          actions={
            <>
              <Button onClick={closeDetail}>返回用户列表</Button>
              {canChangeStatus && receipt.id !== operator?.id && (
                <ConfirmActionButton
                  type="primary"
                  danger={false}
                  confirmTitle={
                    <RecordOverlayTitle
                      icon={TriangleAlert}
                      tone="warning"
                    >{`恢复${receipt.displayName}？`}</RecordOverlayTitle>
                  }
                  confirmLabel="确认恢复"
                  confirmContent={
                    <>
                      <p>恢复后，{receipt.displayName}可再次访问企业授权的资源。</p>
                      <FieldGrid
                        columns={1}
                        items={[
                          {
                            label: '成员',
                            value: receipt.displayName + ' · ' + teamPathForUser(receipt, teams)
                          },
                          { label: '企业角色', value: roleText(receipt.roles) }
                        ]}
                      />
                    </>
                  }
                  onConfirm={async () => {
                    await restore.mutateAsync(receipt.id);
                    await usersQuery.refetch();
                    setSuspended(undefined);
                    message.success('成员已恢复');
                  }}
                >
                  恢复成员
                </ConfirmActionButton>
              )}
            </>
          }
        >
          <FieldGrid
            columns={1}
            items={[
              { key: 'name', label: '成员', value: receipt.displayName },
              { key: 'team', label: '所属团队', value: teamPathForUser(receipt, teams) }
            ]}
          />
        </EnterpriseResult>
      </ProPageContainer>
    );
  if (selected)
    return (
      <UserDetailPage
        key={selected.id}
        user={selected}
        teams={teams}
        canManage={canManage}
        refreshing={usersQuery.isFetching}
        onUpdated={() => void usersQuery.refetch()}
        onSuspended={() => setSuspended({ user: selected, key: location.key })}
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
    <IconButton
      label="刷新"
      icon={<RefreshCw size={16} aria-hidden />}
      loading={usersQuery.isFetching}
      onClick={() => {
        void usersQuery.refetch();
        void teamsQuery.refetch();
      }}
    />
  );
  return (
    <ProPageContainer surface="admin">
      <div className="org-page">
        {narrow && enterpriseName ? <p className="org-page-context">{enterpriseName}</p> : null}
        <PageHeader
          title="成员"
          description="管理本企业成员的企业角色、所属团队与访问状态。"
          actions={refresh}
          primaryAction={
            canManage && (
              <Button type="primary" onClick={openInvite}>
                邀请成员
              </Button>
            )
          }
        />
        <PagePanel aria-label="成员" flush aria-busy={usersQuery.isLoading}>
          <TenantListToolbar
            label="成员状态"
            value={status}
            options={userStatusOptions}
            onChange={(value) =>
              updateQuery({ users_status: value === 'all' ? '' : value, users_page: '' })
            }
            search={{
              'aria-label': '查找成员',
              placeholder: '搜索成员',
              value: searchDraft,
              onChange: setSearchDraft
            }}
            onReset={filtered || searchDraft ? clearFilters : undefined}
          />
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
              onPending={setPendingId}
              teams={teams}
              detailHref={(id) =>
                withRouteQuery(location.pathname + location.search, { users_member: id })
              }
            />
          )}
          {users.length > 0 && (
            <div className="org-list-footer">
              <span>
                {users.length === total ? <>当前显示 {users.length} 条记录</> : <>共 {total} 条</>}
              </span>
              <Pagination
                hideOnSinglePage={pageSize === 20 && page === 1}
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
        <Drawer
          title={
            <RecordOverlayTitle icon={UsersRound}>
              待加入成员<small className="org-drawer-subtitle">{pending?.displayName}</small>
            </RecordOverlayTitle>
          }
          extra={pending && <MemberStatusTag status={pending.status} />}
          rootClassName="org-drawer"
          overlaySize="standard"
          open={Boolean(pending)}
          onClose={() => setPendingId(undefined)}
          footer={
            pending && (
              <div className="org-drawer-footer">
                <Button color="primary" variant="filled" onClick={() => setPendingId(undefined)}>
                  关闭
                </Button>
                {canChangeStatus && operator?.id !== pending.id && (
                  <ConfirmActionButton
                    type="primary"
                    danger={false}
                    confirmTitle={
                      <RecordOverlayTitle icon={TriangleAlert} tone="warning">
                        <span className="enterprise-foreground">批准加入企业？</span>
                      </RecordOverlayTitle>
                    }
                    confirmLabel="确认批准"
                    confirmContent={
                      <>
                        <p>批准后，{pending.displayName}将获得当前角色和团队授予的权限。</p>
                        <FieldGrid
                          columns={1}
                          items={[
                            { key: 'name', label: '申请人', value: pending.displayName },
                            {
                              key: 'team',
                              label: '所属团队',
                              value: teamPathForUser(pending, teams)
                            },
                            { key: 'role', label: '企业角色', value: roleText(pending.roles) }
                          ]}
                        />
                      </>
                    }
                    onConfirm={async () => {
                      await restore.mutateAsync(pending.id);
                      await usersQuery.refetch();
                      setPendingId(undefined);
                      message.success('已批准加入企业');
                    }}
                  >
                    批准加入
                  </ConfirmActionButton>
                )}
              </div>
            )
          }
        >
          {pending && (
            <div className="org-detail">
              <span className="org-drawer-caption">批准前，该成员无法使用企业资源。</span>
              <FieldGrid
                columns={1}
                items={[
                  {
                    key: 'name',
                    label: '成员',
                    value: (
                      <Link
                        className="member-team-link"
                        title="查看成员详情"
                        to={withRouteQuery(location.pathname + location.search, {
                          users_member: pending.id
                        })}
                        onClick={() => setPendingId(undefined)}
                        state={{ usersDetail: pending.id }}
                      >
                        {pending.displayName}
                      </Link>
                    )
                  },
                  { key: 'email', label: '登录邮箱', value: pending.email },
                  { key: 'role', label: '企业角色', value: roleText(pending.roles) },
                  { key: 'team', label: '团队', value: teamPathForUser(pending, teams) },
                  { key: 'login', label: '上次登录', value: lastLogin(pending.lastLoginAt).label }
                ]}
              />
            </div>
          )}
        </Drawer>
        {canManage && createOpen && (
          <MemberInvitation
            key={tenantId || 'current'}
            enterpriseName={enterpriseName || '本企业'}
            teams={teams}
            onCancel={() => setCreateOpen(false)}
          />
        )}
      </div>
    </ProPageContainer>
  );
}

function UserDetailPage({
  user,
  canManage,
  refreshing,
  onUpdated,
  onSuspended,
  teams,
  onClose
}: {
  user: UserDTO;
  canManage: boolean;
  refreshing: boolean;
  onUpdated: () => void;
  onSuspended: () => void;
  teams: TeamGovernanceNode[];
  onClose: () => void;
}) {
  const { message } = App.useApp();
  const operator = useCurrentUser();
  const enterprise = useContext(ManagementToolbarContext);

  const { pathname } = useLocation();
  const { tid } = useAdminRouteQuery();
  const [editedRoles, setEditedRoles] = useState<UserDTO['roles']>();
  const canEditRoles = canManage && operator?.id !== user.id;
  const roleDraft = canEditRoles ? editedRoles : undefined;
  const canAssign = useCan('team.manage');
  const [assignOpen, setAssignOpen] = useState(false);
  const targetTeams = teams.filter((team) => team.status === 'active' && team.id !== user.teamId);
  const showTeamAssignment = canAssign && user.status === 'active' && targetTeams.length > 0;
  const [newTeam, setNewTeam] = useState<string>();
  const assign = useMoveTeamMembers();
  const assignTeam = async () => {
    if (!newTeam || !showTeamAssignment || !targetTeams.some((team) => team.id === newTeam)) return;
    try {
      await assign.mutateAsync({ teamId: newTeam, body: { userIds: [user.id] } });
      setNewTeam(undefined);
      setAssignOpen(false);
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

  const roleCatalog = useRoleGovernance({ enabled: !!roleDraft });
  const updateRoles = useUpdateUserRoles();
  const saveRoles = async () => {
    if (!user || !roleDraft) return;
    try {
      await updateRoles.mutateAsync({ id: user.id, body: { roles: roleDraft } });
      setEditedRoles(undefined);
      onUpdated();
      message.success('企业角色已保存');
    } catch (error) {
      message.error(error instanceof Error ? error.message : '角色保存失败');
    }
  };
  const canSuspend = useCan('user.suspend');
  const suspendUser = useSuspendUser();
  const restoreUser = useRestoreUser();
  const rolesChanged =
    roleDraft !== undefined &&
    (roleDraft.length !== (user.roles?.length ?? 0) ||
      roleDraft.some((role) => !user.roles?.includes(role)));
  const saving =
    updateRoles.isPending || assign.isPending || suspendUser.isPending || restoreUser.isPending;
  useManagementDraft(rolesChanged || (showTeamAssignment && !!newTeam) || saving, saving);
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
  const activityTime = useActivityTime();
  const recentLogin = lastLogin(user.lastLoginAt, activityTime);
  const changeMemberStatus = async () => {
    const change = memberStatus === 'active' ? suspendUser : restoreUser;
    await change.mutateAsync(user.id);
    if (memberStatus === 'active') onSuspended();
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
      <div className="member-detail enterprise-detail-grid">
        <PagePanel>
          <PageHeader
            title={user.displayName}
            leading={
              <span className="keeco-detail-icon">
                <UsersRound size={22} aria-hidden />
              </span>
            }
            meta={<MemberStatusTag status={memberStatus} />}
            actions={
              <IconButton
                label="刷新"
                icon={<RefreshCw size={16} aria-hidden />}
                loading={refreshing}
                onClick={refreshDetail}
              />
            }
          >
            <p className="member-subtitle">
              {teamPathForUser(user, teams)} · <span>{user.email}</span>
            </p>
          </PageHeader>
          <FieldGrid
            columns={1}
            items={[
              {
                key: 'roles',
                label: '企业角色',
                value: roleText(user.roles)
              },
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
              },
              {
                key: 'security',
                label: '登录安全',
                value: (
                  <Link className="member-record-link" to={loginEventsHref}>
                    登录记录
                    <ChevronRight size={16} aria-hidden />
                  </Link>
                )
              },
              {
                key: 'usage',
                label: '用量',
                value: (
                  <Link className="member-record-link" to={tracesHref}>
                    模型调用记录
                    <ChevronRight size={16} aria-hidden />
                  </Link>
                )
              }
            ]}
          />
          <StatusNotice as="p" tone="info">
            密码由账号本人在账号设置中管理，管理端不重置密码。
          </StatusNotice>
          <footer className="member-detail-actions">
            <Button
              type="text"
              icon={<ArrowLeft size={16} aria-hidden />}
              aria-label="返回用户列表"
              onClick={onClose}
            >
              返回
            </Button>
            {canEditRoles && !roleDraft && (
              <Button type="primary" onClick={() => setEditedRoles(user.roles ?? [])}>
                修改企业角色
              </Button>
            )}
          </footer>
        </PagePanel>
        <PagePanel title="成员信息">
          <FieldGrid
            columns={1}
            items={[
              {
                key: 'team',
                label: '团队',
                value: user.teamId ? (
                  <Link
                    to={rebaseAdminHref(tenantRoute(tid, 'teams', { team: user.teamId }), pathname)}
                  >
                    {teamPathForUser(user, teams)}
                  </Link>
                ) : (
                  teamPathForUser(user, teams)
                )
              },
              enterprise && { key: 'enterprise', label: '所属企业', value: enterprise.name },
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
          {canChangeStatus && (
            <ConfirmActionButton
              block
              variant="filled"
              className="member-status-action"
              danger={memberStatus === 'active'}
              confirmTitle={
                <RecordOverlayTitle
                  icon={TriangleAlert}
                  tone="warning"
                >{`${statusAction.label}「${user.displayName}」？`}</RecordOverlayTitle>
              }
              confirmContent={
                <>
                  <p>{statusAction.detail}</p>
                  <FieldGrid
                    columns={1}
                    items={[
                      enterprise && { key: 'org', label: '企业', value: enterprise.name },
                      { key: 'roles', label: '企业角色', value: roleText(user.roles) }
                    ]}
                  />
                </>
              }
              confirmLabel={statusAction.confirm}
              onConfirm={changeMemberStatus}
            >
              {statusAction.label}
              <ChevronRight size={16} aria-hidden />
            </ConfirmActionButton>
          )}
          {showTeamAssignment && (
            <Button
              block
              variant="filled"
              className="member-status-action"
              onClick={() => setAssignOpen(true)}
            >
              分配团队
              <ChevronRight size={16} aria-hidden />
            </Button>
          )}
        </PagePanel>
      </div>
      <Modal
        title={<RecordOverlayTitle icon={UsersRound}>修改企业角色</RecordOverlayTitle>}
        overlaySize="standard"
        open={!!roleDraft}
        destroyOnHidden
        okText="保存角色"
        cancelText="取消"
        onCancel={() => {
          if (!saving) setEditedRoles(undefined);
        }}
        onOk={() => void saveRoles()}
        confirmLoading={updateRoles.isPending}
        okButtonProps={{
          disabled: !rolesChanged || !roleCatalog.data || !!roleCatalog.error || !roleDraft?.length
        }}
        cancelButtonProps={{ disabled: saving }}
      >
        <div className="member-editor">
          {enterprise && <span>{enterprise.name}</span>}
          <FieldGrid
            columns={1}
            items={[
              {
                key: 'member',
                label: '成员',
                value: user.displayName + ' · ' + teamPathForUser(user, teams)
              },
              {
                key: 'roles',
                label: '企业角色',
                value: (
                  <Select
                    mode="multiple"
                    autoFocus
                    aria-label="企业角色"
                    value={roleDraft}
                    className="keeco-member-roles"
                    loading={roleCatalog.isLoading}
                    disabled={saving}
                    options={(roleCatalog.data?.roles ?? [])
                      .filter((r) => r.code !== 'system_admin' || user.roles?.includes(r.code))
                      .map((r) => ({ value: r.code, label: r.name }))}
                    onChange={setEditedRoles}
                  />
                )
              }
            ]}
          />
          {roleCatalog.error ? (
            <Button onClick={() => void roleCatalog.refetch()}>重新读取角色</Button>
          ) : (
            <StatusNotice tone="info">请确认该成员需要的企业权限。</StatusNotice>
          )}
        </div>
      </Modal>
      <Modal
        title={<RecordOverlayTitle icon={UsersRound}>分配团队</RecordOverlayTitle>}
        overlaySize="standard"
        open={assignOpen && showTeamAssignment}
        destroyOnHidden
        okText="分配团队"
        cancelText="取消"
        confirmLoading={assign.isPending}
        onCancel={() => {
          if (!saving) {
            setNewTeam(undefined);
            setAssignOpen(false);
          }
        }}
        onOk={() => void assignTeam()}
        okButtonProps={{ disabled: !targetTeams.some((team) => team.id === newTeam) }}
        cancelButtonProps={{ disabled: saving, color: 'primary', variant: 'outlined' }}
      >
        <div className="member-editor">
          {enterprise && <span>{enterprise.name}</span>}
          <FieldGrid
            columns={1}
            items={[
              { key: 'member', label: '成员', value: user.displayName },
              { key: 'team', label: '当前团队', value: teamPathForUser(user, teams) },
              {
                key: 'target',
                label: '目标团队',
                value: (
                  <Select
                    aria-label="分配团队"
                    autoFocus
                    allowClear
                    placeholder="选择团队"
                    className="keeco-member-team-select"
                    showSearch={{ optionFilterProp: 'label' }}
                    value={newTeam}
                    onChange={setNewTeam}
                    disabled={saving}
                    options={targetTeams.map((team) => ({
                      value: team.id,
                      label: formatTeamPath(teams, team.id, team.name)
                    }))}
                  />
                )
              }
            ]}
          />
          {user.teamId && (
            <StatusNotice tone="info">
              修改主部门会改变继承的团队额度，已设置的独立额度仍生效。
            </StatusNotice>
          )}
        </div>
      </Modal>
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
  onPending,
  detailHref
}: {
  users: UserDTO[];
  teams: Parameters<typeof formatTeamPath>[0];
  detailHref: (id: string) => string;
  onPending: (id: string) => void;
}) {
  const { tid } = useAdminRouteQuery();
  const { pathname } = useLocation();
  const activityTime = useActivityTime();
  const visibleTeamIds = new Set(teams.map((team) => team.id));
  return (
    <nav className="org-list org-directory keeco-member-list" aria-label="成员记录">
      <div className="org-list-row org-list-head" aria-hidden>
        <span>成员</span>
        <span>所属团队</span>
        <span>企业角色</span>
        <span>最近登录</span>
        <span>状态</span>
      </div>
      {users.map((user) => {
        const login = lastLogin(user.lastLoginAt, activityTime);
        const team = teamPathForUser(user, teams);
        return (
          <div key={user.id} className="org-list-row" title={login.title}>
            <Link
              className="org-identity member-identity"
              to={detailHref(user.id)}
              state={{ usersDetail: user.id }}
              aria-haspopup={user.status === 'invited' ? 'dialog' : undefined}
              onClick={(event) => {
                if (
                  user.status !== 'invited' ||
                  event.metaKey ||
                  event.ctrlKey ||
                  event.shiftKey ||
                  event.altKey
                )
                  return;
                event.preventDefault();
                onPending(user.id);
              }}
              aria-label={user.displayName}
            >
              <NameAvatar
                fullText={Array.from(user.displayName.trim())[0]}
                title={user.displayName}
                aria-hidden
              />
              <span className="org-list-name">
                <strong title={user.displayName}>{user.displayName}</strong>
                <small title={user.email}>{user.email}</small>
              </span>
            </Link>
            <span data-wide>
              <span className="org-list-label">团队：</span>
              {user.teamId && visibleTeamIds.has(user.teamId) ? (
                <Link
                  className="member-team-link"
                  to={rebaseAdminHref(
                    tenantRoute(tid, 'teams', { team: user.teamId, teamView: 'manage' }),
                    pathname
                  )}
                >
                  {team}
                </Link>
              ) : (
                team
              )}
            </span>
            <span data-wide>
              <span className="org-list-label">企业角色：</span>
              {roleText(user.roles)}
            </span>
            <span data-wide>
              <span className="org-list-label">最近登录：</span>
              {login.label}
            </span>
            <span className="member-status">
              <MemberStatusTag status={user.status} />
            </span>
          </div>
        );
      })}
    </nav>
  );
}
