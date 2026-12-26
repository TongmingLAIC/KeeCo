import type { ReactNode } from 'react';
import type { LucideIcon } from 'lucide-react';
import type { WorkspaceTool } from '@keeco/shared/pluginUI/workspaceTabs';
import type { AgentInputComposerExtensionAction } from '@keeco/components/advanced/AgentInputComposer';
import type { SessionExtensionOwner } from '@keeco/shared/pluginUI/sessionExtensions';
import type { SessionPanelBinding } from '@keeco/shared/pluginUI/sessionPanels';
import type { SessionTargetAnnotationMark } from '@keeco/shared/pluginUI/sessionTarget';
import type { SessionTab } from '../workspace/useWorkspaceTabs';
import { optionalContribution } from '@keeco/shared/pluginUI/discovery';
import { useLayoutEffect, useRef, useMemo } from 'react';
import type { SessionCallOwner } from '@keeco/client-ui';
import { useHostFeature } from '@keeco/shared/host/useHostFeature';
import { interfaceCopy } from '@keeco/shared/interfaceCopy';
import type { useWorkspaceTabs } from '../workspace/useWorkspaceTabs';
import { usePluginWebsite } from './usePluginWebsite';

type Input = {
  tabs: Tabs;
  sessionId?: string;
  remoteSession: boolean;
  connection: string;
  mobile: boolean;
  workspaceScope: string;
  toolActivity: SessionExtensionOwner['toolActivity'];
  setDocumentOpenError: (error: string) => void;
};
type Resources = {
  useResourceWorkspace(options: Input): {
    available: boolean;
    error: string;
    openResource: ((id: string) => Promise<void>) | undefined;
    restore(entry: NonNullable<Tabs['lastClosed']>): Promise<void> | undefined;
    canClose(tab?: SessionTab): Promise<boolean>;
    renderTab(
      tab: SessionTab,
      handback: SessionPanelBinding['handback'],
      addPendingAnnotation: (mark: SessionTargetAnnotationMark) => void
    ): ReactNode;
  };
  sessionResourceActions(open: (kind: WorkspaceTool) => void): AgentInputComposerExtensionAction[];
  sessionResourceGuide(open: (kind: 'browser' | 'computer') => void): {
    resourceAction: { label: string; icon: LucideIcon; onClick: () => void };
    resourceMenu: Array<{ key: string; label: string; onClick: () => void }>;
  };
};
const resources = optionalContribution<Resources>(
  'session.resources',
  import.meta.glob(
    '../../../../packages/plugins/src/modules/**/client/contributions/session.resources.ts',
    { eager: true, import: 'default' }
  )
);

export type SessionCallActions = Pick<SessionCallOwner, 'openBrowserResource'>;
type Tabs = ReturnType<typeof useWorkspaceTabs>;
const useResourceWorkspace = resources?.useResourceWorkspace ?? (() => undefined);
export const sessionResourceGuide = resources?.sessionResourceGuide;
/** The home composer offers the same tools; opening one needs a conversation page. */
export function useHomeResourceActions(open: (kind: WorkspaceTool) => void) {
  const available = useHostFeature('interactionResources');
  return available && resources ? resources.sessionResourceActions(open) : [];
}
export function useSessionResources(input: Input) {
  const features = useResourceWorkspace(input);
  const openWebsite = usePluginWebsite(input.tabs, input.sessionId);
  const current = useRef(features?.openResource);
  useLayoutEffect(() => {
    current.current = features?.openResource;
    return () => {
      current.current = undefined;
    };
  }, [features?.openResource]);
  const canOpen = !!features?.openResource;
  const callActions = useMemo<SessionCallActions | undefined>(
    () =>
      canOpen
        ? {
            openBrowserResource: async (resourceId) => {
              if (!current.current || !input.tabs.isCurrent())
                throw new Error(interfaceCopy('本次运行的网页已不可用。'));
              await current.current(resourceId);
            }
          }
        : undefined,
    [canOpen, input.tabs.isCurrent]
  );
  return {
    ...features,
    callActions,
    openWebsite: features?.available ? openWebsite : undefined,
    composerActions: (open: Parameters<Resources['sessionResourceActions']>[0]) =>
      features?.available && resources ? resources.sessionResourceActions(open) : [],
    guide: (open: Parameters<Resources['sessionResourceGuide']>[0]) =>
      features?.available && sessionResourceGuide ? sessionResourceGuide(open) : {}
  };
}
