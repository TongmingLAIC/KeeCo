import { requirementPresentation } from './requirementPresentation';
import { MobileTaskSettings } from './MobileAutomation';
import { timezoneLabel } from './automationTimezones';
import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { useAuth } from '@keeco/shared/auth';
import { authSubjectId } from '@keeco/shared/auth/subject';
import type { ProjectDirectory } from '@keeco/shared/pluginUI/workspaceDirectory';
import { optionalWorkspaceService } from '@keeco/shared/pluginUI/workspaceServices';
import { useQuery } from '@tanstack/react-query';
import { Button, Modal, QueryState, SystemCard, Typography } from '@keeco/components/basic';
import type { ApiError } from '@keeco/shared/api/errors';
import { Layers, Pause, Play, ChevronRight, Trash2 } from 'lucide-react';
import { useState } from 'react';
import { Link, useLocation } from 'react-router-dom';
import {
  changeSourceLabel,
  formatScheduleCondition,
  type AutomationRunRecord,
  type AutomationTask
} from './automationTaskModel';
import {
  TaskStatus,
  RunStatus,
  executionTime,
  nextOccurrenceText,
  occurrenceTime
} from './AutomationDirectory';

const { Text, Title } = Typography;
const listProjects = optionalWorkspaceService<ProjectDirectory>('project.directory')?.listProjects;

export interface AutomationTaskDetailProps {
  mobile?:
    | {
        href?: string | undefined;
        avatar?: string | undefined;
        manage: boolean;
        openManage: (open: boolean) => void;
      }
    | undefined;
  task: AutomationTask;
  runPath(id: string): string;
  runs: AutomationRunRecord[];
  runsLoading: boolean;
  runsError: ApiError | null;
  runsRetry: () => void;
  changing: boolean;
  onEdit: (task: AutomationTask) => void;
  /** Performs the enablement write directly; the detail view owns the confirmation copy. */
  onToggleEnabled: (task: AutomationTask, enabled: boolean) => void;
  /** Performs the delete directly; the detail view owns the confirmation copy. */
  onRemove: (task: AutomationTask) => void;
  allRunsPath: string;
  onEnablementNotice: (text: string) => void;
}

type Confirmation =
  | { kind: 'pause'; task: AutomationTask }
  | { kind: 'restore'; task: AutomationTask }
  | { kind: 'delete'; task: AutomationTask };

