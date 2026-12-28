import { RecordOverlayTitle } from './RecordOverlayTitle';
import { useManagementFormDraft } from '@keeco/shared/auth/managementDrafts';
import {
  ProFormDigit,
  ProFormText,
  ProFormTreeSelect
} from '@keeco/components/advanced/ProControls';
import { useCan } from '@keeco/shared/auth';
import { useMobileForm } from '@keeco/shared/hooks/useMobileForm';
import { ManagementToolbarContext } from '@keeco/shared/auth/ManagementScopeContext';
import {
  rebaseAdminHref,
  tenantRoute,
  useAdminRouteQuery,
  withRouteQuery
} from '@keeco/shared/menu/consoleRoutes';
import { useTranslation } from 'react-i18next';
import { Link, useLocation, useSearchParams } from 'react-router-dom';
import {
  type MemberGovernanceItem,
  type OrgSyncResult,
  type OveragePolicy,
  type TeamGovernanceNode,
  type TeamRequest
} from '@keeco/shared/api';
import {
  buildTeamTree,
  formatCost,
  formatFullDateTime,
  teamAncestors,
  teamSubtreeIds,
  type TeamTreeNode
} from '@keeco/shared/domain';
import {
  useCreateTeam,
  useDeleteTeam,
  useMembersGovernance,
  useMoveTeamMembers,
  useRemoveTeamMember,
  useTeams,
  useTenantUsage,
  useUpdateTeam,
  useUpsertQuotaPolicy
} from '@keeco/shared/hooks';
import {
  App,
  Button,
  ContentState,
  Drawer,
  IconButton,
  UnifiedSearchInput,
  ListItemButton,
  NameAvatar,
  Pagination,
  Segmented,
  Select,
  Skeleton,
  StatusNotice,
  StatusTag,
  Tag,
  TableActionGroup,
  type TableActionItem
} from '@keeco/components/basic';
import {
  ProPageContainer,
  UsageInsightBoard,
  formatBillingPeriodRange
} from '@keeco/components/advanced';
import {
  ArrowLeft,
  ArrowRightLeft,
  Building2,
  ChevronRight,
  ListRestart,
  Network,
  Pencil,
  ContactRound,
  RefreshCw,
  TriangleAlert,
  UsersRound
} from 'lucide-react';
import {
  Fragment,
  useCallback,
  useContext,
  useId,
  useMemo,
  useRef,
  useState,
  type ReactNode
} from 'react';
import { ListToolbar, PageHeader, PagePanel } from '@keeco/components/advanced/PageSkeletons';
import { DetailSection, DetailSummary, FieldGrid } from '@keeco/components/advanced/DetailLayout';
import {
  MEMBER_USAGE_INSIGHT_SECTIONS,
  normalizeUsageInsightTrend,
  usageTotalsToInsightSummary,
  useUsageInsightControls
} from '@keeco/plugins/libraries/console/client/pages/shared/UsageInsightHelpers';
import { OrgSyncDrawer, PreviewSummary } from './teams/OrgSyncDrawer';
import { EnterpriseResult } from './EnterpriseResult';
import { TeamModelsPanel } from './teams/TeamModelsPanel';
import { TeamUsagePanel, UsageDrawerSummary } from './teams/TeamUsagePanel';
import { TenantListToolbar } from './TenantListToolbar';
import { useDebouncedParam } from './agents/monitorControls';
import './OrgAccessList.css';
import './TeamsPage.css';
import { ModalForm } from '@keeco/components/advanced/OverlayForms';

const UNASSIGNED_KEY = '__unassigned__';

interface TeamForm {
  name: string;
  parentTeamId?: string;
  monthlyTokenLimit: number;
  monthlyCostLimitYuan: number;
  memberMonthlyTokenLimit: number;
  memberMonthlyCostLimitYuan: number;
}

interface TeamRenameForm {
  name: string;
}

interface ParentTreeOption {
  value: string;
  label: string;
  path?: string;
  children?: ParentTreeOption[];
}

type TeamDrawerPanel = 'models' | 'usage';
type QuotaEditScope = 'team' | 'member';

type MemberScope = 'subtree' | 'direct';

const memberStatus = {
  active: { label: '启用', tone: 'success' },
  invited: { label: '邀请中', tone: 'processing' },
  suspended: { label: '已停用', tone: 'warning' },
  archived: { label: '已归档', tone: 'default' }
};

interface TransferMemberForm {
  teamId: string;
}

interface MemberQuotaForm {
  tokenLimit: number;
  costLimitYuan: number;
}

const teamFormLayout = {
  overlaySize: 'standard',
  layout: 'horizontal',
  labelCol: { xs: { span: 24 }, sm: { span: 7 } },
  wrapperCol: { xs: { span: 24 }, sm: { span: 17 } },
  labelAlign: 'left',
  colon: false,
  requiredMark: false
} as const;

export default function TeamsPage() {
  const { tid } = useAdminRouteQuery();
  return <TeamDirectory key={tid} />;
}

