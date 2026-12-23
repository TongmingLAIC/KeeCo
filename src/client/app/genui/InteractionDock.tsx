import { allowsTaskPermission } from '../plugins/approvalAdapters';
import { approvalOptionsKey } from '@keeco/shared/pluginUI/permissionControl';
import '../plugins/permissionSlots';
import { productMeasurements } from '@keeco/shared/telemetry/product';
import { useTranslation } from 'react-i18next';
import { interfaceCopy } from '@keeco/shared/interfaceCopy';
import { Button as ControlButton } from '@keeco/components/basic/Controls';
import { HostQuestionComposer } from '../session/dsh/HostQuestionComposer';
import './InteractionCards.css';
/**
 * 统一 Session — InteractionDock: everything waiting on the user, attached to
 * the top of the composer as one panel (US10/US11; UX §4). Tool approvals and
 * open questions are pages of the same panel — deciding one never blocks the
 * others, and the next one takes its place. Answers carry the durable
 * questionId through the DC03 answer route and decisions carry the payload's
 * own run/call/digest facts, so the timeline's SSE tail — not a local echo —
 * shows the result.
 */

import type { JSX } from 'react';

import { useEffect, useRef, useState } from 'react';
import { ChevronLeft, ChevronRight } from 'lucide-react';
import type { SessionItemView } from '../session/types';
import type { ApprovalRequest } from './approvalPresentation';
import type { ConnectionInteractionView, ConnectionInteractionResponse } from '@keeco/contracts';
import { SlotOutlet } from '@keeco/components/advanced/PluginSurface';
import { ConnectionRequestSurface } from '../plugins/sessionConnections';
import { hostCapability } from '@keeco/shared/host/hostCapabilities';

interface InteractionDockProps {
  presentation?: 'attached' | 'inline';
  allowTaskPermission?: boolean;
  questions: SessionItemView[];
  approvals: ApprovalRequest[];
  connections?: ConnectionInteractionView[];
  onDecideConnection?: (
    request: ConnectionInteractionView,
    response: ConnectionInteractionResponse
  ) => void | Promise<void>;
  onAnswer: (answers: { item: SessionItemView; answer: string }[]) => void | Promise<void>;
  onDecideApproval: (
    request: ApprovalRequest,
    decision: 'approved' | 'rejected' | 'task',
    offerDigest?: string
  ) => void | Promise<void>;
}

type DockEntry =
  | { kind: 'connection'; key: string; request: ConnectionInteractionView }
  | { kind: 'approval'; key: string; request: ApprovalRequest }
  | { kind: 'question'; key: string; item: SessionItemView };

function useOnce() {
  const inFlight = useRef(new Set<string>());
  const [pending, setPending] = useState<Record<string, boolean>>({});
  const [errors, setErrors] = useState<Record<string, string>>({});
  const run = async (key: string, action: () => void | Promise<void>, fallback: string) => {
    if (inFlight.current.has(key)) return;
    inFlight.current.add(key);
    setPending((current) => ({ ...current, [key]: true }));
    setErrors((current) => ({ ...current, [key]: '' }));
    try {
      await action();
    } catch (error) {
      setErrors((current) => ({
        ...current,
        [key]:
          error instanceof Error
            ? error.message === 'stale'
              ? interfaceCopy('这项确认已失效，任务可能已经结束。请刷新会话后继续。')
              : error.message === 'conflict'
                ? interfaceCopy('这项确认的状态已变更，请刷新后查看最新结果。')
                : error.message
            : fallback
      }));
    } finally {
      inFlight.current.delete(key);
      setPending((current) => ({ ...current, [key]: false }));
    }
  };
  return { pending, errors, run };
}

function Pager({
  index,
  total,
  onMove
}: {
  index: number;
  total: number;
  onMove: (delta: -1 | 1) => void;
}): JSX.Element | null {
  if (total < 2) return null;
  return (
    <nav className="sess-dock-pager" aria-label={interfaceCopy('切换待处理事项')}>
      <ControlButton
        htmlType="button"
        aria-label={interfaceCopy('上一项')}
        disabled={index === 0}
        onClick={() => onMove(-1)}
      >
        <ChevronLeft size={15} aria-hidden />
      </ControlButton>
      <span aria-live="polite">
        {index + 1} / {total}
      </span>
      <ControlButton
        htmlType="button"
        aria-label={interfaceCopy('下一项')}
        disabled={index === total - 1}
        onClick={() => onMove(1)}
      >
        <ChevronRight size={15} aria-hidden />
      </ControlButton>
    </nav>
  );
}

