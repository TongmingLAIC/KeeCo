import { requirementPresentation } from './requirementPresentation';
import type { ProjectDirectory } from '@keeco/shared/pluginUI/workspaceDirectory';
import { optionalWorkspaceService } from '@keeco/shared/pluginUI/workspaceServices';
import { useState, type ReactNode } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Link, useNavigate, useSearchParams } from 'react-router-dom';
import { Button, ContentState, IconButton, ListItemButton } from '@keeco/components/basic';
import { MobileActionBar } from '@keeco/components/mobile/MobileActionBar';
import { BottomSheet } from '@keeco/components/mobile/BottomSheet';
import { useMobilePageChrome } from '@keeco/components/mobile/MobileShell';
import { MobileTopBar, type MobileBack } from '@keeco/components/mobile/MobileTopBar';
import { useAuth } from '@keeco/shared/auth';
import { authSubjectId } from '@keeco/shared/auth/subject';
import { androidPresentation } from '@keeco/shared/host/mobilePresentation';
import { interfaceCopy as copy } from '@keeco/shared/interfaceCopy';
import { ResourceIconImage } from '@keeco/shared/icons/ResourceIconImage';
import agent from '@keeco/shared/assets/mobile/automation/task/agent.svg';
import plan from '@keeco/shared/assets/mobile/automation/task/schedule.svg';
import shield from '@keeco/shared/assets/mobile/automation/task/shield.svg';
import history from '@keeco/shared/assets/mobile/automation/task/history.svg';
import documentIcon from '@keeco/shared/assets/mobile/automation/task/document.svg';
import review from '@keeco/shared/assets/mobile/automation/task/review.svg';
import more from '@keeco/shared/assets/mobile/search/more.svg';
import next from '@keeco/shared/assets/mobile/chevronRight.svg';
import plus from '@keeco/shared/assets/mobile/projects/plus.svg';
import menu from '@keeco/shared/assets/mobile/projects/ellipsis.svg';
import {
  formatScheduleCondition,
  type AutomationRunRecord,
  type AutomationTask
} from './automationTaskModel';
import {
  RunStatus,
  TaskStatus,
  executionTime,
  nextOccurrenceText,
  occurrenceTime
} from './AutomationDirectory';
import { timezoneLabel } from './automationTimezones';
import './MobileAutomation.css';

const listProjects = optionalWorkspaceService<ProjectDirectory>('project.directory')?.listProjects;

export function MobileAutomationHeader({
  title,
  back,
  actions,
  create,
  manage
}: {
  title: string;
  back?: MobileBack | undefined;
  actions?: ReactNode;
  create?: (() => void) | undefined;
  manage?: (() => void) | undefined;
}) {
  const parts = {
    title: (
      <span className="mobile-automation-title" data-android={androidPresentation() || undefined}>
        {title}
      </span>
    ),
    back,
    actions:
      create || manage ? (
        <IconButton
          htmlType="button"
          label={copy(create ? '创建任务' : '管理任务')}
          icon={<img src={create ? plus : menu} alt="" />}
          onClick={create ?? manage}
        />
      ) : (
        actions
      )
  };
  const { hoisted, chrome } = useMobilePageChrome(parts);
  return hoisted ? chrome : <MobileTopBar {...parts} />;
}
export function MobileAutomationAction({ label, onClick }: { label: string; onClick: () => void }) {
  return (
    <MobileActionBar
      className={
        androidPresentation()
          ? 'mobile-automation-bar mobile-automation-android'
          : 'mobile-automation-bar'
      }
      primary={
        <Button type="primary" block mobileAction="primary" onClick={onClick}>
          {label}
        </Button>
      }
    />
  );
}

function target(task: AutomationTask) {
  return (
    task.resourceNames?.join('、') ||
    task.agentName ||
    copy(task.agentId ? '智能体名称暂不可用' : '未选择智能体')
  );
}

export function MobileTaskBanner({
  task,
  href,
  avatar
}: {
  task: AutomationTask;
  href?: string | undefined;
  avatar?: string | undefined;
}) {
  const { user } = useAuth();
  const projects = useQuery({
    queryKey: ['automation-projects', authSubjectId(user), user?.tenantId],
    enabled: !!listProjects && !!task.projectId && !!user,
    queryFn: listProjects,
    retry: false,
    staleTime: 30_000
  });
  const project =
    task.projectId &&
    projects.isSuccess &&
    projects.data.projects.find((p) => p.id === task.projectId)?.name;
  const content = (
    <>
      <span className="mobile-automation-identity">
        <ResourceIconImage src={avatar} size={44} className="mobile-automation-photo" />
        <span>
          <strong>{task.name}</strong>
          <small>{target(task)}</small>
        </span>
        <TaskStatus enabled={task.enabled} />
      </span>
      <strong>{formatScheduleCondition(task.frequency, false, true)}</strong>
      <small>{[project, copy(task.permission)].filter(Boolean).join('  ·  ')}</small>
    </>
  );
  return href ? (
    <Link className="mobile-automation-banner" to={href}>
      {content}
    </Link>
  ) : (
    <div className="mobile-automation-banner">{content}</div>
  );
}

