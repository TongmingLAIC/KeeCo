import { interfaceCopy } from '@keeco/shared/interfaceCopy';
import type { ReactNode } from 'react';
import { useSessionDisclosure } from '@keeco/components/advanced/conversation/useSessionDisclosure';
import { transcriptPolicy } from './sessionTranscriptPolicy';
import { ChatTurnProcess } from '@keeco/components/advanced/conversation/dsh/ChatTurnProcess';
import type { ProcessEntry, TimelineEntry } from './timelinePresentation';
import type { SessionItemView } from './types';
import { callFamily, delegationGroups, hasPendingApproval, record } from './callPresentation';
import ConversationProcessFlow, { type GroupActivity } from './ConversationProcessFlow';

/** A settled turn with a known result folds automatically in the foreground. */
export default function ProcessDisclosure({
  process,
  inline = [],
  answer,
  items,
  renderEntry,
  toolPreviews,
  background = false,
  groupActivity
}: {
  process?: ProcessEntry | undefined;
  inline?: TimelineEntry[];
  answer?: TimelineEntry | undefined;
  items: readonly SessionItemView[];
  renderEntry: (entry: TimelineEntry) => ReactNode;
  toolPreviews?: ReadonlySet<string>;
  background?: boolean;
  groupActivity?: GroupActivity | undefined;
}) {
  const entries = [...(process?.entries ?? inline), ...(answer ? [answer] : [])].filter((entry) => {
    if (entry.kind !== 'item') return true;
    // A completed model dispatch has no visible row. It must not split adjacent file operations.
    if (
      entry.item.kind === 'call' &&
      entry.item.process?.kind === 'model' &&
      entry.item.process.status === 'succeeded' &&
      !hasPendingApproval(entry.item.payload)
    )
      return false;
    const decision = (
      entry.item.payload as { decision?: { providerKind: string; status: string } } | null
    )?.decision;
    // Automatic recovery/completion choices are retained audit facts. The Chat
    // shows the failed operation, subsequent activity and actual turn outcome.
    return !(decision && decision.providerKind !== 'human' && decision.status === 'applied');
  });
  const sessionId = items[0]?.sessionId;
  const [expanded, setExpanded] = useSessionDisclosure(
    JSON.stringify([sessionId, 'turn', process?.currentRunId ?? process?.key]),
    !answer && !background
  );
  const completed = !!process?.settled && !process.running;
  const keepVisible = (entry: TimelineEntry) => {
    if (entry === answer) return true;
    if (entry.kind !== 'item') return false;
    if (entry.memberArrival) return true;
    const eventType = record(entry.item.payload)?.lastEventType;
    if (eventType === 'model.routing.applied' || eventType === 'question.follow_up_refused')
      return true;
    if (process?.outcome === 'failed' && ['agent_message', 'plan'].includes(entry.item.kind))
      return true;
    if (entry.item.process?.status === 'waiting') return true;
    return (
      entry.item.kind === 'call' &&
      callFamily([entry.item], items).some((item) => hasPendingApproval(item.payload))
    );
  };
  const answerPayload =
    answer?.kind === 'item'
      ? (answer.item.payload as {
          reasoningSummary?: string;
          reasoning?: string;
          externalActivity?: unknown;
        } | null)
      : null;
  const answerHasReasoning = !!(
    answerPayload?.reasoningSummary ||
    (answerPayload?.externalActivity && answerPayload.reasoning)
  );
  const foldable =
    completed &&
    ['succeeded', 'blocked'].includes(process.outcome ?? '') &&
    transcriptPolicy.foldCompletedTurns &&
    (answerHasReasoning || entries.some((entry) => !keepVisible(entry)));
  const open = !foldable || expanded;
  const turnLabel =
    process?.outcome === 'failed'
      ? interfaceCopy('执行遇到问题')
      : ['canceled', 'cancelled'].includes(process?.outcome ?? '')
        ? interfaceCopy('已停止')
        : process?.duration
          ? interfaceCopy('用时 {{v0}}', { v0: process.duration })
          : interfaceCopy(
              foldable ? '工作过程' : process?.outcome === 'blocked' ? '已结束' : '已完成'
            );
  const roots = entries.flatMap((entry) => (entry.kind === 'item' ? [entry.item] : []));
  const parallel = delegationGroups(callFamily(roots, items));
  const problem = [
    process?.outcome === 'failed' ? interfaceCopy('执行遇到问题') : undefined,
    process?.observation === 'partial'
      ? interfaceCopy('已同步部分记录')
      : process?.observation === 'unavailable'
        ? interfaceCopy('同步暂不可用，正在重试')
        : undefined
  ]
    .filter(Boolean)
    .join(' · ');
  return (
    <section className="sess-process" aria-label={process ? interfaceCopy('处理过程') : undefined}>
      {completed ? (
        <ChatTurnProcess
          turnKey={process.key}
          label={turnLabel}
          open={open}
          foldable={foldable}
          onToggle={() => setExpanded(!open)}
        />
      ) : null}
      {process?.observation && problem ? <p>{problem}</p> : null}
      <ConversationProcessFlow
        sessionId={sessionId}
        entries={entries}
        groupActivity={groupActivity}
        settled={!!process?.settled}
        runStates={process?.runStates}
        open={open}
        answer={answer}
        toolPreviews={toolPreviews}
        foldReplies={background}
        urgent={keepVisible}
        parallelGroup={(entry) =>
          entry.kind === 'item' ? parallel.get(entry.item.itemId) : undefined
        }
        renderEntry={renderEntry}
      />
    </section>
  );
}
