import { useMobileForm } from '@keeco/shared/hooks/useMobileForm';
import clock from '@keeco/shared/assets/mobile/automation/task/clock.svg';
import { Disclosure } from '@keeco/components/basic/Disclosure';
import { Check, Settings2, TriangleAlert } from 'lucide-react';
import { useLocation, useNavigate } from 'react-router-dom';
import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { optionalSurface } from '@keeco/shared/pluginUI/optionalSurface';
import { SessionExecutions, type ExecutionHooks } from '@keeco/shared/pluginUI/sessionExecutions';
import { Button, ContentState } from '@keeco/components/basic';
import { QueryState } from '@keeco/components/basic';
import { DocumentPreviewLink } from '@keeco/components/basic/DocumentPreviewLink';
import { formatScheduleCondition, type AutomationRunRecord } from './automationTaskModel';
import { executionTime, occurrenceTime, RunStatus } from './AutomationDirectory';
import { timezoneLabel } from './automationTimezones';
import { useAutomationUIHost } from './host';
import { MobileAutomationAction } from './MobileAutomation';
import './AutomationResult.css';

function elapsedTime(run: AutomationRunRecord) {
  if (!run.startedAt || !run.finishedAt) return;
  const ms = Date.parse(run.finishedAt) - Date.parse(run.startedAt);
  if (!Number.isFinite(ms) || ms < 0) return;
  if (ms < 1000) return interfaceCopy('{{value}} 毫秒', { value: ms });
  if (ms < 60000) return interfaceCopy('{{value}} 秒', { value: Math.round(ms / 100) / 10 });
  const seconds = Math.round(ms / 1000);
  return interfaceCopy('{{minutes}} 分 {{seconds}} 秒', {
    minutes: Math.floor(seconds / 60),
    seconds: seconds % 60
  });
}

export function AutomationRunDetail({
  run,
  agentName,
  taskPath
}: {
  run: AutomationRunRecord;
  agentName?: string;
  taskPath: string;
}) {
  useInterfaceLanguage();
  const mobile = useMobileForm();
  const location = useLocation();
  const navigate = useNavigate();
  const failed = run.status === 'failed';
  const sessionId = run.sessionId;
  const duration = mobile && elapsedTime(run);
  const hasResult = !!run.executionId && run.status === 'succeeded';
  const openSession =
    sessionId &&
    (() =>
      navigate('/session/' + encodeURIComponent(sessionId), {
        state: { sessionReturnTo: location.pathname + location.search }
      }));
  const sessionLabel = interfaceCopy(run.pendingInteraction ? '前往处理' : '打开会话');
  return (
    <article
      className={mobile ? 'automation-detail mobile-automation-result' : 'automation-detail'}
    >
      <header className="automation-detail-header">
        {mobile && <img src={clock} alt="" />}
        <h2>{run.automationName}</h2>
        {!mobile && (
          <div className="automation-detail-meta">
            {failed ? (
              <TriangleAlert size={16} aria-hidden />
            ) : run.status === 'succeeded' ? (
              <Check size={16} aria-hidden />
            ) : null}
            <RunStatus run={run} />
            <time dateTime={run.scheduledAt}>{occurrenceTime(run.scheduledAt)}</time>
          </div>
        )}
      </header>
      {mobile && (
        <dl className="automation-detail-fields">
          <div data-pending={run.pendingInteraction || undefined}>
            <dt>{interfaceCopy('状态')}</dt>
            <dd>
              <RunStatus run={run} />
            </dd>
          </div>
          <div>
            <dt>{interfaceCopy(run.startedAt ? '开始时间' : '计划时间')}</dt>
            <dd>
              <time dateTime={run.startedAt || run.scheduledAt}>
                {occurrenceTime(run.startedAt || run.scheduledAt)}
              </time>
            </dd>
          </div>
          {duration && (
            <div>
              <dt>{interfaceCopy('执行用时')}</dt>
              <dd>{duration}</dd>
            </div>
          )}
        </dl>
      )}
      {(!mobile || hasResult || failed || run.status === 'skipped' || !sessionId) && (
        <section className="automation-detail-section">
          <h3>{interfaceCopy(failed ? '失败原因' : mobile ? '结果' : '运行摘要')}</h3>
          {failed || run.status === 'skipped' ? (
            <p>{run.reason || interfaceCopy('本次运行未记录具体原因。')}</p>
          ) : null}
          {hasResult ? (
            <AutomationResult run={run} />
          ) : !failed && run.status !== 'skipped' && !sessionId ? (
            <p className="automation-muted">
              {interfaceCopy(
                run.status === 'succeeded'
                  ? '本次任务没有生成可展示的内容'
                  : '运行结束后可在这里查看结果。'
              )}
            </p>
          ) : null}
          {!mobile && openSession && (
            <Button variant="outlined" onClick={openSession}>
              {sessionLabel}
            </Button>
          )}
          {failed && (
            <Button
              variant="outlined"
              icon={<Settings2 size={15} />}
              onClick={() => navigate(taskPath)}
            >
              {interfaceCopy('查看任务设置')}
            </Button>
          )}
        </section>
      )}
      <dl className="automation-detail-fields">
        {run.agentId && (
          <div>
            <dt>{interfaceCopy('执行智能体')}</dt>
            <dd>{agentName || interfaceCopy('智能体名称暂不可用')}</dd>
          </div>
        )}
        {mobile && run.startedAt && run.startedAt !== run.scheduledAt && (
          <div>
            <dt>{interfaceCopy('计划时间')}</dt>
            <dd>
              <time dateTime={run.scheduledAt}>{occurrenceTime(run.scheduledAt)}</time>
            </dd>
          </div>
        )}
        <div>
          <dt>{interfaceCopy('执行时间')}</dt>
          <dd>{executionTime(run)}</dd>
        </div>
        {run.frequency && (
          <div>
            <dt>{interfaceCopy('触发条件')}</dt>
            <dd>{formatScheduleCondition(run.frequency)}</dd>
          </div>
        )}
        {run.frequency && run.frequency.kind !== 'change' && (
          // The task detail names 时区 for a timed task; the run detail must not
          // drop the zone the schedule fired in.
          <div>
            <dt>{interfaceCopy('时区')}</dt>
            <dd>{timezoneLabel(run.frequency.timezone)}</dd>
          </div>
        )}
      </dl>
      {mobile && openSession && (
        <MobileAutomationAction label={sessionLabel} onClick={openSession} />
      )}
    </article>
  );
}