function TeamDirectory() {
  const [params, setParams] = useSearchParams();
  const { tid } = useAdminRouteQuery();
  const { pathname } = useLocation();
  const selectedKey = params.get('team') || undefined;
  const query = params.get('memberSearch') || '';
  const memberScope: MemberScope = params.get('memberScope') === 'direct' ? 'direct' : 'subtree';
  const page = Math.max(1, Math.floor(Number(params.get('teamPage'))) || 1);
  const changeView = useCallback(
    (patch: Record<string, string | undefined>) =>
      setParams(
        (current) => {
          const next = new URLSearchParams(current);
          for (const [field, value] of Object.entries(patch)) {
            if (value) next.set(field, value);
            else next.delete(field);
          }
          return next;
        },
        { replace: true, preventScrollReset: true }
      ),
    [setParams]
  );
  const { message } = App.useApp();
  const { t } = useTranslation();
  const compact = useMobileForm();
  const enterprise = useContext(ManagementToolbarContext)?.name || '全部成员';
  const canManage = useCan('team.manage');
  const canManageQuota = useCan('quota.manage');
  const canReadMembers = useCan('user.create');
  const canViewUsage = useCan('usage.viewAll');
  const canViewModels = useCan('model.grant');
  const teamsQuery = useTeams();
  const membersQuery = useMembersGovernance({ enabled: canReadMembers });
  const [search, setSearch] = useDebouncedParam(query, (value) => {
    const next = value.trim();
    if (next !== query) changeView({ memberSearch: next || undefined, teamPage: undefined });
  });
  const [memberId, setMemberId] = useState<string>();
  const createTeam = useCreateTeam();
  const updateTeam = useUpdateTeam();
  const deleteTeam = useDeleteTeam();
  const [editorOpen, setEditorOpen] = useState(false);
  const [editingTeam, setEditingTeam] = useState<TeamGovernanceNode | null>(null);
  const [editingQuotaScope, setEditingQuotaScope] = useState<QuotaEditScope | null>(null);
  const [creatingParentTeam, setCreatingParentTeam] = useState<TeamGovernanceNode | null>(null);
  const [renameOpen, setRenameOpen] = useState(false);
  const [renamingTeam, setRenamingTeam] = useState<TeamGovernanceNode | null>(null);
  const [treeSearch, setTreeSearch] = useState('');
  const [treeOpen, setTreeOpen] = useState(false);
  const treeId = useId();
  const treeInput = useRef<HTMLInputElement>(null);
  const [transferringMember, setTransferringMember] = useState<MemberGovernanceItem | null>(null);
  const [editingQuotaMember, setEditingQuotaMember] = useState<MemberGovernanceItem | null>(null);
  const [expandedUsage, setExpandedUsage] = useState<'team' | 'member'>();
  const [usageMember, setUsageMember] = useState<MemberGovernanceItem | null>(null);
  const [syncReceipt, setSyncReceipt] = useState<{
    summary: OrgSyncResult['summary'];
    target: string;
    team: string | undefined;
  }>();
  const orgSyncOpen = canReadMembers && params.get('section') === 'sync';

  const moveMembers = useMoveTeamMembers();
  const upsertQuotaPolicy = useUpsertQuotaPolicy();
  const membershipDraft = useManagementFormDraft(
    Boolean(renameOpen || editorOpen || transferringMember || editingQuotaMember),
    createTeam.isPending ||
      updateTeam.isPending ||
      moveMembers.isPending ||
      upsertQuotaPolicy.isPending
  );

  const teams = useMemo(() => teamsQuery.data ?? [], [teamsQuery.data]);
  const allMembers = useMemo(() => membersQuery.data?.members ?? [], [membersQuery.data?.members]);
  const teamTree = useMemo(() => buildTeamTree(teams), [teams]);
  const teamById = useMemo(() => new Map(teams.map((t) => [t.id, t])), [teams]);

  const membersByTeamId = useMemo(() => {
    const map = new Map<string, MemberGovernanceItem[]>();
    for (const member of allMembers) {
      for (const teamId of member.teamIds) {
        const list = map.get(teamId) ?? [];
        list.push(member);
        map.set(teamId, list);
      }
    }
    return map;
  }, [allMembers]);

  const unassignedMembers = useMemo(
    () => allMembers.filter((m) => m.teamIds.length === 0),
    [allMembers]
  );

  const selectedTeamNode = useMemo(() => {
    if (!selectedKey || selectedKey === UNASSIGNED_KEY) return null;
    return findTeamNode(teamTree, selectedKey);
  }, [selectedKey, teamTree]);

  const scopedMembers = useMemo(() => {
    if (!selectedKey) return allMembers;
    if (selectedKey === UNASSIGNED_KEY) return unassignedMembers;
    if (!selectedTeamNode) return [];

    if (memberScope === 'direct') {
      return membersByTeamId.get(selectedKey) ?? [];
    }
    const ids = teamSubtreeIds(teams, selectedKey);
    const seen = new Set<string>();
    const result: MemberGovernanceItem[] = [];
    for (const id of ids) {
      for (const member of membersByTeamId.get(id) ?? []) {
        if (!seen.has(member.id)) {
          seen.add(member.id);
          result.push(member);
        }
      }
    }
    return result;
  }, [
    selectedKey,
    selectedTeamNode,
    memberScope,
    teams,
    membersByTeamId,
    unassignedMembers,
    allMembers
  ]);

  const displayedMembers = query
    ? scopedMembers.filter((member) =>
        [member.displayName, member.email, ...(member.tags ?? [])].some((value) =>
          value.toLocaleLowerCase().includes(query.toLocaleLowerCase())
        )
      )
    : scopedMembers;
  const currentMember =
    !membersQuery.isError && canReadMembers
      ? allMembers.find((member) => member.id === memberId)
      : undefined;
  const currentPage = Math.min(page, Math.max(1, Math.ceil(displayedMembers.length / 20)));
  const teamNeedle = treeSearch.trim().toLocaleLowerCase();
  const filteredTeams = filterTeamTreeByName(teamTree, teamNeedle);
  const unassignedVisible = '未分配成员'.includes(teamNeedle);
  const enterpriseVisible = enterprise.toLocaleLowerCase().includes(teamNeedle);
  const panelOptions = [
    ...(canViewModels ? [{ value: 'models' as const, label: '模型池' }] : []),
    ...(canViewUsage ? [{ value: 'usage' as const, label: '用量分析' }] : [])
  ];
  const drawerPanel = panelOptions.find(
    (option) => option.value === params.get('teamPanel')
  )?.value;
  const drawerTeam =
    drawerPanel && selectedTeamNode ? teamById.get(selectedTeamNode.id) : undefined;

  const teamSelectOptions = useMemo<ParentTreeOption[]>(() => {
    const fullTree = buildTeamTree(teams);
    const toOption = (node: TeamTreeNode): ParentTreeOption => ({
      value: node.id,
      label: node.name,
      path: formatTeamPath(teams, node),
      children: (node.children ?? []).map(toOption)
    });
    return fullTree.map(toOption);
  }, [teams]);

  const parentOptions = useMemo<ParentTreeOption[]>(() => {
    const fullTree = buildTeamTree(teams);
    const excluded = editingTeam ? teamSubtreeIds(teams, editingTeam.id) : new Set<string>();
    const toOption = (node: TeamTreeNode): ParentTreeOption | null => {
      if (excluded.has(node.id)) return null;
      const children = (node.children ?? [])
        .map(toOption)
        .filter((c): c is ParentTreeOption => c !== null);
      return { value: node.id, label: node.name, children };
    };
    return fullTree.map(toOption).filter((o): o is ParentTreeOption => o !== null);
  }, [teams, editingTeam]);

  const selectTeam = (key?: string) => {
    changeView({ team: key, teamView: undefined, teamPanel: undefined, teamPage: undefined });
  };
  const openCreate = (parentTeam: TeamGovernanceNode | null = null) => {
    setEditingTeam(null);
    setEditingQuotaScope(null);
    setCreatingParentTeam(parentTeam);
    setEditorOpen(true);
  };

  const openEditQuota = (team: TeamGovernanceNode, scope: QuotaEditScope) => {
    setEditingTeam(team);
    setEditingQuotaScope(scope);
    setCreatingParentTeam(null);
    setEditorOpen(true);
  };

  const openRename = (team: TeamGovernanceNode) => {
    setRenamingTeam(team);
    setRenameOpen(true);
  };

  const closeEditor = () => {
    setEditorOpen(false);
    setEditingTeam(null);
    setEditingQuotaScope(null);
    setCreatingParentTeam(null);
  };

  const openTransferMember = (member: MemberGovernanceItem) => {
    setTransferringMember(member);
  };

  const closeTransferMember = () => {
    setTransferringMember(null);
  };

  const openEditMemberQuota = (member: MemberGovernanceItem) => {
    setEditingQuotaMember(member);
  };

  const closeEditMemberQuota = () => {
    setEditingQuotaMember(null);
  };

  const openMemberUsage = (member: MemberGovernanceItem) => {
    setUsageMember(member);
  };

  const closeMemberUsage = () => {
    setExpandedUsage(undefined);
    setUsageMember(null);
  };

  const openTeamDrawer = (panel: TeamDrawerPanel | undefined) => {
    setExpandedUsage(undefined);
    changeView({ teamPanel: panel });
  };
  const usageToggle = (scope: 'team' | 'member') => (
    <Button
      onClick={() => setExpandedUsage(expandedUsage === scope ? undefined : scope)}
      aria-expanded={expandedUsage === scope}
    >
      {expandedUsage === scope ? '返回摘要' : '图表与导出'}
    </Button>
  );

  const handleToggleTeamStatus = async (team: TeamGovernanceNode) => {
    const nextStatus = team.status === 'active' ? 'inactive' : 'active';
    try {
      await updateTeam.mutateAsync({
        id: team.id,
        body: { status: nextStatus }
      });
      message.success(
        nextStatus === 'active' ? `已启用「${team.name}」` : `已停用「${team.name}」`
      );
    } catch (err) {
      message.error(teamErrorMessage(err, '切换团队状态失败'));
    }
  };

  const handleDeleteTeam = async (team: TeamGovernanceNode) => {
    try {
      await deleteTeam.mutateAsync(team.id);
      message.success(`已删除「${team.name}」`);
      if (selectedKey === team.id) selectTeam();
    } catch (err) {
      message.error(teamErrorMessage(err, '删除团队失败'));
    }
  };

  const handleSaveTeamEditor = async (values: TeamForm) => {
    try {
      if (editingTeam && editingQuotaScope) {
        await updateTeam.mutateAsync({
          id: editingTeam.id,
          body: teamQuotaFormToRequest(values, editingTeam, editingQuotaScope)
        });
        message.success(editingQuotaScope === 'team' ? '团队额度已更新' : '成员默认额度已更新');
      } else {
        const created = await createTeam.mutateAsync(
          teamCreateFormToRequest(values, canManageQuota)
        );
        setTreeSearch('');
        membershipDraft.saved(() =>
          changeView({
            team: created.id,
            teamView: 'manage',
            teamPanel: undefined,
            teamPage: undefined
          })
        );
        message.success('团队已创建');
      }
      return true;
    } catch (err) {
      message.error(teamErrorMessage(err, '保存团队失败'));
      return false;
    }
  };

  const handleTransferMember = async (values: TransferMemberForm) => {
    if (!transferringMember) return false;
    try {
      await moveMembers.mutateAsync({
        teamId: values.teamId,
        body: { userIds: [transferringMember.id] }
      });
      message.success('主部门已更新');
      return true;
    } catch (err) {
      message.error(teamMembersErrorMessage(err, '设置主部门失败，请重试'));
      return false;
    }
  };

  const handleSaveMemberQuota = async (values: MemberQuotaForm) => {
    if (!editingQuotaMember) return false;
    try {
      await upsertQuotaPolicy.mutateAsync({
        subjectType: editingQuotaMember.accountId ? 'account' : 'user',
        subjectId: editingQuotaMember.accountId ?? editingQuotaMember.id,
        tokenLimit: values.tokenLimit ?? 0,
        costLimitYuan: values.costLimitYuan ?? 0,
        status: 'active'
      });
      message.success(`已更新「${editingQuotaMember.displayName}」的独立额度`);
      return true;
    } catch (err) {
      message.error(teamMembersErrorMessage(err, '保存成员额度失败，请稍后重试'));
      return false;
    }
  };

  const formatMemberTeamPaths = (member: MemberGovernanceItem): string => {
    if (member.teamIds.length === 0) return '';
    return member.teamIds
      .map((teamId) => {
        const team = teamById.get(teamId);
        return team
          ? formatTeamPath(teams, team)
          : member.teamNames[member.teamIds.indexOf(teamId)];
      })
      .filter(Boolean)
      .join('、');
  };

  const memberRoleText = (member: MemberGovernanceItem) =>
    [
      ...member.roles.map((role) =>
        t('roles.' + role.replace(/_([a-z])/g, (_, letter: string) => letter.toUpperCase()), {
          defaultValue: role
        })
      ),
      ...member.externalRoles
    ].join('、') || '—';
  const memberDetailHref = (member: MemberGovernanceItem) =>
    rebaseAdminHref(
      tenantRoute(tid, 'users', { users_member: member.id, users_q: member.email }),
      pathname
    );
  const refresh = () => {
    void teamsQuery.refetch();
    if (canReadMembers) void membersQuery.refetch();
  };
  const enterpriseSelected = !selectedKey;
  const unassignedSelected = selectedKey === UNASSIGNED_KEY;
  const title = selectedTeamNode?.name ?? (unassignedSelected ? '未分配成员' : enterprise);
  const scopeAvailable = Boolean(selectedTeamNode);
  const filtered = Boolean(query) || (scopeAvailable && memberScope === 'direct');
  const memberSearch = {
    'aria-label': '搜索成员',
    placeholder: allMembers.some((member) => member.tags?.length)
      ? '搜索姓名、邮箱或标签'
      : '搜索姓名或邮箱',
    value: search,
    onChange: setSearch
  };
  const clearFilters = () => {
    setSearch('');
    changeView({ memberSearch: undefined, memberScope: undefined, teamPage: undefined });
  };
  const teamActions: TableActionItem[] = [];
  if (selectedTeamNode) {
    const team = selectedTeamNode;
    for (const option of panelOptions)
      teamActions.push({
        key: option.value,
        label: option.label,
        type: 'default',
        onClick: () => openTeamDrawer(option.value)
      });
    if (canManage && canManageQuota)
      teamActions.push(
        { key: 'team-quota', label: '团队额度', onClick: () => openEditQuota(team, 'team') },
        {
          key: 'member-quota',
          label: '成员默认额度',
          onClick: () => openEditQuota(team, 'member')
        }
      );
    if (canManage)
      teamActions.push(
        { key: 'child', label: '新增下级团队', onClick: () => openCreate(team) },
        { key: 'rename', label: '重命名', onClick: () => openRename(team) },
        {
          key: 'toggle',
          label: team.status === 'active' ? '停用团队' : '启用团队',
          confirm:
            team.status === 'active'
              ? {
                  title: (
                    <RecordOverlayTitle
                      icon={TriangleAlert}
                      tone="warning"
                    >{`停用「${team.name}」？`}</RecordOverlayTitle>
                  ),
                  okText: '确认停用',
                  subject: `${formatTeamPath(teams, team)} · ${team.memberCount} 人`,
                  impact: '停用后，该团队不再出现在成员分配和资源授权的可选团队中。',
                  recoverability: '可随时重新启用。',
                  tone: 'warning'
                }
              : undefined,
          onClick: () => handleToggleTeamStatus(team)
        },
        {
          key: 'delete',
          label: '删除团队',
          danger: true,
          disabledReason:
            team.memberCount || teams.some((item) => item.parentTeamId === team.id)
              ? '请先移出成员及下级团队'
              : undefined,
          confirm: {
            title: (
              <RecordOverlayTitle
                icon={TriangleAlert}
                tone="danger"
              >{`删除「${team.name}」？`}</RecordOverlayTitle>
            ),
            okText: '确认删除',
            subject: `${formatTeamPath(teams, team)} · ${team.memberCount} 人 · ${teams.filter((item) => item.parentTeamId === team.id).length} 个下级团队`,
            impact: '删除后无法恢复。',
            tone: 'danger'
          },
          onClick: () => handleDeleteTeam(team)
        }
      );
  }
  const teamNode = (key: string | undefined, label: string, count: number, depth = 0) => (
    <ListItemButton
      key={key ?? 'enterprise'}
      variant="navigation"
      className="keeco-team-node"
      aria-current={selectedKey === key}
      onClick={() => selectTeam(key)}
    >
      <span
        className="keeco-team-node-name"
        style={depth ? { paddingInlineStart: `calc(var(--keeco-space-4) * ${depth})` } : undefined}
      >
        {label}
      </span>
      {canReadMembers && membersQuery.data && (
        <span className="keeco-team-node-count" aria-label={`${count} 人`}>
          {count}
        </span>
      )}
    </ListItemButton>
  );
  const renderBranches = (nodes: TeamTreeNode[], depth: number): ReactNode =>
    nodes.map((node) => (
      <Fragment key={node.id}>
        {teamNode(node.id, node.name, teamSubtreeMemberCount(node.id), depth)}
        {node.children && renderBranches(node.children, depth + 1)}
      </Fragment>
    ));
  function teamSubtreeMemberCount(teamId: string) {
    const ids = teamSubtreeIds(teams, teamId);
    return allMembers.filter((member) => member.teamIds.some((id) => ids.has(id))).length;
  }
  const quotaColumns =
    !editingTeam && !compact ? { labelCol: { span: 9 }, wrapperCol: { span: 15 } } : undefined;
  const memberRows = displayedMembers.slice((currentPage - 1) * 20, currentPage * 20);
  const canToggleTree = !compact && canReadMembers && !teamsQuery.isError;
  const showTree = !canToggleTree || treeOpen;
  const departmentTitle = selectedTeamNode
    ? title + '成员'
    : unassignedSelected
      ? title
      : '全部成员';
  const managementLink = selectedTeamNode && (
    <Link
      className="keeco-team-management-link"
      title="团队管理"
      to={withRouteQuery(pathname + '?' + params.toString(), { teamView: 'manage' })}
    >
      {showTree ? '团队管理' : departmentTitle}
    </Link>
  );
  const treeLabel = treeOpen ? '收起团队树' : '展开团队树';
  const teamSelector = canToggleTree && (
    <>
      <Button
        type="text"
        className="keeco-team-switch"
        aria-label={treeLabel}
        aria-expanded={treeOpen}
        aria-controls={treeId}
        title={treeLabel}
        icon={<Network size={16} aria-hidden />}
        onClick={() => {
          setTreeOpen(!treeOpen);
          if (!treeOpen) requestAnimationFrame(() => treeInput.current?.focus());
        }}
      >
        {treeOpen ? treeLabel : !selectedTeamNode && departmentTitle}
      </Button>
      {!showTree && selectedTeamNode && selectedTeamNode.status !== 'active' && (
        <StatusTag value={selectedTeamNode.status} />
      )}
      {!showTree && managementLink}
    </>
  );
  const directory = (
    <div className="org-page">
      <PageHeader
        title="团队与成员"
        description="管理团队结构、团队额度与模型池，查看每个团队的成员。"
        actions={
          <>
            <IconButton
              label="刷新"
              icon={<RefreshCw size={16} aria-hidden />}
              loading={teamsQuery.isFetching || membersQuery.isFetching}
              onClick={refresh}
            />
            {canReadMembers && (
              <IconButton
                label="同步组织"
                icon={<ContactRound size={16} aria-hidden />}
                onClick={() => changeView({ section: 'sync' })}
              />
            )}
          </>
        }
        primaryAction={
          canManage && (
            <Button type="primary" onClick={() => openCreate(null)}>
              新增团队
            </Button>
          )
        }
      />
      <div className="keeco-team-layout" data-full-width={!showTree || undefined}>
        <PagePanel
          id={treeId}
          hidden={!showTree}
          title="团队"
          description={teamsQuery.data ? `共 ${teams.length} 个` : undefined}
          flush
          className="keeco-team-tree"
        >
          <div className="org-list-filters">
            {compact ? (
              <Select
                className="keeco-team-picker"
                aria-label="选择团队"
                showSearch={{ optionFilterProp: 'label' }}
                value={selectedKey ?? ''}
                onChange={(key) => selectTeam(key || undefined)}
                options={[
                  { value: '', label: enterprise },
                  ...teams.map((team) => ({
                    value: team.id,
                    label: formatTeamPath(teams, team)
                  })),
                  { value: UNASSIGNED_KEY, label: '未分配成员' }
                ]}
              />
            ) : (
              <UnifiedSearchInput
                allowClear
                inputRef={treeInput}
                className="keeco-team-picker"
                value={treeSearch}
                placeholder="搜索团队"
                aria-label="搜索团队"
                onChange={setTreeSearch}
              />
            )}
          </div>
          {teamsQuery.isError ? (
            <ContentState
              tone="error"
              title="团队加载失败"
              actions={<Button onClick={() => void teamsQuery.refetch()}>重试</Button>}
            />
          ) : teamsQuery.isLoading ? (
            <div role="status" aria-label="正在加载团队" className="org-list-loading">
              <Skeleton active title={false} paragraph={{ rows: 5 }} />
            </div>
          ) : (
            showTree &&
            !compact && (
              <nav aria-label="选择团队" className="keeco-team-nav">
                {enterpriseVisible && teamNode(undefined, enterprise, allMembers.length)}
                {renderBranches(filteredTeams, 1)}
                {unassignedVisible &&
                  teamNode(UNASSIGNED_KEY, '未分配成员', unassignedMembers.length)}
                {!enterpriseVisible && !unassignedVisible && !filteredTeams.length && (
                  <ContentState
                    title="未找到匹配团队"
                    actions={<Button onClick={() => setTreeSearch('')}>清除搜索</Button>}
                  />
                )}
                {teams.length === 0 && canManage && !teamNeedle && (
                  <p className="keeco-team-hint">
                    还没有团队。
                    <Button type="link" onClick={() => openCreate(null)}>
                      新增团队
                    </Button>
                  </p>
                )}
              </nav>
            )
          )}
        </PagePanel>
        <PagePanel
          flush
          className="keeco-team-content"
          aria-busy={membersQuery.isLoading}
          title={
            showTree && (
              <span className="keeco-team-title">
                {title}
                {selectedTeamNode && <StatusTag value={selectedTeamNode.status} />}
              </span>
            )
          }
          description={[
            selectedTeamNode?.parentTeamId ? formatTeamPath(teams, selectedTeamNode) : '',
            membersQuery.data ? `${scopedMembers.length} 人` : ''
          ]
            .filter(Boolean)
            .join(' · ')}
          extra={
            showTree &&
            selectedTeamNode && (
              <div className="org-actions">
                {managementLink}
                {teamActions.length > 0 && (
                  <TableActionGroup
                    actions={teamActions}
                    maxVisible={panelOptions.length}
                    moreLabel="更多团队操作"
                    size="middle"
                  />
                )}
              </div>
            )
          }
        >
          {showTree && selectedTeamNode && !teamsQuery.isError && (
            <dl className="keeco-team-quota">
              <div>
                <dt>团队月度额度</dt>
                <dd>
                  {selectedTeamNode.monthlyTokenLimit
                    ? tokens(selectedTeamNode.monthlyTokenLimit)
                    : 'Tokens 未设置'}{' '}
                  /{' '}
                  {selectedTeamNode.monthlyCostLimitCents
                    ? formatCost(selectedTeamNode.monthlyCostLimitCents)
                    : '费用未设置'}
                </dd>
              </div>
              <div>
                <dt>成员默认额度</dt>
                <dd>
                  {selectedTeamNode.memberMonthlyTokenLimit
                    ? tokens(selectedTeamNode.memberMonthlyTokenLimit)
                    : 'Tokens 未设置'}{' '}
                  /{' '}
                  {selectedTeamNode.memberMonthlyCostLimitCents
                    ? formatCost(selectedTeamNode.memberMonthlyCostLimitCents)
                    : '费用未设置'}
                </dd>
              </div>
            </dl>
          )}
          {!canReadMembers ? (
            <ContentState title="无权查看企业成员" />
          ) : (
            <>
              {scopeAvailable ? (
                <TenantListToolbar
                  label="成员范围"
                  value={memberScope}
                  options={[
                    { value: 'subtree', label: '含下级团队' },
                    { value: 'direct', label: '仅直属成员' }
                  ]}
                  onChange={(value) =>
                    changeView({
                      memberScope: value === 'direct' ? value : undefined,
                      teamPage: undefined
                    })
                  }
                  search={memberSearch}
                  beforeSearch={teamSelector}
                  onReset={filtered || search ? clearFilters : undefined}
                />
              ) : (
                <ListToolbar className="tenant-list-toolbar keeco-team-search" filters={false}>
                  {teamSelector}
                  <UnifiedSearchInput {...memberSearch} className="tenant-list-search" />
                  {(filtered || search) && (
                    <IconButton
                      label="清除筛选"
                      icon={<ListRestart size={16} />}
                      onClick={clearFilters}
                    />
                  )}
                </ListToolbar>
              )}
              {membersQuery.isError ? (
                <ContentState
                  tone="error"
                  title="成员数据加载失败"
                  actions={<Button onClick={() => void membersQuery.refetch()}>重试</Button>}
                />
              ) : membersQuery.isLoading || teamsQuery.isLoading ? (
                <div role="status" aria-label="正在加载成员" className="org-list-loading">
                  <Skeleton active title={false} paragraph={{ rows: 5 }} />
                </div>
              ) : teamsQuery.isError ||
                (selectedKey && !unassignedSelected && !selectedTeamNode) ? (
                <ContentState
                  title="所选团队不可用"
                  description="团队可能已被删除或停用。"
                  actions={<Button onClick={() => selectTeam()}>查看全部成员</Button>}
                />
              ) : displayedMembers.length === 0 ? (
                <ContentState
                  icon={<UsersRound size={32} aria-hidden />}
                  title={
                    query
                      ? '没有匹配的成员'
                      : unassignedSelected
                        ? '所有成员都已分配团队'
                        : '这个团队还没有成员'
                  }
                  description={
                    query && !enterpriseSelected
                      ? '当前只在所选团队中搜索。'
                      : !query && selectedTeamNode
                        ? '在成员详情中设置主部门，即可将成员加入团队。'
                        : undefined
                  }
                  actions={
                    query && !enterpriseSelected ? (
                      <Button onClick={() => changeView({ team: undefined, teamPage: undefined })}>
                        在全部成员中搜索
                      </Button>
                    ) : query ? (
                      <Button onClick={clearFilters}>清除筛选</Button>
                    ) : selectedTeamNode ? (
                      <Button onClick={() => selectTeam()}>查看全部成员</Button>
                    ) : undefined
                  }
                />
              ) : (
                <>
                  <div className="org-list org-directory keeco-team-members">
                    <div className="org-list-row org-list-head" aria-hidden>
                      <span>成员</span>
                      <span>角色</span>
                      <span>成员额度</span>
                      <span>本月用量</span>
                      <span>状态</span>
                    </div>
                    {memberRows.map((member) => (
                      <ListItemButton
                        key={member.id}
                        variant="row"
                        className="org-list-row"
                        aria-haspopup="dialog"
                        aria-label={`管理成员 ${member.displayName}`}
                        aria-current={memberId === member.id || undefined}
                        onClick={() => setMemberId(member.id)}
                      >
                        <span className="org-identity">
                          <NameAvatar fullText={memberInitial(member.displayName)} aria-hidden />
                          <span className="org-list-name">
                            <strong title={member.displayName}>{member.displayName}</strong>
                            <small title={member.email}>{member.email}</small>
                          </span>
                        </span>
                        <span data-wide>
                          <span className="org-list-label">角色：</span>
                          {memberRoleText(member)}
                        </span>
                        <span data-wide className="org-list-stack">
                          {member.quotaStatus === 'unavailable' ? (
                            '额度策略待核对'
                          ) : (
                            <>
                              <span>
                                <span className="org-list-label">成员额度：</span>
                                {member.quotaCostLimitYuan
                                  ? formatCost(Math.round(member.quotaCostLimitYuan * 100)) +
                                    ' / 月'
                                  : '费用无上限'}
                              </span>
                              <small>
                                {member.quotaTokenLimit
                                  ? tokens(member.quotaTokenLimit)
                                  : 'Tokens 无上限'}
                                {member.quotaSource
                                  ? ' · ' +
                                    (quotaSourceLabels[member.quotaSource] ?? '其他额度来源')
                                  : ''}
                              </small>
                            </>
                          )}
                        </span>
                        <span data-wide className="org-list-stack">
                          <span>
                            <span className="org-list-label">本月用量：</span>
                            {formatCost(member.monthlyCostCents)}
                          </span>
                          <small>{tokens(member.monthlyTokens)}</small>
                        </span>
                        <span className="keeco-team-member-status">
                          <Tag
                            variant="filled"
                            className="tenant-list-badge"
                            data-tone={memberStatus[member.status].tone}
                            color={memberStatus[member.status].tone}
                          >
                            {t('status.' + member.status, {
                              defaultValue: memberStatus[member.status].label
                            })}
                          </Tag>
                        </span>
                      </ListItemButton>
                    ))}
                  </div>
                  <div className="org-list-footer">
                    <span>
                      {displayedMembers.length <= 20 ? (
                        <>当前显示 {displayedMembers.length} 条记录</>
                      ) : (
                        <>共 {displayedMembers.length} 人</>
                      )}
                    </span>
                    <Pagination
                      size="small"
                      simple={compact}
                      current={currentPage}
                      pageSize={20}
                      total={displayedMembers.length}
                      hideOnSinglePage
                      showSizeChanger={false}
                      onChange={(next) =>
                        changeView({ teamPage: next > 1 ? String(next) : undefined })
                      }
                    />
                  </div>
                </>
              )}
            </>
          )}
        </PagePanel>
      </div>
    </div>
  );
  const team =
    params.get('teamView') === 'manage' && !teamsQuery.isError ? selectedTeamNode : undefined;
  const actionLabels: Record<string, string> = {
    models: '授权模型',
    usage: '本月用量',
    'team-quota': '团队月度额度',
    'member-quota': '成员标准',
    child: '组织结构',
    toggle: '团队状态'
  };
  const relatedActions = teamActions.filter((action) => ['rename', 'delete'].includes(action.key));
  const childrenCount = teams.filter((child) => child.parentTeamId === team?.id).length;
  return (
    <ProPageContainer surface="admin">
      {canReadMembers && syncReceipt && syncReceipt.team === selectedKey ? (
        <EnterpriseResult
          success
          title="已同步飞书通讯录"
          description={
            '变更已应用到' +
            (syncReceipt.target
              ? (teamById.get(syncReceipt.target)?.name ?? '所选团队')
              : enterprise) +
            '。'
          }
          actions={
            <Button type="primary" onClick={() => setSyncReceipt(undefined)}>
              完成
            </Button>
          }
        >
          <PreviewSummary summary={syncReceipt.summary} receipt />
        </EnterpriseResult>
      ) : team ? (
        <div className="enterprise-detail-grid team-management">
          <PagePanel>
            <DetailSummary
              icon={<Building2 size={21} aria-hidden />}
              title={team.name}
              meta={<StatusTag value={team.status} />}
              subtitle={
                enterprise + ' · ' + team.memberCount + ' 人 · ' + team.activeCount + ' 人活跃'
              }
            />
            <FieldGrid
              columns={1}
              items={[
                team.parentTeamId && {
                  key: 'path',
                  label: '团队路径',
                  value: formatTeamPath(teams, team)
                },
                ...teamActions
                  .filter((action) => actionLabels[action.key])
                  .map((action) => ({
                    key: action.key,
                    label: actionLabels[action.key],
                    value: (
                      <div className="team-management-action">
                        <TableActionGroup actions={[{ ...action, type: 'link' }]} size="middle" />
                        <ChevronRight aria-hidden size={16} />
                      </div>
                    )
                  }))
              ]}
            />
            {relatedActions.some((action) => action.key === 'delete' && action.disabledReason) && (
              <StatusNotice tone="info">团队下有成员或下级团队时不能删除。</StatusNotice>
            )}
            <div className="team-management-footer">
              <Button
                type="text"
                icon={<ArrowLeft size={16} aria-hidden />}
                onClick={() => changeView({ teamView: undefined, teamPanel: undefined })}
              >
                返回团队列表
              </Button>
              {canReadMembers && (
                <Button
                  type="primary"
                  onClick={() => {
                    setSearch('');
                    changeView({
                      teamView: undefined,
                      teamPanel: undefined,
                      teamPage: undefined,
                      memberSearch: undefined,
                      memberScope: undefined
                    });
                  }}
                >
                  查看成员
                </Button>
              )}
            </div>
          </PagePanel>
          <PagePanel title="团队信息">
            <FieldGrid
              columns={1}
              items={[
                {
                  key: 'parent',
                  label: '上级团队',
                  value: team.parentTeamId
                    ? (teamById.get(team.parentTeamId)?.name ?? '上级团队不可用')
                    : enterprise
                },
                { key: 'children', label: '下级团队', value: childrenCount + ' 个' },
                {
                  key: 'tokens',
                  label: '月度额度',
                  value: team.monthlyTokenLimit ? tokens(team.monthlyTokenLimit) : '未设置'
                },
                {
                  key: 'cost',
                  label: '团队月度费用',
                  value: team.monthlyCostLimitCents
                    ? formatCost(team.monthlyCostLimitCents)
                    : '未设置'
                },
                {
                  key: 'default-tokens',
                  label: '成员默认 Tokens',
                  value: team.memberMonthlyTokenLimit
                    ? tokens(team.memberMonthlyTokenLimit)
                    : '未设置'
                },
                {
                  key: 'default-cost',
                  label: '成员默认费用',
                  value: team.memberMonthlyCostLimitCents
                    ? formatCost(team.memberMonthlyCostLimitCents)
                    : '未设置'
                }
              ]}
            />
            <div className="org-actions">
              {relatedActions.length > 0 && (
                <TableActionGroup actions={relatedActions} size="middle" />
              )}
              {canReadMembers && (
                <Button onClick={() => changeView({ section: 'sync' })}>同步组织</Button>
              )}
              <IconButton
                label="刷新"
                icon={<RefreshCw size={16} aria-hidden />}
                onClick={refresh}
                loading={teamsQuery.isFetching || membersQuery.isFetching}
              />
            </div>
          </PagePanel>
        </div>
      ) : (
        directory
      )}
      <Drawer
        open={Boolean(currentMember) && !usageMember}
        title={<RecordOverlayTitle icon={Building2}>成员详情</RecordOverlayTitle>}
        overlaySize="standard"
        rootClassName="org-drawer"
        footer={
          <div className="org-drawer-footer">
            <Button onClick={() => setMemberId(undefined)}>关闭</Button>
            {currentMember && canViewUsage && (
              <Button type="primary" onClick={() => openMemberUsage(currentMember)}>
                用量明细
              </Button>
            )}
          </div>
        }
        onClose={() => setMemberId(undefined)}
        destroyOnHidden
      >
        {currentMember && (
          <div className="org-detail">
            <DetailSummary
              icon={memberInitial(currentMember.displayName)}
              title={currentMember.displayName}
              meta={<StatusTag value={currentMember.status} />}
              subtitle={currentMember.email}
              actions={
                <Link className="org-text-link" to={memberDetailHref(currentMember)}>
                  在用户管理中查看
                  <ChevronRight size={14} aria-hidden />
                </Link>
              }
            />
            <DetailSection title="团队与角色">
              <FieldGrid
                columns={1}
                items={[
                  {
                    key: 'teams',
                    label: '所属团队',
                    wide: true,
                    value: currentMember.teamIds.length ? (
                      <span className="org-link-list">
                        {currentMember.teamIds.map((teamId, index) => {
                          const team = teamById.get(teamId);
                          return team ? (
                            <Link
                              key={teamId}
                              to={rebaseAdminHref(
                                tenantRoute(tid, 'teams', { team: teamId }),
                                pathname
                              )}
                              onClick={() => setMemberId(undefined)}
                            >
                              {formatTeamPath(teams, team)}
                            </Link>
                          ) : (
                            <span key={teamId}>
                              {currentMember.teamNames[index] || '团队已不可用'}
                            </span>
                          );
                        })}
                      </span>
                    ) : (
                      '未分配团队'
                    )
                  },
                  {
                    key: 'primary',
                    label: '主部门',
                    value:
                      currentMember.primaryTeamName ??
                      (currentMember.primaryTeamId
                        ? teamById.get(currentMember.primaryTeamId)?.name
                        : '未分配')
                  },
                  {
                    key: 'roles',
                    label: '企业角色',
                    value: memberRoleText(currentMember),
                    wide: true
                  },
                  // Active keys outlive a member leaving; governance needs the count.
                  {
                    key: 'api-keys',
                    label: '活跃 API Key',
                    value: `${currentMember.apiKeyCount ?? 0} 个`
                  },
                  // The user management list dates a member with 加入时间; the
                  // teams member drawer must keep when the member joined.
                  {
                    key: 'joined',
                    label: '加入时间',
                    value: currentMember.createdAt
                      ? formatFullDateTime(currentMember.createdAt)
                      : '—'
                  }
                ]}
              />
            </DetailSection>
            <DetailSection title="额度与本月用量">
              <FieldGrid
                columns={1}
                items={[
                  {
                    key: 'quota',
                    label: '成员额度',
                    value:
                      currentMember.quotaStatus === 'unavailable'
                        ? '额度策略待核对'
                        : [
                            currentMember.quotaTokenLimit
                              ? tokens(currentMember.quotaTokenLimit)
                              : 'Tokens 无上限',
                            currentMember.quotaCostLimitYuan
                              ? formatCost(Math.round(currentMember.quotaCostLimitYuan * 100)) +
                                ' / 月'
                              : '费用无上限'
                          ].join(' · ')
                  },
                  {
                    key: 'source',
                    label: '额度来源',
                    value: currentMember.quotaSource
                      ? (quotaSourceLabels[currentMember.quotaSource] ?? '其他额度来源')
                      : undefined
                  },
                  {
                    key: 'warning',
                    label: '预警阈值',
                    value: currentMember.quotaWarningThresholds.length
                      ? currentMember.quotaWarningThresholds.map((level) => level + '%').join(' · ')
                      : '未设置'
                  },
                  {
                    key: 'overage',
                    label: '超额处理',
                    value: overagePolicyLabels[currentMember.quotaOveragePolicy] ?? '按默认策略处理'
                  },
                  currentMember.quotaStatus !== 'unavailable' &&
                    currentMember.quotaCostLimitYuan > 0 && {
                      key: 'rate',
                      label: '费用已用',
                      value:
                        Math.round(
                          currentMember.monthlyCostCents / currentMember.quotaCostLimitYuan
                        ) + '%'
                    },
                  {
                    key: 'tokens',
                    label: '本月 Tokens',
                    value: tokens(currentMember.monthlyTokens)
                  },
                  {
                    key: 'cost',
                    label: '本月费用',
                    value: formatCost(currentMember.monthlyCostCents)
                  }
                ]}
              />
            </DetailSection>
            <DetailSection title="管理操作">
              <div className="org-actions">
                <MemberRowActions
                  member={currentMember}
                  parentTeamId={
                    selectedKey && currentMember.teamIds.includes(selectedKey) ? selectedKey : null
                  }
                  onTransfer={() => openTransferMember(currentMember)}
                  onEditQuota={() => openEditMemberQuota(currentMember)}
                />
              </div>
            </DetailSection>
          </div>
        )}
      </Drawer>
      <Drawer
        className="tenant-team-detail-drawer"
        rootClassName="tenant-team-detail-drawer-root"
        overlaySize={drawerPanel === 'usage' && expandedUsage === 'team' ? 'wide' : 'standard'}
        footer={
          <div className="org-drawer-footer">
            {drawerPanel === 'usage' && usageToggle('team')}
            <Button
              type={drawerPanel === 'usage' ? 'primary' : 'default'}
              onClick={() => openTeamDrawer(undefined)}
            >
              {drawerPanel === 'usage' ? '完成' : '关闭'}
            </Button>
          </div>
        }
        title={
          <RecordOverlayTitle icon={Building2}>
            {drawerPanel === 'models' ? (
              '团队模型池'
            ) : (
              <>
                团队用量分析<small className="team-usage-subject">{drawerTeam?.name}</small>
              </>
            )}
          </RecordOverlayTitle>
        }
        open={Boolean(drawerTeam)}
        onClose={() => openTeamDrawer(undefined)}
        destroyOnHidden
      >
        {drawerTeam && drawerPanel ? (
          <div className="org-detail">
            {drawerPanel === 'usage' && !expandedUsage ? (
              <p className="team-usage-scope">
                {enterprise} · {drawerTeam.memberCount} 人 · {drawerTeam.activeCount} 人活跃
              </p>
            ) : (
              <DetailSummary
                icon={memberInitial(drawerTeam.name)}
                title={drawerTeam.name}
                meta={<StatusTag value={drawerTeam.status} />}
                subtitle={`${formatTeamPath(teams, drawerTeam)} · ${drawerTeam.memberCount} 人 · 活跃 ${drawerTeam.activeCount} 人`}
                actions={
                  panelOptions.length > 1 && (
                    <Segmented
                      aria-label="团队视图"
                      value={drawerPanel}
                      options={panelOptions}
                      onChange={(value) => openTeamDrawer(value as TeamDrawerPanel)}
                    />
                  )
                }
              />
            )}
            {drawerPanel === 'usage' ? (
              <TeamUsagePanel
                teamId={drawerTeam.id}
                expanded={expandedUsage === 'team'}
                onModels={canViewModels ? () => openTeamDrawer('models') : undefined}
              />
            ) : (
              <TeamModelsPanel teamId={drawerTeam.id} />
            )}
          </div>
        ) : null}
      </Drawer>
      <Drawer
        className="tenant-member-usage-drawer"
        rootClassName="tenant-team-detail-drawer-root"
        overlaySize={expandedUsage === 'member' ? 'wide' : 'standard'}
        title={
          <RecordOverlayTitle icon={Building2}>
            成员用量明细<small className="team-usage-subject">{usageMember?.displayName}</small>
          </RecordOverlayTitle>
        }
        footer={
          <div className="org-drawer-footer">
            {usageToggle('member')}
            <Button type="primary" onClick={closeMemberUsage}>
              完成
            </Button>
          </div>
        }
        open={Boolean(usageMember)}
        onClose={closeMemberUsage}
        destroyOnHidden
      >
        {usageMember ? (
          <div className="org-detail">
            {expandedUsage !== 'member' ? (
              <p className="team-usage-scope">
                {formatMemberTeamPaths(usageMember) || '未加入团队'} · {usageMember.email}
              </p>
            ) : (
              <DetailSummary
                icon={memberInitial(usageMember.displayName)}
                title={usageMember.displayName}
                meta={<StatusTag value={usageMember.status} />}
                subtitle={formatMemberTeamPaths(usageMember) || '未加入团队'}
              />
            )}
            <MemberUsageDrawerPanel
              expanded={expandedUsage === 'member'}
              member={usageMember}
              teamPath={formatMemberTeamPaths(usageMember)}
            />
          </div>
        ) : null}
      </Drawer>

      {/* Org directory sync drawer (online channel / Excel) */}
      <OrgSyncDrawer
        open={orgSyncOpen}
        initialTarget={team?.id}
        onClose={() => changeView({ section: undefined })}
        onApplied={(summary, target) => {
          setSyncReceipt({ summary, target, team: selectedKey });
          changeView({ section: undefined });
          void teamsQuery.refetch();
          void membersQuery.refetch();
        }}
      />

      {/* Rename modal */}
      <ModalForm<TeamRenameForm>
        onValuesChange={membershipDraft.changed}
        title={<RecordOverlayTitle icon={Building2}>修改团队名称</RecordOverlayTitle>}
        submitter={{ searchConfig: { submitText: '保存修改', resetText: '取消' } }}
        open={renameOpen}
        {...teamFormLayout}
        modalProps={{ destroyOnHidden: true }}
        initialValues={{ name: renamingTeam?.name ?? '' }}
        loading={updateTeam.isPending}
        submitTimeout={5000}
        onOpenChange={(open) => {
          if (!open) {
            setRenameOpen(false);
            setRenamingTeam(null);
          }
        }}
        onFinish={async (values) => {
          if (!renamingTeam) return false;
          const nextName = values.name.trim();
          if (nextName === renamingTeam.name) return true;
          try {
            await updateTeam.mutateAsync({
              id: renamingTeam.id,
              body: { name: nextName }
            });
            message.success('团队名称已更新');
            return true;
          } catch (err) {
            message.error(teamErrorMessage(err, '修改团队名称失败'));
            return false;
          }
        }}
      >
        {renamingTeam && (
          <div className="team-editor-context">
            <span>当前团队</span>
            <strong>{enterprise + ' / ' + formatTeamPath(teams, renamingTeam)}</strong>
          </div>
        )}
        <ProFormText
          name="name"
          label="团队名称"
          rules={[{ required: true, whitespace: true, message: '请输入团队名称' }]}
          fieldProps={{ placeholder: '例如：平台研发组', maxLength: 64 }}
        />
      </ModalForm>

      {/* Create / edit quota modal */}
      <ModalForm<TeamForm>
        onValuesChange={membershipDraft.changed}
        title={
          <RecordOverlayTitle icon={Building2}>
            {editingTeam && editingQuotaScope
              ? editingQuotaScope === 'team'
                ? '编辑团队额度'
                : '编辑成员默认额度'
              : creatingParentTeam
                ? '新增下级团队'
                : '新增团队'}
          </RecordOverlayTitle>
        }
        open={editorOpen}
        key={
          editingTeam
            ? `quota-${editingTeam.id}-${editingQuotaScope}`
            : `create-${creatingParentTeam?.id ?? 'root'}`
        }
        {...teamFormLayout}
        modalProps={{ destroyOnHidden: true }}
        initialValues={teamFormValues(editingTeam, creatingParentTeam)}
        loading={createTeam.isPending || updateTeam.isPending}
        submitTimeout={5000}
        submitter={{
          searchConfig: {
            submitText: editingTeam ? '保存额度' : '创建团队',
            resetText: '取消'
          }
        }}
        onOpenChange={(open) => {
          if (!open) closeEditor();
        }}
        onFinish={handleSaveTeamEditor}
      >
        <section
          className={
            editingTeam
              ? 'team-editor-fields'
              : creatingParentTeam
                ? 'team-editor-fields team-create-child'
                : 'team-editor-fields team-create-root'
          }
        >
          {editingTeam && (
            <div className="team-editor-context">
              <span>适用团队</span>
              <strong>{formatTeamPath(teams, editingTeam)}</strong>
            </div>
          )}
          {!editingTeam ? (
            <>
              <ProFormTreeSelect
                name="parentTeamId"
                label="上级团队"
                extra="留空表示根团队；最大 5 层，不可选择自身或下级团队。"
                fieldProps={{
                  allowClear: true,
                  fieldNames: { label: 'label', value: 'value', children: 'children' },
                  showSearch: true,
                  style: { width: '100%' },
                  treeDefaultExpandAll: true,
                  treeNodeFilterProp: 'label',
                  placeholder: '默认为根团队',
                  notFoundContent: '暂无可选上级团队',
                  treeData: parentOptions
                }}
              />
              <ProFormText
                name="name"
                label="团队名称"
                rules={[{ required: true, whitespace: true, message: '请输入团队名称' }]}
                fieldProps={{ placeholder: '例如：平台研发组', maxLength: 64 }}
              />
            </>
          ) : null}
          {canManageQuota && (!editingTeam || editingQuotaScope === 'team') ? (
            <>
              <ProFormDigit
                {...quotaColumns}
                name="monthlyTokenLimit"
                label="团队 Tokens"
                min={0}
                fieldProps={{
                  precision: 0,
                  step: 10000,
                  suffix: 'Tokens',
                  style: { width: '100%' }
                }}
              />
              <ProFormDigit
                {...quotaColumns}
                name="monthlyCostLimitYuan"
                label="团队费用"
                min={0}
                fieldProps={{
                  precision: 2,
                  step: 100,
                  suffix: '元',
                  style: { width: '100%' }
                }}
              />
            </>
          ) : null}
          {canManageQuota && (!editingTeam || editingQuotaScope === 'member') ? (
            <>
              <ProFormDigit
                {...quotaColumns}
                name="memberMonthlyTokenLimit"
                label="成员 Tokens"
                min={0}
                fieldProps={{
                  precision: 0,
                  step: 10000,
                  suffix: 'Tokens',
                  style: { width: '100%' }
                }}
              />
              <ProFormDigit
                {...quotaColumns}
                name="memberMonthlyCostLimitYuan"
                label="成员费用"
                min={0}
                fieldProps={{
                  precision: 2,
                  step: 10,
                  suffix: '元',
                  style: { width: '100%' }
                }}
              />
            </>
          ) : null}
        </section>
        {canManageQuota && (
          <StatusNotice tone="info">
            {editingQuotaScope === 'member'
              ? '填 0 时继承上级设置，最终沿用全员标准额度。下级成员同步继承此额度，已单独设置额度的成员除外。'
              : editingTeam
                ? '额度为 0 时沿用上级设置。上级未设额度时不限。'
                : '团队额度填 0 时沿用上级设置，上级未设置时不限。成员额度填 0 时继承上级设置，最终沿用全员标准额度。'}
          </StatusNotice>
        )}
      </ModalForm>

      {/* Transfer member modal */}
      <ModalForm<TransferMemberForm>
        onValuesChange={membershipDraft.changed}
        title={<RecordOverlayTitle icon={Building2}>设置主部门</RecordOverlayTitle>}
        open={Boolean(transferringMember)}
        key={transferringMember ? `transfer-${transferringMember.id}` : 'transfer'}
        {...teamFormLayout}
        modalProps={{
          destroyOnHidden: true,
          className: 'enterprise-foreground enterprise-member-transfer'
        }}
        initialValues={
          transferringMember
            ? {
                teamId: transferringMember.primaryTeamId
              }
            : undefined
        }
        loading={moveMembers.isPending}
        submitTimeout={5000}
        submitter={{
          searchConfig: { submitText: '确认设置', resetText: '取消' }
        }}
        onOpenChange={(open) => {
          if (!open) closeTransferMember();
        }}
        onFinish={handleTransferMember}
      >
        {transferringMember && (
          <>
            <div className="team-editor-context">
              <span>成员</span>
              <strong>{transferringMember.displayName}</strong>
            </div>
            <div className="team-editor-context">
              <span>当前主部门</span>
              <strong>
                {transferringMember.primaryTeamName ??
                  teamById.get(transferringMember.primaryTeamId ?? '')?.name ??
                  '未分配'}
              </strong>
            </div>
            {transferringMember.teamIds.length > 1 && (
              <div className="team-editor-context">
                <span>所属团队</span>
                <strong>{formatMemberTeamPaths(transferringMember)}</strong>
              </div>
            )}
          </>
        )}
        <ProFormTreeSelect
          name="teamId"
          label="目标团队"
          rules={[{ required: true, message: '请选择目标团队' }]}
          fieldProps={{
            fieldNames: { label: 'label', value: 'value', children: 'children' },
            showSearch: true,
            style: { width: '100%' },
            treeDefaultExpandAll: true,
            treeNodeFilterProp: 'label',
            treeNodeLabelProp: 'path',
            placeholder: '选择要转入的团队',
            notFoundContent: '暂无可选团队',
            treeData: teamSelectOptions
          }}
        />
        <StatusNotice tone="warning">
          修改主部门会改变继承的团队额度，已设置的独立额度仍生效。
        </StatusNotice>
      </ModalForm>

      {/* Member quota modal */}
      <ModalForm<MemberQuotaForm>
        onValuesChange={membershipDraft.changed}
        title={<RecordOverlayTitle icon={Building2}>编辑成员额度</RecordOverlayTitle>}
        open={Boolean(editingQuotaMember)}
        key={editingQuotaMember ? `member-quota-${editingQuotaMember.id}` : 'member-quota'}
        {...teamFormLayout}
        modalProps={{
          destroyOnHidden: true,
          className: 'enterprise-foreground enterprise-member-edit'
        }}
        initialValues={
          editingQuotaMember
            ? {
                tokenLimit: editingQuotaMember.quotaTokenLimit || 0,
                costLimitYuan:
                  editingQuotaMember.quotaCostLimitYuan > 0
                    ? editingQuotaMember.quotaCostLimitYuan
                    : 0
              }
            : undefined
        }
        loading={upsertQuotaPolicy.isPending}
        submitTimeout={5000}
        submitter={{
          searchConfig: { submitText: '保存额度', resetText: '取消' }
        }}
        onOpenChange={(open) => {
          if (!open) closeEditMemberQuota();
        }}
        onFinish={handleSaveMemberQuota}
      >
        {editingQuotaMember && (
          <div className="team-editor-context">
            <span>成员</span>
            <strong>
              {editingQuotaMember.displayName +
                ' · ' +
                (formatMemberTeamPaths(editingQuotaMember) || '未加入团队')}
            </strong>
          </div>
        )}
        <section className="team-editor-fields">
          <ProFormDigit
            name="tokenLimit"
            label="成员 Tokens"
            rules={[{ required: true, message: '请填写 Token 额度' }]}

            min={0}
            fieldProps={{
              precision: 0,
              step: 10000,
              suffix: 'Tokens',
              style: { width: '100%' }
            }}
          />
          <ProFormDigit
            name="costLimitYuan"
            label="成员费用"
            rules={[{ required: true, message: '请填写费用额度' }]}

            min={0}
            fieldProps={{
              precision: 2,
              step: 10,
              suffix: '元',
              style: { width: '100%' }
            }}
          />
        </section>
        <StatusNotice tone="info">
          独立额度优先于团队默认额度。填写 0 表示本周期不限制此项。
        </StatusNotice>
      </ModalForm>
    </ProPageContainer>
  );
}