export function MobileTaskSettings({
  task,
  href,
  avatar,
  manage,
  openManage,
  historyPath,
  onEdit,
  actions
}: {
  task: AutomationTask;
  href?: string | undefined;
  avatar?: string | undefined;
  manage: boolean;
  openManage: (open: boolean) => void;
  historyPath: string;
  onEdit: () => void;
  actions: ReactNode;
}) {
  const [section, setSection] = useState<'schedule' | 'agent' | 'permission'>();
  const fields = [
    {
      key: 'schedule',
      name: copy('执行计划'),
      value: formatScheduleCondition(task.frequency, false, true),
      icon: plan
    },
    {
      key: 'agent',
      name: copy(task.resources?.length ? '插件方案' : '执行智能体'),
      value: target(task),
      icon: agent
    },
    { key: 'permission', name: copy('执行权限'), value: copy(task.permission), icon: shield }
  ] as const;
  const selected = fields.find((item) => item.key === section);
  const close = () => {
    setSection(undefined);
    openManage(false);
  };
  return (
    <>
      <MobileTaskBanner task={task} href={href} avatar={avatar} />
      <h2>{copy('任务设置')}</h2>
      <div className="mobile-automation-list">
        {fields.map((field) => (
          <ListItemButton variant="row" key={field.key} onClick={() => setSection(field.key)}>
            <span className="mobile-automation-field">
              <span>
                <img src={field.icon} alt="" />
              </span>
              <span>
                <strong>{field.name}</strong>
                <small>{field.value}</small>
              </span>
              <img src={next} alt="" />
            </span>
          </ListItemButton>
        ))}
        <div className="mobile-automation-field">
          <span>
            <img src={plan} alt="" />
          </span>
          <span>
            <strong>{copy('下次执行')}</strong>
            <small>
              {task.nextDueAt ? (
                <time dateTime={task.nextDueAt}>{nextOccurrenceText(task)}</time>
              ) : (
                nextOccurrenceText(task)
              )}
              {task.frequency.kind === 'change' && task.observation?.checkedAt && (
                <>
                  {' · '}
                  <time dateTime={task.observation.checkedAt}>
                    {copy('上次检查 {{v0}}', {
                      v0: occurrenceTime(task.observation.checkedAt)
                    })}
                  </time>
                </>
              )}
            </small>
          </span>
        </div>
        <div className="mobile-automation-field">
          <span>
            <img src={history} alt="" />
          </span>
          <span>
            <strong>{copy('上次执行')}</strong>
            <small>
              {task.lastRunAt ? (
                <time dateTime={task.lastRunAt}>{occurrenceTime(task.lastRunAt)}</time>
              ) : (
                copy('尚未执行')
              )}
            </small>
          </span>
        </div>
        <div className="mobile-automation-field">
          <span>
            <img src={plan} alt="" />
          </span>
          <span>
            <strong>{copy('创建于')}</strong>
            <small>
              <time dateTime={task.createdAt}>{occurrenceTime(task.createdAt)}</time>
            </small>
          </span>
        </div>
        {task.updatedAt !== task.createdAt && (
          <div className="mobile-automation-field">
            <span>
              <img src={plan} alt="" />
            </span>
            <span>
              {/* The store bumps updatedAt on every write; the desktop detail
                  surfaces 更新于, so the phone settings must not drop it. */}
              <strong>{copy('更新于')}</strong>
              <small>
                <time dateTime={task.updatedAt}>{occurrenceTime(task.updatedAt)}</time>
              </small>
            </span>
          </div>
        )}
        <div className="mobile-automation-field">
          <span>
            <img src={plan} alt="" />
          </span>
          <span>
            {/* The desktop detail names 来源; the phone settings must not drop
                how the task came to exist. */}
            <strong>{copy('来源')}</strong>
            <small>
              {copy(
                {
                  manual: '手动创建',
                  conversation: '对话内创建',
                  agent_authored: '智能体创建'
                }[task.source]
              )}
            </small>
          </span>
        </div>
        {task.creationSession && (
          <Link to={'/session/' + encodeURIComponent(task.creationSession.id)}>
            <span>
              <img src={plan} alt="" />
            </span>
            <span>
              {/* The desktop detail links the conversation that created the
                  task; the phone settings must not drop that source session. */}
              <strong>{copy('来源会话')}</strong>
              <small>{task.creationSession.title.trim() || copy('未命名会话')}</small>
            </span>
            <img alt="" src={next} />
          </Link>
        )}
        <Link to={historyPath}>
          <span>
            <img src={history} alt="" />
          </span>
          <span>
            <strong>{copy('运行历史')}</strong>
            <small>{copy('查看最近的执行结果')}</small>
          </span>
          <img alt="" src={next} />
        </Link>
      </div>
      <Button
        className="mobile-automation-manage"
        block
        mobileAction="secondary"
        onClick={() => openManage(true)}
      >
        {copy('管理任务')}
      </Button>
      <BottomSheet
        className="keeco-sheet-actions"
        open={manage || !!selected}
        onClose={close}
        title={selected?.name ?? copy('管理任务')}
      >
        <div className="mobile-automation-options">
          <strong>{task.name}</strong>
          {selected ? (
            <p>{selected.value}</p>
          ) : (
            // The desktop detail presents the requirement so the Kee attention
            // template boilerplate is stripped; the phone must show the same text.
            <p>{requirementPresentation.present(task.prompt)}</p>
          )}
          {section === 'schedule' && task.frequency.kind !== 'change' && (
            <p>{timezoneLabel(task.frequency.timezone)}</p>
          )}
          {section === 'agent' && task.modelId !== 'auto' && <p>{task.modelId}</p>}
          {section === 'permission' && (
            <p>
              {copy('完成后通知')} · {copy(task.notifyOnCompletion ? '已开启' : '已关闭')}
            </p>
          )}
          <Button
            onClick={() => {
              close();
              onEdit();
            }}
          >
            {copy('编辑任务')}
          </Button>
          {!selected && actions}
        </div>
      </BottomSheet>
    </>
  );
}

