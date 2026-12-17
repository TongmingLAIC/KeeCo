import { useContext, useRef, type ReactNode } from 'react';
import { ChatProcessGroup } from '@keeco/components/advanced/conversation/dsh/ChatProcessGroup';
import '@keeco/components/advanced/conversation/dsh/host.css';
import { interfaceCopy } from '@keeco/shared/interfaceCopy';
import type { TimelineEntry } from './timelinePresentation';
import {
  conversationEntryKey,
  ConversationProcessGroups,
  type ConversationProcessGroup
} from './conversationProcessGroups';
import { QuestionResultSequence } from './QuestionResultSequence';
import { MobileSessionActionsContext } from './SessionConversationPane';
import { transcriptPolicy } from './sessionTranscriptPolicy';
import { ChangeFileChips } from './ChangeFileChips';
import {
  activityLabelsFor,
  changeOnly,
  closedGroupTitle,
  liveActivityLabel,
  statisticsActivity,
  summarizeGroup
} from './processStatistics';
import './conversation.css';

function groupsSteps(turnClosed: boolean) {
  return (
    transcriptPolicy.stepGrouping === 'collapsed' ||
    (transcriptPolicy.stepGrouping === 'history' && turnClosed)
  );
}

export interface GroupActivity {
  itemId: string;
  indicator: ReactNode;
  fallback: ReactNode;
}
function ProcessGroup({
  sessionId,
  group,
  grouped,
  defaultOpen,
  visible,
  indicator,
  renderEntry,
  parallelGroup
}: {
  sessionId: string | undefined;
  group: ConversationProcessGroup;
  grouped: boolean;
  defaultOpen: boolean;
  visible: boolean;
  indicator?: ReactNode;
  renderEntry: (entry: TimelineEntry) => ReactNode;
  parallelGroup: (entry: TimelineEntry) => string | undefined;
}) {
  const summary = group.summary;
  const labels = activityLabelsFor(group);
  const statistics = summarizeGroup(group);
  const hasCalls = group.entries.some(
    (entry) => entry.kind === 'item' && entry.item.kind === 'call'
  );
  const showCounts = group.closed || (hasCalls && statistics.pending === 0 && !summary.running);
  const activity = showCounts ? statisticsActivity(statistics) : (summary.running ?? 'thinking');
  const label = showCounts ? closedGroupTitle(statistics) : liveActivityLabel(labels, activity);
  const title =
    transcriptPolicy.liveProcessDetail && !showCounts && summary.runningDetail
      ? `${label} ${summary.runningDetail}`
      : label;
  // Only a group that changed files and did nothing else names them in its header.
  const files = showCounts && changeOnly(statistics) ? statistics.files : undefined;
  const single = group.entries.length === 1 ? group.entries[0] : undefined;
  const inlineSingle = Boolean(single);
  return (
    <ChatProcessGroup
      grouped={grouped && !inlineSingle}
      defaultOpen={defaultOpen}
      inlineSingle={inlineSingle}
      groupKey={group.key}
      disclosureKey={JSON.stringify([sessionId, 'group', group.key])}
      closed={showCounts}
      activity={activity}
      title={title}
      collapsedDetail={files && <ChangeFileChips files={files} />}
      deferDetails={
        !single &&
        group.turnClosed &&
        group.entries.every((entry) => entry.kind === 'item' && entry.item.kind === 'call')
      }
      trailing={indicator}
      visible={visible}
      label={interfaceCopy('操作组：{{title}}', { title })}
    >
      <QuestionResultSequence
        entries={group.entries}
        parallelGroup={parallelGroup}
        renderEntry={(entry) => (
          <div key={conversationEntryKey(entry)} data-process-item-id={conversationEntryKey(entry)}>
            {renderEntry(entry)}
          </div>
        )}
      />
    </ChatProcessGroup>
  );
}

/** The whole Turn and its individual process ranges have independent disclosure.
 * Seats stay mounted across streaming, approval and settlement. Public messages
 * remain in sequence while process groups fold behind the Turn control. */
export default function ConversationProcessFlow({
  sessionId,
  entries,
  groupActivity,
  settled,
  open,
  inlineSteps = false,
  answer,
  toolPreviews,
  foldReplies = false,
  runStates,
  renderEntry,
  urgent,
  parallelGroup
}: {
  sessionId: string | undefined;
  entries: readonly TimelineEntry[];
  groupActivity?: GroupActivity | undefined;
  settled: boolean;
  open: boolean;
  inlineSteps?: boolean;
  answer?: TimelineEntry;
  toolPreviews?: ReadonlySet<string>;
  foldReplies?: boolean;
  runStates?: ReadonlyMap<string, boolean>;
  renderEntry: (entry: TimelineEntry) => ReactNode;
  urgent: (entry: TimelineEntry) => boolean;
  parallelGroup: (entry: TimelineEntry) => string | undefined;
}) {
  const mobile = useContext(MobileSessionActionsContext);
  const grouping = useRef<ConversationProcessGroups | null>(null);
  grouping.current ??= new ConversationProcessGroups();
  const flow = grouping.current.replace(
    entries,
    settled,
    toolPreviews,
    foldReplies,
    runStates,
    urgent
  );
  const activeGroup =
    groupActivity &&
    flow.find(
      (seat) =>
        seat.kind === 'group' &&
        !seat.closed &&
        (foldReplies || groupsSteps(seat.turnClosed)) &&
        seat.entries.some((entry) => conversationEntryKey(entry) === groupActivity.itemId)
    );
  const groups = new Map(
    flow.flatMap((seat) =>
      seat.kind === 'group' ? [[conversationEntryKey(seat.entries[0]!), seat] as const] : []
    )
  );
  const seats = flow.map((seat) => (seat.kind === 'group' ? seat.entries[0]! : seat.entry));
  return (
    <>
      <QuestionResultSequence
        entries={seats}
        isHidden={(entry) => !open && entry !== answer && !urgent(entry)}
        keyOf={(entry) =>
          groups.get(conversationEntryKey(entry))?.key ?? conversationEntryKey(entry)
        }
        renderEntry={(entry) => {
          const key = conversationEntryKey(entry);
          const group = groups.get(key);
          return group ? (
            <ProcessGroup
              sessionId={sessionId}
              key={group.key}
              group={group}
              grouped={!inlineSteps && (foldReplies || groupsSteps(group.turnClosed))}
              defaultOpen={!!mobile && !foldReplies && open}
              indicator={activeGroup === group ? groupActivity?.indicator : undefined}
              visible={open || group.entries.some(urgent)}
              renderEntry={renderEntry}
              parallelGroup={parallelGroup}
            />
          ) : (
            <div
              key={key}
              data-process-item-id={key}
              data-final-answer={entry === answer || undefined}
              data-turn-process-answer={(!open && entry === answer) || undefined}
              hidden={!open && entry !== answer && !urgent(entry)}
            >
              {renderEntry(entry)}
            </div>
          );
        }}
      />
      {!activeGroup && groupActivity?.fallback}
    </>
  );
}