const quotaSourceLabels = {
  custom: '独立设置',
  team: '继承团队',
  tenant: '企业默认',
  mixed: '组合额度',
  period: '本周期额度'
};
const overagePolicyLabels: Record<OveragePolicy, string> = {
  notify: '仅通知，不拦截',
  limit: '限制超额调用',
  block: '拦截超额调用',
  approve: '需审批后继续'
};
const tokens = (value: number) => value.toLocaleString() + ' Tokens';
function MemberRowActions({
  member,
  parentTeamId,
  onTransfer,
  onEditQuota
}: {
  member: MemberGovernanceItem;
  parentTeamId: string | null;
  onTransfer: () => void;
  onEditQuota: () => void;
}) {
  const { message } = App.useApp();
  const removeMember = useRemoveTeamMember();
  const canManage = useCan('team.manage');
  const canEditQuota = useCan('quota.manage');

  const handleRemove = async () => {
    if (!parentTeamId) return;
    try {
      await removeMember.mutateAsync({ teamId: parentTeamId, userId: member.id });
      message.success(`已将 ${member.displayName} 移出团队`);
    } catch (err) {
      message.error(teamMembersErrorMessage(err, '移出团队失败，请稍后重试'));
    }
  };

  const actions: TableActionItem[] = [
    {
      key: 'quota',
      label: '额度',
      type: 'default',
      ariaLabel: `编辑成员 ${member.displayName} 额度`,
      icon: <Pencil size={14} aria-hidden />,
      onClick: onEditQuota
    },
    {
      key: 'transfer',
      label: '设置主部门',
      type: 'default',
      ariaLabel: `设置成员 ${member.displayName} 的主部门`,
      icon: <ArrowRightLeft size={14} aria-hidden />,
      onClick: onTransfer
    }
  ];

  if (parentTeamId && canManage) {
    actions.push({
      key: 'remove',
      label: '移出团队',
      type: 'default',
      ariaLabel: `将 ${member.displayName} 移出团队`,
      danger: true,
      loading: removeMember.isPending,
      confirm: {
        title: `将「${member.displayName}」移出团队？`,
        okText: '确认移出',
        cancelText: '取消',
        subject: member.displayName,
        impact: ['成员会失去当前团队模型池与团队默认额度。', '不会删除成员账号。'],
        recoverability: '可通过「设置主部门」或重新加入团队恢复。',
        auditNote: '系统会记录团队成员变更。',
        tone: 'danger'
      },
      onClick: handleRemove
    });
  }

  return (
    <TableActionGroup
      className="tenant-team-node-actions"
      actions={actions.filter((action) => (action.key === 'quota' ? canEditQuota : canManage))}
      maxVisible={actions.length}
      size="middle"
    />
  );
}

