import { ContentState } from '@keeco/components/basic/ContentState';
import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import {
  Button,
  IconButton,
  InlineTabs,
  Input,
  ListItemButton,
  Tag
} from '@keeco/components/basic';
import { ChevronLeft, ChevronRight } from 'lucide-react';
import { useMemo, useState, type ReactNode } from 'react';
import { Link } from 'react-router-dom';
import type {
  WorkflowEffectJournalView,
  WorkflowExecutionResultOutputView,
  WorkflowNodeIOPreview,
  WorkflowNodeRunView,
  WorkflowObservationTimelineEvent
} from '@keeco/shared/api';
import { formatActivityDateTime } from '@keeco/shared/domain';
import { optionalSurface } from '@keeco/shared/pluginUI/optionalSurface';
import { SessionExecutions, type ExecutionHooks } from '@keeco/shared/pluginUI/sessionExecutions';
import {
  presentWorkflowDebugNodes,
  presentWorkflowDebugSummary,
  workflowExecutionStatusPresentation,
  workflowFailurePresentation,
  workflowFieldPolicyLabel,
  workflowEffectStatusLabel,
  workflowObservationTimelineDetail,
  workflowObservationTimelineKindLabel
} from '../model/workflowExecutionPresentation';

const { TextArea } = Input;

