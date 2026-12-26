import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { PrimaryActionButton } from '@keeco/components/basic';
import {
  Alert,
  App,
  Button,
  Card,
  Input,
  Popconfirm,
  Space,
  Tag,
  Typography
} from '@keeco/components/basic';
import { useMemo, useState } from 'react';
import {
  ApiError,
  type WorkflowHumanTaskView,
  type WorkflowNodeRunView,
  type WorkflowWaitSubscriptionView
} from '@keeco/shared/api';
import { optionalSurface } from '@keeco/shared/pluginUI/optionalSurface';
import { SessionExecutions, type ExecutionHooks } from '@keeco/shared/pluginUI/sessionExecutions';
import { formatFullDateTime } from '@keeco/shared/domain';
import {
  createEventSignalEvidence,
  createHumanTaskDecisionEvidence
} from '../model/workflowRuntimeActions';
import { buildWorkflowNodeRunDisplayLabels } from '../model/workflowExecutionPresentation';

const { Text } = Typography;

export function runtimeActionErrorMessage(error: unknown): string {
  if (error instanceof ApiError) {
    if (error.status === 401) return '本次操作未获授权，请检查访问权限后重试';
    if (error.status === 403) return '你没有权限处理这项任务';
    if (error.status === 404) return '这项待办已不存在，请刷新执行详情';
    if (error.status === 409) return '这项待办的状态已经变化，请刷新后查看最新结果';
    if (error.status === 400 || error.status === 422) return '提交内容未通过校验，请刷新待办后重试';
    if (error.status >= 500) return '服务暂时无法处理这项任务，请稍后重试';
  }
  if (error instanceof Error && error.message.trim()) {
    if (/[\u4e00-\u9fff]/u.test(error.message)) return error.message;
    return interfaceCopy('操作未完成，请稍后重试');
  }
  return interfaceCopy('操作未完成，请稍后重试');
}

function hasPassed(value: string): boolean {
  const timestamp = Date.parse(value);
  return Number.isFinite(timestamp) && timestamp <= Date.now();
}

function hasNotArrived(value: string): boolean {
  const timestamp = Date.parse(value);
  return Number.isFinite(timestamp) && timestamp > Date.now();
}

/**
 * Question waits ride the event-wait slot with a kind-tagged subscription key
 * (…:question). They surface an answer input instead of a raw signal button —
 * the answer endpoint stores the {"answer":…} envelope and signals with its
 * DataRef, so the resumed node publishes the answer as its output.
 */
function isQuestionWait(wait: WorkflowWaitSubscriptionView): boolean {
  return (
    wait.requiresAnswer === true ||
    (wait.kind === 'event' &&
      typeof wait.subscriptionKey === 'string' &&
      wait.subscriptionKey.endsWith(':question'))
  );
}

interface WorkflowPendingActionsProps {
  executionId: string;
  nodeRuns: readonly WorkflowNodeRunView[];
  waits: readonly WorkflowWaitSubscriptionView[];
  humanTasks: readonly WorkflowHumanTaskView[];
  readOnly?: boolean;
  onActionSettled?: () => void | Promise<unknown>;
}

/**
 * Runtime waits are part of authoring feedback, not a separate administration
 * concern. Keep the same evidence-backed actions reusable in both trial runs
 * and the long-form execution inspector.
 */
type WorkflowPendingActionsViewProps = WorkflowPendingActionsProps;
export const WorkflowPendingActions = optionalSurface<
  ExecutionHooks,
  WorkflowPendingActionsViewProps
>(SessionExecutions, WorkflowPendingActionsView);

