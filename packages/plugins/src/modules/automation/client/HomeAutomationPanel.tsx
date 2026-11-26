import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import type { HomePanelOwner } from '@keeco/client-ui';
import { Button } from '@keeco/components/basic';
import { useAuth } from '@keeco/shared/auth';
import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { Link } from 'react-router-dom';
import { useAutomationTasks } from '@keeco/plugins/automation/client/hooks';
import { nextOccurrenceText } from './AutomationDirectory';
import { fromAutomationTaskWire } from './automationTaskModel';
import './HomeAutomationPanel.css';

const HOME_AUTOMATION_LIMIT = 5;

/** Home layout page: what runs next, each row opening its task. The host draws the frame and title. */
export function HomeAutomationPanel({ active }: HomePanelOwner) {
  useInterfaceLanguage();
  const signedIn = useAuth().status === 'authenticated';
  const tasks = useAutomationTasks({ enabled: signedIn && active, retry: false });
  if (!signedIn) return null;
  const items = [...(tasks.data ?? [])].sort((a, b) => {
    if (a.enabled !== b.enabled) return a.enabled ? -1 : 1;
    if (!a.enabled) return 0;
    const due = (value?: string) => (value ? Date.parse(value) : Number.POSITIVE_INFINITY);
    return due(a.nextDueAt) - due(b.nextDueAt);
  });
  const shown = items.slice(0, HOME_AUTOMATION_LIMIT);
  const rest = items.length - shown.length;
  return (
    <div className="home-automation">
      {tasks.isLoading && (
        <StatusNotice as="p" tone="loading" role="status">
          {interfaceCopy('正在加载…')}
        </StatusNotice>
      )}
      {tasks.error && (
        <StatusNotice as="p" tone="error" role="alert">
          {interfaceCopy('自动化任务读取失败')}
          <Button disabled={tasks.isFetching} onClick={() => void tasks.refetch()}>
            {interfaceCopy('重试')}
          </Button>
        </StatusNotice>
      )}
      {!tasks.isLoading && !tasks.error && !items.length && (
        <div className="home-automation-empty">
          <span>{interfaceCopy('还没有已安排的任务')}</span>
          <Link to="/automations/new">{interfaceCopy('新建任务')}</Link>
        </div>
      )}
      {!!shown.length && (
        <ul className="home-automation-list">
          {shown.map((task) => (
            <li key={task.id}>
              <Link
                className="home-automation-task"
                to={`/automations/${encodeURIComponent(task.id)}`}
              >
                <span className="home-automation-name">{task.name}</span>
                <span className="home-automation-next">
                  {task.enabled
                    ? nextOccurrenceText(fromAutomationTaskWire(task))
                    : interfaceCopy('已暂停')}
                </span>
              </Link>
            </li>
          ))}
        </ul>
      )}
      {rest > 0 && (
        <Link className="home-automation-more" to="/automations">
          {interfaceCopy('还有 {{v0}} 个任务', { v0: rest })}
        </Link>
      )}
    </div>
  );
}
