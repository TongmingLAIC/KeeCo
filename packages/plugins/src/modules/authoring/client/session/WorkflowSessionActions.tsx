import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { Disclosure } from '@keeco/components/basic/Disclosure';
import { Button as ControlButton } from '@keeco/components/basic/Controls';
import { useEffect } from 'react';
import { optionalSurface } from '@keeco/shared/pluginUI/optionalSurface';
import { SessionExecutions, type ExecutionHooks } from '@keeco/shared/pluginUI/sessionExecutions';
import { WorkflowPendingActions } from '@keeco/plugins/authoring/client/agentWorkflow/components/WorkflowPendingActions';
import {
  buildWorkflowNodeRunDisplayLabels,
  workflowExecutionStatusPresentation,
  workflowFailurePresentation,
  workflowNodeRuntimePresentation
} from '@keeco/plugins/authoring/client/agentWorkflow/model/workflowExecutionPresentation';
import type { SessionItemView } from '@keeco/contracts';

const terminalStatuses = new Set(['succeeded', 'failed', 'cancelled', 'dead_letter']);

/** References are emitted by the workflow projection, never derived from display text. */
export function workflowExecutionOf(
  items: SessionItemView[],
  sessionId?: string
): string | undefined {
  for (const item of items) {
    if (item.sessionId !== sessionId) continue;
    const payload = item.payload as { workflowExecutionId?: unknown } | null;
    if (typeof payload?.workflowExecutionId === 'string') return payload.workflowExecutionId;
  }
  return undefined;
}

type WorkflowSessionActionsViewProps = {
  sessionId: string;
  executionId: string;
  readOnly: boolean;
  onSettled: () => Promise<unknown>;
};
const WorkflowSessionActions = optionalSurface<ExecutionHooks, WorkflowSessionActionsViewProps>(
  SessionExecutions,
  WorkflowSessionActionsView
);