function MemberUsageDrawerPanel({
  expanded,
  member,
  teamPath
}: {
  expanded: boolean;
  member: MemberGovernanceItem;
  teamPath: string;
}) {
  const memberScope = useMemo(() => ({ userId: member.id }), [member.id]);
  const usageInsight = useUsageInsightControls(
    'tokens',
    MEMBER_USAGE_INSIGHT_SECTIONS,
    'billing',
    memberScope
  );
  const usageQuery = useTenantUsage(usageInsight.queryParams, {
    retry: false,
    staleTime: 60_000,
    enabled: Boolean(member.id)
  });
  const usageInsightTrend = useMemo(
    () =>
      normalizeUsageInsightTrend(
        usageQuery.data?.trend,
        usageInsight.period,
        usageInsight.anchorDate,
        usageQuery.data?.billingPeriod
      ),
    [
      usageInsight.anchorDate,
      usageInsight.period,
      usageQuery.data?.billingPeriod,
      usageQuery.data?.trend
    ]
  );
  const usageInsightSummary = useMemo(
    () => usageTotalsToInsightSummary(usageQuery.data?.totals, usageInsightTrend),
    [usageInsightTrend, usageQuery.data?.totals]
  );

  if (!expanded && usageQuery.data && !usageQuery.error)
    return (
      <UsageDrawerSummary
        usage={usageQuery.data}
        trend={usageInsightTrend}
        controls={usageInsight}
        member={member}
      />
    );
  return (
    <DetailSection
      title="用量"
      description={`统计周期 ${formatBillingPeriodRange(usageQuery.data?.billingPeriod)}`}
    >
      <UsageInsightBoard
        subject={{
          scope: 'member',
          type: 'member',
          id: member.id,
          name: member.displayName,
          path: teamPath || '未加入团队',
          detail: formatBillingPeriodRange(usageQuery.data?.billingPeriod)
        }}
        summary={usageInsightSummary}
        metricLayout="stacked"
        trend={usageInsightTrend}
        billingPeriod={usageQuery.data?.billingPeriod}
        activeMetric={usageInsight.activeMetric}
        onMetricChange={usageInsight.setActiveMetric}
        period={usageInsight.period}
        anchorDate={usageInsight.anchorDate}
        onPeriodChange={usageInsight.setPeriod}
        onAnchorDateChange={usageInsight.setAnchorDate}
        isLoading={usageQuery.isLoading && !usageQuery.data}
        error={usageQuery.error ?? null}
        onRetry={() => void usageQuery.refetch()}
        chartType="bar"
        modelBreakdown={usageQuery.data?.byModel ?? []}
        modelBreakdownLoading={usageQuery.isLoading && !usageQuery.data}
        modelBreakdownError={usageQuery.error ?? null}
        onModelBreakdownRetry={() => void usageQuery.refetch()}
      />
    </DetailSection>
  );
}