export function AutomationTaskDetail({
  mobile,
  task,
  runPath,
  runs,
  runsLoading,
  runsError,
  runsRetry,
  changing,
  onEdit,
  onToggleEnabled,
  onRemove,
  allRunsPath,
  onEnablementNotice
}: AutomationTaskDetailProps) {
  useInterfaceLanguage();
  const location = useLocation();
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
  const [confirmation, setConfirmation] = useState<Confirmation>();
  const recentRuns = runs.slice(0, 5);
  const condition = formatScheduleCondition(task.frequency);
  const zone = timezoneLabel(
    task.frequency.timezone,
    task.frequency.runAt ? new Date(task.frequency.runAt) : undefined
  );
  const changeTriggered = task.frequency.kind === 'change';

  const reviewed = confirmation?.task ?? task;
  const restoreBody =
    reviewed.frequency.kind === 'change'
      ? interfaceCopy('恢复后，{{source}}有更新时会执行任务。已有运行记录会保留。', {
          source: changeSourceLabel(reviewed.frequency.source)
        })
      : interfaceCopy('将恢复至「{{v0}}」的触发，时区为 {{v1}}。恢复后将于下次执行时间开始执行。', {
          v0: formatScheduleCondition(reviewed.frequency),
          v1: timezoneLabel(
            reviewed.frequency.timezone,
            reviewed.frequency.runAt ? new Date(reviewed.frequency.runAt) : undefined
          )
        });

  const confirmCopy =
    confirmation?.kind === 'pause'
      ? {
          title: interfaceCopy('暂停「{{v0}}」？', { v0: confirmation.task.name }),
          body: interfaceCopy('暂停后将停止按计划触发，已有运行记录会保留。你可以随时恢复执行。'),
          okText: interfaceCopy('暂停任务')
        }
      : confirmation?.kind === 'restore'
        ? {
            title: interfaceCopy('恢复「{{v0}}」？', { v0: confirmation.task.name }),
            body: restoreBody,
            okText: interfaceCopy('恢复任务')
          }
        : confirmation
          ? {
              title: interfaceCopy('删除「{{v0}}」？', { v0: confirmation.task.name }),
              body: interfaceCopy('删除后将停止触发，已有运行记录会保留，此操作不可撤销。'),
              okText: interfaceCopy('删除任务')
            }
          : undefined;

  function runConfirmAction(): void {
    if (!confirmation) return;
    const { kind, task: target } = confirmation;
    setConfirmation(undefined);
    if (kind === 'delete') {
      onRemove(target);
      return;
    }
    // The toggle echoes the definition digest the confirmation was reviewed
    // against, so a stale view can never flip an edited definition.
    onToggleEnabled(target, kind === 'restore');
  }

  function confirm(kind: Confirmation['kind']) {
    mobile?.openManage(false);
    setConfirmation({ kind, task });
  }
  const actions = (
    <div className="automation-detail-actions">
      {task.enabled ? (
        <Button
          variant="outlined"
          icon={<Pause size={15} />}
          loading={changing}
          onClick={() => confirm('pause')}
        >
          {interfaceCopy('暂停任务')}
        </Button>
      ) : (
        <Button
          variant="outlined"
          icon={<Play size={15} />}
          loading={changing}
          onClick={() => {
            if (!task.agentId?.trim() && !task.resources?.length) {
              onEnablementNotice(interfaceCopy('启用前请选择执行智能体'));
              onEdit(task);
              return;
            }
            confirm('restore');
          }}
        >
          {interfaceCopy('恢复任务')}
        </Button>
      )}
      <Button
        color="danger"
        variant="outlined"
        disabled={changing}
        icon={<Trash2 size={15} />}
        onClick={() => confirm('delete')}
      >
        {interfaceCopy('删除任务')}
      </Button>
    </div>
  );
  return (
    <article
      className={mobile ? 'mobile-automation-body' : 'automation-task-detail'}
      aria-label={interfaceCopy('自动化任务详情')}
    >
      {mobile ? (
        <MobileTaskSettings
          {...mobile}
          task={task}
          historyPath={allRunsPath}
          onEdit={() => onEdit(task)}
          actions={actions}
        />
      ) : (
        <>
          <header className="automation-task-heading">
            <Layers className="keeco-list-glyph" size={20} aria-hidden />
            <Title level={2}>{task.name}</Title>
            <TaskStatus enabled={task.enabled} />
          </header>

          <SystemCard title={interfaceCopy('任务内容')} footer={actions}>
            <p className="automation-detail-prompt">
              {requirementPresentation.present(task.prompt)}
            </p>
            <dl className="automation-detail-fields">
              <div>
                <dt>{interfaceCopy('触发条件')}</dt>
                <dd>{condition}</dd>
              </div>
              <div>
                <dt>{interfaceCopy(task.resources?.length ? '插件方案' : '执行智能体')}</dt>
                <dd>
                  {task.resourceNames?.join('、') ||
                    task.agentName ||
                    interfaceCopy(task.agentId ? '智能体名称暂不可用' : '未选择智能体')}
                </dd>
              </div>
              {task.projectId && (
                // The mobile banner names the owning project; the desktop
                // detail must not drop which project the task belongs to.
                <div>
                  <dt>{interfaceCopy('所属项目')}</dt>
                  <dd>{project || interfaceCopy('项目名称暂不可用')}</dd>
                </div>
              )}
              {task.creationSession && (
                // The directory list surfaces the conversation that created the
                // task; the detail must not drop it once the task is opened.
                <div>
                  <dt>{interfaceCopy('来源会话')}</dt>
                  <dd>
                    <Link
                      to={'/session/' + encodeURIComponent(task.creationSession.id)}
                      state={{ sessionReturnTo: location.pathname + location.search }}
                    >
                      {task.creationSession.title.trim() || interfaceCopy('未命名会话')}
                    </Link>
                  </dd>
                </div>
              )}
              <div>
                <dt>{interfaceCopy('下次执行')}</dt>
                <dd>
                  {nextOccurrenceText(task)}
                  {changeTriggered && task.observation?.checkedAt && (
                    // A change task only says it is waiting on the source; surface
                    // when it last checked so the wait is not undated.
                    <>
                      {' · '}
                      <time dateTime={task.observation.checkedAt}>
                        {interfaceCopy('上次检查 {{v0}}', {
                          v0: occurrenceTime(task.observation.checkedAt)
                        })}
                      </time>
                    </>
                  )}
                </dd>
              </div>
              <div>
                {/* The directory list surfaces the task source; the detail must
                    not drop how the task was created. */}
                <dt>{interfaceCopy('来源')}</dt>
                <dd>
                  {interfaceCopy(
                    {
                      manual: '手动创建',
                      conversation: '对话内创建',
                      agent_authored: '智能体创建'
                    }[task.source]
                  )}
                </dd>
              </div>
              <div>
                <dt>{interfaceCopy('上次执行')}</dt>
                <dd>
                  {task.lastRunAt ? (
                    <time dateTime={task.lastRunAt}>{occurrenceTime(task.lastRunAt)}</time>
                  ) : (
                    interfaceCopy('尚未执行')
                  )}
                </dd>
              </div>
              {!changeTriggered && (
                <div>
                  <dt>{interfaceCopy('时区')}</dt>
                  <dd>{zone}</dd>
                </div>
              )}
              <div>
                <dt>{interfaceCopy('访问权限')}</dt>
                <dd>{interfaceCopy(task.permission)}</dd>
              </div>
              {task.modelId !== 'auto' && (
                <div>
                  <dt>{interfaceCopy('模型')}</dt>
                  <dd>{task.modelId}</dd>
                </div>
              )}
              <div>
                <dt>{interfaceCopy('完成后通知')}</dt>
                <dd>{interfaceCopy(task.notifyOnCompletion ? '已开启' : '已关闭')}</dd>
              </div>
              <div>
                <dt>{interfaceCopy('创建于')}</dt>
                <dd>
                  <time dateTime={task.createdAt}>{occurrenceTime(task.createdAt)}</time>
                </dd>
              </div>
              {task.updatedAt !== task.createdAt && (
                // The store bumps updatedAt on every write; show it so a person
                // reading a schedule knows whether it reflects a recent edit.
                <div>
                  <dt>{interfaceCopy('更新于')}</dt>
                  <dd>
                    <time dateTime={task.updatedAt}>{occurrenceTime(task.updatedAt)}</time>
                  </dd>
                </div>
              )}
            </dl>
          </SystemCard>
          <SystemCard
            title={interfaceCopy('最近运行')}
            action={
              <Link className="automation-history-link" to={allRunsPath}>
                {interfaceCopy('运行记录')}
                <ChevronRight size={16} aria-hidden />
              </Link>
            }
          >
            <QueryState
              isLoading={runsLoading}
              error={runsError}
              data={recentRuns}
              isEmpty={(data) => !data.length}
              onRetry={runsRetry}
              empty={<p className="automation-runs-empty">{interfaceCopy('暂无运行记录')}</p>}
            >
              {(data) =>
                data.map((run) => (
                  <Link key={run.id} className="automation-recent-run" to={runPath(run.id)}>
                    <time dateTime={run.scheduledAt}>{occurrenceTime(run.scheduledAt)}</time>
                    {(run.startedAt || run.finishedAt) && (
                      // The desktop run table, mobile list and compact runs list
                      // all show when the run actually executed; the detail's
                      // recent-run row must not drop it.
                      <time dateTime={run.startedAt ?? run.finishedAt}>{executionTime(run)}</time>
                    )}
                    <RunStatus run={run} />
                    {(run.status === 'failed' || run.status === 'skipped') && run.reason && (
                      // The desktop run table, mobile list and compact runs list
                      // all show run.reason for a failed/skipped run; the detail's
                      // recent-run row must not leave it unexplained.
                      <small className="automation-recent-run-reason">{run.reason}</small>
                    )}
                    <ChevronRight size={16} aria-hidden />
                  </Link>
                ))
              }
            </QueryState>
          </SystemCard>
        </>
      )}
      {confirmation && confirmCopy ? (
        <Modal
          open
          title={confirmCopy.title}
          okText={confirmCopy.okText}
          okButtonProps={confirmation.kind === 'delete' ? { danger: true } : undefined}
          cancelText={interfaceCopy('取消')}
          onCancel={() => setConfirmation(undefined)}
          onOk={runConfirmAction}
        >
          {confirmation.kind === 'delete' && (
            <p>
              {interfaceCopy('触发条件')} · {formatScheduleCondition(confirmation.task.frequency)}
            </p>
          )}
          <Text type="secondary">{confirmCopy.body}</Text>
        </Modal>
      ) : null}
    </article>
  );
}
