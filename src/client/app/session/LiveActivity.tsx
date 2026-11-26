import { isModelOrigin, type ModelOrigin } from '@keeco/contracts';
import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { interfaceLocale } from '@keeco/shared/interfaceLocale';
/** What a running turn is doing right now: the call the model is still
 * writing, and one status line at the bottom of the turn. */
import { useEffect, useState, type JSX } from 'react';
import { decodeCallValue, officeDocumentName, presentCall, record } from './callPresentation';
import { previewText, type SessionViewState } from './sessionReducer';
import type { LiveActivity } from './timelinePresentation';
import { describeToolDraft, type ToolDraftView } from './toolDraft';
import type { SessionItemView } from './types';
import { DisclosureRow } from '@keeco/components/advanced/conversation/dsh/DisclosureRow';
import { toolIcon } from './tool-presentation/toolIcon';

function draftView(
  state: SessionViewState,
  itemId: string,
  items: readonly SessionItemView[]
): ToolDraftView {
  const sessionId = state.session?.id ?? '';
  const raw = previewText(state, itemId, 'tool');
  return describeToolDraft(state.previews[itemId]?.tool?.name, raw, (id) =>
    officeDocumentName(id, sessionId, items)
  );
}

/** A tool call the model is still writing, e.g. a page being authored. */
export function ToolDraftCard({
  state,
  itemId,
  items
}: {
  state: SessionViewState;
  itemId: string;
  items: readonly SessionItemView[];
}): JSX.Element {
  const interfaceLanguage = useInterfaceLanguage();
  void interfaceLanguage;
  const view = draftView(state, itemId, items);
  const Icon = toolIcon(view.category);
  return (
    <section className="sess-draft sess-dsh" aria-label={view.headline}>
      <DisclosureRow
        icon={<Icon size={16} aria-hidden />}
        title={view.headline}
        running
        open={false}
        expandable={false}
        onToggle={() => {}}
        headerAccessory={
          view.size ? (
            <span className="sess-draft-meta">
              {view.size} · {view.lines}
              {interfaceCopy(' 行')}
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
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), intervalMs);
    return () => clearInterval(timer);
  }, [intervalMs]);
  return now;
}

/** Live activity is selected from durable events by the timeline projection.
 * Elapsed silence cannot prove that another step or a model thought occurred. */
export function liveTaskStatus(live: LiveActivity): 'running' | 'waiting' {
  if (live.kind === 'approval' || live.kind === 'question' || live.kind === 'connection')
    return 'waiting';
  if (live.kind === 'decision')
    return record(record(live.item.payload)?.decision)?.status === 'answered'
      ? 'running'
      : 'waiting';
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

/** The single runtime indicator of a running turn, kept at its bottom. */
export function TurnLiveStatus({
  compact = false,
  live,
  startedAt,
  runIds,
  state,
  items
}: {
  compact?: boolean;
  live: LiveActivity;
  startedAt?: number;
  runIds?: readonly string[];
  state: SessionViewState;
  items: readonly SessionItemView[];
}): JSX.Element {
  const interfaceLanguage = useInterfaceLanguage();
  void interfaceLanguage;
  const status = liveTaskStatus(live);
  const { modelName, inputTokens, outputTokens } = turnRuntimeInfo(
    items,
    runIds ?? (state.session?.mainRunId ? [state.session.mainRunId] : [])
  );
  return (
    <div
      className="sess-live"
      data-kind={live.kind}
      data-task-status={status}
      aria-busy={status !== 'waiting' || undefined}
    >
      <span className="sess-live-dot" aria-hidden />
      {/* The breathing dot is the only motion cue; the label itself stays
          steady so one status reads as one fact. */}
      <span className="sess-live-label" role="status">
        {interfaceCopy(
          live.kind === 'connection'
            ? '等待你连接服务'
            : live.kind === 'continuing'
              ? '正在继续执行'
              : live.kind === 'starting'
                ? '正在启动'
                : live.kind === 'thinking'
                  ? '正在思考'
                  : live.kind === 'reply'
                    ? '正在回复'
                    : live.kind === 'draft'
                      ? '正在准备操作'
                      : live.kind === 'approval'
                        ? '等待你确认操作'
                        : live.kind === 'question'
                          ? '等待你回答'
                          : live.kind === 'decision'
                            ? status === 'waiting'
                              ? '等待你决定下一步'
                              : '正在继续执行'
                            : presentCall(live.item.payload).label
        )}
      </span>
      {status !== 'waiting' && <LiveElapsed startedAt={startedAt} />}
      {!compact && modelName ? <span className="sess-live-model">{modelName}</span> : null}
      {!compact && <TurnTokenUsage inputTokens={inputTokens} outputTokens={outputTokens} />}
    </div>
  );
}