export default function InteractionDock({
  questions,
  approvals,
  connections = [],
  onDecideConnection,
  onAnswer,
  onDecideApproval,
  allowTaskPermission = true,
  presentation = 'attached'
}: InteractionDockProps): JSX.Element | null {
  useTranslation();
  const { pending, errors, run } = useOnce();
  const entries: DockEntry[] = [
    ...approvals.map((request) => ({ kind: 'approval' as const, key: request.itemId, request })),
    ...connections.map((request) => ({
      kind: 'connection' as const,
      key: `connection:${request.runId}:${request.id}`,
      request
    })),
    ...questions.map((item) => ({ kind: 'question' as const, key: item.itemId, item }))
  ];
  const [focusKey, setFocusKey] = useState<string>();
  const [connectionChoices, setConnectionChoices] = useState<
    Record<string, { connectionId: string; connected?: boolean }>
  >({});
  const [submitted, setSubmitted] = useState<Record<string, boolean>>({});
  const [direction, setDirection] = useState<'next' | 'prev'>('next');
  // A resolved entry leaves; keep the reader on the entry that took its place.
  const lastIndex = useRef(0);
  const found = entries.findIndex((entry) => entry.key === focusKey);
  const index = found >= 0 ? found : Math.min(lastIndex.current, Math.max(0, entries.length - 1));
  const current = entries[index];
  const currentKey = current?.key;
  useEffect(() => {
    lastIndex.current = index;
    setFocusKey(currentKey);
  }, [index, currentKey]);
  const observationKey =
    current?.kind === 'approval'
      ? `${current.request.runId}:${current.request.callId}:${current.request.requestDigest}`
      : current?.kind === 'question'
        ? (current.item.payload as { questionId?: string } | null)?.questionId
        : undefined;
  useEffect(() => {
    if (current && current.kind !== 'connection' && observationKey) {
      const runId =
        current.kind === 'approval'
          ? current.request.runId
          : (current.item.payload as { askedByRun?: string } | null)?.askedByRun;
      productMeasurements.begin(current.kind, observationKey, runId);
    }
  }, [current?.kind, observationKey]);
  if (!entries.length) return null;
  if (!current) return null;
  const move = (delta: -1 | 1) => {
    const next = entries[index + delta];
    if (!next) return;
    setDirection(delta > 0 ? 'next' : 'prev');
    setFocusKey(next.key);
  };
  const questionGroup =
    current.kind === 'question'
      ? questions.filter((item) => {
          const payload = item.payload as {
            askedByRun?: string;
            sourceInputSeq?: number;
            responseMode?: string;
          } | null;
          const active = current.item.payload as {
            askedByRun?: string;
            sourceInputSeq?: number;
            responseMode?: string;
          } | null;
          return (
            item.itemId === current.item.itemId ||
            (!!active?.askedByRun &&
              payload?.askedByRun === active.askedByRun &&
              payload?.sourceInputSeq === active.sourceInputSeq &&
              (payload?.responseMode ?? 'continue') === (active.responseMode ?? 'continue'))
          );
        })
      : [];
  const approvalKey =
    current.kind === 'approval'
      ? approvalOptionsKey(
          current.request.runId,
          current.request.callId,
          current.request.requestDigest
        )
      : '';
  const pager = <Pager index={index} total={entries.length} onMove={move} />;
  return (
    <section
      className={current.kind === 'question' ? 'sess-question-host' : 'sess-dock'}
      data-kind={current.kind}
      data-presentation={presentation}
      aria-label={interfaceCopy('待你处理')}
      data-direction={direction}
    >
      {current.kind === 'approval' ? (
        <SlotOutlet
          name="session.approval-card"
          key={approvalKey}
          owner={{
            scopeKey: approvalKey,
            inline: presentation === 'inline',
            allowTaskPermission:
              allowsTaskPermission(current.request) &&
              allowTaskPermission &&
              hostCapability('taskPermissions'),
            request: current.request,
            pager,
            busy: !!pending[approvalKey] || !!submitted[approvalKey],
            error: errors[approvalKey],
            onDecide: (decision, offerDigest) =>
              void run(
                approvalKey,
                async () => {
                  if (
                    submitted[approvalKey] ||
                    (decision === 'task' && !allowsTaskPermission(current.request)) ||
                    (decision !== 'rejected' && current.request.unavailable)
                  )
                    return;
                  await (offerDigest
                    ? onDecideApproval(current.request, decision, offerDigest)
                    : onDecideApproval(current.request, decision));
                  setSubmitted((prior) => ({ ...prior, [approvalKey]: true }));
                  if (observationKey) productMeasurements.handled('approval', observationKey);
                  productMeasurements.handled('attention', current.key);
                },
                interfaceCopy('确认未送达，请重试。')
              )
          }}
        />
      ) : current.kind === 'connection' ? (
        <article className="sess-dock-page" key={current.key}>
          <header className="sess-dock-head">{pager}</header>
          <ConnectionRequestSurface
            connection={{
              request: current.request,
              selectedConnectionId: connectionChoices[current.key]?.connectionId,
              selectedConnected: connectionChoices[current.key]?.connected,
              onSelect: (connectionId, connected) =>
                setConnectionChoices((previous) => ({
                  ...previous,
                  [current.key]: { connectionId, connected }
                })),
              busy: !!pending[current.key],
              error: errors[current.key],
              onRespond: (response) =>
                run(
                  current.key,
                  async () => {
                    if (!onDecideConnection) throw new Error(interfaceCopy('连接交互暂不可用'));
                    await onDecideConnection(current.request, response);
                  },
                  interfaceCopy('连接答复未送达，请重试')
                )
            }}
          />
        </article>
      ) : (
        <>
          {entries.length > questionGroup.length ? pager : null}
          <HostQuestionComposer
            key={questionGroup.map((item) => item.itemId).join('|')}
            questions={questionGroup}
            onAnswer={onAnswer}
          />
        </>
      )}
    </section>
  );
}
