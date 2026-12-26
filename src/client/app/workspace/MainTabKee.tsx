import { useCallback, type ReactNode } from 'react';
import { useNavigate } from 'react-router-dom';
import { optionalContribution } from '@keeco/shared/pluginUI/discovery';
import { keePanelViews, type KeePanelSinkView } from '@keeco/shared/pluginUI/keePanel';
import { UnavailableSurface } from '@keeco/shared/pluginUI/optionalSurface';
import type {
  WorkspaceKeeBinding,
  WorkspaceKeeCount,
  WorkspaceKeePanelContribution
} from '@keeco/shared/pluginUI/workspaceKeePanel';
import { useAuth } from '@keeco/shared/auth';
import { authSubjectId } from '@keeco/shared/auth/subject';
import { useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { useRunningAgents } from '@keeco/shared/hooks/useRunningAgents';
import { useHomeRefresh } from '../desktop/useHomeRefresh';

const kee = optionalContribution<WorkspaceKeePanelContribution>(
  'workspace.keePanel',
  import.meta.glob(
    '../../../../packages/plugins/src/modules/**/client/contributions/workspace.keePanel.ts',
    { eager: true, import: 'default' }
  )
);
const useKeeBinding: WorkspaceKeePanelContribution['useBinding'] =
  kee?.useBinding ?? (() => ({} as WorkspaceKeeBinding));

/**
 * The session window's KeeBot main tab: the retired /kee auxiliary views
 * (总览 / 事项 / 近况 / 跟进中 / 记住的事 / 设置) hosted beside the resident
 * conversation. The chosen sub-tab persists with the tab layout.
 */
export function MainTabKee({
  view,
  onViewChange
}: {
  view: string;
  onViewChange: (view: string) => void;
}) {
  useInterfaceLanguage();
  const { user, status } = useAuth();
  const navigate = useNavigate();
  const identity = `${authSubjectId(user)}:${user?.tenantId}:${user?.id}`;
  const enabled = status === 'authenticated';
  useHomeRefresh(identity, enabled, 'running');
  const running = useRunningAgents(identity, enabled);
  const scope = [user?.tenantId, authSubjectId(user)];
  // Shared binding query with the panel: the conversation entry needs the
  // resident home session id.
  const binding = useKeeBinding(scope, ['kee', ...scope], enabled);
  const count: WorkspaceKeeCount = !running.isError
    ? { value: running.data?.agents.reduce((total, agent) => total + agent.taskCount, 0) }
    : { failed: true };
  const changeView = useCallback(
    (next: KeePanelSinkView) => onViewChange(next),
    [onViewChange]
  );
  const openConversation = useCallback(() => {
    const homeSessionId = binding.data?.homeSessionId;
    if (homeSessionId) navigate('/session/' + homeSessionId);
  }, [binding.data?.homeSessionId, navigate]);
  const Panel = kee?.Panel;
  const RunningTasks = kee?.RunningTasks;
  let runningTasks: ReactNode | undefined;
  if (enabled && RunningTasks)
    runningTasks = <RunningTasks running={running} count={count.value ?? 0} />;
  if (!Panel) return <UnavailableSurface />;
  const panelView = (keePanelViews as readonly string[]).includes(view)
    ? (view as KeePanelSinkView)
    : undefined;
  return (
    <Panel
      running={count}
      runningTasks={runningTasks}
      view={panelView}
      onViewChange={changeView}
      embedded
      onOpenConversation={binding.data?.homeSessionId ? openConversation : undefined}
    />
  );
}
