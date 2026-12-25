import { Fragment } from 'react';
import { composeContributionHooks, contributionEntries } from '@keeco/shared/pluginUI/discovery';
import type { DashboardScope, DashboardSection } from '@keeco/shared/pluginUI/homeDashboard';

const sections = contributionEntries<DashboardSection>(
  'home.dashboardSection',
  import.meta.glob(
    '../../../../packages/plugins/src/modules/**/client/contributions/home.dashboardSection.ts',
    { eager: true, import: 'default' }
  )
);

const useSections = composeContributionHooks(sections.map(({ value }) => value.useOverview));
export function useOverviewSections(scope: DashboardScope & { today: string }) {
  return useSections(scope).map((content, index) => (
    <Fragment key={sections[index]!.owner}>{content}</Fragment>
  ));
}

export function DashboardSummaries(scope: DashboardScope) {
  return sections.map(({ owner, value: { Summary } }) =>
    Summary ? <Summary key={owner} {...scope} /> : null
  );
}

export const attentionSources = [
  'pending',
  ...sections.flatMap(({ value }) => value.refreshOnAttention ?? []),
  'running'
];
