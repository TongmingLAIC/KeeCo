import { LoadFailure } from '@keeco/components/basic/LoadFailure';
import { useManagementFormDraft } from '@keeco/shared/auth/managementDrafts';
import {
  ProDescriptions,
  ProFormDigit,
  ProFormText,
  ProFormTreeSelect
} from '@keeco/components/advanced/ProControls';
import { useCan } from '@keeco/shared/auth';
import { useCompactViewport } from '@keeco/shared/hooks/useCompactViewport';
import { ManagementToolbarContext } from '@keeco/shared/auth/ManagementScopeContext';
import { useAdminRouteQuery } from '../../routing';
import { useTranslation } from 'react-i18next';
import { useSearchParams } from 'react-router-dom';
import {
  type MemberGovernanceItem,
  type TeamGovernanceNode,
  type TeamRequest
} from '@keeco/shared/api';
import {
  buildTeamTree,
  formatCost,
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
  Alert,
  App,
  Button,
  ContentState,
  Drawer,
  UnifiedSearchInput,
  ListItemButton,
  Select,
  Space,
  StatusTag,
  TableActionGroup,
  Typography,
  type TableActionItem
} from '@keeco/components/basic';
import {
  ProPageContainer,
  UsageInsightBoard,
  formatBillingPeriodRange
} from '@keeco/components/advanced';
import { ArrowRightLeft, Pencil } from 'lucide-react';
import { useContext, useMemo, useState } from 'react';
import {
  MEMBER_USAGE_INSIGHT_SECTIONS,
  normalizeUsageInsightTrend,
  usageTotalsToInsightSummary,
  useUsageInsightControls
} from '../shared/UsageInsightHelpers';
import { OrgSyncDrawer } from './teams/OrgSyncDrawer';
import { TeamModelsPanel } from './teams/TeamModelsPanel';
import { TeamUsagePanel } from './teams/TeamUsagePanel';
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

interface TransferMemberForm {
  teamId: string;
}

interface MemberQuotaForm {
  tokenLimit: number;
  costLimitYuan: number;
}

export default function TeamsPage() {
  const { tid } = useAdminRouteQuery();
  return <TeamDirectory key={tid} />;
}

