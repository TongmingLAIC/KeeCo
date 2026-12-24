import type { ReactNode } from 'react';
import { composeContributionHooks, discoverContributions, uniqueEntries } from './discovery';

export interface ProjectTab {
  key: string;
  label: string;
  content: ReactNode | ((project: { id: string; active: boolean }) => ReactNode);
}

export type ProjectTabProvider = (scope: {
  projectId: string | null;
  subjectId?: string | undefined;
}) => ProjectTab | undefined;

const useTabs = composeContributionHooks(
  discoverContributions<ProjectTabProvider>(
    'project.tabs',
    import.meta.glob(
      '../../../../packages/plugins/src/modules/**/client/contributions/project.tabs.ts',
      { eager: true, import: 'default' }
    )
  )
);

export function useProjectTabs(scope: Parameters<ProjectTabProvider>[0]) {
  const tabs = useTabs(scope).filter((tab) => tab !== undefined);
  return [
    ...uniqueEntries(
      'project.tabs',
      tabs.map((tab) => [tab.key, tab] as const)
    ).values()
  ];
}