export function MobileRuns({
  tasks,
  runs,
  runPath,
  detailPath,
  avatar
}: {
  tasks: AutomationTask[];
  runs: AutomationRunRecord[];
  runPath: (id: string) => string;
  detailPath: (id: string) => string;
  avatar: (task: AutomationTask) => string | undefined;
}) {
  const [params, setParams] = useSearchParams();
  const taskId = params.get('taskId');
  const all = params.get('history') === 'all';
  const current =
    tasks.find((row) => row.id === (taskId || runs[0]?.automationId)) ??
    (!taskId && !runs.length ? tasks[0] : undefined);
  const navigate = useNavigate();
  const toggle = () => {
    const updated = new URLSearchParams(params);
    if (all) {
      updated.delete('history');
      updated.delete('taskId');
    } else updated.set('history', 'all');
    setParams(updated, { replace: true });
  };
  return (
    <div className="mobile-automation-body">
      {current && !all && (
        <MobileTaskBanner task={current} href={detailPath(current.id)} avatar={avatar(current)} />
      )}
      <header>
        <h2>{copy(all ? '运行记录' : '最近运行')}</h2>
        <Button type="link" inline onClick={toggle}>
          {copy(all ? '最近运行' : '全部记录')}
          <img alt="" src={more} />
        </Button>
      </header>
      {runs.length ? (
        <div className="mobile-automation-list mobile-automation-runs">
          {runs.slice(0, all ? undefined : 3).map((run) => (
            <Link
              key={run.id}
              to={runPath(run.id)}
              data-pending={run.pendingInteraction || undefined}
            >
              <span>
                <img src={run.pendingInteraction ? review : documentIcon} alt="" />
              </span>
              <span>
                <strong>{run.automationName}</strong>
                <small>{occurrenceTime(run.scheduledAt)}</small>
                {(run.startedAt || run.finishedAt) && (
                  // executionTime renders a finishedAt-only run too; guarding on
                  // startedAt alone dropped that run's time.
                  <small>{executionTime(run)}</small>
                )}
                {(run.status === 'failed' || run.status === 'skipped') && run.reason && (
                  // The desktop AutomationResult and compact runs list show the
                  // reason for a failed/skipped run; the phone list must not
                  // leave it unexplained.
                  <small>{run.reason}</small>
                )}
              </span>
              <RunStatus run={run} />
            </Link>
          ))}
        </div>
      ) : (
        <ContentState
          title={copy('还没有运行记录')}
          actions={
            taskId && (
              <Button onClick={() => navigate('/automations?tab=runs')}>{copy('全部记录')}</Button>
            )
          }
        />
      )}
    </div>
  );
}
