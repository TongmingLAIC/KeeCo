import { useSearchParams } from 'react-router-dom';
import KeePage, { keeView, type KeeSessionRenderer } from '@keeco/plugins/kee/client';
import { useAuth } from '@keeco/shared/auth';
import { authSubjectId } from '@keeco/shared/auth/subject';
import KeeRunningTasks from './KeeRunningTasks';
import { useHomeRefresh } from './useHomeRefresh';
import { useRunningAgents } from './useRunningAgents';

export default function KeeWorkspace({ session }: { session: KeeSessionRenderer }) {
  const { user, status } = useAuth();
  const [search] = useSearchParams();
  const view = keeView(search.get('view'));
  const identity = `${authSubjectId(user)}:${user?.tenantId}:${user?.id}`;
  const enabled = status === 'authenticated' && (view === 'session' || view === 'follow-up');
  useHomeRefresh(identity, enabled, 'running');
  const running = useRunningAgents(identity, enabled);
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
