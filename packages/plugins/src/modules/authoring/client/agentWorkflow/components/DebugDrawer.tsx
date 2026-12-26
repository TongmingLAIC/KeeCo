import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { ConfirmActionButton } from '@keeco/components/basic/ConfirmActionButton';
import { App, Button, Disclosure, Drawer, Typography } from '@keeco/components/basic';
import { Bot, Trash2, UserRound, X } from 'lucide-react';
import { Fragment, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { Link } from 'react-router-dom';
import {
  workflowDebugPlatformCopy,
  workflowDebugPlatformFailure,
  type DebugPlatformStatus
} from './debugPlatformStatus';
import { workflowFailureText } from '../model/workflowParseFailure';
import {
  ApiError,
  apiProblemCode,
  createClientCorrelationToken,
  type WorkflowExecutionStatus
} from '@keeco/shared/api';
import {
  type TriggerWorkflowDebugRuntimeExecutionRequest,
  type WorkflowAuthoringSnapshot,
  type WorkflowDebugExecutionAdmission,
  type WorkflowDebugRuntimeRevision
} from '@keeco/shared/api/types/workflow';
import type {
  NamedSchema,
  ScalarValue,
  ValueSchema,
  WorkflowNodeSpec
} from '@keeco/contracts/graph-definition';
import { optionalSurface } from '@keeco/shared/pluginUI/optionalSurface';
import { SessionExecutions, type ExecutionHooks } from '@keeco/shared/pluginUI/sessionExecutions';
import {
  useCompileWorkflowDebugRuntimeRevision,
  useTriggerWorkflowDebugRuntimeExecution
} from '@keeco/plugins/authoring/client/hooks/agentLifecycle';
import { AgentInputComposer } from '@keeco/components/advanced';
import {
  buildWorkflowNodeDisplayLabels,
  buildWorkflowRuntimeSnapshot,
  buildWorkflowNodeRunDisplayLabels,
  workflowFailurePresentation,
  workflowNodeRuntimePresentation,
  type WorkflowRuntimeSnapshot
} from '../model/workflowExecutionPresentation';
import { WorkflowDebugPage, workflowDebugTraceHref } from './WorkflowDebugPage';
import {
  buildWorkflowDebugConversationPayload,
  resolveWorkflowDebugConversationContract,
  workflowDebugConversationAnswer
} from '../model/workflowDebugConversation';
import { WorkflowPendingActions } from './WorkflowPendingActions';

const { Text } = Typography;

interface DebugDrawerProps {
  open: boolean;
  presentation?: 'drawer' | 'panel' | 'page';
  workflowName?: string;
  workflowId: string;
  resumeExecutionId?: string;
  onExecutionChange?: (executionId: string | undefined) => void;
  /** Increments for behavior changes; layout-only edits may keep the same compiled revision. */
  authoringRevision?: number;
  nodes: WorkflowNodeSpec[];
  entryNodeId?: string;
  schemas?: NamedSchema[];
  pending?: boolean;
  onClose: () => void;
  onBack?: () => void;
  onLocateNode?: (nodeId: string) => void;
  onOptimize?: (summary: string) => void;
  onCreateSnapshot: () => Promise<
    WorkflowAuthoringSnapshot & { candidateId?: string; draftVersion?: number }
  >;
  onRuntimeSnapshotChange?: (snapshot: WorkflowRuntimeSnapshot | undefined) => void;
}

interface DebugInputContract {
  schema: ValueSchema;
}

interface DebugConversationTurn {
  id: string;
  role: 'user' | 'agent';
  content: string;
  status?: 'running' | 'waiting' | 'succeeded' | 'failed';
  platformStatus?: DebugPlatformStatus;
}

type DebugStage = 'idle' | 'saving' | 'compiling' | 'starting' | 'polling' | 'result' | 'done';

class WorkflowDebugStageError extends Error {
  constructor(
    readonly cause: unknown,
    readonly stage: DebugStage
  ) {
    super(cause instanceof Error ? cause.message : 'Workflow debug request failed');
    this.name = 'WorkflowDebugStageError';
  }
}

const EMPTY_SCHEMAS: NamedSchema[] = [];
const WORKFLOW_DEBUG_CONTRACT_VERSION = 'terminal-answer-v2';
const TERMINAL_EXECUTION_STATUSES = new Set<WorkflowExecutionStatus>([
  'succeeded',
  'failed',
  'cancelled',
  'dead_letter'
]);
const PAUSED_EXECUTION_STATUSES = new Set<WorkflowExecutionStatus>(['waiting', 'suspended']);

function workflowDebugRefetchInterval(status: WorkflowExecutionStatus | undefined): false | number {
  if (status && TERMINAL_EXECUTION_STATUSES.has(status)) return false;
  // A human approval is an intentional suspension, not a long-running model
  // request. Keep observing it so a decision can resume the execution, but do
  // not hammer the execution APIs once per second.
  if (status && PAUSED_EXECUTION_STATUSES.has(status)) return 5_000;
  return 1_000;
}

function DebugSurface({
  presentation,
  open,
  drawerSize,
  toolbar,
  footer,
  onClose,
  children
}: {
  presentation: NonNullable<DebugDrawerProps['presentation']>;
  open: boolean;
  drawerSize: 'standard';
  toolbar?: ReactNode;
  footer: ReactNode;
  onClose: () => void;
  children: ReactNode;
}) {
  const interfaceLanguage = useInterfaceLanguage();
  void interfaceLanguage;
  if (presentation === 'panel') {
    if (!open) return null;
    return (
      <aside className="agent-workbench-debug-panel" aria-label={interfaceCopy('调试对话')}>
        <header className="agent-workbench-debug-panel-heading">
          <strong>{interfaceCopy('调试对话')}</strong>
          <div className="agent-workbench-debug-panel-actions">
            {toolbar}
            <Button
              type="text"
              size="small"
              icon={<X size={16} aria-hidden />}
              aria-label={interfaceCopy('关闭调试对话')}
              onClick={onClose}
            />
          </div>
        </header>
        <div className="agent-workbench-debug-panel-body">{children}</div>
        <footer className="agent-workbench-debug-panel-footer">{footer}</footer>
      </aside>
    );
  }

  return (
    <Drawer
      open={open}
      onClose={onClose}
      overlaySize={drawerSize}
      title={interfaceCopy('调试对话')}
      extra={toolbar}
      className="agent-workbench-debug-drawer"
      footer={footer}
    >
      {children}
    </Drawer>
  );
}

type DebugDrawerViewProps = DebugDrawerProps;
export const DebugDrawer = optionalSurface<ExecutionHooks, DebugDrawerViewProps>(
  SessionExecutions,
  DebugDrawerView
);

function DebugDrawerView({
  provided: SessionExecutions,
  open,
  presentation = 'drawer',
  workflowId,
  resumeExecutionId,
  onExecutionChange,
  authoringRevision,
  nodes,
  entryNodeId,
  schemas = EMPTY_SCHEMAS,
  pending,
  onClose,
  onBack,
  onLocateNode,
  onOptimize,
  workflowName,
  onCreateSnapshot,
  onRuntimeSnapshotChange
}: DebugDrawerViewProps & { provided: ExecutionHooks }) {
  const interfaceLanguage = useInterfaceLanguage();
  void interfaceLanguage;
  const { message } = App.useApp();

  const sessionWorkflowIdRef = useRef(workflowId);
  const launchInFlightRef = useRef(false);
  const pendingConversationTurnRef = useRef<string | undefined>(undefined);
  const terminalObservationSyncRef = useRef<string | undefined>(undefined);
  const conversationEndRef = useRef<HTMLSpanElement | null>(null);
  const [revision, setRevision] = useState<
    WorkflowDebugRuntimeRevision & { draftVersion?: number }
  >();
  const [compiledAuthoringRevision, setCompiledAuthoringRevision] = useState<number>();
  const [compiledNodesKey, setCompiledNodesKey] = useState<string>();
  const [execution, setExecution] = useState<
    Pick<WorkflowDebugExecutionAdmission, 'executionId'> | undefined
  >(resumeExecutionId ? { executionId: resumeExecutionId } : undefined);
  const [restoredExecution, setRestoredExecution] = useState(Boolean(resumeExecutionId));
  const restoredInitialized = useRef<string | undefined>(undefined);
  const [executionNodes, setExecutionNodes] = useState<WorkflowNodeSpec[]>();
  const [stage, setStage] = useState<DebugStage>('idle');
  const [conversationInput, setConversationInput] = useState('');
  const [launchError, setLaunchError] = useState<string>();
  const [submittedInput, setSubmittedInput] = useState('');
  const [conversationTurns, setConversationTurns] = useState<DebugConversationTurn[]>([]);

  const inputContract = useMemo(
    () => resolveDebugInputContract(nodes, schemas, entryNodeId),
    [entryNodeId, nodes, schemas]
  );
  const conversationContract = useMemo(
    () => resolveWorkflowDebugConversationContract(inputContract?.schema),
    [inputContract?.schema]
  );
  // A debug conversation is an input experience, not a model plugin.
  // Plugin-only workflows (for example UCP/DAP authorization) still
  // consume Request.question and must be testable without adding a ModelCall
  // merely to unlock the composer.
  const conversationAvailable = Boolean(conversationContract);
  const basePayload = useMemo(
    () => (inputContract ? defaultSchemaValue(inputContract.schema, true) : {}),
    [inputContract]
  );
  const nodesKey = useMemo(
    () => `${WORKFLOW_DEBUG_CONTRACT_VERSION}:${JSON.stringify(nodes)}`,
    [nodes]
  );

  const compileRevision = useCompileWorkflowDebugRuntimeRevision();
  const triggerExecution = useTriggerWorkflowDebugRuntimeExecution();
  const cancelExecution = SessionExecutions.useCancelRuntimeExecution();
  const runtimeExecutionQuery = SessionExecutions.useRuntimeExecution(execution?.executionId, {
    refetchInterval: (query) => {
      const status = query.state.data?.status;
      return workflowDebugRefetchInterval(status);
    }
  });
  const runtimeExecution = runtimeExecutionQuery.data;
  const restoredScopeMatches =
    !restoredExecution ||
    (runtimeExecution?.workflowId === workflowId && runtimeExecution.runtimeAuthority === 'debug');
  const restoredScopeMismatch =
    restoredExecution && Boolean(runtimeExecution) && !restoredScopeMatches;
  const executionStatus = restoredScopeMatches ? runtimeExecution?.status : undefined;
  const executionResultQuery = SessionExecutions.useRuntimeExecutionResult(execution?.executionId, {
    enabled: restoredScopeMatches && executionStatus === 'succeeded',
    // A terminal execution can become visible before its result transaction
    // commits. Retry only the bounded, expected consistency window.
    retry: (failureCount, error) =>
      (error instanceof ApiError
        ? apiProblemCode(error) === 'workflow_execution_result_pending'
        : false) && failureCount < 4,
    retryDelay: (attempt) => Math.min(250 * 2 ** attempt, 2_000)
  });
  const executionResult = executionResultQuery.data;
  const executionObservationQuery = SessionExecutions.useRuntimeExecutionObservation(
    restoredScopeMatches ? execution?.executionId : undefined,
    {
      refetchInterval: workflowDebugRefetchInterval(executionStatus)
    }
  );
  const executionObservation = executionObservationQuery.data;
  const observedNodeLabels = useMemo(
    () => buildWorkflowNodeRunDisplayLabels(executionObservation?.nodeRuns ?? []).byRunId,
    [executionObservation?.nodeRuns]
  );
  const hasPendingRuntimeActions = Boolean(
    executionObservation?.waits.some(({ status }) => status === 'pending') ||
    executionObservation?.humanTasks.some(({ status }) => status === 'pending')
  );
  const runtimeNodes = executionNodes ?? nodes;
  const runtimeSnapshot = useMemo(
    () =>
      !restoredExecution && execution && executionObservation
        ? buildWorkflowRuntimeSnapshot({
            executionId: execution.executionId,
            executionStatus,
            nodeIds: runtimeNodes.map(({ id }) => id),
            nodeRuns: executionObservation.nodeRuns,
            tokens: executionObservation.tokens ?? [],
            overlay: executionObservation.overlay ?? [],
            nodeIO: executionObservation.nodeIO ?? [],
            outputs: executionResult?.outputs ?? []
          })
        : undefined,
    [
      restoredExecution,
      execution,
      executionObservation,
      executionResult,
      executionStatus,
      runtimeNodes
    ]
  );
  const executionActive = Boolean(
    execution &&
    !restoredScopeMismatch &&
    (!executionStatus || !TERMINAL_EXECUTION_STATUSES.has(executionStatus))
  );
  const busy =
    Boolean(pending) ||
    compileRevision.isPending ||
    triggerExecution.isPending ||
    stage === 'saving' ||
    stage === 'compiling' ||
    stage === 'starting';
  const canReuseDebugRevision = Boolean(
    revision &&
    debugRevisionIsReusable(revision) &&
    compiledAuthoringRevision === authoringRevision &&
    compiledNodesKey === nodesKey
  );

  useEffect(() => {
    onRuntimeSnapshotChange?.(runtimeSnapshot);
  }, [onRuntimeSnapshotChange, runtimeSnapshot]);

  useEffect(() => {
    if (
      !restoredExecution ||
      !restoredScopeMatches ||
      !execution ||
      restoredInitialized.current === execution.executionId
    )
      return;
    restoredInitialized.current = execution.executionId;
    const turnId = `restored:${execution.executionId}`;
    pendingConversationTurnRef.current = turnId;
    setConversationTurns([{ id: turnId, role: 'agent', content: '', status: 'running' }]);
  }, [restoredExecution, restoredScopeMatches, execution]);

  useEffect(() => {
    const executionId = execution?.executionId;
    if (!executionId || !executionStatus || !TERMINAL_EXECUTION_STATUSES.has(executionStatus)) {
      return;
    }
    // The execution query can observe the terminal transition just before the
    // independently polled observation query. Fetch one terminal observation
    // explicitly so the canvas does not retain a running join or an unrun End
    // node after the final answer has already been rendered.
    const synchronizationKey = `${executionId}:${executionStatus}:${runtimeExecution?.version ?? 0}`;
    if (terminalObservationSyncRef.current === synchronizationKey) return;
    terminalObservationSyncRef.current = synchronizationKey;
    void executionObservationQuery.refetch();
  }, [
    execution?.executionId,
    executionObservationQuery.refetch,
    executionStatus,
    runtimeExecution?.version
  ]);

  useEffect(() => {
    const turnId = pendingConversationTurnRef.current;
    if (!turnId || !execution || !executionStatus) return;

    if (executionStatus === 'succeeded') {
      setStage('result');
      if (
        executionResultQuery.isLoading ||
        (executionResultQuery.isFetching && !executionResult) ||
        (!executionResult && !executionResultQuery.isError)
      ) {
        return;
      }
      const answer = executionResult
        ? workflowDebugConversationAnswer(executionResult.outputs)
        : undefined;
      const platformStatus: DebugPlatformStatus | undefined = answer
        ? undefined
        : executionResultQuery.isError
          ? workflowDebugPlatformFailure(executionResultQuery.error, 'result')
          : { method: 'runtime.executions.result', status: 'non_conversational_output' };
      setConversationTurns((current) =>
        current.map((turn) =>
          turn.id === turnId
            ? {
                ...turn,
                content: answer ?? '',
                platformStatus,
                status: executionResult ? 'succeeded' : 'failed'
              }
            : turn
        )
      );
      pendingConversationTurnRef.current = undefined;
      return;
    }

    if (TERMINAL_EXECUTION_STATUSES.has(executionStatus)) {
      setStage('done');
      const failureCode = runtimeExecution?.failureCode;
      const childFailureCode = executionObservation?.nodeRuns.find(
        (run) => run.childFailureCode
      )?.childFailureCode;
      const platformStatus: DebugPlatformStatus = {
        method: 'runtime.executions.get',
        status: executionStatus,
        code: failureCode && /^[a-z0-9_]+$/i.test(failureCode) ? failureCode : undefined,
        childFailureCode
      };
      setConversationTurns((current) =>
        current.map((turn) =>
          turn.id === turnId ? { ...turn, content: '', platformStatus, status: 'failed' } : turn
        )
      );
      pendingConversationTurnRef.current = undefined;
      return;
    }

    if (hasPendingRuntimeActions || PAUSED_EXECUTION_STATUSES.has(executionStatus)) {
      const platformStatus: DebugPlatformStatus = {
        method: 'runtime.executions.get',
        status: hasPendingRuntimeActions ? 'waiting' : executionStatus
      };
      setConversationTurns((current) =>
        current.map((turn) =>
          turn.id === turnId ? { ...turn, content: '', platformStatus, status: 'waiting' } : turn
        )
      );
      // Keep the turn identity: a subsequent approval can resume this same
      // execution and replace the waiting message with its final answer.
    } else {
      setConversationTurns((current) =>
        current.map((turn) =>
          turn.id === turnId && turn.status === 'waiting'
            ? { ...turn, status: 'running', platformStatus: undefined }
            : turn
        )
      );
    }
  }, [
    execution,
    executionResult,
    executionResultQuery.isError,
    executionResultQuery.isFetching,
    executionResultQuery.isLoading,
    executionStatus,
    hasPendingRuntimeActions,
    runtimeExecution?.failureCode,
    executionObservation
  ]);

  useEffect(() => {
    if (sessionWorkflowIdRef.current === workflowId) return;
    sessionWorkflowIdRef.current = workflowId;
    setRevision(undefined);
    setCompiledAuthoringRevision(undefined);
    setCompiledNodesKey(undefined);
    setExecution(undefined);
    setExecutionNodes(undefined);
    setStage('idle');
    setConversationInput('');
    setConversationTurns([]);
    setSubmittedInput('');
    setLaunchError(undefined);
    pendingConversationTurnRef.current = undefined;
    launchInFlightRef.current = false;
    onRuntimeSnapshotChange?.(undefined);
  }, [onRuntimeSnapshotChange, workflowId]);

  useEffect(() => {
    conversationEndRef.current?.scrollIntoView?.({ block: 'end' });
  }, [conversationTurns]);

  async function startWorkflowExecution(payload: unknown) {
    if (executionActive || launchInFlightRef.current) return undefined;
    launchInFlightRef.current = true;
    let currentStage: DebugStage = 'idle';
    const moveTo = (next: DebugStage) => {
      currentStage = next;
      setStage(next);
    };
    try {
      const currentNodes = structuredClone(nodes);
      setExecutionNodes(currentNodes);
      setExecution(undefined);
      setRestoredExecution(false);
      terminalObservationSyncRef.current = undefined;
      onRuntimeSnapshotChange?.(undefined);

      let nextRevision = canReuseDebugRevision ? revision : undefined;
      if (!nextRevision) {
        setRevision(undefined);
        moveTo('saving');
        const snapshot = await onCreateSnapshot();
        moveTo('compiling');
        nextRevision = await compileRevision.mutateAsync({
          workflowId,
          workflowAuthoringSnapshotId: snapshot.id,
          body: {
            environmentId: 'debug',
            ...(snapshot.candidateId ? { candidateId: snapshot.candidateId } : {})
          }
        });
        nextRevision = { ...nextRevision, draftVersion: snapshot.draftVersion };
        setRevision(nextRevision);
        setCompiledAuthoringRevision(authoringRevision);
        setCompiledNodesKey(nodesKey);
      }

      moveTo('starting');
      const nextExecution = await triggerDebugRevision(
        workflowId,
        nextRevision,
        payload,
        triggerExecution.mutateAsync
      );
      setExecution(nextExecution);
      onExecutionChange?.(nextExecution.executionId);
      moveTo('polling');
      return nextExecution;
    } catch (error) {
      throw new WorkflowDebugStageError(error, currentStage);
    } finally {
      launchInFlightRef.current = false;
    }
  }

  async function sendConversationMessage(options?: { retainInput?: boolean }) {
    const prompt = conversationInput.trim();
    if (!prompt || !conversationContract || executionActive || busy) return;

    const history = conversationTurns
      .filter(
        (turn) =>
          turn.content.trim() &&
          (turn.role === 'user' || (turn.role === 'agent' && turn.status === 'succeeded'))
      )
      .map(({ role, content }) => ({ role, content }));
    const payload = buildWorkflowDebugConversationPayload(
      conversationContract,
      basePayload,
      prompt,
      history
    );
    const userTurnId = `workflow-debug-user:${createAttemptID()}`;
    const agentTurnId = `workflow-debug-agent:${createAttemptID()}`;
    pendingConversationTurnRef.current = agentTurnId;
    setConversationTurns((current) => [
      ...current,
      { id: userTurnId, role: 'user', content: prompt },
      { id: agentTurnId, role: 'agent', content: '', status: 'running' }
    ]);
    if (!options?.retainInput) setConversationInput('');

    try {
      const nextExecution = await startWorkflowExecution(payload);
      if (!nextExecution) return;
    } catch (error) {
      const platformStatus = workflowDebugPlatformFailure(
        error instanceof WorkflowDebugStageError ? error.cause : error,
        error instanceof WorkflowDebugStageError ? error.stage : 'starting'
      );
      setLaunchError(
        error instanceof WorkflowDebugStageError &&
          error.cause instanceof Error &&
          !(error.cause instanceof ApiError)
          ? workflowFailureText(error.cause, workflowDebugPlatformCopy(platformStatus))
          : workflowDebugPlatformCopy(platformStatus)
      );
      pendingConversationTurnRef.current = undefined;
      setStage('idle');
      setConversationTurns((current) =>
        current.map((turn) =>
          turn.id === agentTurnId
            ? { ...turn, content: '', platformStatus, status: 'failed' }
            : turn
        )
      );
    }
  }

  async function rerunDebug() {
    const prompt = conversationInput.trim();
    if (executionActive || busy) return;
    setLaunchError(undefined);
    if (conversationContract) {
      if (!prompt) return;
      setSubmittedInput(prompt);
      await sendConversationMessage({ retainInput: true });
      return;
    }
    let payload: unknown = basePayload;
    if (prompt) {
      try {
        payload = JSON.parse(prompt) as unknown;
      } catch {
        setLaunchError('请输入符合工作流输入的 JSON');
        return;
      }
    }
    try {
      const admitted = await startWorkflowExecution(payload);
      if (admitted) setSubmittedInput(prompt || JSON.stringify(payload, null, 2));
    } catch (error) {
      setLaunchError(workflowFailureText(error, '调试没有开始，请稍后重试'));
    }
  }

  function resumeDebugExecution(executionId: string) {
    if (executionActive || busy) return;
    setLaunchError(undefined);
    restoredInitialized.current = undefined;
    setRestoredExecution(true);
    setExecution({ executionId });
    setSubmittedInput('');
    onExecutionChange?.(executionId);
  }

  async function stopWorkflow() {
    if (
      !execution ||
      !runtimeExecution ||
      runtimeExecution.version < 1 ||
      TERMINAL_EXECUTION_STATUSES.has(runtimeExecution.status) ||
      runtimeExecution.status === 'cancelling'
    ) {
      return;
    }
    try {
      await cancelExecution.mutateAsync({
        executionId: execution.executionId,
        expectedVersion: runtimeExecution.version
      });
    } catch (error) {
      message.error(workflowFailureText(error, '停止失败，请稍后重试'));
      void runtimeExecutionQuery.refetch();
    }
  }

  function clearConversation() {
    if (executionActive) return;
    setConversationTurns([]);
    setConversationInput('');
    setExecution(undefined);
    setExecutionNodes(undefined);
    setRestoredExecution(false);
    onExecutionChange?.(undefined);
    terminalObservationSyncRef.current = undefined;
    pendingConversationTurnRef.current = undefined;
    onRuntimeSnapshotChange?.(undefined);
  }

  if (presentation === 'page') {
    const labels = restoredExecution
      ? buildWorkflowNodeRunDisplayLabels(executionObservation?.nodeRuns ?? []).byNodeId
      : buildWorkflowNodeDisplayLabels(runtimeNodes);
    const latencyMillisByNodeId = new Map<string, number>();
    for (const item of executionObservation?.overlay ?? []) {
      if (item.latencyMillis != null) latencyMillisByNodeId.set(item.nodeId, item.latencyMillis);
    }
    const pageError = runtimeExecutionQuery.isError
      ? '无法读取执行记录，请重试。'
      : restoredScopeMismatch
        ? '此记录不是当前工作流的调试执行。'
        : execution && executionObservationQuery.isError
          ? '无法读取本轮执行记录'
          : executionResultQuery.isError && restoredScopeMatches && executionStatus === 'succeeded'
            ? '无法读取本轮输出'
            : launchError;
    return (
      <WorkflowDebugPage
        workflowId={workflowId}
        workflowName={workflowName?.trim() || '工作流'}
        draftVersion={execution && !restoredExecution ? revision?.draftVersion : undefined}
        executionStatus={executionStatus}
        hasExecution={Boolean(execution && restoredScopeMatches)}
        nodes={[...labels].map(([id, label]) => ({ id, label }))}
        canvasNodeIds={nodes.map((node) => node.id)}
        runs={restoredScopeMatches ? (executionObservation?.nodeRuns ?? []) : []}
        latencyMillisByNodeId={latencyMillisByNodeId}
        nodeIO={executionObservation?.nodeIO ?? []}
        outputs={
          restoredScopeMatches && executionResult?.executionId === execution?.executionId
            ? (executionResult?.outputs ?? [])
            : []
        }
        timeline={executionObservation?.timeline ?? []}
        effects={executionObservation?.effects ?? []}
        failureCode={restoredScopeMatches ? runtimeExecution?.failureCode || undefined : undefined}
        inputText={conversationInput}
        submittedInput={submittedInput}
        onInputText={setConversationInput}
        onRerun={() => void rerunDebug()}
        rerunPending={busy}
        rerunDisabled={
          busy || executionActive || Boolean(conversationContract && !conversationInput.trim())
        }
        onStop={() => void stopWorkflow()}
        stopPending={cancelExecution.isPending}
        executionActive={executionActive}
        onClose={onClose}
        onBack={onBack ?? onClose}
        onLocate={(nodeId) => onLocateNode?.(nodeId)}
        onOptimize={(summary) => onOptimize?.(summary)}
        onResume={resumeDebugExecution}
        traceHref={
          restoredScopeMatches ? workflowDebugTraceHref(runtimeExecution?.sessionId) : undefined
        }
        error={pageError}
        onRetryError={
          runtimeExecutionQuery.isError
            ? () => void runtimeExecutionQuery.refetch()
            : executionObservationQuery.isError
              ? () => void executionObservationQuery.refetch()
              : executionResultQuery.isError && executionStatus === 'succeeded'
                ? () => void executionResultQuery.refetch()
                : undefined
        }
        pendingActions={
          execution && executionObservation && hasPendingRuntimeActions && restoredScopeMatches ? (
            <WorkflowPendingActions
              executionId={execution.executionId}
              nodeRuns={executionObservation.nodeRuns}
              waits={executionObservation.waits}
              humanTasks={executionObservation.humanTasks}
              onActionSettled={async () => {
                await Promise.all([
                  runtimeExecutionQuery.refetch(),
                  executionObservationQuery.refetch()
                ]);
              }}
            />
          ) : null
        }
      />
    );
  }

  const toolbar =
    conversationTurns.length > 0 || execution ? (
      <>
        {restoredScopeMatches && runtimeExecution?.sessionId ? (
          <Link to={`/session/${encodeURIComponent(runtimeExecution.sessionId)}`}>
            {interfaceCopy('查看会话')}
          </Link>
        ) : null}
        <ConfirmActionButton
          type="text"
          size="small"
          icon={<Trash2 size={15} aria-hidden />}
          aria-label={interfaceCopy('清空调试对话')}
          title={interfaceCopy('清空')}
          disabled={executionActive}
          confirmationTone="danger"
          confirmTitle={interfaceCopy('清除调试对话？')}
          confirmContent={interfaceCopy('保留当前配置，只清除本次调试消息。')}
          confirmLabel={interfaceCopy('清除')}
          onConfirm={clearConversation}
        />
      </>
    ) : null;
  const footer = (
    <AgentInputComposer
      ariaLabel="调试消息输入区"
      className="agent-workbench-debug-composer-shell"
      density="compact"
      surfaceClassName="agent-workbench-debug-composer"
      inputAriaLabel="调试消息"
      inputDisabled={!conversationAvailable}
      placeholder={
        conversationAvailable
          ? interfaceCopy('发送消息')
          : interfaceCopy('当前工作流不支持对话输入')
      }
      value={conversationInput}
      onValueChange={setConversationInput}
      onSubmit={sendConversationMessage}
      features={{
        extensions: false,
        files: false,
        agents: false,
        quickCommands: false,
        permission: false,
        model: false,
        pluginActions: false
      }}
      submitPending={busy}
      submitDisabled={!conversationInput.trim() || busy || !conversationAvailable}
      execution={{
        busy: executionActive,
        stop: executionActive
          ? {
              label: interfaceCopy('停止调试'),
              pendingLabel: '正在停止调试',
              pending: cancelExecution.isPending || runtimeExecution?.status === 'cancelling',
              disabled: !runtimeExecution || runtimeExecution.version < 1,
              onAction: () => void stopWorkflow()
            }
          : undefined
      }}
    />
  );

  return (
    <DebugSurface
      presentation={presentation}
      open={open}
      onClose={onClose}
      drawerSize="standard"
      toolbar={toolbar}
      footer={footer}
    >
      {runtimeExecutionQuery.isError || restoredScopeMismatch ? (
        <StatusNotice as="div" tone="warning" role="alert">
          <Text type="danger">
            {interfaceCopy(
              restoredScopeMismatch
                ? '此记录不是当前工作流的调试执行。'
                : '无法读取执行记录，请重试。'
            )}
          </Text>
          {!restoredScopeMismatch ? (
            <Button type="text" onClick={() => void runtimeExecutionQuery.refetch()}>
              {interfaceCopy('重试')}
            </Button>
          ) : null}
          {restoredScopeMismatch ? (
            <Button type="text" onClick={clearConversation}>
              {interfaceCopy('重新开始')}
            </Button>
          ) : null}
        </StatusNotice>
      ) : null}
      {execution && executionObservation && hasPendingRuntimeActions ? (
        <div style={{ marginBottom: 12 }}>
          <WorkflowPendingActions
            executionId={execution.executionId}
            nodeRuns={executionObservation.nodeRuns}
            waits={executionObservation.waits}
            humanTasks={executionObservation.humanTasks}
            onActionSettled={async () => {
              await Promise.all([
                runtimeExecutionQuery.refetch(),
                executionObservationQuery.refetch()
              ]);
            }}
          />
        </div>
      ) : null}
      {restoredScopeMatches && execution && executionObservationQuery.isError ? (
        <StatusNotice as="div" tone="warning" role="alert">
          {interfaceCopy('无法读取本轮执行记录')}
          <Button type="link" onClick={() => void executionObservationQuery.refetch()}>
            {interfaceCopy('重试')}
          </Button>
        </StatusNotice>
      ) : null}
      {execution &&
      executionObservation?.execution?.id === execution.executionId &&
      restoredScopeMatches ? (
        <Disclosure className="keeco-workflow-debug-evidence" key={execution.executionId}>
          <Disclosure.Summary>{interfaceCopy('本轮执行')}</Disclosure.Summary>
          <ol>
            {executionObservation.nodeRuns.map((run) => {
              // A sub-workflow node reports its child execution's failure through
              // childFailureCode; the session step list, observability evidence
              // and trace panels all name it, so this debug list must too.
              const failureCode = run.failureCode || run.childFailureCode;
              const approvalRejected = run.failureCode === 'workflow_approval_rejected';
              return (
                <li key={run.id}>
                  {observedNodeLabels.get(run.id)} ·{' '}
                  {interfaceCopy(
                    approvalRejected
                      ? '审批已拒绝'
                      : workflowNodeRuntimePresentation(run.status).label
                  )}
                  {failureCode && !approvalRejected ? (
                    <> · {workflowFailurePresentation(failureCode).title}</>
                  ) : null}
                </li>
              );
            })}
          </ol>
          {executionResult?.executionId === execution.executionId &&
          !workflowDebugConversationAnswer(executionResult.outputs)
            ? executionResult.outputs.map((output) => (
                <pre key={output.nodeId} aria-label={interfaceCopy('最终输出')}>
                  {JSON.stringify(output.payload, null, 2)}
                </pre>
              ))
            : null}
        </Disclosure>
      ) : null}
      <section
        className="agent-workbench-debug-conversation"
        aria-label={interfaceCopy('调试对话')}
      >
        {conversationTurns.length === 0 ? (
          <div className="agent-workbench-debug-conversation-empty">
            <Bot size={22} aria-hidden />
            <Text type="secondary">
              {conversationAvailable
                ? interfaceCopy('发送消息开始调试')
                : interfaceCopy('当前工作流不支持对话输入')}
            </Text>
          </div>
        ) : (
          <div className="agent-workbench-debug-conversation-thread" role="log">
            {conversationTurns.map((turn) => (
              <Fragment key={turn.id}>
                {turn.content ? (
                  <article
                    className={`agent-workbench-debug-message is-${turn.role}${
                      turn.status === 'failed' ? ' is-failed' : ''
                    }`}
                  >
                    <span className="agent-workbench-debug-message-avatar" aria-hidden>
                      {turn.role === 'user' ? <UserRound size={15} /> : <Bot size={15} />}
                    </span>
                    <div className="agent-workbench-debug-message-content">
                      {turn.role === 'agent' ? (
                        <ReactMarkdown remarkPlugins={[remarkGfm]}>{turn.content}</ReactMarkdown>
                      ) : (
                        <p>{turn.content}</p>
                      )}
                    </div>
                  </article>
                ) : null}
                {turn.platformStatus || turn.status === 'running' ? (
                  <WorkflowDebugPlatformStatusRow
                    status={
                      turn.platformStatus ?? {
                        method: 'runtime.executions.get',
                        status: 'running'
                      }
                    }
                  />
                ) : null}
              </Fragment>
            ))}
            <span ref={conversationEndRef} aria-hidden />
          </div>
        )}
      </section>
    </DebugSurface>
  );
}

function createAttemptID() {
  return createClientCorrelationToken();
}

function WorkflowDebugPlatformStatusRow({ status }: { status: DebugPlatformStatus }) {
  const interfaceLanguage = useInterfaceLanguage();
  void interfaceLanguage;
  return (
    <StatusNotice
      as="div"
      tone="info"
      role="status"
      aria-label={interfaceCopy('平台调试状态')}
      style={{
        color: 'var(--ant-color-text-tertiary)',
        fontSize: 'calc(12px * var(--keeco-font-size-scale, 1))',
        paddingBlock: 8
      }}
    >
      <span>{interfaceCopy('平台 · ')}</span>
      <span>{workflowDebugPlatformCopy(status)}</span>
      {status.phase ? <code> {status.phase}</code> : null}
      {status.code ? <code> [{status.code}]</code> : null}
      {status.childFailureCode ? <code> {status.childFailureCode}</code> : null}
      {status.requestId ? <code> {status.requestId}</code> : null}
    </StatusNotice>
  );
}

function debugRevisionIsReusable(revision: WorkflowDebugRuntimeRevision) {
  const expiresAt = Date.parse(revision.expiresAt);
  return Number.isFinite(expiresAt) && expiresAt > Date.now() + 5_000;
}

function triggerDebugRevision(
  workflowId: string,
  revision: WorkflowDebugRuntimeRevision,
  payload: unknown,
  trigger: (input: {
    workflowId: string;
    workflowDebugRuntimeRevisionId: string;
    body: TriggerWorkflowDebugRuntimeExecutionRequest;
  }) => Promise<WorkflowDebugExecutionAdmission>
) {
  const entry =
    revision.triggers.find(({ kind }) => kind === 'manual') ??
    revision.triggers.find(({ kind }) => kind === 'http');
  if (!entry) throw new Error('当前工作流没有可用于调试的入口。');
  return trigger({
    workflowId,
    workflowDebugRuntimeRevisionId: revision.id,
    body: {
      triggerId: entry.triggerId,
      kind: entry.kind,
      deliveryKey: `debug-${createAttemptID()}`,
      payload
    }
  });
}

function resolveDebugInputContract(
  nodes: WorkflowNodeSpec[],
  schemas: NamedSchema[],
  entryNodeId?: string
): DebugInputContract | undefined {
  const entryNode =
    nodes.find(({ id }) => id === entryNodeId) ??
    nodes.find(({ kind }) => kind === 'Start' || kind === 'Input');
  if (!entryNode || entryNode.outputs.length !== 1) return undefined;
  const schemaName = entryNode.outputs[0].schemaRef.match(/^#\/schemas\/([^/]+)$/)?.[1];
  const schema = schemas.find(({ name }) => name === schemaName)?.schema;
  return schema ? { schema } : undefined;
}

function defaultSchemaValue(schema: ValueSchema, required: boolean): unknown {
  if (schema.enum.length > 0) return required ? scalarValue(schema.enum[0]) : undefined;
  switch (schema.type) {
    case 'object':
      return Object.fromEntries(
        schema.properties
          .map((property) => {
            const propertyRequired = required && schema.required.includes(property.name);
            return [property.name, defaultSchemaValue(property.schema, propertyRequired)] as const;
          })
          .filter(([, value]) => value !== undefined)
      );
    case 'array':
      return required ? [] : undefined;
    case 'boolean':
      return required ? false : undefined;
    case 'integer':
    case 'number':
      return required ? 0 : undefined;
    case 'null':
      return null;
    case 'string':
      return required ? '' : undefined;
  }
}

function scalarValue(value: ScalarValue): null | boolean | number | string {
  switch (value.kind) {
    case 'null':
      return null;
    case 'boolean':
      return value.boolean ?? false;
    case 'integer':
      return value.integer ?? 0;
    case 'number':
      return Number(value.number);
    case 'string':
      return value.string ?? '';
  }
}
