import { Children } from 'react';
import {
  composeContributionHooks,
  discoverContributions,
  optionalContribution,
  uniqueEntries
} from '@keeco/shared/pluginUI/discovery';
import type {
  SessionWorkspaceContribution,
  SessionWorkspaceHost
} from '@keeco/shared/pluginUI/sessionWorkspace';
import type { SessionTab } from '../workspace/useWorkspaceTabs';
import type { SessionLayoutContext } from '../session/SessionLayoutContext';
type ScopeInput = {
  sessionId?: string;
  currentProjectId?: string | null;
  subjectId?: string;
  local: boolean;
  mobile: boolean;
  projects?: readonly { id: string; name: string; lifecycle: string }[];
  beforeNavigate?: () => boolean;
};
type ConversationScope = {
  projectId: string | null;
  Title: import('react').ComponentType<{
    projectId: string | null | undefined;
    draftProject?: import('@keeco/contracts').ProjectView | null;
    title: string | undefined;
    origin?: string;
  }>;
  titleProps: {
    projectId: string | null | undefined;
    draftProject?: import('@keeco/contracts').ProjectView | null;
  };
  source?: import('@keeco/contracts').NativeAgentSource;
  ready: boolean;
  start: import('react').ReactNode;
  focusRequest?: string;
  returnTo?: string;
  draftReturn?: { href: string; label: string };
  change: (next: string | null) => void;
  action?: { icon: 'project'; label: string; description: string; onClick: () => void };
  newConversation?: string;
};
const useScope =
  optionalContribution<(options: ScopeInput) => ConversationScope>(
    'session.scope',
    import.meta.glob(
      '../../../../packages/plugins/src/modules/**/client/contributions/session.scope.ts',
      { eager: true, import: 'default' }
    )
  ) ?? (() => undefined);
const workspaces = discoverContributions<SessionWorkspaceContribution>(
  'session.workspace',
  import.meta.glob(
    '../../../../packages/plugins/src/modules/**/client/contributions/session.workspace.ts',
    { eager: true, import: 'default' }
  )
);
const tabProviders = uniqueEntries(
  'session.workspace',
  workspaces.flatMap(({ kinds }, index) => kinds.map((kind) => [kind, index] as const))
);
const useProviders = composeContributionHooks(workspaces.map((entry) => entry.useWorkspace));
export function useConversationScope(
  input: Omit<ScopeInput, 'projects'> & {
    layout?: SessionLayoutContext;
  }
) {
  return useScope({
    ...input,
    projects: input.layout?.recentHistory?.home?.catalog?.projects
  });
}

export function useSessionWorkspace({
  layout,
  ...input
}: SessionWorkspaceHost & { layout?: SessionLayoutContext }) {
  const providers = useProviders({
    ...input,
    beforeNavigate: layout?.beforeNavigate
  });
  function providerFor(tab: SessionTab) {
    const index = tabProviders.get(tab.kind);
    return index === undefined ? undefined : providers[index];
  }
  return {
    desktopOnly: (tab: SessionTab) => providerFor(tab)?.desktopOnly?.(tab) ?? false,
    fileHost: providers.find((provider) => provider.fileHost)?.fileHost,
    commands: providers.flatMap((provider) => provider.commands ?? []),
    effects: Children.toArray(providers.map((provider) => provider.effects)),
    overlay: Children.toArray(providers.map((provider) => provider.overlay)),
    renderTab(tab: SessionTab, actionsContainer: HTMLElement | null) {
      return providerFor(tab)?.renderTab?.(tab, actionsContainer);
    },
    guide(open: (tab: SessionTab) => void) {
      const guides = providers.map((provider) => provider.guide?.(open));
      return {
        primaryAction: guides.find((guide) => guide?.primaryAction)?.primaryAction,
        openChanges: guides.find((guide) => guide?.openChanges)?.openChanges,
        extraActions: guides.flatMap((guide) => guide?.extraActions ?? [])
      };
    }
  };
}