// --- Helpers ---

function memberInitial(name: string) {
  return Array.from(name.trim())[0]?.toLocaleUpperCase() ?? '?';
}

function formatTeamPath(teams: TeamGovernanceNode[], team: TeamGovernanceNode): string {
  const ancestors = teamAncestors(teams, team.id);
  const path = [...ancestors].reverse().map((item) => item.name);
  path.push(team.name);
  return path.join(' / ');
}

function centsToYuan(value: number): number {
  return Number((value / 100).toFixed(2));
}

function yuanToCents(value: number | undefined): number {
  return Math.round(Number(value ?? 0) * 100);
}

const unavailableTeamMessage = 'Team or member is unavailable in this organization.';

function chineseOrFallback(raw: string, fallback: string): string {
  return raw && /[\u3400-\u9fff]/u.test(raw) ? raw : fallback;
}

export function teamErrorMessage(err: unknown, fallback: string): string {
  const raw = err instanceof Error ? err.message : '';
  const messages: Record<string, string> = {
    'team name is required': '请填写团队名称',
    'team name already exists under the same parent': '同一上级团队下已存在同名团队',
    'create team failed': '团队创建失败，请检查名称是否重复后重试',
    'update team failed': '团队保存失败，请检查名称是否重复后重试',
    'team tree schema migration required': '团队树数据结构尚未更新，请先执行数据库迁移',
    'team quota schema migration required': '团队额度数据结构尚未更新，请先执行数据库迁移',
    [unavailableTeamMessage]: '团队或成员已不存在，请刷新后重试。',
    '团队或成员在当前企业中不存在或不可用。': '团队或成员已不存在，请刷新后重试。',
    '同一上级团队下已存在同名团队。': '同一上级团队下已存在同名团队'
  };
  return messages[raw] ?? chineseOrFallback(raw, fallback);
}

