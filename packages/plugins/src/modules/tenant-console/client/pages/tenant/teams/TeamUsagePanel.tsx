import { Button, Select, StatusNotice } from '@keeco/components/basic';
import { ChevronRight } from 'lucide-react';
import { formatCost, formatCostByCurrency, formatTokens } from '@keeco/shared/format';
import { DetailSection, FieldGrid } from '@keeco/components/advanced/DetailLayout';
import {
  type MemberGovernanceItem,
  type TeamGovernanceNode,
  type UsageSummary,
  type UsageTrendPoint
} from '@keeco/shared/api';
import { directChildTeamIds, teamSubtreeIds } from '@keeco/shared/domain';
import { useMembersGovernance, useTeams, useTenantUsage } from '@keeco/shared/hooks';
import {
  UsageInsightBoard,
  USAGE_CALL_VOLUME_PERIOD_OPTIONS,
  formatBillingPeriodRange,
  formatUsageInsightExportPeriodCaption,
  type UsageInsightControls,
  type UsageCallVolumePeriod
} from '@keeco/components/advanced';
import { useMemo } from 'react';
import {
  agentBreakdownFromSummary,
  buildInsightSummaryFromTrend,
  filterUsageBreakdownsByIds,
  normalizeUsageInsightTrend,
  sortUsageBreakdowns,
  usageTotalsToInsightSummary,
  useUsageInsightControls
} from '@keeco/plugins/libraries/console/client/pages/shared/UsageInsightHelpers';

/** 团队用量洞察：子树汇总 + 趋势 + 团队/成员/智能体/模型分布。 */
const TEAM_USAGE_INSIGHT_SECTIONS =
  'totals,trend_basic,by_team,by_user,by_agent,by_instance,by_model';

/** 团队用量洞察面板：供团队与成员页的团队抽屉使用。 */
export function TeamUsagePanel({
  teamId,
  expanded,
  onModels
}: {
  teamId: string;
  expanded: boolean;
  onModels?: () => void;
}) {
  const teamsQuery = useTeams({ staleTime: 60_000 });
  const membersQuery = useMembersGovernance({ staleTime: 60_000 });
  const teams = teamsQuery.data ?? [];
  const members = membersQuery.data?.members ?? [];

  const teamScope = useMemo(
    () => buildTeamUsageScope(teams, members, teamId),
    [members, teamId, teams]
  );
  const teamExtraParams = useMemo(() => ({ teamId: teamId }), [teamId]);
  const usageInsight = useUsageInsightControls(
    'tokens',
    TEAM_USAGE_INSIGHT_SECTIONS,
    'billing',
    teamExtraParams
  );

  const usageQuery = useTenantUsage(usageInsight.queryParams, {
    retry: false,
    staleTime: 60_000,
    enabled: Boolean(teamId)
  });

  const usage = usageQuery.data;
  const currentTeam = teams.find((team) => team.id === teamId);
  const byTeam = useMemo(() => sortUsageBreakdowns(usage?.byTeam), [usage?.byTeam]);
  const childTeamBreakdown = useMemo(
    () =>
      teamScope.hasDirectChildTeams
        ? filterUsageBreakdownsByIds(byTeam, teamScope.directChildTeamIds)
        : undefined,
    [byTeam, teamScope.directChildTeamIds, teamScope.hasDirectChildTeams]
  );
  const memberBreakdown = useMemo(
    () => (teamScope.hasMembers ? sortUsageBreakdowns(usage?.byUser) : undefined),
    [teamScope.hasMembers, usage?.byUser]
  );
  const agentBreakdown = useMemo(() => agentBreakdownFromSummary(usage), [usage]);
  const modelBreakdown = useMemo(() => sortUsageBreakdowns(usage?.byModel), [usage?.byModel]);
  const usageInsightTrend = useMemo(
    () =>
      normalizeUsageInsightTrend(
        usage?.trend,
        usageInsight.period,
        usageInsight.anchorDate,
        usage?.billingPeriod
      ),
    [usage?.billingPeriod, usage?.trend, usageInsight.anchorDate, usageInsight.period]
  );
  const teamSummary = useMemo(
    () => usageTotalsToInsightSummary(usage?.totals, usageInsightTrend),
    [usage?.totals, usageInsightTrend]
  );

  const loading =
    (teamsQuery.isLoading && !teamsQuery.data) ||
    (membersQuery.isLoading && !membersQuery.data) ||
    (usageQuery.isLoading && !usageQuery.data);
  const error = teamsQuery.error ?? membersQuery.error ?? usageQuery.error ?? null;

  if (!expanded && !error && usage && currentTeam)
    return (
      <UsageDrawerSummary
        usage={usage}
        trend={usageInsightTrend}
        controls={usageInsight}
        team={currentTeam}
        onModels={onModels}
      />
    );
  return (
    <DetailSection title="团队用量" description="含下级团队成员的调用汇总。">
      <UsageInsightBoard
        subject={{
          scope: 'team',
          type: 'team',
          id: teamId,
          name: currentTeam?.name || '当前团队',
          detail: teamScope.hasMembers
            ? `子树成员 ${teamScope.subtreeMemberIds.size} 人`
            : '暂无成员'
        }}
        summary={teamSummary}
        metricsFrom="auto"
        metricLayout="stacked"
        trend={usageInsightTrend}
        billingPeriod={usage?.billingPeriod}
        activeMetric={usageInsight.activeMetric}
        onMetricChange={usageInsight.setActiveMetric}
        period={usageInsight.period}
        anchorDate={usageInsight.anchorDate}
        onPeriodChange={usageInsight.setPeriod}
        onAnchorDateChange={usageInsight.setAnchorDate}
        isLoading={loading}
        error={error}
        onRetry={() => {
          void teamsQuery.refetch();
          void membersQuery.refetch();
          void usageQuery.refetch();
        }}
        chartType="bar"
        teamBreakdown={childTeamBreakdown}
        teamBreakdownTitle="团队用量分布"
        teamBreakdownLoading={loading && teamScope.hasDirectChildTeams}
        teamBreakdownError={teamScope.hasDirectChildTeams ? (usageQuery.error ?? null) : null}
        teamBreakdownEmptyDescription="直属子团队暂无用量数据"
        onTeamBreakdownRetry={
          teamScope.hasDirectChildTeams ? () => void usageQuery.refetch() : undefined
        }
        memberBreakdown={memberBreakdown}
        memberBreakdownTitle="成员用量分布"
        memberBreakdownLoading={loading && teamScope.hasMembers}
        memberBreakdownError={teamScope.hasMembers ? (usageQuery.error ?? null) : null}
        memberBreakdownEmptyDescription="子树成员暂无用量数据"
        onMemberBreakdownRetry={teamScope.hasMembers ? () => void usageQuery.refetch() : undefined}
        breakdown={agentBreakdown}
        breakdownTitle="智能体分布"
        breakdownLoading={loading}
        breakdownError={usageQuery.error ?? null}
        breakdownEmptyDescription="暂无智能体调用分布"
        onBreakdownRetry={() => void usageQuery.refetch()}
        modelBreakdown={modelBreakdown}
        modelBreakdownTitle="模型用量分布"
        modelBreakdownLoading={loading}
        modelBreakdownError={usageQuery.error ?? null}
        modelBreakdownEmptyDescription="暂无模型调用数据"
        onModelBreakdownRetry={() => void usageQuery.refetch()}
      />
    </DetailSection>
  );
}

