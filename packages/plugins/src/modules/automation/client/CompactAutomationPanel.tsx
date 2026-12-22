import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { CalendarClock } from 'lucide-react';
import { Button as ControlButton } from '@keeco/components/basic/Controls';
import { useAuth } from '@keeco/shared/auth';
import { presentKeeTaskRequirement } from '@keeco/plugins/kee/client/taskRequirement';
import { useAutomationTasks, useAutomationRuns } from '@keeco/plugins/automation/client/hooks';
import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { interfaceLocale } from '@keeco/shared/interfaceLocale';
import { automationSectionHref, automationSections, type AutomationSection } from './sections';
import {
  formatFrequency,
  fromAutomationRunWire,
  fromAutomationTaskWire
} from './automationTaskModel';
import { timezoneLabel } from './automationTimezones';
import { executionTime, nextOccurrenceText, occurrenceTime } from './AutomationDirectory';
import { useAutomationUIHost } from './host';
export function CompactAutomationPanel({
  onLocationChange
}: {
  onLocationChange: (href: string) => void;
}) {
  useInterfaceLanguage();
  const { Frame: ResourceExplorer, QueryMessage } = useAutomationUIHost();
  const signedIn = useAuth().status === 'authenticated';
  const [section, setSection] = useState<AutomationSection>('all');
  const [selectedId, setSelectedId] = useState<string>();
  const tasks = useAutomationTasks({ enabled: signedIn, retry: false });
  const runs = useAutomationRuns(undefined, {
    enabled: signedIn && section === 'runs',
    retry: false
  });
  const items = (tasks.data ?? []).filter(
    (task) =>
      section === 'all' ||
      section === 'runs' ||
      (section === 'enabled' ? task.enabled : !task.enabled)
  );
  const selected = items.find((item) => item.id === selectedId);
  const href = selected
    ? `/automations/${encodeURIComponent(selected.id)}`
    : automationSectionHref(section);
  useEffect(() => onLocationChange(href), [href, onLocationChange]);
  const query = section === 'runs' ? runs : tasks;
  return (
    <ResourceExplorer
      compact
      title={interfaceCopy('自动化任务')}
      section={section}
      sections={automationSections}
      onChange={(next) => {
        setSection(next);
        setSelectedId(undefined);
      }}
      path={selected?.name}
      footer={
        <>
          <span>
            {section === 'runs'
              ? interfaceCopy('{{v0}} 次运行', { v0: runs.data?.length ?? 0 })
              : interfaceCopy('{{v0}} 个任务', { v0: items.length })}
          </span>
          <Link to={selected ? href : '/automations/new'}>
            {selected ? interfaceCopy('查看任务') : interfaceCopy('新建任务')}
          </Link>
        </>
      }
    >
      <QueryMessage
        signedIn={signedIn}
        loading={query.isLoading}
        error={query.error}
        retry={query.refetch}
        count={section === 'runs' ? (runs.data?.length ?? 0) : items.length}
        empty={
          section === 'runs'
            ? interfaceCopy('还没有运行记录')
            : section === 'paused'
              ? interfaceCopy('没有暂停的任务')
              : interfaceCopy('还没有已安排的任务')
        }
      >
        {section === 'runs' ? (
          <div className="compact-automation-list">
            {(runs.data ?? []).map((run) => (
              <div key={run.id} className="compact-resource-detail">
                <strong>
                  {tasks.data?.find((task) => task.id === run.taskId)?.name ||
                    interfaceCopy('自动化任务')}
                </strong>
                <StatusNotice as="p" tone="error">
                  {
                    // A run waiting on the owner outranks its execution status,
                    // matching the desktop RunStatus and the mobile run list.
                    run.pendingInteraction
                      ? interfaceCopy('待你处理')
                      : {
                          pending: interfaceCopy('等待执行'),
                          running: interfaceCopy('正在执行'),
                          succeeded: interfaceCopy('已完成'),
                          failed: interfaceCopy('失败'),
                          skipped: interfaceCopy('已跳过')
                        }[run.status]
                  }{' '}
                  · {new Date(run.scheduledAt).toLocaleString(interfaceLocale())}
                </StatusNotice>
                {(run.startedAt || run.finishedAt) && (
                  // The desktop run table has an 执行时间 column from
                  // startedAt/finishedAt; the compact runs list must not drop
                  // when the run actually executed, including a finishedAt-only
                  // run.
                  <small>
                    {interfaceCopy('执行于 ')}
                    <time dateTime={run.startedAt ?? run.finishedAt}>{executionTime(run)}</time>
                  </small>
                )}
                {run.sessionId ? (
                  <Link to={'/session/' + encodeURIComponent(run.sessionId)}>
                    {interfaceCopy(run.pendingInteraction ? '前往处理' : '打开会话')}
                  </Link>
                ) : null}
                {(run.status === 'failed' || run.status === 'skipped') &&
                  (() => {
                    const reason = fromAutomationRunWire(
                      run,
                      tasks.data?.find((task) => task.id === run.taskId)?.name ?? ''
                    ).reason;
                    // The desktop AutomationResult shows run.reason for a
                    // failed/skipped run; the compact runs list must not leave
                    // the reason unexplained.
                    return reason ? <small>{reason}</small> : null;
                  })()}
              </div>
            ))}
          </div>
        ) : selected ? (
          <div className="compact-resource-detail">
            <ControlButton onClick={() => setSelectedId(undefined)}>
              {interfaceCopy('返回任务')}
            </ControlButton>
            <h3>{selected.name}</h3>
            <small>
              {formatFrequency(fromAutomationTaskWire(selected).frequency)} ·{' '}
              {selected.enabled ? interfaceCopy('已开启') : interfaceCopy('已暂停')}
            </small>
            {/* The desktop detail names the schedule timezone for a timed task;
                the compact detail must not drop which zone it fires in. */}
            {selected.schedule.kind !== 'change' && (
              <small>
                {interfaceCopy('时区')} ·{' '}
                {timezoneLabel(fromAutomationTaskWire(selected).frequency.timezone)}
              </small>
            )}
            {/* The desktop detail names 执行智能体/插件方案; the compact detail
                must not drop which target runs the task. Names are not resolved
                here, so fall back to the same labelled placeholder. */}
            <small>
              {interfaceCopy(selected.resources?.length ? '插件方案' : '执行智能体')} ·{' '}
              {interfaceCopy(
                selected.resources?.length || selected.agentId
                  ? selected.resources?.length
                    ? '方案名称暂不可用'
                    : '智能体名称暂不可用'
                  : '未选择智能体'
              )}
            </small>
            {/* The desktop detail shows 访问权限 and the mobile banner shows 执行权限;
                the compact detail must not drop how the task may act. */}
            <small>{interfaceCopy(fromAutomationTaskWire(selected).permission)}</small>
            {/* The desktop detail names 来源; the compact detail must not drop
                how the task came to exist. */}
            <small>
              {interfaceCopy(
                {
                  manual: '手动创建',
                  conversation: '对话内创建',
                  agent_authored: '智能体创建'
                }[selected.source]
              )}
            </small>
            {/* The desktop detail and mobile manage sheet show a pinned model;
                the compact detail must not drop it. */}
            {selected.modelId && selected.modelId !== 'auto' && (
              <small>
                {interfaceCopy('模型')} · {selected.modelId}
              </small>
            )}
            {/* The desktop detail shows 完成后通知 and the mobile manage sheet
                repeats it; the compact detail must not drop whether the owner is
                notified. */}
            <small>
              {interfaceCopy('完成后通知')} ·{' '}
              {interfaceCopy(selected.notifyOnCompletion ? '已开启' : '已关闭')}
            </small>
            {selected.enabled && (
              // The list row and the desktop detail both surface the next
              // occurrence; the selected detail must not drop it.
              <small>
                {interfaceCopy('下次执行 ')}
                <span>{nextOccurrenceText(fromAutomationTaskWire(selected))}</span>
                {selected.schedule.kind === 'change' && selected.observation?.checkedAt && (
                  // A change task only says it is waiting on the source; the
                  // desktop detail dates the last check so the wait is not
                  // undated. The compact detail must keep that freshness.
                  <>
                    {' · '}
                    <time dateTime={selected.observation.checkedAt}>
                      {interfaceCopy('上次检查 {{v0}}', {
                        v0: occurrenceTime(selected.observation.checkedAt)
                      })}
                    </time>
                  </>
                )}
              </small>
            )}
            {/* The desktop detail and mobile list both date the last run; the
                compact detail must not drop when the task last executed. */}
            <small>
              {selected.lastRunAt ? (
                <time dateTime={selected.lastRunAt}>
                  {interfaceCopy('上次执行 {{time}}', { time: occurrenceTime(selected.lastRunAt) })}
                </time>
              ) : (
                interfaceCopy('尚未执行')
              )}
            </small>
            {/* The desktop detail and mobile settings both link the conversation
                that created the task; the compact detail must not drop it. */}
            {selected.creationSession && (
              <small>
                {interfaceCopy('来源会话')} ·{' '}
                <Link to={'/session/' + encodeURIComponent(selected.creationSession.id)}>
                  {selected.creationSession.title.trim() || interfaceCopy('未命名会话')}
                </Link>
              </small>
            )}
            {/* The desktop detail and mobile list both surface 创建于; the compact
                detail must not drop when the task was created. */}
            {selected.createdAt && (
              <small>
                <time dateTime={selected.createdAt}>
                  {interfaceCopy('创建于 {{time}}', { time: occurrenceTime(selected.createdAt) })}
                </time>
              </small>
            )}
            {/* The desktop detail surfaces 更新于 when the store bumps updatedAt;
                the compact detail must not drop when the task was last edited. */}
            {selected.updatedAt && selected.updatedAt !== selected.createdAt && (
              <small>
                <time dateTime={selected.updatedAt}>
                  {interfaceCopy('更新于 {{time}}', { time: occurrenceTime(selected.updatedAt) })}
                </time>
              </small>
            )}
            {/* The desktop detail and mobile manage sheet present the requirement
                so the Kee attention template boilerplate is stripped; the compact
                preview must show the same text, not the raw prompt. */}
            <p>{presentKeeTaskRequirement(selected.prompt)}</p>
          </div>
        ) : (
          <div className="compact-automation-list">
            {items.map((task) => (
              <ControlButton key={task.id} onClick={() => setSelectedId(task.id)}>
                <CalendarClock size={18} />
                <span>
                  <strong>{task.name}</strong>
                  <small>
                    {formatFrequency(fromAutomationTaskWire(task).frequency)} ·{' '}
                    {task.enabled ? interfaceCopy('已开启') : interfaceCopy('已暂停')}
                  </small>
                  {task.enabled && (
                    // The home panel and desktop table both surface the next
                    // occurrence; the compact row must not leave it out.
                    <small>{nextOccurrenceText(fromAutomationTaskWire(task))}</small>
                  )}
                </span>
              </ControlButton>
            ))}
          </div>
        )}
      </QueryMessage>
    </ResourceExplorer>
  );
}
