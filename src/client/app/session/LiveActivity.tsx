import { isModelOrigin, type ModelOrigin } from '@keeco/contracts';
import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { interfaceLocale } from '@keeco/shared/interfaceLocale';
import { useEffect, useState, type JSX } from 'react';
import { pollWhileVisible } from '@keeco/shared/hooks/pollWhileVisible';
import { decodeCallValue, record } from './callPresentation';
import { previewText, type SessionViewState } from './sessionReducer';
import type { LiveActivity } from './timelinePresentation';
import { modelFailureSummary } from '@keeco/shared/modelFailure';
import { describeToolDraft } from './toolDraft';
import type { SessionItemView } from './types';
import { DisclosureRow } from '@keeco/components/advanced/conversation/dsh/DisclosureRow';
import { toolIcon } from './tool-presentation/toolIcon';

export interface TurnRuntimeSummary {
  readonly modelName?: string | undefined;
  readonly inputTokens?: number | undefined;
  readonly outputTokens?: number | undefined;
  readonly reasoningTokens?: number | undefined;
}

/** A tool call the model is still writing, e.g. a page being authored. */
export function ToolDraftCard({
  state,
  itemId,
  nameOf
}: {
  state: SessionViewState;
  itemId: string;
  nameOf: (documentId: string) => string | undefined;
}): JSX.Element {
  const interfaceLanguage = useInterfaceLanguage();
  void interfaceLanguage;
  const tool = state.previews[itemId]?.tool?.name;
  const view = describeToolDraft(tool, previewText(state, itemId, 'tool'), nameOf);
  const title = view.target && view.showTarget ? `${view.headline} ${view.target}` : view.headline;
  const Icon = toolIcon(view.category);
  return (
    <section className="sess-draft sess-dsh" aria-label={title}>
      <DisclosureRow
        icon={<Icon size={16} aria-hidden />}
        title={title}
        running
        open={false}
        expandable={false}
        onToggle={() => {}}
        headerAccessory={
          view.size ? (
            <span className="sess-draft-meta">
              <span>{view.size}</span>
              <span>
                {view.lines}
                {interfaceCopy(' 行')}
              </span>
            </span>
          ) : undefined
        }
      />
    </section>
  );
}