function TeamDirectory() {
  const [params, setParams] = useSearchParams();
  const selectedKey = params.get('team') || undefined;
  const query = params.get('memberSearch') || '';
  const memberScope: MemberScope = params.get('memberScope') === 'direct' ? 'direct' : 'subtree';
  const page = Math.max(1, Math.floor(Number(params.get('teamPage'))) || 1);
  const changeView = (patch: Record<string, string | undefined>) => {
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
    );
  };
  const { message } = App.useApp();
  const { t } = useTranslation();
  const compact = useCompactViewport();
  const enterprise = useContext(ManagementToolbarContext)?.name || '全部成员';
  const canManage = useCan('team.manage');
  const canManageQuota = useCan('quota.manage');
  const canReadMembers = useCan('user.create');
  const canViewUsage = useCan('usage.viewAll');
  const canViewModels = useCan('model.grant');
  const teamsQuery = useTeams();
  const membersQuery = useMembersGovernance({ enabled: canReadMembers });
  const [search, setSearch] = useState(query);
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
  const [drawerTeamId, setDrawerTeamId] = useState<string>();
  const [drawerPanel, setDrawerPanel] = useState<TeamDrawerPanel>('models');
  const [transferringMember, setTransferringMember] = useState<MemberGovernanceItem | null>(null);
  const [editingQuotaMember, setEditingQuotaMember] = useState<MemberGovernanceItem | null>(null);
  const [usageMember, setUsageMember] = useState<MemberGovernanceItem | null>(null);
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
    // 未选中团队时默认展示全部成员（通讯录常显）。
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
    ? allMembers.filter((member) =>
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
  const drawerTeam = useMemo(() => teams.find((t) => t.id === drawerTeamId), [teams, drawerTeamId]);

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
    changeView({ team: key, memberSearch: undefined, teamPage: undefined });
    setSearch('');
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
    setUsageMember(null);
  };

  const openTeamDrawer = (team: TeamGovernanceNode, panel: TeamDrawerPanel) => {
    setDrawerTeamId(team.id);
    setDrawerPanel(panel);
  };

  const handleToggleTeamStatus = async (team: TeamGovernanceNode) => {
    const nextStatus = team.status === 'active' ? 'inactive' : 'active';
    try {
      await updateTeam.mutateAsync({
        id: team.id,
        body: { status: nextStatus }
      });
      setRenameOpen(false);
      message.success(nextStatus === 'active' ? '团队已启用' : '团队已停用');
    } catch (err) {
      message.error(teamErrorMessage(err, '切换团队状态失败'));
    }
  };

  const handleDeleteTeam = async (team: TeamGovernanceNode) => {
    try {
      closeEditor();
      await deleteTeam.mutateAsync(team.id);
      setRenameOpen(false);
      message.success('团队已删除');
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
        selectTeam(created.id);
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

  const refresh = () => {
    void teamsQuery.refetch();
    if (canReadMembers) void membersQuery.refetch();
  };
  const title = query
    ? '全企业搜索结果'
    : (selectedTeamNode?.name ?? (selectedKey === UNASSIGNED_KEY ? '未分配成员' : enterprise));
  const empty = query
    ? '未找到匹配成员'
    : selectedKey === UNASSIGNED_KEY
      ? '暂无未分配成员'
      : '暂无成员';
  const scopeAvailable = Boolean(selectedTeamNode) && !query;
  return (
    <ProPageContainer surface="admin" className="tenant-teams-page">
      <header className="keeco-team-header">
        <h1>团队与成员</h1>
        <Button
          color="primary"
          loading={teamsQuery.isFetching || membersQuery.isFetching}
          onClick={refresh}
        >
          刷新
        </Button>
        {canReadMembers && (
          <Button variant="outlined" onClick={() => changeView({ section: 'sync' })}>
            同步组织
          </Button>
        )}
        {canManage && (
          <Button type="primary" onClick={() => openCreate(selectedTeamNode)}>
            新增团队
          </Button>
        )}
      </header>
      <div className="keeco-team-layout">
        <aside aria-label="组织树" className="keeco-team-tree">
          {compact ? (
            <label className="keeco-team-field">
              团队
              <Select
                aria-label="选择团队"
                showSearch={{ optionFilterProp: 'label' }}
                value={selectedKey ?? ''}
                onChange={(key) => selectTeam(key || undefined)}
                options={[
                  { value: '', label: enterprise },
                  ...teams.map((team) => ({ value: team.id, label: formatTeamPath(teams, team) })),
                  { value: UNASSIGNED_KEY, label: '未分配成员' }
                ]}
              />
            </label>
          ) : (
            <label className="keeco-team-field">
              团队
              <UnifiedSearchInput
                allowClear
                value={treeSearch}
                placeholder="搜索团队"
                aria-label="搜索团队"
                onChange={setTreeSearch}
              />
            </label>
          )}
          {teamsQuery.isError ? (
            <LoadFailure title="团队加载失败" onRetry={teamsQuery.refetch} />
          ) : teamsQuery.isLoading ? (
            <ContentState busy title="正在加载团队" />
          ) : (
            !compact && (
              <nav aria-label="选择团队">
                {enterpriseVisible && (
                  <ListItemButton
                    variant="navigation"
                    aria-current={!selectedKey}
                    onClick={() => selectTeam()}
                  >
                    {enterprise}
                  </ListItemButton>
                )}
                <TeamBranches nodes={filteredTeams} selected={selectedKey} onSelect={selectTeam} />
                {unassignedVisible && (
                  <ListItemButton
                    variant="navigation"
                    aria-current={selectedKey === UNASSIGNED_KEY}
                    onClick={() => selectTeam(UNASSIGNED_KEY)}
                  >
                    未分配成员
                  </ListItemButton>
                )}
                {!enterpriseVisible && !unassignedVisible && !filteredTeams.length && (
                  <ContentState title="未找到匹配团队" />
                )}
              </nav>
            )
          )}
        </aside>
        <section aria-label="团队成员" className="keeco-team-content">
          <h2>{title}</h2>
          {!query && selectedTeamNode && !teamsQuery.isError && (
            <>
              <p className="keeco-team-path">
                {formatTeamPath(teams, selectedTeamNode)} ·{' '}
                {selectedTeamNode.status === 'active' ? '启用' : '停用'}
              </p>
              <div className="keeco-team-tools">
                {canManage && canManageQuota && (
                  <>
                    <Button color="primary" onClick={() => openEditQuota(selectedTeamNode, 'team')}>
                      团队额度
                    </Button>
                    <Button
                      color="primary"
                      onClick={() => openEditQuota(selectedTeamNode, 'member')}
                    >
                      成员默认额度
                    </Button>
                  </>
                )}
                {canViewModels && (
                  <Button
                    color="primary"
                    onClick={() => openTeamDrawer(selectedTeamNode, 'models')}
                  >
                    模型
                  </Button>
                )}
                {canViewUsage && (
                  <Button color="primary" onClick={() => openTeamDrawer(selectedTeamNode, 'usage')}>
                    用量
                  </Button>
                )}
                {canManage && (
                  <Button color="primary" onClick={() => openRename(selectedTeamNode)}>
                    重命名
                  </Button>
                )}
              </div>
              <div className="keeco-team-quota">
                <span>团队月度额度</span>
                <span>
                  {selectedTeamNode.monthlyTokenLimit
                    ? tokens(selectedTeamNode.monthlyTokenLimit)
                    : 'Tokens 未设置'}{' '}
                  /{' '}
                  {selectedTeamNode.monthlyCostLimitCents
                    ? formatCost(selectedTeamNode.monthlyCostLimitCents)
                    : '费用未设置'}
                </span>
              </div>
            </>
          )}
          {!canReadMembers ? (
            <ContentState title="无权查看企业成员" />
          ) : (
            <>
              <form
                className="keeco-team-filters"
                onSubmit={(e) => {
                  e.preventDefault();
                  changeView({ memberSearch: search.trim(), teamPage: undefined });
                }}
              >
                <label className="keeco-team-field">
                  全企业成员搜索
                  <UnifiedSearchInput
                    allowClear
                    value={search}
                    aria-label="全企业成员搜索"
                    placeholder={
                      allMembers.some((member) => member.tags?.length)
                        ? '姓名、邮箱或标签'
                        : '姓名或邮箱'
                    }
                    onChange={(value) => {
                      setSearch(value);
                      if (!value) {
                        changeView({ memberSearch: undefined, teamPage: undefined });
                      }
                    }}
                  />
                </label>
                <label className="keeco-team-field">
                  成员范围
                  <Select
                    aria-label="成员范围"
                    disabled={!scopeAvailable}
                    value={scopeAvailable ? memberScope : 'all'}
                    options={
                      scopeAvailable
                        ? [
                            { value: 'subtree', label: '含下级' },
                            { value: 'direct', label: '仅直属' }
                          ]
                        : [{ value: 'all', label: query ? '全企业' : title }]
                    }
                    onChange={(v) => {
                      changeView({
                        memberScope: v === 'direct' ? 'direct' : undefined,
                        teamPage: undefined
                      });
                    }}
                  />
                </label>
                <Button htmlType="submit" color="primary">
                  查询
                </Button>
              </form>
              {membersQuery.isError ? (
                <LoadFailure title="成员数据加载失败" onRetry={membersQuery.refetch} />
              ) : membersQuery.isLoading || teamsQuery.isLoading ? (
                <ContentState busy title="正在加载成员" />
              ) : teamsQuery.isError ||
                (selectedKey && selectedKey !== UNASSIGNED_KEY && !selectedTeamNode) ? (
                <ContentState
                  title="所选团队不可用"
                  actions={<Button onClick={() => selectTeam()}>查看全部成员</Button>}
                />
              ) : (
                <>
                  <table className="keeco-team-members">
                    <thead>
                      <tr>
                        {['成员', '角色', '成员额度', '本月用量'].map((label) => (
                          <th key={label} scope="col">
                            {label}
                          </th>
                        ))}
                      </tr>
                    </thead>
                    <tbody>
                      {displayedMembers
                        .slice((currentPage - 1) * 20, currentPage * 20)
                        .map((member) => (
                          <tr key={member.id} onClick={() => setMemberId(member.id)}>
                            <td>
                              <ListItemButton
                                variant="cell"
                                aria-label={`管理成员 ${member.displayName}`}
                                onClick={(e) => {
                                  e.stopPropagation();
                                  setMemberId(member.id);
                                }}
                              >
                                <span>{member.displayName}</span>
                                <span>{member.email}</span>
                              </ListItemButton>
                            </td>
                            <td data-label="角色">
                              {[
                                ...member.roles.map((role) =>
                                  t(
                                    'roles.' +
                                      role.replace(/_([a-z])/g, (_, letter: string) =>
                                        letter.toUpperCase()
                                      ),
                                    { defaultValue: role }
                                  )
                                ),
                                ...member.externalRoles
                              ].join('、') || '—'}
                            </td>
                            <td data-label="成员额度">
                              {member.quotaStatus === 'unavailable' ? (
                                '额度策略待核对'
                              ) : (
                                <>
                                  <span>
                                    {member.quotaTokenLimit
                                      ? tokens(member.quotaTokenLimit)
                                      : 'Tokens 无上限'}
                                  </span>
                                  <span>
                                    {member.quotaCostLimitYuan
                                      ? formatCost(Math.round(member.quotaCostLimitYuan * 100)) +
                                        ' / 月'
                                      : '费用无上限'}
                                    {member.quotaSource
                                      ? ' · ' + quotaSourceLabels[member.quotaSource]
                                      : ''}
                                  </span>
                                </>
                              )}
                            </td>
                            <td data-label="本月用量">
                              <span>{tokens(member.monthlyTokens)}</span>
                              <span>{formatCost(member.monthlyCostCents)}</span>
                            </td>
                          </tr>
                        ))}
                    </tbody>
                  </table>
                  {!displayedMembers.length && <ContentState title={empty} />}
                  <div className="keeco-team-pagination">
                    <span>共 {displayedMembers.length} 条</span>
                    <Button
                      color="primary"
                      disabled={currentPage === 1}
                      onClick={() =>
                        changeView({
                          teamPage: currentPage > 2 ? String(currentPage - 1) : undefined
                        })
                      }
                    >
                      上一页
                    </Button>
                    <Button
                      color="primary"
                      disabled={currentPage * 20 >= displayedMembers.length}
                      onClick={() => changeView({ teamPage: String(currentPage + 1) })}
                    >
                      下一页
                    </Button>
                  </div>
                </>
              )}
            </>
          )}
        </section>
      </div>
      <Drawer
        open={Boolean(currentMember)}
        title={currentMember?.displayName}
        overlaySize="standard"
        onClose={() => setMemberId(undefined)}
        destroyOnHidden
      >
        {currentMember && (
          <>
            <p>{currentMember.email}</p>
            <p>
              {formatMemberTeamPaths(currentMember) || '未分配成员'} ·{' '}
              <StatusTag value={currentMember.status} />
            </p>
            <MemberRowActions
              member={currentMember}
              parentTeamId={
                selectedKey && !query && currentMember.teamIds.includes(selectedKey)
                  ? selectedKey
                  : null
              }
              onTransfer={() => openTransferMember(currentMember)}
              onEditQuota={() => openEditMemberQuota(currentMember)}
            />
            {canViewUsage && (
              <Button onClick={() => openMemberUsage(currentMember)}>用量明细</Button>
            )}
          </>
        )}
      </Drawer>
      {/* Team detail drawer (models / usage) */}
      <Drawer
        className="tenant-team-detail-drawer"
        rootClassName="tenant-team-detail-drawer-root"
        overlaySize="wide"
        title={
          drawerTeam ? (
            <Space className="tenant-team-detail-drawer-title" size={8} wrap>
              <Typography.Text strong>{drawerTeam.name}</Typography.Text>
              <StatusTag value={drawerTeam.status} />
            </Space>
          ) : (
            '团队详情'
          )
        }
        extra={
          drawerTeam && canManage && canManageQuota ? (
            <Space size={8}>
              <Button
                size="small"
                icon={<Pencil size={14} aria-hidden />}
                onClick={() => openEditQuota(drawerTeam, 'team')}
              >
                团队额度
              </Button>
              <Button
                size="small"
                icon={<Pencil size={14} aria-hidden />}
                onClick={() => openEditQuota(drawerTeam, 'member')}
              >
                成员额度
              </Button>
            </Space>
          ) : null
        }
        open={Boolean(drawerTeam)}
        onClose={() => setDrawerTeamId(undefined)}
        destroyOnHidden
      >
        {drawerTeam ? (
          <div className="tenant-team-detail-panel">
            <ProDescriptions
              size="small"
              column={{ xs: 1, sm: 2, md: 3 }}
              dataSource={drawerTeam}
              columns={[
                {
                  title: '团队路径',
                  key: 'path',
                  render: () => formatTeamPath(teams, drawerTeam)
                },
                {
                  title: '成员',
                  key: 'members',
                  render: () => `${drawerTeam.memberCount} 人 / 活跃 ${drawerTeam.activeCount}`
                }
              ]}
            />
            {renderTeamDrawerPanel(drawerTeam.id, drawerPanel)}
          </div>
        ) : null}
      </Drawer>

      {/* Member usage drawer */}
      <Drawer
        className="tenant-member-usage-drawer"
        rootClassName="tenant-team-detail-drawer-root"
        overlaySize="wide"
        title={
          usageMember ? (
            <Space className="tenant-team-detail-drawer-title" size={8} wrap>
              <Typography.Text strong>{usageMember.displayName}</Typography.Text>
              <StatusTag value={usageMember.status} />
              <Typography.Text type="secondary">用量明细</Typography.Text>
            </Space>
          ) : (
            '成员用量明细'
          )
        }
        open={Boolean(usageMember)}
        onClose={closeMemberUsage}
        destroyOnHidden
      >
        {usageMember ? (
          <MemberUsageDrawerPanel
            member={usageMember}
            teamPath={formatMemberTeamPaths(usageMember)}
          />
        ) : null}
      </Drawer>

      {/* Org directory sync drawer (online channel / Excel) */}
      <OrgSyncDrawer
        open={orgSyncOpen}
        onClose={() => changeView({ section: undefined })}
        onApplied={() => {
          void teamsQuery.refetch();
          void membersQuery.refetch();
        }}
      />

      {/* Rename modal */}
      <ModalForm<TeamRenameForm>
        onValuesChange={membershipDraft.changed}
        title={
          renamingTeam ? `修改团队名称：${formatTeamPath(teams, renamingTeam)}` : '修改团队名称'
        }
        open={renameOpen}
        overlaySize="compact"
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
        <ProFormText
          name="name"
          label="团队名称"
          rules={[{ required: true, whitespace: true, message: '请输入团队名称' }]}
          fieldProps={{ placeholder: '例如：平台研发组', maxLength: 64 }}
        />
        {renamingTeam && (
          <TableActionGroup
            actions={[
              {
                key: 'toggle',
                label: renamingTeam.status === 'active' ? '停用团队' : '启用团队',
                loading: updateTeam.isPending,
                onClick: () => void handleToggleTeamStatus(renamingTeam)
              },
              {
                key: 'delete',
                label: '删除团队',
                danger: true,
                loading: deleteTeam.isPending,
                disabled: Boolean(
                  renamingTeam.memberCount ||
                  teams.some((team) => team.parentTeamId === renamingTeam.id)
                ),
                disabledReason: '请先移出成员及下级团队',
                confirm: {
                  title: '删除团队？',
                  okText: '确认删除',
                  subject: renamingTeam.name,
                  impact: '删除后无法恢复。',
                  tone: 'danger'
                },
                onClick: () => void handleDeleteTeam(renamingTeam)
              }
            ]}
          />
        )}
      </ModalForm>

      {/* Create / edit quota modal */}
      <ModalForm<TeamForm>
        onValuesChange={membershipDraft.changed}
        title={
          editingTeam && editingQuotaScope
            ? editingQuotaScope === 'team'
              ? `编辑团队额度：${formatTeamPath(teams, editingTeam)}`
              : `编辑成员默认额度：${formatTeamPath(teams, editingTeam)}`
            : creatingParentTeam
              ? `在「${formatTeamPath(teams, creatingParentTeam)}」下创建团队`
              : '新增团队'
        }
        open={editorOpen}
        key={
          editingTeam
            ? `quota-${editingTeam.id}-${editingQuotaScope}`
            : `create-${creatingParentTeam?.id ?? 'root'}`
        }
        overlaySize={editingTeam ? 'compact' : 'standard'}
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
        <section className="grid grid-cols-1 gap-x-3 md:grid-cols-2">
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
                name="monthlyTokenLimit"
                label="团队 Tokens"
                extra="0 表示沿用上级额度，无上级设置时不限。"
                min={0}
                fieldProps={{
                  precision: 0,
                  step: 10000,
                  suffix: 'Tokens',
                  style: { width: '100%' }
                }}
              />
              <ProFormDigit
                name="monthlyCostLimitYuan"
                label="团队费用"
                extra="按人民币元填写，0 表示沿用上级额度。"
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
                name="memberMonthlyTokenLimit"
                label="成员 Tokens"
                extra="0 表示未设置（继承上一层，最终回落全员标准额度）；保存后会同步到下级成员。"
                min={0}
                fieldProps={{
                  precision: 0,
                  step: 10000,
                  suffix: 'Tokens',
                  style: { width: '100%' }
                }}
              />
              <ProFormDigit
                name="memberMonthlyCostLimitYuan"
                label="成员费用"
                extra="按人民币元填写，0 表示未设置（继承上一层）。"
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
      </ModalForm>

      {/* Transfer member modal */}
      <ModalForm<TransferMemberForm>
        onValuesChange={membershipDraft.changed}
        title={transferringMember ? `设置主部门：${transferringMember.displayName}` : '设置主部门'}
        open={Boolean(transferringMember)}
        key={transferringMember ? `transfer-${transferringMember.id}` : 'transfer'}
        overlaySize="compact"
        modalProps={{ destroyOnHidden: true }}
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
        {transferringMember ? (
          <Alert
            showIcon
            type="info"
            style={{ marginBottom: 16 }}
            title={
              transferringMember.teamIds.length > 0
                ? `当前团队：${formatMemberTeamPaths(transferringMember)}`
                : '当前无团队归属'
            }
            description="修改主部门会改变继承的团队额度，已设置的独立额度仍生效。"
          />
        ) : null}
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
      </ModalForm>

      {/* Member quota modal */}
      <ModalForm<MemberQuotaForm>
        onValuesChange={membershipDraft.changed}
        title={
          editingQuotaMember ? `编辑成员额度：${editingQuotaMember.displayName}` : '编辑成员额度'
        }
        open={Boolean(editingQuotaMember)}
        key={editingQuotaMember ? `member-quota-${editingQuotaMember.id}` : 'member-quota'}
        overlaySize="compact"
        modalProps={{ destroyOnHidden: true }}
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
        {editingQuotaMember ? (
          <Alert
            showIcon
            type="info"
            style={{ marginBottom: 16 }}
            title={
              editingQuotaMember.teamIds.length > 0
                ? `当前团队：${formatMemberTeamPaths(editingQuotaMember)}`
                : '当前无团队归属'
            }
            description="独立额度优先于团队默认额度。"
          />
        ) : null}
        <section className="grid grid-cols-1 gap-x-3 md:grid-cols-2">
          <ProFormDigit
            name="tokenLimit"
            label="成员 Tokens"
            rules={[{ required: true, message: '请填写 Token 额度' }]}
            extra="0 表示本周期不限制此项。"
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
            extra="按人民币元填写，0 表示本周期不限制此项。"
            min={0}
            fieldProps={{
              precision: 2,
              step: 10,
              suffix: '元',
              style: { width: '100%' }
            }}
          />
        </section>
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
const tokens = (value: number) => value.toLocaleString() + ' Tokens';
function TeamBranches({
  nodes,
  selected,
  onSelect,
  depth = 1
}: {
  depth?: number;
  nodes: TeamTreeNode[];
  selected?: string;
  onSelect: (key: string) => void;
}) {
  if (!nodes.length) return null;
  return (
    <ul>
      {nodes.map((node) => (
        <li key={node.id}>
          <ListItemButton
            variant="navigation"
            aria-current={selected === node.id}
            onClick={() => onSelect(node.id)}
          >
            <span
              style={{
                marginInlineStart: `calc(var(--keeco-space-6) * ${depth} - var(--keeco-space-3))`
              }}
            >
              {node.name}
            </span>
          </ListItemButton>
          {node.children && (
            <TeamBranches
              depth={depth + 1}
              nodes={node.children}
              selected={selected}
              onSelect={onSelect}
            />
          )}
        </li>
      ))}
    </ul>
  );
}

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
      ariaLabel: `编辑成员 ${member.displayName} 额度`,
      icon: <Pencil size={14} aria-hidden />,
      onClick: onEditQuota
    },
    {
      key: 'transfer',
      label: '设置主部门',
      ariaLabel: `设置成员 ${member.displayName} 的主部门`,
      icon: <ArrowRightLeft size={14} aria-hidden />,
      onClick: onTransfer
    }
  ];

  if (parentTeamId && canManage) {
    actions.push({
      key: 'remove',
      label: '移出',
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
      onClick: () => void handleRemove()
    });
  }

  return (
    <TableActionGroup
      className="tenant-team-node-actions"
      actions={actions.filter((action) => (action.key === 'quota' ? canEditQuota : canManage))}
      maxVisible={actions.length}
      size="small"
    />
  );
}