function WorkflowSessionActionsView({
  provided: SessionExecutions,
  sessionId,
  executionId,
  readOnly,
  onSettled
}: WorkflowSessionActionsViewProps & { provided: ExecutionHooks }) {
  const interfaceLanguage = useInterfaceLanguage();
  void interfaceLanguage;
  const execution = SessionExecutions.useRuntimeExecution(executionId, {
    refetchInterval: (query) =>
      terminalStatuses.has(query.state.data?.status ?? '') ? false : 2000
  });
  // A fork/import may carry an old reference. Never offer its parent's actions.
  const ownsExecution = execution.data?.sessionId === sessionId;
  const terminal = terminalStatuses.has(execution.data?.status ?? '');
  const observation = SessionExecutions.useRuntimeExecutionObservation(executionId, {
    enabled: ownsExecution,
    refetchInterval: terminal ? false : 3000
  });
  const { refetch } = observation;
  useEffect(() => {
    if (ownsExecution && terminal) void refetch();
  }, [ownsExecution, terminal, refetch]);
  const refresh = async () => {
    await Promise.all([execution.refetch(), observation.refetch(), onSettled()]);
  };
  if (execution.isError || (ownsExecution && observation.isError))
    return (
      <StatusNotice as="div" tone="error" role="alert" className="sess-notice">
        {interfaceCopy('工作流状态读取失败。')}
        <ControlButton
          htmlType="button"
          className="sess-chip-button"
          onClick={() => void refresh()}
        >
          {interfaceCopy('重试')}
        </ControlButton>
      </StatusNotice>
    );
  if (!ownsExecution || !observation.data) return null;
  const data = observation.data;
  const answered = data.waits.filter(
    (wait) => wait.requiresAnswer && typeof wait.answer === 'string'
  );
  const nodeLabels = buildWorkflowNodeRunDisplayLabels(data.nodeRuns);
  const approvalStatuses: Record<string, string> = {
    approved: '已通过',
    rejected: '已拒绝',
    timed_out: '已超时',
    cancelled: '已取消'
  };
  const approvals = data.humanTasks.filter(
    (task) => approvalStatuses[task.status] || (task.status === 'pending' && task.decisionCount > 0)
  );
  return (
    <section aria-label={interfaceCopy('工作流待办')} style={{ marginBlock: 12 }}>
      {data.nodeRuns.length ? (
        <Disclosure className="sess-notice">
          <Disclosure.Summary>
            {interfaceCopy('工作流步骤 · ')}
            {data.nodeRuns.length}
            {interfaceCopy(' 项记录')}
          </Disclosure.Summary>
          <ol aria-label={interfaceCopy('已记录的工作流步骤')}>
            {data.nodeRuns.map((node) => {
              const latency = (() => {
                if (!node.startedAt || !node.completedAt) return undefined;
                const started = Date.parse(node.startedAt);
                const completed = Date.parse(node.completedAt);
                if (!Number.isFinite(started) || !Number.isFinite(completed) || completed < started)
                  return undefined;
                const millis = completed - started;
                if (millis < 1_000) return `${Math.round(millis)}ms`;
                const seconds = millis / 1_000;
                return seconds < 60 ? `${seconds.toFixed(1)}s` : `${(seconds / 60).toFixed(1)}m`;
              })();
              const failureCode = node.failureCode?.trim() || node.childFailureCode?.trim();
              // The scheduler increments zero-based iterations on loop continuation;
              // the observability page shows this loop evidence, so must the step list.
              const iteration =
                typeof node.iteration === 'number' && node.iteration >= 1
                  ? node.iteration + 1
                  : undefined;
              return (
                <li key={node.id}>
                  {nodeLabels.byRunId.get(node.id)}：
                  {workflowNodeRuntimePresentation(node.status).label}
                  {iteration ? interfaceCopy('（第 {{v0}} 轮）', { v0: iteration }) : ''}
                  {node.attemptNumber > 1
                    ? interfaceCopy('（第 {{v0}} 次尝试）', { v0: node.attemptNumber })
                    : ''}
                  {latency && (
                    <span>
                      {' · '}
                      {latency}
                    </span>
                  )}
                  {failureCode && (
                    // The observability page names the failure and shows each
                    // node's latency; the session step list must not drop them.
                    <span>
                      {' · '}
                      {workflowFailurePresentation(failureCode).title}
                    </span>
                  )}
                </li>
              );
            })}
          </ol>
        </Disclosure>
      ) : null}
      {!terminal ? (
        <WorkflowPendingActions
          executionId={executionId}
          nodeRuns={data.nodeRuns}
          waits={data.waits}
          humanTasks={data.humanTasks}
          readOnly={readOnly}
          onActionSettled={refresh}
        />
      ) : null}
      {answered.map((wait) => (
        <div key={wait.id} className="sess-notice">
          {wait.question ? <p>{wait.question}</p> : null}
          <p>
            {interfaceCopy('已回答：')}
            {wait.answer}
          </p>
        </div>
      ))}
      {approvals.map((task) => (
        <div key={task.id} className="sess-notice">
          <p>
            {task.displayName ||
              nodeLabels.byRunId.get(task.nodeRunId) ||
              interfaceCopy('人工审批')}
            ：{approvalStatuses[task.status] ?? interfaceCopy('等待其他审批人')}
          </p>
          {task.decisionCount > 0 ? (
            <p>
              {interfaceCopy('已提交 ')}
              {task.decisionCount}
              {interfaceCopy(' 项决定')}
            </p>
          ) : null}
        </div>
      ))}
      {terminal && execution.data?.status !== 'succeeded' ? (
        <StatusNotice as="p" tone="info" role="status" className="sess-notice">
          {execution.data?.status === 'failed' &&
          data.humanTasks.some((task) => task.status === 'rejected')
            ? interfaceCopy('审批已拒绝，工作流已停止')
            : interfaceCopy('工作流{{v0}}', {
                v0: workflowExecutionStatusPresentation(
                  execution.data?.status ?? '',
                  execution.data?.attention
                ).label
              })}
        </StatusNotice>
      ) : null}
    </section>
  );
}
export default WorkflowSessionActions;