export function WorkflowDebugPage({
  workflowId,
  workflowName,
  draftVersion,
  executionStatus,
  hasExecution,
  canvasNodeIds,
  nodes,
  runs,
  latencyMillisByNodeId,
  nodeIO,
  outputs,
  timeline,
  effects,
  failureCode,
  inputText,
  submittedInput,
  onInputText,
  onRerun,
  rerunPending,
  rerunDisabled,
  onStop,
  stopPending,
  executionActive,
  onClose,
  onBack,
  onLocate,
  onOptimize,
  onResume,
  traceHref,
  error,
  onRetryError,
  pendingActions
}: {
  workflowId: string;
  workflowName: string;
  draftVersion?: number;
  executionStatus?: string;
  hasExecution: boolean;
  canvasNodeIds: string[];
  nodes: readonly { id: string; label: string }[];
  runs: readonly WorkflowNodeRunView[];
  latencyMillisByNodeId?: ReadonlyMap<string, number>;
  nodeIO: readonly WorkflowNodeIOPreview[];
  outputs: readonly WorkflowExecutionResultOutputView[];
  timeline: readonly WorkflowObservationTimelineEvent[];
  effects: readonly WorkflowEffectJournalView[];
  failureCode?: string;
  inputText: string;
  submittedInput: string;
  onInputText: (value: string) => void;
  onRerun: () => void;
  rerunPending: boolean;
  rerunDisabled: boolean;
  onStop?: () => void;
  stopPending?: boolean;
  executionActive: boolean;
  onClose: () => void;
  onBack: () => void;
  onLocate: (nodeId: string) => void;
  onOptimize: (summary: string) => void;
  onResume: (executionId: string) => void;
  traceHref?: string;
  error?: string;
  onRetryError?: () => void;
  pendingActions?: ReactNode;
}) {
  const interfaceLanguage = useInterfaceLanguage();
  void interfaceLanguage;
  const [section, setSection] = useState<'io' | 'trace'>('io');
  const [historyOpen, setHistoryOpen] = useState(false);
  const trail = useMemo(
    () => presentWorkflowDebugNodes({ nodes, runs, latencyMillisByNodeId }),
    [latencyMillisByNodeId, nodes, runs]
  );
  const failed = trail.find((node) => node.failed);
  const [selectedId, setSelectedId] = useState<string>();
  const resultNodeId =
    outputs.find((output) => output.nodeKind === 'End')?.nodeId ?? outputs[0]?.nodeId;
  const selected =
    trail.find((node) => node.nodeId === selectedId) ??
    failed ??
    trail.find((node) => node.nodeId === resultNodeId) ??
    trail[0];
  const failedRun = failed && runs.find((run) => run.id === failed.runId);
  // A sub-workflow node reports its child execution's failure through
  // childFailureCode; the observability and session step lists fall back to it,
  // so the debug summary must not read a failed child as healthy.
  const reason = failedRun?.failureCode || failedRun?.childFailureCode || failureCode;
  const failureTitle = failed
    ? `${failed.label}：${reason ? workflowFailurePresentation(reason).title : '失败'}`
    : undefined;
  const summary =
    [
      hasExecution ? workflowExecutionStatusPresentation(executionStatus || '').label : undefined,
      presentWorkflowDebugSummary({ draftVersion, nodes: trail, failureTitle })
    ]
      .filter(Boolean)
      .join(' · ') || interfaceCopy('尚未调试');
  const selectedRun = runs.find((run) => run.id === selected?.runId);
  const selectedIO = nodeIO.find((item) => item.nodeRunId === selectedRun?.id);
  const selectedOutput = outputs.find((item) => item.nodeId === selected?.nodeId);

  return (
    <section className="workflow-console-debug" aria-label={interfaceCopy('工作流调试')}>
      <div className="workflow-console-editor-bar">
        <IconButton
          label={interfaceCopy('返回列表')}
          icon={<ChevronLeft size={20} aria-hidden />}
          onClick={onBack}
        />
        <h1>
          {workflowName} · {interfaceCopy('调试')}
        </h1>
        <div className="workflow-console-editor-actions">
          <Button
            variant="outlined"
            aria-expanded={historyOpen}
            disabled={executionActive || rerunPending}
            onClick={() => setHistoryOpen((open) => !open)}
          >
            {historyOpen ? interfaceCopy('返回调试') : interfaceCopy('调试历史')}
          </Button>
          <Button
            variant="outlined"
            disabled={!hasExecution || !executionStatus}
            onClick={() => onOptimize(summary)}
          >
            {interfaceCopy('带结果去 KeeCo 优化')}
          </Button>
          <Button variant="outlined" onClick={onClose}>
            {interfaceCopy('关闭调试')}
          </Button>
        </div>
      </div>
      <p className="workflow-console-editor-meta">{summary}</p>
      <div className="workflow-console-debug-body">
        <div className="workflow-console-debug-nodes" aria-label={interfaceCopy('本轮执行')}>
          <h2>{interfaceCopy('本轮执行')}</h2>
          {trail.map((node) => (
            <Button
              key={node.nodeId}
              type="text"
              aria-pressed={selected?.nodeId === node.nodeId}
              onClick={() => setSelectedId(node.nodeId)}
            >
              {node.label} · {node.statusLabel}
              {node.attemptNumber && node.attemptNumber > 1
                ? ` · ${interfaceCopy('第 {{v0}} 次', { v0: String(node.attemptNumber) })}`
                : ''}
            </Button>
          ))}
          <Button
            variant="outlined"
            disabled={!selected || !canvasNodeIds.includes(selected.nodeId)}
            onClick={() => selected && onLocate(selected.nodeId)}
          >
            {interfaceCopy('在画布中定位')}
          </Button>
        </div>
        {historyOpen ? (
          <DebugHistory
            workflowId={workflowId}
            disabled={executionActive || rerunPending}
            onSelect={(executionId) => {
              setHistoryOpen(false);
              onResume(executionId);
            }}
          />
        ) : null}
        <div className="workflow-console-debug-evidence" hidden={historyOpen}>
          <InlineTabs
            activeKey={section}
            onChange={(key) => setSection(key === 'trace' ? 'trace' : 'io')}
            items={[
              { key: 'io', label: interfaceCopy('输入输出') },
              { key: 'trace', label: interfaceCopy('调用过程') }
            ]}
          />
          {error ? (
            <StatusNotice as="p" tone="error" role="alert">
              {error}
              {onRetryError ? (
                <Button type="link" onClick={onRetryError}>
                  {interfaceCopy('重试')}
                </Button>
              ) : null}
            </StatusNotice>
          ) : null}
          {pendingActions}
          {section === 'io' ? (
            <>
              {failed && reason ? (
                <StatusNotice
                  as="p"
                  tone="info"
                  className="workflow-console-debug-failure"
                  role="status"
                >
                  {failed.label}：{workflowFailurePresentation(reason).title}。
                  {workflowFailurePresentation(reason).guidance}
                </StatusNotice>
              ) : null}
              <div className="workflow-console-field">
                <span>{interfaceCopy('本轮输入')}</span>
                <p>{submittedInput || interfaceCopy('本轮输入未随执行记录返回')}</p>
              </div>
              {selected ? (
                <div className="workflow-console-field">
                  <StatusNotice as="span" tone={selected.failed ? 'error' : 'info'}>
                    {selected.failed
                      ? `${interfaceCopy('失败节点')} · ${selected.label}`
                      : `${interfaceCopy('节点输出')} · ${selected.label}`}
                  </StatusNotice>
                  <p>{presentEvidence(selectedRun, selectedIO, selectedOutput)}</p>
                </div>
              ) : null}
              {traceHref ? <Link to={traceHref}>{interfaceCopy('查看本轮会话')}</Link> : null}
            </>
          ) : (
            <ol className="workflow-console-debug-timeline">
              {timeline.length === 0 && effects.length === 0 ? (
                <li>{interfaceCopy('本轮还没有调用记录')}</li>
              ) : null}
              {timeline.map((event, index) => (
                <li key={`${event.kind}:${event.at}:${index}`}>
                  {/* Every server-built timeline event shares kind:'execution';
                      the real ledger type distinguishes a start from a success
                      or failure, and the timestamp orders consecutive events. */}
                  <time dateTime={event.at}>{formatActivityDateTime(event.at)}</time>
                  {' · '}
                  {workflowObservationTimelineKindLabel(event.kind, event.type)} ·{' '}
                  {workflowObservationTimelineDetail(event.kind, event.detail, event.type)}
                </li>
              ))}
              {effects.map((effect) => (
                <li key={effect.id}>
                  {effectClassLabel(effect.class)} · {workflowEffectStatusLabel(effect.status)}
                  {effect.failureCode
                    ? ` · ${workflowFailurePresentation(effect.failureCode).title}`
                    : ''}
                </li>
              ))}
            </ol>
          )}
          <label className="workflow-console-field">
            <span>{interfaceCopy('下一轮调试输入')}</span>
            <TextArea
              value={inputText}
              aria-label={interfaceCopy('下一轮调试输入')}
              autoSize={{ minRows: 3, maxRows: 8 }}
              onChange={(event) => onInputText(event.target.value)}
            />
          </label>
          <div className="workflow-console-debug-rerun">
            <p>{interfaceCopy('重试将重新执行并产生用量')}</p>
            {executionActive && onStop ? (
              <Button variant="outlined" loading={stopPending} onClick={onStop}>
                {interfaceCopy('停止调试')}
              </Button>
            ) : null}
            <Button
              type="primary"
              loading={rerunPending}
              disabled={rerunDisabled}
              onClick={onRerun}
            >
              {interfaceCopy('重新调试')}
            </Button>
          </div>
        </div>
      </div>
      <StatusNotice
        as="p"
        tone={failed || failureCode ? 'error' : 'info'}
        className="workflow-console-note"
      >
        {interfaceCopy('调试失败后，已发生的工具写入仍然保留。')}
      </StatusNotice>
    </section>
  );
}

