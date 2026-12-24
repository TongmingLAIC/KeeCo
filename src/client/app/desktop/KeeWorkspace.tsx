import { Navigate, useLocation } from 'react-router-dom';
import KeePage, { type KeeSessionRenderer } from '@keeco/plugins/kee/client';
import { useAuth } from '@keeco/shared/auth';
import { authSubjectId } from '@keeco/shared/auth/subject';
import { useWorkspaceMainTabs } from '../workspace/WorkspaceMainTabs';
import { keePanelHref } from '../workspace/keePanel';
import KeeRunningTasks from './KeeRunningTasks';
import { useHomeRefresh } from './useHomeRefresh';
import { useRunningAgents } from './useRunningAgents';

export default function KeeWorkspace({ session }: { session: KeeSessionRenderer }) {
  const { user, status } = useAuth();
  const location = useLocation();
  const identity = `${authSubjectId(user)}:${user?.tenantId}:${user?.id}`;
  const enabled = status === 'authenticated';
  useHomeRefresh(identity, enabled, 'running');
  const running = useRunningAgents(identity, enabled);
  // The KeeBot auxiliary views retired into the session window's KeeBot main
  // tab: a unified-workspace host hands the address over instead of rendering
  // the standalone page (hosts without the main-tab host keep it).
  const mainTabs = useWorkspaceMainTabs();
  if (mainTabs)
    return (
      <Navigate
        replace
        to={keePanelHref(location.pathname, location.search)}
        state={location.state}
      />
    );
  const count = !running.isError
    ? running.data?.agents.reduce((total, agent) => total + agent.taskCount, 0)
    : undefined;
  return (
    <KeePage
      session={session}
      running={{ value: count, failed: running.isError }}
      runningTasks={<KeeRunningTasks running={running} count={count ?? 0} />}
    />
  );
}