function MemberUsageDrawerPanel({
  member,
  teamPath
}: {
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

  return (
    <Space orientation="vertical" size="middle" style={{ width: '100%' }}>
      <ProDescriptions
        size="small"
        column={{ xs: 1, sm: 2 }}
        columns={[
          {
            title: '所属团队',
            key: 'team',
            render: () => teamPath || '当前无团队归属'
          },
          {
            title: '统计周期',
            key: 'month',
            render: () => formatBillingPeriodRange(usageQuery.data?.billingPeriod)
          }
        ]}
      />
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
    </Space>
  );
}

// --- Helpers ---

function renderTeamDrawerPanel(teamId: string, panel: TeamDrawerPanel) {
  switch (panel) {
    case 'usage':
      return <TeamUsagePanel teamId={teamId} />;
    case 'models':
    default:
      return <TeamModelsPanel teamId={teamId} />;
  }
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

function teamErrorMessage(err: unknown, fallback: string): string {
  const raw = err instanceof Error ? err.message : '';
  const messages: Record<string, string> = {
    'team name is required': '请填写团队名称',
    'team name already exists under the same parent': '同一上级团队下已存在同名团队',
    'create team failed': '团队创建失败，请检查名称是否重复后重试',
    'update team failed': '团队保存失败，请检查名称是否重复后重试',
    'team tree schema migration required': '团队树数据结构尚未更新，请先执行数据库迁移',
    'team quota schema migration required': '团队额度数据结构尚未更新，请先执行数据库迁移'
  };
  return messages[raw] ?? (raw || fallback);
}

function teamMembersErrorMessage(err: unknown, fallback: string): string {
  const raw = err instanceof Error ? err.message : '';
  const messages: Record<string, string> = {
    'remove team member failed': '移出成员失败，请确认成员仍属于当前团队后重试。',
    'team member not found': '该成员已不在当前团队。',
    'move members failed': '设置主部门失败，请确认目标团队可用后重试。',
    'permission denied': '当前账号没有额度管理权限，请联系租户管理员。',
    'quota policy upsert failed': '成员额度保存失败，请稍后重试。'
  };
  return messages[raw] ?? (raw || fallback);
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