type DebugHistoryViewProps = {
  workflowId: string;
  disabled: boolean;
  onSelect: (executionId: string) => void;
};
const DebugHistory = optionalSurface<ExecutionHooks, DebugHistoryViewProps>(
  SessionExecutions,
  DebugHistoryView
);

function DebugHistoryView({
  provided: SessionExecutions,
  workflowId,
  disabled,
  onSelect
}: DebugHistoryViewProps & { provided: ExecutionHooks }) {
  const query = SessionExecutions.useRuntimeExecutionPages({ limit: 50 });
  const items = query.items.filter(
    (item) =>
      item.workflowId === workflowId && item.runtimeAuthority === 'debug' && item.depth === 0
  );
  if (query.isLoading) return <ContentState busy title={interfaceCopy('正在读取调试历史')} />;
  return (
    <div className="workflow-console-debug-history" aria-label={interfaceCopy('调试历史')}>
      <h2>{interfaceCopy('调试历史')}</h2>
      {items.map((item) => {
        const status = workflowExecutionStatusPresentation(item.status);
        return (
          <ListItemButton
            key={item.id}
            variant="row"
            disabled={disabled}
            onClick={() => onSelect(item.id)}
          >
            <span>{formatActivityDateTime(item.updatedAt)}</span>
            <Tag color={status.color} bordered={false}>
              {status.label}
            </Tag>
            <ChevronRight size={16} aria-hidden />
          </ListItemButton>
        );
      })}
      {query.isError ? (
        <StatusNotice as="p" tone="error" role="alert">
          {interfaceCopy('调试历史读取失败')}
          <Button
            type="link"
            onClick={() =>
              query.isFetchNextPageError ? void query.fetchNextPage() : void query.refetch()
            }
          >
            {interfaceCopy('重试')}
          </Button>
        </StatusNotice>
      ) : query.hasNextPage ? (
        <Button type="text" disabled={query.isFetching} onClick={() => void query.fetchNextPage()}>
          {interfaceCopy('加载更早的记录')}
        </Button>
      ) : !items.length ? (
        <p>{interfaceCopy('没有调试记录')}</p>
      ) : null}
    </div>
  );
}

function presentEvidence(
  run: WorkflowNodeRunView | undefined,
  io: WorkflowNodeIOPreview | undefined,
  output: WorkflowExecutionResultOutputView | undefined
): string {
  if (output) return presentPayload(output.payload);
  if (io?.redacted || io?.policy === 'digest_only' || io?.policy === 'default_deny') {
    return workflowFieldPolicyLabel(io.policy);
  }
  const failureCode = run?.failureCode || run?.childFailureCode;
  if (failureCode) return workflowFailurePresentation(failureCode).title;
  if (!run) return '未运行';
  return '尚无可显示的输出';
}

function presentPayload(value: unknown): string {
  if (typeof value === 'string') return value || '没有输出';
  if (value == null) return '没有输出';
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return '输出无法显示';
  }
}

/** Only non-`none` side effects are journaled; tell a retry-safe write from an unverifiable one. */
function effectClassLabel(effectClass: string): string {
  if (effectClass === 'idempotent') return interfaceCopy('可重复写入');
  if (effectClass === 'external-unknown') return interfaceCopy('外部影响');
  return interfaceCopy('外部操作');
}

export function workflowDebugTraceHref(sessionId?: string): string | undefined {
  const id = sessionId?.trim();
  if (!id) return undefined;
  return `/session/${encodeURIComponent(id)}`;
}