type AutomationResultViewProps = { run: AutomationRunRecord };
export const AutomationResult = optionalSurface<ExecutionHooks, AutomationResultViewProps>(
  SessionExecutions,
  AutomationResultView
);

function AutomationResultView({
  provided: SessionExecutions,
  run
}: AutomationResultViewProps & { provided: ExecutionHooks }) {
  useInterfaceLanguage();
  const result = SessionExecutions.useAgentExecutionResult(run.executionId);
  return (
    <QueryState
      isLoading={result.isLoading}
      error={result.error}
      data={result.data}
      isEmpty={() => false}
      onRetry={() => void result.refetch()}
    >
      {(data) => {
        let payload: unknown = data.payload;
        if (typeof payload === 'string') {
          try {
            payload = JSON.parse(payload);
          } catch {
            /* Plain text result. */
          }
        }
        const text =
          payload && typeof payload === 'object' && !Array.isArray(payload)
            ? ['answer', 'output', 'content', 'text']
                .map((key) => (payload as Record<string, unknown>)[key])
                .find((value) => typeof value === 'string')
            : typeof payload === 'number' || typeof payload === 'boolean'
              ? String(payload)
              : payload;
        return (
          <div className="automation-result">
            {data.reports?.length ? (
              <ul className="automation-result-reports" aria-label={interfaceCopy('已保存的报告')}>
                {data.reports.map((report) => (
                  <li key={report.artifactId}>
                    <DocumentPreviewLink href={report.previewUrl} title={report.title} />
                    <a href={report.downloadUrl}>{interfaceCopy('下载报告')}</a>
                  </li>
                ))}
              </ul>
            ) : null}
            {typeof text === 'string' && text.trim() ? (
              <AutomationMessageText text={text} />
            ) : payload != null && typeof payload === 'object' ? (
              <Disclosure className="automation-result-original">
                <Disclosure.Summary>{interfaceCopy('查看原始结果')}</Disclosure.Summary>
                <pre>{JSON.stringify(payload, null, 2)}</pre>
              </Disclosure>
            ) : !data.reports?.length ? (
              <ContentState title={interfaceCopy('本次任务没有生成可展示的内容')} />
            ) : null}
          </div>
        );
      }}
    </QueryState>
  );
}

function AutomationMessageText({ text }: { text: string }) {
  const { MessageText } = useAutomationUIHost();
  return <MessageText text={text} />;
}