export function teamMembersErrorMessage(err: unknown, fallback: string): string {
  const raw = err instanceof Error ? err.message : '';
  const messages: Record<string, string> = {
    'remove team member failed': '移出成员失败，请确认成员仍属于当前团队后重试。',
    'team member not found': '该成员已不在当前团队。',
    '未找到该团队成员。': '该成员已不在当前团队。',
    'move members failed': '设置主部门失败，请确认目标团队可用后重试。',
    'permission denied': '当前账号没有额度管理权限，请联系租户管理员。',
    'quota policy upsert failed': '成员额度保存失败，请稍后重试。',
    [unavailableTeamMessage]: '团队或成员已不存在，请刷新后重试。',
    '团队或成员在当前企业中不存在或不可用。': '团队或成员已不存在，请刷新后重试。'
  };
  return messages[raw] ?? chineseOrFallback(raw, fallback);
}

function teamFormValues(
  editingTeam: TeamGovernanceNode | null,
  creatingParentTeam: TeamGovernanceNode | null
): TeamForm {
  if (!editingTeam) {
    return {
      name: '',
      parentTeamId: creatingParentTeam?.id,
      monthlyTokenLimit: 0,
      monthlyCostLimitYuan: 0,
      memberMonthlyTokenLimit: 0,
      memberMonthlyCostLimitYuan: 0
    };
  }
  return {
    name: editingTeam.name,
    parentTeamId: editingTeam.parentTeamId ?? undefined,
    monthlyTokenLimit: editingTeam.monthlyTokenLimit,
    monthlyCostLimitYuan: centsToYuan(editingTeam.monthlyCostLimitCents),
    memberMonthlyTokenLimit: editingTeam.memberMonthlyTokenLimit,
    memberMonthlyCostLimitYuan: centsToYuan(editingTeam.memberMonthlyCostLimitCents)
  };
}

