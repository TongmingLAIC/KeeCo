import { DetailSection } from '@keeco/components/advanced/DetailLayout';
import { type MemberGovernanceItem, type TeamGovernanceNode } from '@keeco/shared/api';
import { directChildTeamIds, teamSubtreeIds } from '@keeco/shared/domain';
import { useMembersGovernance, useTeams, useTenantUsage } from '@keeco/shared/hooks';
import { UsageInsightBoard } from '@keeco/components/advanced';
import { useMemo } from 'react';
import {
  agentBreakdownFromSummary,
  filterUsageBreakdownsByIds,
  normalizeUsageInsightTrend,
  sortUsageBreakdowns,
  usageTotalsToInsightSummary,
  useUsageInsightControls
} from '../../shared/UsageInsightHelpers';

/** 团队用量洞察：子树汇总 + 趋势 + 团队/成员/智能体/模型分布。 */
const TEAM_USAGE_INSIGHT_SECTIONS =
  'totals,trend_basic,by_team,by_user,by_agent,by_instance,by_model';

/** 团队用量洞察面板：供团队与成员页的团队抽屉使用。 */
export function TeamUsagePanel({ teamId }: { teamId: string }) {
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