function WorkflowPendingActionsView({
  provided: SessionExecutions,
  executionId,
  nodeRuns,
  waits,
  humanTasks,
  readOnly = false,
  onActionSettled
}: WorkflowPendingActionsViewProps & { provided: ExecutionHooks }) {
  const interfaceLanguage = useInterfaceLanguage();
  void interfaceLanguage;
  const { message } = App.useApp();
  const signalMutation = SessionExecutions.useSignalRuntimeExecution();
  const decisionMutation = SessionExecutions.useDecideRuntimeHumanTask();
  const answerMutation = SessionExecutions.useAnswerRuntimeWorkflowQuestion();
  const [answerDrafts, setAnswerDrafts] = useState<Record<string, string>>({});
  const [actionError, setActionError] = useState('');
  const pendingWaits = waits.filter((item) => item.status === 'pending');
  const pendingHumanTasks = humanTasks.filter((item) => item.status === 'pending');
  const actionableCount =
    pendingHumanTasks.length + pendingWaits.filter((wait) => wait.kind !== 'timer').length;
  const nodeLabels = useMemo(() => buildWorkflowNodeRunDisplayLabels(nodeRuns), [nodeRuns]);

  if (pendingWaits.length === 0 && pendingHumanTasks.length === 0) return null;

  const signalEvent = async (wait: WorkflowWaitSubscriptionView) => {
    if (readOnly) return;
    setActionError('');
    if (!wait.subscriptionKey) {
      message.warning('事件等待信息不完整，请刷新执行详情后重试');
      return;
    }
    try {
      const evidence = await createEventSignalEvidence({
        ...wait,
        subscriptionKey: wait.subscriptionKey
      });
      await signalMutation.mutateAsync({
        executionId,
        body: {
          waitSubscriptionId: wait.id,
          signalKey: evidence.key,
          signalDigest: evidence.digest,
          expectedVersion: wait.version
        }
      });
      await onActionSettled?.();
      message.success('事件已发送，工作流将继续运行');
    } catch (error) {
      setActionError(runtimeActionErrorMessage(error));
      throw error;
    }
  };

  const decideHumanTask = async (task: WorkflowHumanTaskView, approved: boolean) => {
    if (readOnly) return;
    setActionError('');
    try {
      const evidence = await createHumanTaskDecisionEvidence(task, approved);
      await decisionMutation.mutateAsync({
        humanTaskId: task.id,
        body: {
          approved,
          decisionKey: evidence.key,
          decisionDigest: evidence.digest,
          expectedVersion: task.version
        }
      });
      await onActionSettled?.();
      message.success(approved ? '已提交通过决定' : '已提交拒绝决定');
    } catch (error) {
      setActionError(runtimeActionErrorMessage(error));
      throw error;
    }
  };

  const answerQuestion = async (wait: WorkflowWaitSubscriptionView) => {
    if (readOnly) return;
    setActionError('');
    const answer = (answerDrafts[wait.id] ?? '').trim();
    if (!answer) {
      message.warning('请先填写回答内容');
      return;
    }
    try {
      await answerMutation.mutateAsync({
        executionId,
        body: {
          waitSubscriptionId: wait.id,
          answer,
          expectedVersion: wait.version
        }
      });
      await onActionSettled?.();
      message.success('回答已提交，工作流将继续运行');
    } catch (error) {
      setActionError(runtimeActionErrorMessage(error));
    }
  };

  return (
    <Card
      size="small"
      title={
        <Space size={8}>
          <span>{interfaceCopy(actionableCount ? '待你处理' : '等待中')}</span>
          {actionableCount > 0 && (
            <Tag color="warning">
              {actionableCount} {interfaceCopy(' 项')}
            </Tag>
          )}
        </Space>
      }
    >
      {actionError ? (
        <Alert
          type="error"
          role="alert"
          showIcon
          title={actionError}
          style={{ marginBottom: 12 }}
        />
      ) : null}
      <Space orientation="vertical" size={10} style={{ width: '100%' }}>
        {pendingWaits.map((wait) => {
          const isTimer = wait.kind === 'timer';
          const isQuestion = isQuestionWait(wait);
          const expired = hasPassed(wait.deadline);
          const tooEarly = hasNotArrived(wait.notBefore);
          const signalling =
            signalMutation.isPending &&
            signalMutation.variables?.body.waitSubscriptionId === wait.id;
          const answering =
            answerMutation.isPending &&
            answerMutation.variables?.body.waitSubscriptionId === wait.id;
          const nodeName =
            nodeLabels.byRunId.get(wait.nodeRunId) ??
            (isTimer ? '定时等待' : isQuestion ? '人机问答' : '事件等待');
          return (
            <div
              key={wait.id}
              style={{
                display: 'flex',
                flexWrap: 'wrap',
                alignItems: 'center',
                justifyContent: 'space-between',
                gap: 12,
                paddingBlock: 4
              }}
            >
              <Space orientation="vertical" size={3} style={{ minWidth: 0 }}>
                <Space size={[6, 6]} wrap>
                  <Text strong>{nodeName}</Text>
                  {wait.subscriptionKey && !isQuestion ? (
                    <Text type="secondary">{wait.subscriptionKey}</Text>
                  ) : null}
                </Space>
                {isQuestion && wait.question ? (
                  <p style={{ margin: 0, whiteSpace: 'pre-wrap' }}>{wait.question}</p>
                ) : null}
                {isQuestion && wait.options?.length ? (
                  <Text type="secondary">
                    {interfaceCopy('可选回答：')}
                    {wait.options.join('、')}
                  </Text>
                ) : null}
                <Text type="secondary">
                  {isTimer
                    ? interfaceCopy('预计于 {{v0}} 自动继续', {
                        v0: formatFullDateTime(wait.notBefore)
                      })
                    : interfaceCopy('截止时间 {{v0}}', { v0: formatFullDateTime(wait.deadline) })}
                </Text>
              </Space>
              {readOnly ? (
                <Text type="secondary">{interfaceCopy('当前会话只读')}</Text>
              ) : isTimer ? (
                <Tag color={expired ? 'default' : 'processing'}>
                  {expired ? interfaceCopy('等待状态即将刷新') : interfaceCopy('到时自动继续')}
                </Tag>
              ) : isQuestion ? (
                expired || tooEarly ? (
                  <Button disabled>
                    {expired
                      ? interfaceCopy('问答已超时')
                      : interfaceCopy('可于 {{v0}} 回答', {
                          v0: formatFullDateTime(wait.notBefore)
                        })}
                  </Button>
                ) : (
                  <Space wrap>
                    <Input
                      aria-label={interfaceCopy('问答回答')}
                      placeholder={interfaceCopy('输入回答内容')}
                      maxLength={8192}
                      value={answerDrafts[wait.id] ?? ''}
                      onChange={({ target: { value } }) =>
                        setAnswerDrafts((current) => ({ ...current, [wait.id]: value }))
                      }
                      style={{ width: 260, maxWidth: '100%' }}
                      onPressEnter={() => answerQuestion(wait)}
                    />
                    <PrimaryActionButton loading={answering} onClick={() => answerQuestion(wait)}>
                      {interfaceCopy('提交回答')}
                    </PrimaryActionButton>
                  </Space>
                )
              ) : expired || tooEarly ? (
                <Button disabled>
                  {expired
                    ? interfaceCopy('等待已过期')
                    : interfaceCopy('可于 {{v0}} 发送', { v0: formatFullDateTime(wait.notBefore) })}
                </Button>
              ) : !wait.subscriptionKey ? (
                <Space orientation="vertical" size={4} align="end">
                  <Text type="warning">
                    {interfaceCopy('事件等待信息不完整，请刷新执行详情后重试')}
                  </Text>
                  <PrimaryActionButton disabled>
                    {interfaceCopy('发送事件并继续')}
                  </PrimaryActionButton>
                </Space>
              ) : (
                <Popconfirm
                  title={interfaceCopy('发送事件并继续？')}
                  description={interfaceCopy(
                    '工作流将从这个节点恢复，后续步骤可能调用模型或外部能力。'
                  )}
                  okText={interfaceCopy('确认发送')}
                  cancelText={interfaceCopy('暂不发送')}
                  onConfirm={() => signalEvent(wait)}
                >
                  <PrimaryActionButton loading={signalling} disabled={!wait.subscriptionKey}>
                    {interfaceCopy('发送事件并继续')}
                  </PrimaryActionButton>
                </Popconfirm>
              )}
            </div>
          );
        })}

        {pendingHumanTasks.map((task) => {
          const expired = hasPassed(task.deadline);
          const deciding =
            decisionMutation.isPending && decisionMutation.variables?.humanTaskId === task.id;
          const nodeName = task.displayName || nodeLabels.byRunId.get(task.nodeRunId) || '人工审批';
          return (
            <div
              key={task.id}
              style={{
                display: 'flex',
                flexWrap: 'wrap',
                alignItems: 'center',
                justifyContent: 'space-between',
                gap: 12,
                paddingBlock: 4
              }}
            >
              <Space orientation="vertical" size={3} style={{ minWidth: 0 }}>
                <Space size={[6, 6]} wrap>
                  <Text strong>{nodeName}</Text>
                  <Text type="secondary">
                    {task.approvalMode === 'all'
                      ? interfaceCopy('全部审批人同意后继续')
                      : interfaceCopy('任一审批人决定')}
                  </Text>
                </Space>
                <Text type="secondary">
                  {interfaceCopy('请于 ')}
                  {formatFullDateTime(task.deadline)}
                  {interfaceCopy(' 前完成决定')}
                </Text>
              </Space>
              {readOnly ? (
                <Text type="secondary">{interfaceCopy('当前会话只读')}</Text>
              ) : expired ? (
                <Button disabled>{interfaceCopy('审批已过期')}</Button>
              ) : (
                <Space wrap>
                  <Text type="secondary">{interfaceCopy('仅本次执行的此步骤')}</Text>
                  <Popconfirm
                    title={interfaceCopy('拒绝这次执行？')}
                    description={interfaceCopy('工作流会按这个节点的拒绝处理规则继续或结束。')}
                    okText={interfaceCopy('确认拒绝')}
                    cancelText={interfaceCopy('取消')}
                    okButtonProps={{ danger: true }}
                    onConfirm={() => decideHumanTask(task, false)}
                  >
                    <Button
                      type="text"
                      aria-label={interfaceCopy('拒绝')}
                      danger
                      loading={deciding}
                    >
                      {interfaceCopy('拒绝')}
                    </Button>
                  </Popconfirm>
                  <Popconfirm
                    title={interfaceCopy('通过并继续执行？')}
                    description={interfaceCopy('工作流将从这个审批节点继续运行。')}
                    okText={interfaceCopy('确认通过')}
                    cancelText={interfaceCopy('取消')}
                    onConfirm={() => decideHumanTask(task, true)}
                  >
                    <PrimaryActionButton aria-label={interfaceCopy('通过')} loading={deciding}>
                      {interfaceCopy('通过')}
                    </PrimaryActionButton>
                  </Popconfirm>
                </Space>
              )}
            </div>
          );
        })}
      </Space>
    </Card>
  );
}
