import { invocationDetails } from '../plugins/invocations';
import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { Disclosure } from '@keeco/components/basic/Disclosure';
import { useLayoutEffect, useRef, type ReactNode } from 'react';
import { ChevronRight, Lightbulb, Wrench } from 'lucide-react';
import { processLineSummary } from './useProcessDisclosure';
import type { CollaborationRunView } from '@keeco/shared/api';
import type { CollaborationAgentMessage } from './collaborationMessageTimeline';
import {
  buildCollaborationProcessStream,
  type CollaborationProcessEntry
} from './collaborationInvocationGroups';
import { CollaborationRunInvocationTrace } from './CollaborationRunInvocationTrace';
import type { CollaborationRunInvocationItem } from './collaborationRunActivityItems';
import './CollaborationInlineProcess.css';
import { useCollaborationTypewriter } from './useCollaborationTypewriter';

/** Each author/turn owns its process stream, including independently running calls. */
export function CollaborationInlineProcess({
  run,
  message,
  active,
  running,
  renderMessage
}: {
  run: CollaborationRunView;
  message: CollaborationAgentMessage;
  active: boolean;
  running: boolean;
  renderMessage?: (text: string, streaming: boolean) => ReactNode;
}) {
  const interfaceLanguage = useInterfaceLanguage();
  void interfaceLanguage;
  const entries = buildCollaborationProcessStream(
    message.deltas.filter((delta) => delta.kind === 'reasoning' || Boolean(renderMessage)),
    message.invocations
  );
  if (entries.length === 0) return null;
  const displayEntries: (
    | CollaborationProcessEntry
    | {
        kind: 'tool-group';
        id: string;
        calls: CollaborationRunInvocationItem[];
        entryCount: number;
      }
  )[] = [];
  for (const entry of entries) {
    if (entry.kind !== 'call' && entry.kind !== 'plugin') {
      displayEntries.push(entry);
      continue;
    }
    const calls = entry.kind === 'plugin' ? entry.calls : [entry.item];
    const previous = displayEntries.at(-1);
    if (previous?.kind === 'tool-group') {
      previous.calls.push(...calls);
      previous.entryCount += 1;
    } else
      displayEntries.push({
        kind: 'tool-group',
        id: calls[0]!.id,
        calls: [...calls],
        entryCount: 1
      });
  }
  return (
    <div className="collaboration-inline-process">
      {displayEntries.map((entry, index) => {
        const latest = active && index === displayEntries.length - 1;
        if (entry.kind === 'reasoning') {
          return (
            <Disclosure key={entry.id} open={latest} className="collaboration-inline-think">
              <Disclosure.Summary aria-label={interfaceCopy('思考过程')}>
                <Lightbulb size={14} aria-hidden />
                <span>{interfaceCopy('思考过程')}</span>
                <span className="collaboration-inline-preview" aria-hidden>
                  · {processLineSummary(entry.text, latest).slice(0, 96)}
                </span>
                <ChevronRight className="collaboration-inline-chevron" size={14} aria-hidden />
              </Disclosure.Summary>
              <ThinkingText text={entry.text} active={latest} />
            </Disclosure>
          );
        }
        if (entry.kind === 'message')
          return <div key={entry.id}>{renderMessage?.(entry.text, latest)}</div>;
        if (entry.kind === 'tool-group') {
          if (entry.entryCount === 1)
            return (
              <CollaborationRunInvocationTrace
                key={entry.id}
                run={run}
                items={entry.calls}
                running={running}
              />
            );
          return (
            <Disclosure
              key={entry.id}
              className="collaboration-tool-group"
              open={invocationDetails(entry.calls).size > 0 || undefined}
            >
              <Disclosure.Summary>
                <Wrench size={14} aria-hidden />
                <span>
                  {interfaceCopy('工具调用 · ')}
                  {entry.calls.length}
                  {interfaceCopy(' 次')}
                </span>
                <ChevronRight size={14} aria-hidden className="collaboration-inline-chevron" />
              </Disclosure.Summary>
              <CollaborationRunInvocationTrace run={run} items={entry.calls} running={running} />
            </Disclosure>
          );
        }
        return (
          <CollaborationRunInvocationTrace
            key={entry.kind === 'plugin' ? entry.id : entry.item.id}
            run={run}
            items={entry.kind === 'plugin' ? entry.calls : [entry.item]}
            running={running}
          />
        );
      })}
    </div>
  );
}

function ThinkingText({ text, active }: { text: string; active: boolean }) {
  const interfaceLanguage = useInterfaceLanguage();
  void interfaceLanguage;
  const shown = useCollaborationTypewriter(text, active);
  const body = useRef<HTMLDivElement>(null);
  const following = useRef(true);
  useLayoutEffect(() => {
    if (active && following.current && body.current) {
      body.current.scrollTop = body.current.scrollHeight;
    }
  }, [shown, active]);
  return (
    <div
      ref={body}
      tabIndex={0}
      role="region"
      aria-label={interfaceCopy('思考过程内容')}
      className={active ? 'is-streaming' : undefined}
      onScroll={() => {
        const node = body.current;
        if (node) following.current = node.scrollHeight - node.clientHeight - node.scrollTop < 32;
      }}
    >
      {shown}
    </div>
  );
}