export function elapsedLabel(ms: number): string {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  if (seconds < 60) return `${seconds} 秒`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes} 分 ${String(seconds % 60).padStart(2, '0')} 秒`;
  return `${Math.floor(minutes / 60)} 小时 ${String(minutes % 60).padStart(2, '0')} 分`;
}

function useNow(intervalMs: number): number {
  const interfaceLanguage = useInterfaceLanguage();
  void interfaceLanguage;
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => pollWhileVisible(() => setNow(Date.now()), intervalMs), [intervalMs]);
  return now;
}

/** Live activity is selected from durable events by the timeline projection.
 * Elapsed silence cannot prove that another step or a model thought occurred. */
export function liveTaskStatus(live: LiveActivity): 'running' | 'waiting' {
  if (live.kind === 'approval' || live.kind === 'question' || live.kind === 'connection')
    return 'waiting';
  return 'running';
}

export function turnRuntimeInfo(items: readonly SessionItemView[], runIds: readonly string[]) {
  let modelName: string | undefined;
  let enterpriseProvided = false;
  let modelOrigin: ModelOrigin | undefined;
  let inputTokens: number | undefined;
  let outputTokens: number | undefined;
  for (const item of items) {
    const payload = record(item.payload);
    if (item.kind !== 'call' || !runIds.includes(String(payload?.runId))) continue;
    const detail =
      record(decodeCallValue(payload?.receipt)) ?? record(decodeCallValue(payload?.detail));
    if (payload?.kind !== 'model' && detail?.kind !== 'model' && payload?.tool !== 'model.generate')
      continue;
    if (typeof payload?.modelName === 'string' && payload.modelName.trim()) {
      modelName = payload.modelName;
      enterpriseProvided = payload.enterpriseProvided === true;
      modelOrigin = isModelOrigin(payload.modelOrigin) ? payload.modelOrigin : undefined;
    }
    const usage = record(detail?.usage);
    const input = usage?.promptTokens;
    const output = usage?.completionTokens;
    if (typeof input === 'number' && Number.isFinite(input) && input >= 0)
      inputTokens = (inputTokens ?? 0) + input;
    if (typeof output === 'number' && Number.isFinite(output) && output >= 0)
      outputTokens = (outputTokens ?? 0) + output;
  }
  return {
    modelName,
    ...(modelOrigin ? { modelOrigin } : {}),
    enterpriseProvided,
    inputTokens,
    outputTokens
  };
}

export function TurnTokenUsage({
  inputTokens,
  outputTokens
}: {
  inputTokens?: number;
  outputTokens?: number;
}) {
  const interfaceLanguage = useInterfaceLanguage();
  void interfaceLanguage;
  if (inputTokens === undefined && outputTokens === undefined) return null;
  const input = inputTokens?.toLocaleString(interfaceLocale());
  const output = outputTokens?.toLocaleString(interfaceLocale());
  return (
    <span className="sess-live-tokens">
      {input !== undefined ? (
        <span
          aria-label={interfaceCopy('输入 {{v0}} tokens', { v0: input })}
          title={interfaceCopy('输入 {{v0}} tokens', { v0: input })}
        >
          ↑ {input}
        </span>
      ) : null}
      {output !== undefined ? (
        <span
          aria-label={interfaceCopy('输出 {{v0}} tokens', { v0: output })}
          title={interfaceCopy('输出 {{v0}} tokens', { v0: output })}
        >
          ↓ {output}
        </span>
      ) : null}
      <span>tokens</span>
    </span>
  );
}

export function LiveElapsed({ startedAt }: { startedAt?: number | undefined }) {
  const [mountedAt] = useState(() => Date.now());
  const now = useNow(1000);
  return (
    <span className="sess-live-elapsed">
      {elapsedLabel(now - Math.min(startedAt ?? mountedAt, now))}
    </span>
  );
}

/** Inline activity and prompts for a running turn. */
export function TurnLiveStatus({
  compact = false,
  showProgress = true,
  live,
  startedAt,
  runIds,
  runtime,
  state,
  items = []
}: {
  compact?: boolean;
  showProgress?: boolean;
  live: LiveActivity;
  startedAt?: number;
  runIds?: readonly string[];
  runtime?: TurnRuntimeSummary | undefined;
  state: SessionViewState;
  items?: readonly SessionItemView[];
}): JSX.Element | null {
  const interfaceLanguage = useInterfaceLanguage();
  void interfaceLanguage;
  if (live.kind === 'model-retry') {
    const { attempt, maxRetries, reason } = live.progress;
    const detail = modelFailureSummary(reason);
    return (
      <div
        className="sess-live sess-model-retry sess-model-status"
        data-kind="model-retry"
        data-task-status="running"
      >
        {showProgress && <span className="sess-live-dot" aria-hidden />}
        <span className="sess-live-label" role="status">
          {maxRetries === undefined
            ? interfaceCopy('连接不上模型服务，网络恢复后自动继续')
            : detail
              ? interfaceCopy('正在重试 {{v0}}/{{v1}}，{{v2}}', {
                  v0: attempt,
                  v1: maxRetries,
                  v2: detail
                })
              : interfaceCopy('正在重试 {{v0}}/{{v1}}', { v0: attempt, v1: maxRetries })}
        </span>
      </div>
    );
  }
  const status = liveTaskStatus(live);
  const label =
    live.kind === 'model' && live.thinking
      ? interfaceCopy('正在思考')
      : live.kind === 'starting'
        ? interfaceCopy('准备开始任务')
        : live.kind === 'connection'
          ? interfaceCopy('等待你连接服务')
          : live.kind === 'approval'
            ? interfaceCopy('等待你确认操作')
            : live.kind === 'question'
              ? interfaceCopy('等待你回答')
              : undefined;
  if (compact && !showProgress && !label) return null;
  const { modelName, inputTokens, outputTokens } =
    runtime ??
    turnRuntimeInfo(items, runIds ?? (state.session?.mainRunId ? [state.session.mainRunId] : []));
  return (
    <div
      className="sess-live"
      data-kind={live.kind}
      data-task-status={status}
      aria-busy={status !== 'waiting' || undefined}
    >
      {(showProgress || status === 'waiting') && <span className="sess-live-dot" aria-hidden />}
      {(label || showProgress) && (
        <span className={label ? 'sess-live-label' : 'sess-sr-only'} role="status">
          {label ?? interfaceCopy('运行中')}
        </span>
      )}
      {showProgress && status !== 'waiting' && <LiveElapsed startedAt={startedAt} />}
      {!compact && modelName ? <span className="sess-live-model">{modelName}</span> : null}
      {!compact && <TurnTokenUsage inputTokens={inputTokens} outputTokens={outputTokens} />}
    </div>
  );
}