function teamCreateFormToRequest(values: TeamForm, canManageQuota: boolean): TeamRequest {
  return {
    name: values.name.trim(),
    status: 'active',
    parentTeamId: values.parentTeamId ?? '',
    ...(canManageQuota
      ? {
          monthlyTokenLimit: values.monthlyTokenLimit,
          monthlyCostLimitCents: yuanToCents(values.monthlyCostLimitYuan),
          memberMonthlyTokenLimit: values.memberMonthlyTokenLimit,
          memberMonthlyCostLimitCents: yuanToCents(values.memberMonthlyCostLimitYuan)
        }
      : {})
  };
}

function teamQuotaFormToRequest(
  values: TeamForm,
  editingTeam: TeamGovernanceNode,
  scope: QuotaEditScope
): Partial<TeamRequest> {
  const body: Partial<TeamRequest> = {};
  if (scope === 'team') {
    const monthlyCostLimitCents = yuanToCents(values.monthlyCostLimitYuan);
    if (editingTeam.monthlyTokenLimit !== values.monthlyTokenLimit) {
      body.monthlyTokenLimit = values.monthlyTokenLimit;
    }
    if (editingTeam.monthlyCostLimitCents !== monthlyCostLimitCents) {
      body.monthlyCostLimitCents = monthlyCostLimitCents;
    }
    return body;
  }
  const memberMonthlyCostLimitCents = yuanToCents(values.memberMonthlyCostLimitYuan);
  if (editingTeam.memberMonthlyTokenLimit !== values.memberMonthlyTokenLimit) {
    body.memberMonthlyTokenLimit = values.memberMonthlyTokenLimit;
  }
  if (editingTeam.memberMonthlyCostLimitCents !== memberMonthlyCostLimitCents) {
    body.memberMonthlyCostLimitCents = memberMonthlyCostLimitCents;
  }
  return body;
}

function findTeamNode(nodes: TeamTreeNode[], teamId: string): TeamTreeNode | null {
  for (const node of nodes) {
    if (node.id === teamId) return node;
    const nested = findTeamNode(node.children ?? [], teamId);
    if (nested) return nested;
  }
  return null;
}

/** Keep matching nodes and ancestors so the org path stays readable while searching. */
function filterTeamTreeByName(nodes: TeamTreeNode[], rawQuery: string): TeamTreeNode[] {
  const query = rawQuery.trim().toLowerCase();
  if (!query) return nodes;

  const filterNode = (node: TeamTreeNode): TeamTreeNode | null => {
    const children = (node.children ?? [])
      .map(filterNode)
      .filter((child): child is TeamTreeNode => child !== null);
    const selfMatch = node.name.toLowerCase().includes(query);
    if (!selfMatch && children.length === 0) return null;
    return {
      ...node,
      children: children.length > 0 ? children : undefined
    };
  };

  return nodes.map(filterNode).filter((node): node is TeamTreeNode => node !== null);
}
