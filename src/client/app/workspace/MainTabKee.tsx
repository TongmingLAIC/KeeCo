import { useCallback, type ReactNode } from 'react';
import {
  keeViews,
  type KeePanelView,
  type Count
} from '@keeco/plugins/kee/client/workspace';
import { KeePanel } from '@keeco/plugins/kee/client/KeePanel';
import { useAuth } from '@keeco/shared/auth';
import { authSubjectId } from '@keeco/shared/auth/subject';
import { useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import KeeRunningTasks from '../desktop/KeeRunningTasks';
import { useRunningAgents } from '../desktop/useRunningAgents';
import { useHomeRefresh } from '../desktop/useHomeRefresh';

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
  const identity = `${authSubjectId(user)}:${user?.tenantId}:${user?.id}`;
  const enabled = status === 'authenticated';
  useHomeRefresh(identity, enabled, 'running');
  const running = useRunningAgents(identity, enabled);
  const count: Count = !running.isError
    ? { value: running.data?.agents.reduce((total, agent) => total + agent.taskCount, 0) }
    : { failed: true };
  const changeView = useCallback(
    (next: KeePanelView) => onViewChange(next),
    [onViewChange]
  );
  let runningTasks: ReactNode | undefined;
  if (enabled) runningTasks = <KeeRunningTasks running={running} count={count.value ?? 0} />;
  return (
    <KeePanel
      running={count}
      runningTasks={runningTasks}
      view={(keeViews as readonly string[]).includes(view) ? (view as KeePanelView) : undefined}
      onViewChange={changeView}
      embedded
    />
  );
}
