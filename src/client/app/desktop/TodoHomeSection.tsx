import { useAuth } from '@keeco/shared/auth';
import { authSubjectId } from '@keeco/shared/auth/subject';
import { homeTasks } from '@keeco/shared/pluginUI/workspaceTodos';
import { DashboardSummaries } from './homeDashboardSections';

export function TodoHomeSection({ active = true }: { active?: boolean }) {
  const { user, status } = useAuth();
  const identity = `${authSubjectId(user)}:${user?.tenantId}:${user?.id}`;
  const enabled = active && status === 'authenticated';
  if (!homeTasks) return <DashboardSummaries identity={identity} enabled={enabled} />;
  return (
    <homeTasks.Summary identity={identity} enabled={enabled}>
      <DashboardSummaries identity={identity} enabled={enabled} />
    </homeTasks.Summary>
  );
}