function buildTeamUsageScope(
  teams: TeamGovernanceNode[],
  members: MemberGovernanceItem[],
  teamId: string
) {
  const subtreeTeamIds = teamSubtreeIds(teams, teamId);
  const childIds = directChildTeamIds(teams, teamId);
  const subtreeMemberIds = new Set<string>();
  for (const member of members) {
    if (member.teamIds.some((id) => subtreeTeamIds.has(id))) {
      subtreeMemberIds.add(member.id);
    }
  }
  return {
    subtreeTeamIds,
    directChildTeamIds: childIds,
    subtreeMemberIds,
    hasDirectChildTeams: childIds.length > 0,
    hasMembers: subtreeMemberIds.size > 0
  };
}

type UsageDrawerScope =
  | { team: TeamGovernanceNode; onModels?: () => void; member?: never }
  | { member: MemberGovernanceItem; team?: never; onModels?: never };

export function UsageDrawerSummary({
  usage,
  trend,
  controls,
  member,
  team,
  onModels
}: UsageDrawerScope & {
  usage: UsageSummary;
  trend: UsageTrendPoint[];
  controls: UsageInsightControls;
}) {
  const { period, anchorDate, setPeriod } = controls;
  const summary = usage.trend?.length
    ? buildInsightSummaryFromTrend(trend, usage.totals?.costByCurrency)
    : usage.totals;
  const limit = team
    ? team.monthlyCostLimitCents
    : member.quotaStatus === 'unavailable'
      ? 0
      : Math.round(member.quotaCostLimitYuan * 100);
  const used = team ? summary.costCents : member.monthlyCostCents;
  const percent = limit > 0 ? Math.round((used / limit) * 100) : undefined;
  const models = member ? sortUsageBreakdowns(usage.byModel).slice(0, 2) : [];
  const activeMembers =
    usage.activeUserCount ?? (period === 'billing' ? team?.activeCount : undefined);
  const periodOptions = [
    ...USAGE_CALL_VOLUME_PERIOD_OPTIONS.map(({ value }) => ({
      value,
      label: formatUsageInsightExportPeriodCaption(value, anchorDate)
    })),
    { value: 'billing', label: formatBillingPeriodRange(usage.billingPeriod) }
  ];
  return (
    <div className="team-usage-summary">
      <FieldGrid
        columns={1}
        items={[
          {
            label: '统计周期',
            value: (
              <Select<UsageCallVolumePeriod>
                className="team-usage-period"
                aria-label="统计周期"
                value={period}
                options={periodOptions}
                onChange={setPeriod}
              />
            )
          },
          {
            label: team ? '请求数' : '模型请求',
            value: summary.requestCount.toLocaleString('zh-CN') + ' 次'
          },
          { label: 'Token 用量', value: formatTokens(summary.totalTokens) },
          {
            label: '已计费用',
            value: formatCostByCurrency(summary.costByCurrency, summary.costCents)
          },
          period === 'billing' &&
            percent !== undefined && {
              label: team ? '费用已用' : '本月额度已用',
              value: (
                <div
                  className="team-usage-meter"
                  title={formatCost(used) + ' / ' + formatCost(limit)}
                >
                  <progress
                    aria-label="费用额度已用"
                    value={Math.min(100, Math.max(0, percent))}
                    max={100}
                  />
                  <span>{percent}%</span>
                </div>
              )
            },
          team &&
            activeMembers !== undefined && {
              label: '活跃成员',
              value: activeMembers.toLocaleString('zh-CN') + ' 人'
            },
          onModels && {
            label: '授权模型',
            value: (
              <Button type="link" inline onClick={onModels}>
                模型池
                <ChevronRight size={16} aria-hidden />
              </Button>
            )
          },
          ...models.map((model) => ({
            key: model.id,
            label: model.label || model.id,
            value: formatCostByCurrency(model.costByCurrency, model.costCents)
          }))
        ]}
      />
      {team && <StatusNotice tone="info">用量合计包含下级团队的成员。</StatusNotice>}
    </div>
  );
}
